import {
  MATHATIC_ALLOWED_ENDPOINTS,
  MATHATIC_ALLOWED_OLYMPIADS,
} from "@/modules/whiteboards/plugins/mathatic/contract";
import { createDb } from "@orbmeet/db";
import { logWarn } from "@/lib/logger";
import { verifyActiveWhiteboardBearer } from "@/modules/whiteboards/server/http/active-whiteboard-auth";
import {
  enforceBindingRateLimit,
  noStoreJsonResponse,
} from "@/modules/whiteboards/server/http/json-proxy-helpers";
import { clientNetworkFromRequest } from "@/platform/http/client-ip";
import { deploymentOf, isLocalDevelopment } from "@/platform/http/deployment";
import {
  ResponseBodyTimeoutError,
  ResponseBodyTooLargeError,
  readResponseBodyBytes,
} from "@/platform/http/response-body";

const ORIGIN_TIMEOUT_MS = 15_000;
const MAX_JSON_RESPONSE_BYTES = 1024 * 1024;
const MAX_HTML_RESPONSE_BYTES = 512 * 1024;
const MAX_IMAGE_RESPONSE_BYTES = 10 * 1024 * 1024;

function resolveOriginConfig(env: Env): { base: URL; secret: string } | null {
  const raw = env.MATHATIC_ORIGIN_URL?.trim();
  const secret = env.MATHATIC_API_SECRET?.trim();
  if (!raw || !secret) return null;
  try {
    const url = new URL(raw);
    if (!isLocalDevelopment(deploymentOf(env)) && url.protocol !== "https:") {
      return null;
    }
    url.pathname = url.pathname.replace(/\/$/, "");
    url.search = "";
    url.hash = "";
    return { base: url, secret };
  } catch {
    return null;
  }
}

function normalizeSafeFileKey(rawKey: string): string | null {
  if (!rawKey || rawKey.length > 512) return null;
  if (rawKey.startsWith("/") || rawKey.includes("\\")) return null;
  const rawSegments = rawKey.split("/");
  const encodedSegments: string[] = [];
  for (const rawSegment of rawSegments) {
    if (!rawSegment) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return null;
    }
    if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return null;
    }
    for (let i = 0; i < decoded.length; i += 1) {
      const code = decoded.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return null;
    }
    encodedSegments.push(encodeURIComponent(decoded));
  }
  return encodedSegments.join("/");
}

function buildTarget(
  originBase: URL,
  subPath: string,
  search: string,
): { url: string; kind: "json" | "image" | "html" } | null {
  const normalized = subPath.replace(/^\/+/, "");
  const basePath = originBase.pathname.replace(/\/$/, "");

  if (normalized.startsWith("files/")) {
    const safeKey = normalizeSafeFileKey(normalized.slice("files/".length));
    if (!safeKey) return null;
    const target = new URL(originBase.toString());
    target.pathname = `${basePath}/files/${safeKey}`;
    target.search = "";
    const kind = safeKey.toLowerCase().endsWith(".html") ? "html" : "image";
    return { url: target.toString(), kind };
  }

  const slash = normalized.indexOf("/");
  if (slash <= 0) return null;
  const olympiad = normalized.slice(0, slash);
  const endpoint = normalized.slice(slash + 1);
  if (!MATHATIC_ALLOWED_OLYMPIADS.has(olympiad) || !MATHATIC_ALLOWED_ENDPOINTS.has(endpoint)) {
    return null;
  }

  const target = new URL(originBase.toString());
  target.pathname = `${basePath}/api/${olympiad}/${endpoint}`;
  target.search = search;
  return { url: target.toString(), kind: "json" };
}

export async function handleMathaticProxyRequest(
  request: Request,
  env: Env,
  subPath: string,
  rateLimitKey?: string,
): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET" },
    });
  }

  const limited = await enforceBindingRateLimit(
    env,
    env.RATE_LIMITER,
    rateLimitKey ?? `mathatic:${clientNetworkFromRequest(request, deploymentOf(env))}`,
    "[mathatic]",
  );
  if (limited) return limited;

  const config = resolveOriginConfig(env);
  if (!config) {
    logWarn("[mathatic] MATHATIC_ORIGIN_URL or MATHATIC_API_SECRET unavailable");
    return noStoreJsonResponse({ error: "Mathatic service is unavailable" }, 503);
  }

  const incomingUrl = new URL(request.url);
  const target = buildTarget(config.base, subPath, incomingUrl.search);
  if (!target) {
    return noStoreJsonResponse({ error: "Not found" }, 404);
  }

  try {
    const headers: Record<string, string> = {
      Accept: target.kind === "json" ? "application/json" : "image/*",
    };
    if (target.kind === "json") {
      headers.Authorization = `Bearer ${config.secret}`;
    }
    const response = await fetch(target.url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(ORIGIN_TIMEOUT_MS),
    });

    if (response.status >= 500) {
      logWarn("[mathatic] origin returned an error", { status: response.status, subPath });
      return noStoreJsonResponse({ error: "Mathatic service unavailable" }, 502);
    }

    const contentType = response.headers.get("Content-Type") ?? "";
    if (target.kind === "image" && response.ok && !contentType.toLowerCase().startsWith("image/")) {
      return noStoreJsonResponse({ error: "Upstream figure is not an image" }, 502);
    }
    if (target.kind === "html" && response.ok && !contentType.toLowerCase().includes("text/html")) {
      return noStoreJsonResponse({ error: "Upstream diagram is not HTML" }, 502);
    }

    const maxBytes =
      target.kind === "json"
        ? MAX_JSON_RESPONSE_BYTES
        : target.kind === "html"
          ? MAX_HTML_RESPONSE_BYTES
          : MAX_IMAGE_RESPONSE_BYTES;

    const body = await readResponseBodyBytes(response, maxBytes, ORIGIN_TIMEOUT_MS);

    const responseHeaders: Record<string, string> = {
      "Cache-Control": target.kind === "json" ? "no-store" : "private, max-age=300",
      "Content-Type":
        contentType ||
        (target.kind === "json"
          ? "application/json"
          : target.kind === "html"
            ? "text/html; charset=utf-8"
            : "application/octet-stream"),
      "X-Content-Type-Options": "nosniff",
    };
    if (target.kind === "image" && contentType.toLowerCase().includes("svg")) {
      responseHeaders["Content-Security-Policy"] = "default-src 'none'; frame-ancestors 'none'; sandbox";
    }
    if (target.kind === "html") {
      responseHeaders["Content-Security-Policy"] = "sandbox allow-scripts; frame-ancestors 'self'";
    }

    return new Response(body, {
      status: response.status,
      headers: responseHeaders,
    });
  } catch (error) {
    logWarn("[mathatic] origin request failed", { subPath }, error);
    const timedOut =
      error instanceof ResponseBodyTimeoutError || (error as Error)?.name === "TimeoutError";
    if (error instanceof ResponseBodyTooLargeError) {
      return noStoreJsonResponse({ error: "Mathatic response exceeded size limit" }, 502);
    }
    return noStoreJsonResponse(
      { error: "Mathatic service unavailable" },
      timedOut ? 504 : 502,
    );
  }
}

/**
 * Meeting-only whiteboard proxy to Mathatic's read-only problem API and figure
 * assets. Requires an active meeting whiteboard bearer token with edit access.
 */
export async function handleAuthenticatedMathaticRequest(
  request: Request,
  env: Env,
  subPath: string,
): Promise<Response> {
  const auth = await verifyActiveWhiteboardBearer(request, env, createDb(env.DB));
  if (auth instanceof Response) return auth;
  if (!auth.meetingId) {
    return new Response("Mathatic problems are only available during a meeting", { status: 403 });
  }
  if (!auth.access.canEditWhiteboard) {
    return new Response("Whiteboard edit access is required", { status: 403 });
  }
  return handleMathaticProxyRequest(
    request,
    env,
    subPath,
    `mathatic:${auth.access.participantIdentity}`,
  );
}

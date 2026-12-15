import { WHITEBOARD_ORB_PATH } from "@orbmeet/whiteboard-core/assistant";
import { MATHINK_RECOGNIZE_PATH } from "@orbmeet/whiteboard-core/mathink-contract";
import { WHITEBOARD_SYNC_ROUTES } from "@orbmeet/whiteboard-core/protocol";
import { WHITEBOARD_ASSET_API_PREFIX } from "@orbmeet/whiteboard-core/whiteboard-asset-key";
import { AppError } from "@/lib/app-errors";
import { logError } from "@/lib/logger";
import { MEETING_PREVIEW_PATH } from "@/modules/whiteboards/contract/meeting-preview";
import { MATHATIC_API_PREFIX } from "@/modules/whiteboards/plugins/mathatic/contract";
import { validateCsrfOrigin } from "@/platform/http/origin-validation";

export async function whiteboardFetchHandler(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  try {
    return await dispatchWhiteboardRoute(request, env, pathname);
  } catch (error) {
    if (error instanceof AppError) {
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.statusCode },
      );
    }
    logError("[whiteboard-api] Request failed", { method: request.method }, error);
    return Response.json({ error: "Internal error" }, { status: 500 });
  }
}

type RouteAuth = "bearer" | "browser" | "websocket";

interface Route {
  method: "GET" | "POST" | null;
  path: string;
  prefix?: boolean;
  auth: RouteAuth;
  handle: (request: Request, env: Env, pathname: string) => Promise<Response>;
}

const ROUTES: readonly Route[] = [
  {
    method: "GET", path: WHITEBOARD_SYNC_ROUTES.connect, auth: "websocket",
    handle: async (request, env) => (await import("@/modules/whiteboards/server/http/connect")).handleWhiteboardConnect(request, env),
  },
  {
    method: "POST", path: WHITEBOARD_ORB_PATH, auth: "bearer",
    handle: async (request, env) => (await import("@/modules/whiteboards/server/http/orb")).handleOrbPrompt(request, env),
  },
  {
    method: "POST", path: "/api/whiteboard/pdf-upload", auth: "browser",
    handle: async (request, env) => (await import("@/modules/whiteboards/server/http/whiteboard-pdf-upload")).handlePdfUpload(request, env),
  },
  {
    method: "GET", path: MEETING_PREVIEW_PATH, prefix: true, auth: "browser",
    handle: async (request, env, pathname) => (await import("@/modules/whiteboards/server/http/meeting-preview")).handleMeetingPreview(request, env, pathname),
  },
  {
    method: "POST", path: MEETING_PREVIEW_PATH, prefix: true, auth: "browser",
    handle: async (request, env, pathname) => (await import("@/modules/whiteboards/server/http/meeting-preview")).handleMeetingPreview(request, env, pathname),
  },
  {
    method: "POST", path: "/api/whiteboard/image-upload", auth: "bearer",
    handle: async (request, env) => (await import("@/modules/whiteboards/server/http/whiteboard-image-upload")).handleWhiteboardImageUpload(request, env),
  },
  {
    method: "POST", path: "/api/whiteboard/pdf-import", auth: "bearer",
    handle: async (request, env) => (await import("@/modules/whiteboards/server/http/whiteboard-pdf-import")).handlePdfImport(request, env),
  },
  {
    method: "POST", path: "/api/whiteboard/recorder-auth", auth: "browser",
    handle: async (request, env) => (await import("@/modules/whiteboards/server/http/recorder-auth")).handleRecorderAuth(request, env),
  },
  {
    method: "GET", path: WHITEBOARD_ASSET_API_PREFIX, prefix: true, auth: "browser",
    handle: async (request, env, pathname) =>
      (await import("@/modules/whiteboards/server/http/wb-assets")).handleWbAssets(
        request,
        env,
        pathname.slice(WHITEBOARD_ASSET_API_PREFIX.length),
      ),
  },
  {
    method: null, path: MATHINK_RECOGNIZE_PATH, auth: "bearer",
    handle: async (request, env) =>
      (await import("@/modules/whiteboards/server/mathink/proxy")).handleAuthenticatedMathInkRequest(request, env),
  },
  {
    method: "GET", path: `${MATHATIC_API_PREFIX}/`, prefix: true, auth: "bearer",
    handle: async (request, env, pathname) =>
      (await import("@/modules/whiteboards/server/mathatic/proxy")).handleAuthenticatedMathaticRequest(
        request,
        env,
        pathname.slice(`${MATHATIC_API_PREFIX}/`.length),
      ),
  },
];

async function dispatchWhiteboardRoute(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response | null> {
  const route = ROUTES.find((candidate) =>
    (candidate.prefix ? pathname.startsWith(candidate.path) : pathname === candidate.path)
    && (candidate.method === null || candidate.method === request.method));
  if (!route) return null;
  if (
    route.auth === "browser"
    && request.method !== "GET"
    && !validateCsrfOrigin(request, { appUrl: env.APP_URL, environment: env.ENVIRONMENT })
  ) {
    return new Response("Forbidden: CSRF origin validation failed", { status: 403 });
  }
  return route.handle(request, env, pathname);
}

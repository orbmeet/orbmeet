import { AppError, Errors } from "@/lib/app-errors";
import { logError } from "@/lib/logger";
import type { PersonalAccessTokenScope } from "./bearer-auth";
import { authenticateAutomationRequest } from "./bearer-auth";
import { addLogContext } from "@/platform/runtime/log-context";
import { getOptionalEnv } from "@/platform/runtime/server-runtime.server";
import {
  enforceAutomationAuthFailureRateLimit,
  enforceAutomationPreAuthRateLimit,
  enforceRateLimit,
} from "@/platform/http/rate-limit.server";
import {
  RequestBodyTimeoutError,
  RequestBodyTooLargeError,
  readRequestBodyText,
} from "@/platform/http/request-body";

const MAX_AUTOMATION_BODY_BYTES = 32 * 1024;

export function apiJson(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", ...extraHeaders },
  });
}

export function automationApiErrorResponse(error: unknown): Response {
  if (error instanceof AppError) {
    if (error.statusCode >= 500) {
      logError("[public-api] Internal app error", { code: error.code, statusCode: error.statusCode }, error);
      return apiJson(
        { error: { code: "INTERNAL_ERROR", message: "The request could not be completed" } },
        500,
      );
    }
    return apiJson(
      { error: { code: error.code, message: error.message, details: error.data } },
      error.statusCode,
      error.statusCode === 429 ? { "Retry-After": "60" } : undefined,
    );
  }
  if (error instanceof RequestBodyTooLargeError) {
    return apiJson({ error: { code: "PAYLOAD_TOO_LARGE", message: "Payload too large" } }, 413);
  }
  if (error instanceof RequestBodyTimeoutError) {
    return apiJson({ error: { code: "REQUEST_TIMEOUT", message: "Request body timed out" } }, 408);
  }
  logError("[public-api] Unhandled error", {}, error);
  return apiJson(
    { error: { code: "INTERNAL_ERROR", message: "The request could not be completed" } },
    500,
  );
}

export async function readAutomationJson(request: Request): Promise<unknown> {
  const text = await readRequestBodyText(request, MAX_AUTOMATION_BODY_BYTES);
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw Errors.VALIDATION("Request body must be valid JSON");
  }
}

export async function readAutomationJsonObject(
  request: Request,
): Promise<Record<string, unknown>> {
  const value = await readAutomationJson(request);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Errors.VALIDATION("Request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

export async function handleAutomationApi(
  request: Request,
  scope: PersonalAccessTokenScope | null,
  handler: (input: {
    env: Env;
    principal: Awaited<ReturnType<typeof authenticateAutomationRequest>>;
  }) => Promise<Response>,
): Promise<Response> {
  try {
    const env = await getOptionalEnv();
    if (!env) return apiJson({ error: { code: "SERVICE_UNAVAILABLE", message: "Service unavailable" } }, 503);
    await enforceAutomationPreAuthRateLimit(env);
    let principal: Awaited<ReturnType<typeof authenticateAutomationRequest>>;
    try {
      principal = await authenticateAutomationRequest(request, env, scope);
    } catch (authError) {
      if (authError instanceof AppError && authError.statusCode === 401) {
        await enforceAutomationAuthFailureRateLimit(env);
      }
      throw authError;
    }
    addLogContext({ userId: principal.user.id });
    await enforceRateLimit(env, `automation:${principal.tokenId}`);
    await enforceRateLimit(env, `automation-user:${principal.user.id}`);
    return await handler({ env, principal });
  } catch (error) {
    return automationApiErrorResponse(error);
  }
}

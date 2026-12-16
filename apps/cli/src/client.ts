// HTTP transport for every command: authentication, timeouts, network and
// API error decoding. Response bodies are validated by the caller.

import { publicApiErrorSchema } from "@orbmeet/public-api-contract";

import { validate, type ApiRequest } from "./api.ts";
import { readConfig, type CliConfig } from "./config.ts";
import { CliError } from "./errors.ts";

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * A request function bound to this run's configuration. The configuration is
 * read on the first request and reused, so commands that never call the API
 * (configure, version) never need a token.
 */
export function createRequest(): ApiRequest {
  let configPromise: Promise<CliConfig> | undefined;
  return async (path, init = {}) => {
    const config = await (configPromise ??= readConfig());
    const headers = new Headers({
      Authorization: `Bearer ${config.token}`,
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    });
    // A caller's own headers take precedence over the defaults above.
    for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
    let response: Response;
    let bodyText: string;
    try {
      response = await fetch(`${config.url}${path}`, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers,
      });
      bodyText = await response.text();
    } catch (cause) {
      if (cause instanceof Error && cause.name === "TimeoutError") {
        throw new Error(`Orb Meet API did not respond within ${REQUEST_TIMEOUT_MS / 1000} seconds`);
      }
      const nested = cause instanceof Error && cause.cause instanceof Error
        ? cause.cause.message
        : undefined;
      const detail = nested
        ?? (cause instanceof Error ? cause.message : undefined)
        ?? (cause == null ? "unknown network error" : String(cause));
      throw new Error(`Could not reach ${config.url} (${detail})`);
    }
    let result: unknown;
    try {
      result = JSON.parse(bodyText);
    } catch {
      result = undefined;
    }
    if (!response.ok) {
      const error = readApiError(result);
      throw new CliError(error.message ?? `Orb Meet API returned ${response.status}`, error);
    }
    if (result === undefined) {
      throw new Error(`Orb Meet API returned a response that is not JSON (status ${response.status})`);
    }
    return result;
  };
}

/**
 * Read the documented `{ error: { code, message, details } }` failure body.
 * Contract-conforming bodies go through the shared error schema; anything
 * else (a gateway page that happens to parse, an older deployment) still
 * contributes whatever readable fields it has instead of being discarded.
 */
function readApiError(result: unknown): { message?: string; code?: string; details?: unknown } {
  const parsed = validate(publicApiErrorSchema, result);
  if (parsed.ok) {
    const { message, code, details } = parsed.value.error;
    return { message, code, details };
  }
  if (typeof result !== "object" || result === null || !("error" in result)) return {};
  const { error } = result;
  if (typeof error !== "object" || error === null) return {};
  const { message, code, details } = error as Record<string, unknown>;
  return {
    message: typeof message === "string" && message ? message : undefined,
    code: typeof code === "string" ? code : undefined,
    details,
  };
}

import { postSignedJson, type Keyring } from "@orbmeet/primitives";

/**
 * The sync server's calls to the app Worker, signed with the callback keyring
 * (`WHITEBOARD_CALLBACK_KEYS`). The Worker's commands to this server use a
 * separate keyring, so neither direction's key can forge the other.
 */
export function postToApp(
  url: string | URL,
  body: unknown,
  keyring: Keyring,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  return postSignedJson(url, body, keyring, {
    timeoutMs,
    fetch: fetchImpl,
  });
}

import { hmacSha256Hex, type Keyring } from "@orbmeet/primitives";
import { Errors } from "@/lib/app-errors";

const WHITEBOARD_JWT_KEY_ID = "wb-v1";
const WHITEBOARD_JWT_DERIVATION_CONTEXT = "orbmeet:whiteboard-jwt:v1";

let cached: { authSecret: string; keyring: Keyring } | null = null;

/**
 * The Worker's own whiteboard JWT keyring, derived deterministically from
 * `AUTH_SECRET`. Whiteboard tokens are minted and verified solely inside the
 * Worker (`WhiteboardRoom` upgrades, asset reads, Orb/PDF/MathInk APIs), so no
 * per-node JWT keyrings are needed.
 */
export async function whiteboardJwtKeyring(
  env: Pick<Env, "AUTH_SECRET">,
): Promise<Keyring> {
  const authSecret = env.AUTH_SECRET?.trim();
  if (!authSecret) {
    throw Errors.CONFIG_ERROR("Whiteboard JWT secret is not configured");
  }
  if (cached?.authSecret === authSecret) {
    return cached.keyring;
  }
  const derived = await hmacSha256Hex(authSecret, WHITEBOARD_JWT_DERIVATION_CONTEXT);
  const keyring: Keyring = new Map([[WHITEBOARD_JWT_KEY_ID, derived]]);
  cached = { authSecret, keyring };
  return keyring;
}

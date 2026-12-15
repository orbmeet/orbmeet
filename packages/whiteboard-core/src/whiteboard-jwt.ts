import { signingKey, truncateCodeUnits, type Keyring } from "@orbmeet/primitives";
import { decodeJwt, errors, jwtVerify, SignJWT } from "jose";
import * as v from "valibot";
import {
  isWhiteboardGrantPrincipal,
  type WhiteboardGrantPrincipal,
} from "./whiteboard-grant-principal.ts";
import { isWhiteboardRoomId, type WhiteboardRoomId } from "./whiteboard-room-id.ts";

const ISSUER = "orbmeet";
const AUDIENCE = "whiteboard";
const MAX_WHITEBOARD_JWT_TTL_SECONDS = 24 * 3600;
const MAX_WHITEBOARD_JWT_CLOCK_SKEW_SECONDS = 60;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_CHARACTER_RUNS = /[\u0000-\u001f\u007f-\u009f]+/g;
const MAX_NAME_LENGTH = 256;
export const WHITEBOARD_ROLES = ["participant", "guest"] as const;
export type WhiteboardRole = (typeof WHITEBOARD_ROLES)[number];
export const WHITEBOARD_SERVICES = ["meeting", "solo", "recorder"] as const;
export type WhiteboardService = (typeof WHITEBOARD_SERVICES)[number];

export const STANDALONE_WHITEBOARD_CONNECTION_ID_PREFIX = "solo_";
const SCOPED_STANDALONE_CONNECTION_ID_PATTERN =
  /^solo_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STANDALONE_CONNECTION_ID_PATTERN = /^solo_[0-9a-zA-Z_-]+$/;

/** Mint a per-tab connection id for a standalone whiteboard session. */
export function createStandaloneWhiteboardConnectionId(): string {
  return `${STANDALONE_WHITEBOARD_CONNECTION_ID_PREFIX}${crypto.randomUUID()}`;
}

/** Whether `value` is a well-formed per-tab `solo_<uuid>` connection id. */
export function isScopedStandaloneWhiteboardConnectionId(value: string): boolean {
  return SCOPED_STANDALONE_CONNECTION_ID_PATTERN.test(value);
}

/** Whether `value` identifies a standalone (`service: "solo"`) whiteboard connection (`solo_<id>`). */
export function isStandaloneWhiteboardConnectionId(value: string): boolean {
  return value.length <= 256 && STANDALONE_CONNECTION_ID_PATTERN.test(value);
}
export interface WhiteboardCapabilities {
  canEditWhiteboard: boolean;
  /** May open or close the Meeting-wide shared surface. */
  canControlSurface: boolean;
  canManageWhiteboard: boolean;
}

/** Printable text of at most `max` characters, at least `min`. */
function text(min: number, max: number, message: string) {
  return v.pipe(
    v.string(message),
    v.minLength(min, message),
    v.maxLength(max, message),
    v.check((value) => !CONTROL_CHARACTERS.test(value), message),
  );
}

// `sub` and `connectionId` are authorization identity, not display data: they
// key rate limiters, assistant tool routing, connections and grant lookups,
// so an empty one would collapse separate callers into one bucket. `name` is
// only ever rendered, and issuers pass display names straight through, so an
// empty name is allowed.
const IDENTITY_MESSAGE = "JWT sub and connectionId claims must be valid non-empty identities";

/**
 * The claims a verified token may carry. Discriminated by `service` so every
 * token statically carries the exact scope bindings its service requires:
 * - `meeting`: bound to `meetingId` and `documentId`
 * - `recorder`: bound to `meetingId` and `documentId`
 * - `solo`: bound to `documentId` with a `solo_*` connectionId
 *
 * Parsing builds a new object of exactly these keys, so unknown fields never
 * become trusted inputs downstream.
 */
const baseClaimEntries = {
  sub: text(1, 256, IDENTITY_MESSAGE),
  name: text(0, MAX_NAME_LENGTH, "JWT name claim contains invalid characters or is too long"),
  role: v.picklist(WHITEBOARD_ROLES, "Invalid JWT role"),
  capabilities: v.object(
    {
      canEditWhiteboard: v.boolean(),
      canControlSurface: v.boolean(),
      canManageWhiteboard: v.boolean(),
    },
    "JWT missing required capabilities",
  ),
  // Every caller uses `sid` as a room identity, and some reach storage paths
  // with it, so only a well-formed room id is accepted.
  sid: v.custom<WhiteboardRoomId>(
    (value) => typeof value === "string" && isWhiteboardRoomId(value),
    "Invalid JWT whiteboard room id",
  ),
  connectionId: text(1, 256, IDENTITY_MESSAGE),
  grantPrincipal: v.pipe(
    v.custom<WhiteboardGrantPrincipal>(isWhiteboardGrantPrincipal, "Invalid JWT grant principal"),
    v.transform(({ type, id }): WhiteboardGrantPrincipal => ({ type, id })),
  ),
  /** Durable document identity used to bind storage-backed asset writes and WS sessions. */
  documentId: text(1, 128, "Invalid JWT document id"),
  exp: v.pipe(v.number(), v.safeInteger("JWT timestamps must be safe integers")),
  iat: v.pipe(v.number(), v.safeInteger("JWT timestamps must be safe integers")),
  iss: v.string(),
  aud: v.union([
    v.string(),
    v.pipe(v.array(v.pipe(v.string(), v.maxLength(128))), v.maxLength(16)),
  ], "Invalid JWT audience"),
};

const claimsSchema = v.variant(
  "service",
  [
    v.object({
      ...baseClaimEntries,
      service: v.literal("meeting"),
      meetingId: text(1, 128, "Invalid JWT meeting id"),
    }),
    v.object({
      ...baseClaimEntries,
      service: v.literal("recorder"),
      meetingId: text(1, 128, "Invalid JWT meeting id"),
    }),
    v.object({
      ...baseClaimEntries,
      service: v.literal("solo"),
      connectionId: v.pipe(
        text(1, 256, IDENTITY_MESSAGE),
        v.check(isStandaloneWhiteboardConnectionId, "Invalid standalone connection id"),
      ),
    }),
  ],
  "Invalid JWT service claim",
);

export type WhiteboardJWTClaims = v.InferOutput<typeof claimsSchema>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type WhiteboardJWTPayload = DistributiveOmit<WhiteboardJWTClaims, "exp" | "iat" | "iss" | "aud">;

/**
 * Create a signed JWT for whiteboard server authentication, with the
 * keyring's first key. Each node has its own keyring, so the header's `kid`
 * names the key and through it the node the token was minted for.
 */
export async function createWhiteboardJWT(
  keyring: Keyring,
  payload: WhiteboardJWTPayload,
  expiresInSeconds = 3600,
): Promise<string> {
  const { keyId, secret } = signingKey(keyring);
  const now = Math.floor(Date.now() / 1000);
  // `name` is only shown, and issuers pass stored names straight through:
  // fit it to what the verifier accepts rather than mint a token every
  // node refuses.
  const name = truncateCodeUnits(payload.name.replace(CONTROL_CHARACTER_RUNS, ""), MAX_NAME_LENGTH);
  return new SignJWT({ ...payload, name })
    .setProtectedHeader({ alg: "HS256", typ: "JWT", kid: keyId })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(now + expiresInSeconds)
    .sign(new TextEncoder().encode(secret));
}

class UnknownKeyError extends Error {}

/** Verify a token against whichever key of `keyring` its `kid` names; a token naming no key there is refused. */
export async function verifyWhiteboardJWT(
  token: string,
  keyring: Keyring,
): Promise<WhiteboardJWTClaims> {
  let payload: unknown;
  try {
    ({ payload } = await jwtVerify(token, ({ kid }) => {
      const secret = kid === undefined ? undefined : keyring.get(kid);
      if (!secret) throw new UnknownKeyError();
      return new TextEncoder().encode(secret);
    }, {
      algorithms: ["HS256"],
      issuer: ISSUER,
      audience: AUDIENCE,
      requiredClaims: ["exp", "iat"],
    }));
  } catch (error) {
    throw new Error(verificationFailure(error), { cause: error });
  }

  const claims = v.parse(claimsSchema, payload);
  const now = Math.floor(Date.now() / 1000);
  if (claims.iat > now + MAX_WHITEBOARD_JWT_CLOCK_SKEW_SECONDS) {
    throw new Error("JWT issued-at is in the future");
  }
  if (claims.exp < claims.iat) throw new Error("JWT expires before it was issued");
  if (claims.exp - claims.iat > MAX_WHITEBOARD_JWT_TTL_SECONDS) {
    throw new Error("JWT lifetime is too long");
  }
  return claims;
}

function verificationFailure(error: unknown): string {
  if (error instanceof UnknownKeyError) return "Unknown JWT key";
  if (error instanceof errors.JWTExpired) return "JWT expired";
  if (error instanceof errors.JWSSignatureVerificationFailed) return "Invalid JWT signature";
  if (error instanceof errors.JOSEAlgNotAllowed) return "Invalid JWT algorithm";
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.claim === "iss") return "Invalid JWT issuer";
    if (error.claim === "aud") return "Invalid JWT audience";
    return `Invalid JWT ${error.claim} claim`;
  }
  return "Invalid JWT format";
}

/**
 * Decode a JWT's JSON payload without verifying its signature.
 *
 * For client-side display and refresh scheduling only — never use the returned
 * claims for authorization. Returns `null` for malformed tokens or non-object
 * payloads.
 */
export function decodeUnverifiedWhiteboardJwtPayload(token: string): Record<string, unknown> | null {
  try {
    return decodeJwt(token);
  } catch {
    return null;
  }
}

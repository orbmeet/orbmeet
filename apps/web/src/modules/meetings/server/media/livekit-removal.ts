import type { ParticipantInfo } from "livekit-server-sdk";
import { participantRemovalOptions } from "@/modules/meetings/contract/livekit-helpers";
import { logError } from "@/lib/logger";


type ParticipantRemovalRoomService = {
  updateParticipant(
    room: string,
    identity: string,
    options: {
      permission: {
        canPublish: boolean;
        canSubscribe: boolean;
        canPublishData: boolean;
        canUpdateMetadata: boolean;
      };
    },
  ): Promise<ParticipantInfo>;
  removeParticipant(
    room: string,
    identity: string,
    options?: ReturnType<typeof participantRemovalOptions>,
  ): Promise<void>;
};

export function isLiveKitMissingError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    const message = String(err).toLowerCase();
    return message.includes("not found") || message.includes("does not exist");
  }
  const errorLike = err as { status?: unknown; code?: unknown; message?: unknown };
  if (errorLike.status === 404) return true;
  if (typeof errorLike.code === "string" && errorLike.code.toLowerCase() === "not_found") return true;
  const message = typeof errorLike.message === "string" ? errorLike.message.toLowerCase() : "";
  return message.includes("not found") || message.includes("does not exist");
}

const TERMINAL_EGRESS_STATUS_RE = /\bEGRESS_(?:COMPLETE|FAILED|ABORTED|LIMIT_REACHED)\b/i;

/**
 * Whether LiveKit answered a request with FailedPrecondition (HTTP 412).
 * For `StopEgress`, this covers both terminal states (`EGRESS_COMPLETE`, etc.)
 * and `EGRESS_ENDING` (still finalizing/uploading).
 */
export function isLiveKitFailedPreconditionError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && code.toLowerCase() === "failed_precondition";
}

/**
 * Whether LiveKit refused to stop an egress because it already reached a
 * terminal state: completed, failed, aborted, or limit reached. A
 * FailedPrecondition for `EGRESS_ENDING` (still finalizing/uploading) is NOT
 * terminal and returns false so callers wait for `listEgress` to confirm completion.
 */
export function isLiveKitEgressOverError(err: unknown): boolean {
  if (!isLiveKitFailedPreconditionError(err)) return false;
  const message = (err as { message?: unknown }).message;
  return typeof message === "string" && TERMINAL_EGRESS_STATUS_RE.test(message);
}

/**
 * Self-hosted LiveKit cannot revoke already-issued reconnect tokens immediately.
 * Zero permissions before kicking so a participant who reconnects on a cached
 * LiveKit refresh token cannot publish, subscribe, or send data while the app's
 * durable D1/webhook backstops remove them again.
 */
export async function zeroPermissionsAndRemoveParticipant(
  roomService: ParticipantRemovalRoomService,
  roomName: string,
  identity: string,
  logPrefix: string,
): Promise<void> {
  let permissionError: unknown = null;
  try {
    await roomService.updateParticipant(roomName, identity, {
        permission: {
          canPublish: false,
          canSubscribe: false,
          canPublishData: false,
          canUpdateMetadata: false,
        },
      });
  } catch (err) {
    if (isLiveKitMissingError(err)) return;
    logError(`${logPrefix} Failed to zero LiveKit permissions before removal:`, err);
    permissionError = err;
  }

  try {
    await roomService.removeParticipant(roomName, identity, participantRemovalOptions());
  } catch (err) {
    if (isLiveKitMissingError(err)) return;
    throw err;
  }

  // Removal can succeed while permission revocation transiently fails. Report
  // that partial result so webhook/durable callers retry the revocation if the
  // participant reconnects with a still-valid LiveKit token.
  if (permissionError) throw permissionError;
}

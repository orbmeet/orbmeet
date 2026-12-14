import type { Database } from "@orbmeet/db";
import type { AuthorityClaim, AuthorityVerdict } from "@orbmeet/whiteboard-core/sync-commands";
import { isStandaloneWhiteboardConnectionId } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import {
  parseWhiteboardGrantPrincipalKey,
  whiteboardGrantPrincipalKey,
} from "@orbmeet/whiteboard-core/whiteboard-grant-principal";
import {
  areWhiteboardCapabilitiesStillAllowed,
  canAccessWhiteboardRoomAsRecorder,
  lookupWhiteboardSocketAccesses,
  resolveSoloWhiteboardEditor,
  type WhiteboardSocketAccessLookup,
} from "@/modules/whiteboards/server/meeting/access";
import { findWhiteboardIdForSyncRoom } from "@/modules/whiteboards/server/documents";

/**
 * In-process D1 authority evaluation for `WhiteboardRoom` connections.
 *
 * - `active`  — the claim still matches current D1 authority.
 * - `refresh` — the holder is still entitled to the room, but the claim is
 *   stale (document switched, role/capability changed, or lease superseded).
 *   The socket closes as transient and the client re-mints its token.
 * - `denied`  — terminal revocation; no open Meeting or Space access stands
 *   behind the claim.
 */

export type WhiteboardAccessValidation =
  | { lookup: "unauthorized" }
  | { lookup: "retired" }
  | {
      lookup: "seated";
      identityStillAllowed: boolean;
      documentChanged: boolean;
      roleStillAllowed: boolean;
      capabilitiesStillAllowed: boolean;
    };

export function classifyWhiteboardAccessValidation(
  input: WhiteboardAccessValidation,
): AuthorityVerdict {
  if (input.lookup === "unauthorized") return "denied";
  if (input.lookup === "retired") return "refresh";
  if (!input.identityStillAllowed) return "denied";
  if (input.documentChanged || !input.roleStillAllowed || !input.capabilitiesStillAllowed) {
    return "refresh";
  }
  return "active";
}

interface RecorderContext {
  allowed: boolean;
  currentDocumentId: string | null;
}

async function loadRecorderContext(
  db: Database,
  syncRoomId: string,
  needsDocumentId: boolean,
): Promise<RecorderContext> {
  const [allowed, currentDocumentId] = await Promise.all([
    canAccessWhiteboardRoomAsRecorder(db, syncRoomId),
    needsDocumentId ? findWhiteboardIdForSyncRoom(db, syncRoomId) : Promise.resolve(null),
  ]);
  return { allowed, currentDocumentId };
}

function evaluateRecorderClaim(claim: AuthorityClaim, ctx: RecorderContext): AuthorityVerdict {
  const principal = parseWhiteboardGrantPrincipalKey(claim.grantPrincipalKey);
  if (!principal) return "denied";
  const { capabilities } = claim;
  const documentId = claim.documentId?.trim() || undefined;
  const active = claim.sub === "recorder"
    && claim.role === "guest"
    && !capabilities.canEditWhiteboard
    && !capabilities.canControlSurface
    && !capabilities.canManageWhiteboard
    && claim.connectionId === "recorder"
    && (!documentId || ctx.currentDocumentId === documentId)
    && ctx.allowed;
  return active ? "active" : "denied";
}

async function evaluateSoloClaim(
  db: Database,
  syncRoomId: string,
  claim: AuthorityClaim,
): Promise<AuthorityVerdict> {
  const principal = parseWhiteboardGrantPrincipalKey(claim.grantPrincipalKey);
  if (!principal) return "denied";
  const { capabilities } = claim;
  const documentId = claim.documentId?.trim() || undefined;
  if (
    capabilities.canControlSurface !== false
    || capabilities.canManageWhiteboard !== false
    || capabilities.canEditWhiteboard !== true
    || claim.role !== "participant"
    || !isStandaloneWhiteboardConnectionId(claim.connectionId)
    || principal.type !== "user"
    || principal.id !== claim.sub
  ) {
    return "denied";
  }
  const board = await resolveSoloWhiteboardEditor(db, syncRoomId, claim.sub);
  const active = Boolean(board) && (!documentId || board?.whiteboardId === documentId);
  return active ? "active" : "denied";
}

function participantVerdict(claim: AuthorityClaim, lookup: WhiteboardSocketAccessLookup): AuthorityVerdict {
  return classifyWhiteboardAccessValidation(
    lookup.status === "seated"
      ? {
          lookup: "seated",
          identityStillAllowed:
            lookup.access.participantIdentity === claim.sub
            && whiteboardGrantPrincipalKey(lookup.access.grantPrincipal) === claim.grantPrincipalKey,
          documentChanged: lookup.documentChanged,
          roleStillAllowed: claim.role === lookup.access.role,
          capabilitiesStillAllowed: areWhiteboardCapabilitiesStillAllowed(
            claim.capabilities,
            lookup.access.capabilities,
          ),
        }
      : { lookup: lookup.status },
  );
}

/** Evaluate every authority claim held by a room directly against D1 in parallel. */
export async function validateRoomAuthorityClaims(
  db: Database,
  syncRoomId: string,
  claims: readonly AuthorityClaim[],
): Promise<AuthorityVerdict[]> {
  if (claims.length === 0) return [];
  const verdicts = Array.from<AuthorityVerdict>({ length: claims.length });
  const soloClaims: Array<{ claim: AuthorityClaim; index: number }> = [];
  const recorderClaims: Array<{ claim: AuthorityClaim; index: number }> = [];
  const participantClaims: Array<{ claim: AuthorityClaim; index: number }> = [];

  for (let index = 0; index < claims.length; index += 1) {
    const claim = claims[index];
    if (!parseWhiteboardGrantPrincipalKey(claim.grantPrincipalKey)) {
      verdicts[index] = "denied";
    } else if (claim.service === "solo") {
      soloClaims.push({ claim, index });
    } else if (claim.service === "recorder") {
      recorderClaims.push({ claim, index });
    } else if (claim.service === undefined || claim.service === "meeting") {
      participantClaims.push({ claim, index });
    } else {
      verdicts[index] = "denied";
    }
  }

  await Promise.all([
    Promise.all(
      soloClaims.map(async ({ claim, index }) => {
        verdicts[index] = await evaluateSoloClaim(db, syncRoomId, claim);
      }),
    ),
    recorderClaims.length > 0
      ? loadRecorderContext(
          db,
          syncRoomId,
          recorderClaims.some(({ claim }) => Boolean(claim.documentId?.trim())),
        ).then((ctx) => {
          for (const { claim, index } of recorderClaims) {
            verdicts[index] = evaluateRecorderClaim(claim, ctx);
          }
        })
      : Promise.resolve(),
    participantClaims.length > 0
      ? lookupWhiteboardSocketAccesses(
          db,
          syncRoomId,
          participantClaims.map(({ claim }) => ({
            connectionId: claim.connectionId,
            documentId: claim.documentId?.trim() || undefined,
          })),
        ).then((lookups) => {
          participantClaims.forEach(({ claim, index }, position) => {
            verdicts[index] = participantVerdict(claim, lookups[position]);
          });
        })
      : Promise.resolve(),
  ]);

  return verdicts;
}

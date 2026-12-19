import { Errors } from "@/lib/app-errors";
import {
  WHITEBOARD_PIN_GIVE_UP_MS,
  isOpen,
  whiteboardAuthorityHash,
  whiteboardAuthorityLevel,
  type MeetingState,
  type SurfaceFocus,
} from "../model";
import { bumpRoom, touch } from "./access";

export function setSurface(state: MeetingState, open: boolean, fallback: SurfaceFocus | null, now: number): void {
  if (!isOpen(state)) throw Errors.MEETING_ENDED();
  const { surface } = state;
  if (!open) {
    if (surface.open) closeSurface(state, now);
    return;
  }
  if (surface.open) return;
  const focus = surface.focus ?? fallback;
  if (!focus) throw Errors.VALIDATION("There is no whiteboard to show yet.");
  const previousFocus = surface.focus;
  surface.focus = focus;
  surface.open = true;
  surface.revision += 1;
  surface.openRevision = surface.revision;
  // First time presenting this board: anyone connecting reads fresh authority
  // from D1. Returning to a previously presented board must push any
  // permission changes that occurred while another board was shown.
  if (previousFocus?.syncRoomId !== focus.syncRoomId) {
    if (previousFocus) {
      surface.pendingRevocations[previousFocus.syncRoomId] = surface.revision;
    }
    syncWhiteboardAuthorityForBoard(state, focus.syncRoomId);
  }
  answerAsks(state, "boardRequested", now);
  bumpRoom(state);
}

export function present(state: MeetingState, focus: SurfaceFocus, now: number): void {
  if (!isOpen(state)) throw Errors.MEETING_ENDED();
  const { surface } = state;
  if (surface.open && surface.focus?.usageId === focus.usageId) return;
  const previousFocus = surface.focus;
  // Leaving a shared board is its boundary. A closed one was pinned when it closed.
  if (surface.open && previousFocus) owePin(state, previousFocus, now);
  const wasOpen = surface.open;
  surface.focus = focus;
  surface.open = true;
  surface.revision += 1;
  if (previousFocus?.syncRoomId !== focus.syncRoomId) {
    if (previousFocus) {
      surface.pendingRevocations[previousFocus.syncRoomId] = surface.revision;
    }
    syncWhiteboardAuthorityForBoard(state, focus.syncRoomId);
  }
  // Switching boards while open is not a new opening: whoever hid the surface
  // for themselves stays hidden.
  if (!wasOpen) surface.openRevision = surface.revision;
  answerAsks(state, "boardRequested", now);
  bumpRoom(state);
}

function syncWhiteboardAuthorityForBoard(state: MeetingState, syncRoomId: string): void {
  const { surface } = state;
  const hadPendingRevocation = surface.pendingRevocations[syncRoomId] !== undefined;
  if (hadPendingRevocation) {
    delete surface.pendingRevocations[syncRoomId];
    surface.authoritySuspendSyncRoomId = syncRoomId;
  } else if (surface.authoritySuspendSyncRoomId !== syncRoomId) {
    surface.authoritySuspendSyncRoomId = null;
  }
  const seen = surface.presentedSyncRoomIds;
  if (!seen.includes(syncRoomId)) {
    seen.push(syncRoomId);
    for (const admission of Object.values(state.admissions)) {
      if (whiteboardAuthorityLevel(state, admission) === 0) continue;
      admission.whiteboardAuthority = whiteboardAuthorityHash(state, admission, syncRoomId);
    }
  }
  // Returning to an earlier board leaves each live admission's previous room's
  // `whiteboardAuthority` untouched; `plan()` coalesces all live admissions
  // whose hash does not match `syncRoomId` into one room-level refresh while
  // skipping dead admissions.
}

/**
 * What an ask wanted happened — the board opened, transcription turned off —
 * so every ask for it has its answer.
 */
export function answerAsks(
  state: MeetingState,
  ask: "boardRequested" | "transcriptionStopRequested",
  now: number,
): void {
  for (const admission of Object.values(state.admissions)) {
    if (!admission[ask]) continue;
    admission[ask] = false;
    touch(admission, now);
  }
}

export function closeSurface(state: MeetingState, now: number): void {
  const { surface } = state;
  if (surface.focus) owePin(state, surface.focus, now);
  surface.open = false;
  surface.revision += 1;
  bumpRoom(state);
}

const WHITEBOARD_REVOCATION_GIVE_UP_MS = 5 * 60_000;

/**
 * Give up on an ended meeting's whiteboard revocation push once the whiteboard
 * room's own periodic authority sweep has had multiple chances to evict any
 * remaining sockets, so an unreachable room cannot block drainage forever.
 */
export function giveUpStaleRevocations(state: MeetingState, now: number): void {
  const endedAt = state.meta.endedAt;
  if (endedAt === null || now - endedAt < WHITEBOARD_REVOCATION_GIVE_UP_MS) return;
  for (const syncRoomId of Object.keys(state.surface.pendingRevocations)) {
    delete state.surface.pendingRevocations[syncRoomId];
  }
}

function owePin(state: MeetingState, focus: SurfaceFocus, now: number): void {
  const { surface } = state;
  surface.pins[focus.usageId] = {
    ...focus,
    // Unique per boundary; the sync server and the capture key both accept it.
    commandId: `wbpin-${surface.revision + 1}-${focus.usageId}`,
    owedAt: now,
  };
}

/**
 * A pin the sync server could not take for a day is given up: the capture
 * then keeps the board's previous pin, or records that nothing was shared.
 */
export function giveUpStalePins(state: MeetingState, now: number): void {
  for (const [usageId, pin] of Object.entries(state.surface.pins)) {
    if (now - pin.owedAt >= WHITEBOARD_PIN_GIVE_UP_MS) delete state.surface.pins[usageId];
  }
}

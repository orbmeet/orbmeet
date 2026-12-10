/**
 * Canonical R2 keys for whiteboard snapshots, room checkpoints, and incremental
 * op-log segments. Shared by the app Worker, sync server, and PDF worker.
 */

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

function segment(value: string, label: string): string {
  if (value === "." || value === ".." || !SAFE_SEGMENT.test(value)) {
    throw new Error(`invalid R2 key segment for ${label}: ${JSON.stringify(value)}`);
  }
  return value;
}

export function isSafeKeySegment(value: string): boolean {
  return value !== "." && value !== ".." && SAFE_SEGMENT.test(value);
}

/** Every object a whiteboard owns: assets and immutable revisions. */
export function whiteboardPrefix(whiteboardId: string): string {
  return `whiteboards/${segment(whiteboardId, "whiteboardId")}/`;
}

export function whiteboardRevisionsPrefix(whiteboardId: string): string {
  return `${whiteboardPrefix(whiteboardId)}revisions/`;
}

export function whiteboardRevisionKey(whiteboardId: string, revisionId: string): string {
  return `${whiteboardRevisionsPrefix(whiteboardId)}${segment(revisionId, "revisionId")}.json`;
}

/** All persisted sync state (checkpoints + op segments) for one room. */
export function whiteboardRoomCopiesPrefix(whiteboardRoomId: string): string {
  return `internal/whiteboard-rooms/${segment(whiteboardRoomId, "whiteboardRoomId")}/`;
}

/** Prefix for one generation's checkpoint & op-log segments. */
export function whiteboardRoomGenerationPrefix(whiteboardRoomId: string, generation: number): string {
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new Error(`invalid room generation: ${generation}`);
  }
  return `${whiteboardRoomCopiesPrefix(whiteboardRoomId)}g${generation}/`;
}

/** Compacted gzipped JSON checkpoint (`{ seq, document }`) for `generation`. */
export function whiteboardRoomCheckpointKey(whiteboardRoomId: string, generation: number): string {
  return `${whiteboardRoomGenerationPrefix(whiteboardRoomId, generation)}checkpoint.json.gz`;
}

/** Incremental gzipped NDJSON op-log segment covering `[fromSeq, toSeq]` inclusive. */
export function whiteboardRoomOpSegmentKey(
  whiteboardRoomId: string,
  generation: number,
  fromSeq: number,
  toSeq: number,
): string {
  if (!Number.isSafeInteger(fromSeq) || fromSeq < 1 || !Number.isSafeInteger(toSeq) || toSeq < fromSeq) {
    throw new Error(`invalid op segment range: ${fromSeq}-${toSeq}`);
  }
  const fromPad = String(fromSeq).padStart(12, "0");
  const toPad = String(toSeq).padStart(12, "0");
  return `${whiteboardRoomGenerationPrefix(whiteboardRoomId, generation)}ops/${fromPad}-${toPad}.ndjson.gz`;
}

export interface ParsedRoomStorageKey {
  generation: number;
  kind: "checkpoint" | "op_segment";
  fromSeq?: number;
  toSeq?: number;
}

/** Parse a room storage key under `whiteboardRoomCopiesPrefix(whiteboardRoomId)`. */
export function parseWhiteboardRoomStorageKey(
  whiteboardRoomId: string,
  key: string,
): ParsedRoomStorageKey | null {
  const prefix = whiteboardRoomCopiesPrefix(whiteboardRoomId);
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);

  const checkpointMatch = /^g(0|[1-9][0-9]{0,15})\/checkpoint\.json\.gz$/.exec(rest);
  if (checkpointMatch) {
    const generation = Number(checkpointMatch[1]);
    return Number.isSafeInteger(generation) ? { generation, kind: "checkpoint" } : null;
  }

  const segmentMatch = /^g(0|[1-9][0-9]{0,15})\/ops\/([0-9]{12})-([0-9]{12})\.ndjson\.gz$/.exec(rest);
  if (segmentMatch) {
    const generation = Number(segmentMatch[1]);
    const fromSeq = Number(segmentMatch[2]);
    const toSeq = Number(segmentMatch[3]);
    if (
      Number.isSafeInteger(generation)
      && Number.isSafeInteger(fromSeq) && fromSeq >= 1
      && Number.isSafeInteger(toSeq) && toSeq >= fromSeq
    ) {
      return { generation, kind: "op_segment", fromSeq, toSeq };
    }
  }
  return null;
}

/** A Whiteboard's last shared state, pinned while a Meeting shows it. */
export function internalMeetingWhiteboardCaptureKey(
  meetingId: string,
  whiteboardId: string,
  captureId: string,
): string {
  return `internal/meetings/${segment(meetingId, "meetingId")}/canvases/${segment(whiteboardId, "whiteboardId")}/${segment(captureId, "captureId")}.json`;
}

/** Whether `key` names one revision object of `whiteboardId`. */
export function isWhiteboardRevisionKey(whiteboardId: string, key: string): boolean {
  if (!isSafeKeySegment(whiteboardId)) return false;
  const prefix = whiteboardRevisionsPrefix(whiteboardId);
  if (!key.startsWith(prefix) || !key.endsWith(".json")) return false;
  return isSafeKeySegment(key.slice(prefix.length, -".json".length));
}

/** The whiteboard a stored snapshot key belongs to: a revision, or a Meeting's pinned capture. */
export function whiteboardIdOfDocumentKey(key: string): string | null {
  const revision = /^whiteboards\/([A-Za-z0-9._-]+)\/revisions\/([A-Za-z0-9._-]+)\.json$/.exec(key);
  if (revision && isSafeKeySegment(revision[1]) && isSafeKeySegment(revision[2])) return revision[1];
  const capture = /^internal\/meetings\/([A-Za-z0-9._-]+)\/canvases\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\.json$/.exec(key);
  if (capture && capture.slice(1).every(isSafeKeySegment)) return capture[2];
  return null;
}

export const SNAPSHOT_METADATA = {
  hash: "snapshot-hash",
  documentClock: "document-clock",
} as const;

export function readSnapshotMetadata(
  metadata: Record<string, string> | undefined,
): { hash: string | null; documentClock: number | null } {
  if (!metadata) return { hash: null, documentClock: null };
  const folded = new Map(Object.entries(metadata).map(([key, value]) => [key.toLowerCase(), value]));
  const hash = folded.get(SNAPSHOT_METADATA.hash) ?? null;
  const clockText = folded.get(SNAPSHOT_METADATA.documentClock);
  const clock = clockText ? Number(clockText) : Number.NaN;
  return {
    hash: hash && /^[a-f0-9]{32}$/.test(hash) ? hash : null,
    documentClock: Number.isSafeInteger(clock) && clock >= 0 ? clock : null,
  };
}

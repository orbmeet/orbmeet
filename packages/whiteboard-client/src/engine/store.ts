import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import {
  createEmptyBoardDocument,
  type BoardDocument,
  type ElementId,
  type PageId,
} from "@orbmeet/whiteboard-core/document";
import {
  applyBoardOp,
  estimateJsonBytes,
  invertBoardOpFull,
  resolveCollaborativeUndoOp,
  splitBoardOpForWire,
  type AtomicBoardOp,
  type BoardOp,
  type OpActor,
  type OpRejectReason,
} from "@orbmeet/whiteboard-core/ops";
import type { SequencedOp } from "@orbmeet/whiteboard-core/wire";

import {
  applyHistoryChange,
  BoardHistory,
  createHistoryEntry,
  type HistoryChange,
  type HistoryEntry,
  type HistoryStacks,
  type PendingHistoryLink,
} from "./history.ts";

export type { PendingHistoryLink };

/**
 * Convert blanket `page.clear` ops into explicit `element.delete` ops targeting
 * only the elements present in `before`, so clearing or redoing a clear never
 * wipes elements a collaborator drew concurrently before the op reached the server.
 */
function expandPageClearOp(before: BoardDocument, op: BoardOp): BoardOp | null {
  const expandClear = (clearOp: Extract<AtomicBoardOp, { op: "page.clear" }>): AtomicBoardOp | null => {
    const keepBackground = clearOp.keepBackground ?? true;
    const elementIds: string[] = [];
    for (const [id, el] of Object.entries(before.elements)) {
      const dropped = el.pageId === clearOp.pageId && !(keepBackground && el.type === "image" && el.isPageBackground);
      if (dropped) elementIds.push(id);
    }
    return elementIds.length > 0 ? { op: "element.delete", elementIds } : null;
  };

  if (op.op === "page.clear") {
    return expandClear(op);
  }
  if (op.op === "batch" && op.ops.some((sub) => sub.op === "page.clear")) {
    const mapped = op.ops.flatMap((sub) => {
      if (sub.op !== "page.clear") return [sub];
      const expanded = expandClear(sub);
      return expanded ? [expanded] : [];
    });
    if (mapped.length === 0) return null;
    return mapped.length === 1 ? mapped[0] : { op: "batch", ops: mapped };
  }
  return op;
}

const OP_WIRE_ENVELOPE_OVERHEAD_BYTES = 192;
const GUARD_FIELD_OVERHEAD_BYTES = 48;
const BATCH_WRAPPER_OVERHEAD_BYTES = 32;

function combineChunkInverses(chunkInverses: readonly AtomicBoardOp[][]): BoardOp | null {
  const combined: AtomicBoardOp[] = [];
  for (let i = chunkInverses.length - 1; i >= 0; i -= 1) {
    combined.push(...chunkInverses[i]);
  }
  if (combined.length === 0) return null;
  return combined.length === 1 ? combined[0] : { op: "batch", ops: combined };
}

function opContainsUpsert(op: BoardOp): boolean {
  if (op.op === "element.upsert") return true;
  if (op.op === "batch") return op.ops.some((sub) => sub.op === "element.upsert");
  return false;
}

function serverUpsertAuthorshipMatchesEffective(
  serverOp: BoardOp,
  effectiveDoc: BoardDocument,
): boolean {
  const subs: readonly AtomicBoardOp[] = serverOp.op === "batch" ? serverOp.ops : [serverOp];
  for (const sub of subs) {
    if (sub.op !== "element.upsert") continue;
    const effectiveEl = Object.hasOwn(effectiveDoc.elements, sub.element.id)
      ? effectiveDoc.elements[sub.element.id]
      : undefined;
    if (!effectiveEl) continue;
    if (
      effectiveEl.createdBy?.id !== sub.element.createdBy?.id
      || effectiveEl.createdBy?.name !== sub.element.createdBy?.name
    ) {
      return false;
    }
  }
  return true;
}

function historyDirectionOps(
  kind: "undo" | "redo",
  entry: HistoryEntry,
): { expectedOp: BoardOp; targetOp: BoardOp } {
  return kind === "undo"
    ? { expectedOp: entry.forward, targetOp: entry.inverse }
    : { expectedOp: entry.inverse, targetOp: entry.forward };
}

/**
 * Attach exact pre-clamp `extentDelta` onto `table.resize` sub-ops in
 * `expectedOp` so server-side collaborative undo resolution applies collaborator
 * resize compensation once (never doubly after client optimistic adjustment).
 */
function annotateTableResizeDeltas(expectedOp: BoardOp, targetOp: BoardOp): BoardOp {
  const expSubs: readonly AtomicBoardOp[] = expectedOp.op === "batch" ? expectedOp.ops : [expectedOp];
  if (!expSubs.some((sub) => sub.op === "table.resize")) return expectedOp;
  const tgtSubs: readonly AtomicBoardOp[] = targetOp.op === "batch" ? targetOp.ops : [targetOp];
  const targetByKey = new Map<string, Extract<AtomicBoardOp, { op: "table.resize" }>>();
  for (const sub of tgtSubs) {
    if (sub.op === "table.resize") {
      targetByKey.set(`${sub.elementId}\0${sub.axis}`, sub);
    }
  }
  const mapped: AtomicBoardOp[] = expSubs.map((sub) => {
    if (sub.op !== "table.resize") return sub;
    const matched = targetByKey.get(`${sub.elementId}\0${sub.axis}`);
    if (!matched) return sub;
    return { ...sub, extentDelta: sub.extent - matched.extent };
  });
  return mapped.length === 1 ? mapped[0] : { op: "batch", ops: mapped };
}

interface PackedChunk {
  op: BoardOp;
  collaborativeGuard?: { expectedOp: BoardOp };
}

interface GuardedUnit {
  op: AtomicBoardOp;
  guardKey?: string;
  guard?: AtomicBoardOp;
}

function pickExpectedPatch(
  patch: Record<string, unknown>,
  expected: Record<string, unknown> | undefined,
): { relevant: Record<string, unknown>; keys: string[] } | null {
  if (!expected) return null;
  const relevant: Record<string, unknown> = {};
  for (const key of Object.keys(patch)) {
    if (Object.hasOwn(expected, key)) relevant[key] = expected[key];
  }
  const keys = Object.keys(relevant);
  return keys.length > 0 ? { relevant, keys } : null;
}

function buildPackedChunk(units: readonly GuardedUnit[]): PackedChunk {
  const coalescedOps: AtomicBoardOp[] = [];
  const guardOps: AtomicBoardOp[] = [];
  const seenGuards = new Set<string>();

  for (const unit of units) {
    const prev = coalescedOps[coalescedOps.length - 1];
    if (
      unit.op.op === "element.delete"
      && prev?.op === "element.delete"
      && prev.elementIds.length + unit.op.elementIds.length <= WHITEBOARD_CONFIG.MAX_BATCH_OPS
    ) {
      coalescedOps[coalescedOps.length - 1] = {
        op: "element.delete",
        elementIds: [...prev.elementIds, ...unit.op.elementIds],
      };
    } else {
      coalescedOps.push(unit.op);
    }
    if (unit.guard && unit.guardKey && !seenGuards.has(unit.guardKey)) {
      seenGuards.add(unit.guardKey);
      guardOps.push(unit.guard);
    }
  }

  const op: BoardOp = coalescedOps.length === 1 ? coalescedOps[0] : { op: "batch", ops: coalescedOps };
  const collaborativeGuard = guardOps.length === 0
    ? undefined
    : { expectedOp: guardOps.length === 1 ? guardOps[0] : ({ op: "batch", ops: guardOps } as BoardOp) };
  return collaborativeGuard ? { op, collaborativeGuard } : { op };
}

function measurePackedChunkBytes(chunk: PackedChunk): number {
  const guardBytes = chunk.collaborativeGuard
    ? estimateJsonBytes(chunk.collaborativeGuard) + GUARD_FIELD_OVERHEAD_BYTES
    : 0;
  return estimateJsonBytes(chunk.op) + guardBytes + OP_WIRE_ENVELOPE_OVERHEAD_BYTES;
}

/**
 * Partition `op` and its collaborative undo/redo preconditions (`expectedOp`)
 * into wire-valid chunks where every chunk carries the exact guard sub-ops for
 * its target IDs and stays within `MAX_CLIENT_FRAME_BYTES`. Never drops guards.
 */
function packBoardOpWithGuard(
  op: BoardOp,
  expectedOp: BoardOp | undefined,
  enforceFrameLimit: boolean,
): { ok: true; chunks: PackedChunk[] } | { ok: false; reason: OpRejectReason; message: string } {
  const maxBatchOps = WHITEBOARD_CONFIG.MAX_BATCH_OPS;
  const maxFrameBytes = WHITEBOARD_CONFIG.MAX_CLIENT_FRAME_BYTES;
  const limitErr = { ok: false as const, reason: "limit_exceeded" as const, message: "Edit exceeds maximum frame size" };

  if (!expectedOp) {
    const chunks: PackedChunk[] = splitBoardOpForWire(op).map((chunk) => ({ op: chunk }));
    if (enforceFrameLimit && chunks.some((chunk) => measurePackedChunkBytes(chunk) > maxFrameBytes)) return limitErr;
    return { ok: true, chunks };
  }

  const expSubs: readonly AtomicBoardOp[] = expectedOp.op === "batch" ? expectedOp.ops : [expectedOp];
  const expectedCells = new Map<string, Extract<AtomicBoardOp, { op: "table.cell" }>>();
  const expectedTableResizes = new Map<string, Extract<AtomicBoardOp, { op: "table.resize" }>>();
  const expectedElementPatches = new Map<ElementId, Record<string, unknown>>();
  const expectedPagePatches = new Map<PageId, Record<string, unknown>>();
  const expectedUpserts = new Map<ElementId, Extract<AtomicBoardOp, { op: "element.upsert" }>>();
  let expectedPageReorder: Extract<AtomicBoardOp, { op: "page.reorder" }> | null = null;

  for (const sub of expSubs) {
    switch (sub.op) {
      case "table.cell": expectedCells.set(`${sub.elementId}\0${sub.row}\0${sub.column}`, sub); break;
      case "table.resize": expectedTableResizes.set(`${sub.elementId}\0${sub.axis}`, sub); break;
      case "element.patch": expectedElementPatches.set(sub.elementId, { ...expectedElementPatches.get(sub.elementId), ...sub.patch }); break;
      case "page.update": expectedPagePatches.set(sub.pageId, { ...expectedPagePatches.get(sub.pageId), ...sub.patch }); break;
      case "element.upsert": expectedUpserts.set(sub.element.id, sub); break;
      case "page.reorder": expectedPageReorder = sub; break;
    }
  }

  const units: GuardedUnit[] = [];
  for (const sub of op.op === "batch" ? op.ops : [op]) {
    if (sub.op === "element.delete" && (sub.elementIds.some((id) => expectedUpserts.has(id)) || sub.elementIds.length > maxBatchOps)) {
      for (const id of sub.elementIds) {
        const upsert = expectedUpserts.get(id);
        units.push({ op: { op: "element.delete", elementIds: [id] }, ...(upsert ? { guardKey: `upsert:${id}`, guard: upsert } : {}) });
      }
    } else if (sub.op === "table.cell") {
      const key = `${sub.elementId}\0${sub.row}\0${sub.column}`;
      const guard = expectedCells.get(key);
      units.push(guard ? { op: sub, guardKey: `cell:${key}`, guard } : { op: sub });
    } else if (sub.op === "table.resize") {
      const key = `${sub.elementId}\0${sub.axis}`;
      const guard = expectedTableResizes.get(key);
      units.push(guard ? { op: sub, guardKey: `tresize:${key}`, guard } : { op: sub });
    } else if (sub.op === "element.patch") {
      const picked = pickExpectedPatch(sub.patch, expectedElementPatches.get(sub.elementId));
      units.push(picked
        ? { op: sub, guardKey: `epatch:${sub.elementId}:${picked.keys.sort().join(",")}`, guard: { op: "element.patch", elementId: sub.elementId, patch: picked.relevant } }
        : { op: sub });
    } else if (sub.op === "page.update") {
      const picked = pickExpectedPatch(sub.patch, expectedPagePatches.get(sub.pageId));
      units.push(picked
        ? { op: sub, guardKey: `pupdate:${sub.pageId}:${picked.keys.sort().join(",")}`, guard: { op: "page.update", pageId: sub.pageId, patch: picked.relevant } }
        : { op: sub });
    } else if (sub.op === "page.reorder" && expectedPageReorder) {
      units.push({ op: sub, guardKey: "preorder", guard: expectedPageReorder });
    } else {
      units.push({ op: sub });
    }
  }

  const baseOverhead = OP_WIRE_ENVELOPE_OVERHEAD_BYTES + GUARD_FIELD_OVERHEAD_BYTES + BATCH_WRAPPER_OVERHEAD_BYTES * 2;
  const chunks: PackedChunk[] = [];
  let current: GuardedUnit[] = [];
  let currentOpCount = 0;
  let tailDeleteIds = 0;
  let currentGuardKeys = new Set<string>();
  let currentEstBytes = baseOverhead;

  const canCoalesceDelete = (u: GuardedUnit) =>
    u.op.op === "element.delete" && tailDeleteIds > 0 && tailDeleteIds + u.op.elementIds.length <= maxBatchOps;

  const flushCurrent = (): boolean => {
    if (current.length === 0) return true;
    const packed = buildPackedChunk(current);
    if (enforceFrameLimit && measurePackedChunkBytes(packed) > maxFrameBytes) {
      if (current.length === 1) return false;
      const mid = Math.floor(current.length / 2);
      const left = buildPackedChunk(current.slice(0, mid));
      const right = buildPackedChunk(current.slice(mid));
      if (measurePackedChunkBytes(left) > maxFrameBytes || measurePackedChunkBytes(right) > maxFrameBytes) return false;
      chunks.push(left, right);
    } else {
      chunks.push(packed);
    }
    current = [];
    currentOpCount = 0;
    tailDeleteIds = 0;
    currentGuardKeys = new Set<string>();
    currentEstBytes = baseOverhead;
    return true;
  };

  for (const unit of units) {
    if (enforceFrameLimit && measurePackedChunkBytes(buildPackedChunk([unit])) > maxFrameBytes) return limitErr;
    const opBytes = estimateJsonBytes(unit.op) + 2;
    const isNewGuard = Boolean(unit.guard && unit.guardKey && !currentGuardKeys.has(unit.guardKey));
    const guardBytes = isNewGuard && unit.guard ? estimateJsonBytes(unit.guard) + 2 : 0;
    const nextOpCount = canCoalesceDelete(unit) ? currentOpCount : currentOpCount + 1;
    const nextGuardCount = currentGuardKeys.size + (isNewGuard ? 1 : 0);

    if (
      current.length > 0
      && (nextOpCount > maxBatchOps || nextGuardCount > maxBatchOps || (enforceFrameLimit && currentEstBytes + opBytes + guardBytes > maxFrameBytes))
      && !flushCurrent()
    ) return limitErr;

    if (unit.op.op === "element.delete") {
      if (canCoalesceDelete(unit)) tailDeleteIds += unit.op.elementIds.length;
      else { currentOpCount += 1; tailDeleteIds = unit.op.elementIds.length; }
    } else {
      currentOpCount += 1;
      tailDeleteIds = 0;
    }
    if (unit.guard && unit.guardKey) currentGuardKeys.add(unit.guardKey);
    current.push(unit);
    currentEstBytes += opBytes + guardBytes;
  }

  return flushCurrent() ? { ok: true, chunks } : limitErr;
}

export interface PendingOp {
  clientOpId: string;
  op: BoardOp;
  collaborativeGuard?: { expectedOp: BoardOp };
  /** Client-local hint so undo/redo restore upserts keep original `createdBy` during local replay. */
  preserveAuthorship?: boolean;
}

type SubmitResult =
  | { ok: true }
  | { ok: false; reason: OpRejectReason; message: string };

export type DeferredAction =
  | { kind: "edit"; op: BoardOp; recordHistory: boolean; previewEntry: HistoryEntry | null }
  | { kind: "undo" | "redo"; entry: HistoryEntry; allowDetachedEntry?: boolean };

export interface OfflineQueueSnapshot {
  pending: PendingOp[];
  deferred: DeferredAction[];
  pendingHistoryLinks: PendingHistoryLink[];
}

export type StoreListener = (doc: BoardDocument, changedPageIds: readonly PageId[], isLocal: boolean) => void;

/**
 * Authoritative + optimistic local document store (single source of truth for
 * unacknowledged pending ops).
 *
 * Keeps `confirmedDoc` (latest server-committed state at `seq`), an ordered
 * queue of optimistic `pending` ops on the wire, and a FIFO `deferred` queue
 * for undo/redo actions invoked before their target entry has been acknowledged
 * by the server so inverses always rebase against server truth before going on
 * the wire.
 */
export class BoardStore {
  private confirmedDoc: BoardDocument;
  private confirmedSeq = 0;
  private _hydrated = false;
  private _queueRevision = 0;
  private effectiveDoc: BoardDocument;
  private pending: PendingOp[] = [];
  private deferred: DeferredAction[] = [];
  private history = new BoardHistory();
  private readonly listeners = new Set<StoreListener>();
  private onLocalOp?: (clientOpId: string, op: BoardOp, collaborativeGuard?: { expectedOp: BoardOp }) => void;
  private onHistoryFailure?: (message: string) => void;
  private onDispatchError?: (message: string, reason: OpRejectReason) => void;
  private actorProvider: () => OpActor | null;

  constructor(options: {
    initialDocument?: BoardDocument;
    onLocalOp?: (clientOpId: string, op: BoardOp, collaborativeGuard?: { expectedOp: BoardOp }) => void;
    onHistoryFailure?: (message: string) => void;
    onDispatchError?: (message: string, reason: OpRejectReason) => void;
    onHistoryTrimmed?: () => void;
    actorProvider?: () => OpActor | null;
  } = {}) {
    this.confirmedDoc = options.initialDocument ?? createEmptyBoardDocument();
    this.effectiveDoc = this.confirmedDoc;
    this.onLocalOp = options.onLocalOp;
    this.onHistoryFailure = options.onHistoryFailure;
    this.onDispatchError = options.onDispatchError;
    this.actorProvider = options.actorProvider ?? (() => null);
    if (options.onHistoryTrimmed) {
      this.history.setTrimmedHandler(options.onHistoryTrimmed);
    }
  }

  setLocalOpSink(sink?: (clientOpId: string, op: BoardOp, collaborativeGuard?: { expectedOp: BoardOp }) => void): void {
    this.onLocalOp = sink;
  }

  setHistoryFailureHandler(handler?: (message: string) => void): void {
    this.onHistoryFailure = handler;
  }

  setDispatchErrorHandler(handler?: (message: string, reason: OpRejectReason) => void): void {
    this.onDispatchError = handler;
  }

  setHistoryTrimmedHandler(handler?: () => void): void {
    this.history.setTrimmedHandler(handler);
  }

  setActorProvider(provider: () => OpActor | null): void {
    this.actorProvider = provider;
  }

  get document(): BoardDocument {
    return this.effectiveDoc;
  }

  get seq(): number {
    return this.confirmedSeq;
  }

  get hydrated(): boolean {
    return this._hydrated;
  }

  get canUndo(): boolean {
    return Boolean(this.virtualStacks().undo.at(-1));
  }

  get canRedo(): boolean {
    return Boolean(this.virtualStacks().redo.at(-1));
  }

  get pendingCount(): number {
    return this.pending.length + this.deferred.length;
  }

  get unsyncedCount(): number {
    return this.pending.length + this.deferred.length;
  }

  /** Monotonic revision incremented ONLY when local `pending` or `deferred` changes. */
  get queueRevision(): number {
    return this._queueRevision;
  }

  getPendingOps(): readonly PendingOp[] {
    return this.pending;
  }

  exportOfflineQueue(): OfflineQueueSnapshot {
    return {
      pending: structuredClone(this.pending),
      deferred: structuredClone(this.deferred),
      pendingHistoryLinks: this.history.exportPendingLinks(),
    };
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Discard an empty, never-populated element (e.g., an untouched text box
   * closed immediately on blur) without polluting undo/redo history.
   */
  discardUntouchedElement(id: ElementId): boolean {
    if (!Object.hasOwn(this.effectiveDoc.elements, id)) return false;
    const undoStack = this.history.snapshotVisible().undo;
    let creationEntry: HistoryEntry | undefined;
    for (let i = undoStack.length - 1; i >= 0; i -= 1) {
      const candidate = undoStack[i];
      if (candidate.forward.op === "element.upsert" && candidate.forward.element.id === id) {
        creationEntry = candidate;
        break;
      }
    }
    if (creationEntry) {
      this.history.record({ kind: "forget", entry: creationEntry }, []);
    }
    return this.dispatch({ op: "element.delete", elementIds: [id] }, { recordHistory: false });
  }

  private emit(changedPageIds: readonly PageId[], isLocal = false): void {
    for (const listener of this.listeners) {
      listener(this.effectiveDoc, changedPageIds, isLocal);
    }
  }

  private virtualStacks(): HistoryStacks {
    const stacks = this.history.snapshotVisible();
    for (const action of this.deferred) {
      if (action.kind === "edit") {
        if (action.previewEntry) applyHistoryChange(stacks, { kind: "edit", entry: action.previewEntry });
      } else {
        applyHistoryChange(stacks, { kind: action.kind, entry: action.entry });
      }
    }
    return stacks;
  }

  private recomputePendingDoc(): BoardDocument {
    let doc = this.confirmedDoc;
    const stillValid: PendingOp[] = [];
    const baseActor = this.actorProvider();
    for (const item of this.pending) {
      const actor = item.preserveAuthorship && baseActor
        ? { ...baseActor, preserveIncomingAuthorship: true }
        : baseActor;
      const res = applyBoardOp(doc, item.op, actor);
      if (res.ok) {
        doc = res.doc;
        stillValid.push(item);
      } else {
        this.history.settle(item.clientOpId, false);
      }
    }
    if (stillValid.length !== this.pending.length) {
      this._queueRevision += 1;
    }
    this.pending = stillValid;
    return doc;
  }

  private recomputeEffective(): void {
    let doc = this.recomputePendingDoc();
    const baseActor = this.actorProvider();
    for (const action of this.deferred) {
      let op: BoardOp | null = null;
      let preserveAuthorship = false;
      if (action.kind === "edit") {
        op = expandPageClearOp(doc, action.op);
      } else {
        preserveAuthorship = true;
        const { expectedOp, targetOp } = historyDirectionOps(action.kind, action.entry);
        const resolved = resolveCollaborativeUndoOp(doc, expectedOp, targetOp);
        op = resolved.kind === "apply" ? resolved.op : null;
      }
      if (!op) continue;
      const actor = preserveAuthorship && baseActor
        ? { ...baseActor, preserveIncomingAuthorship: true }
        : baseActor;
      const res = applyBoardOp(doc, op, actor);
      if (res.ok) doc = res.doc;
    }
    this.effectiveDoc = doc;
  }

  private resolveAndSubmitHistoryStep(
    kind: "undo" | "redo",
    entry: HistoryEntry,
    options: { collectChanged?: Set<PageId>; suppressSink?: boolean; retireOnConflict?: boolean } = {},
  ): "applied" | "obsolete" | "conflict" | "error" {
    const { expectedOp, targetOp } = historyDirectionOps(kind, entry);
    const resolved = resolveCollaborativeUndoOp(this.effectiveDoc, expectedOp, targetOp);
    if (resolved.kind === "obsolete") {
      if (this.deferred.length === 0 && !this.history.isEntryPending(entry)) {
        this.history.record({ kind: "forget", entry }, []);
      }
      return "obsolete";
    }
    if (resolved.kind === "conflict") {
      if (options.retireOnConflict && this.deferred.length === 0 && !this.history.isEntryPending(entry)) {
        this.history.record({ kind: "forget", entry }, []);
      }
      this.onHistoryFailure?.(resolved.message);
      return "conflict";
    }

    const guardExpectedOp = annotateTableResizeDeltas(expectedOp, targetOp);
    const res = this.submit(resolved.op, { kind, entry }, {
      collectChanged: options.collectChanged,
      suppressSink: options.suppressSink,
      collaborativeExpectedOp: guardExpectedOp,
    });
    if (res.ok) return "applied";
    if (res.reason === "not_found") {
      this.history.record({ kind: "forget", entry }, []);
      return "obsolete";
    }
    if (res.reason === "conflict" && options.retireOnConflict && this.deferred.length === 0 && !this.history.isEntryPending(entry)) {
      this.history.record({ kind: "forget", entry }, []);
    }
    this.onHistoryFailure?.(res.message);
    return res.reason === "conflict" ? "conflict" : "error";
  }

  private flushDeferred(options: { suppressSink?: boolean } = {}): PageId[] {
    const changed = new Set<PageId>();
    // Recompute confirmed + pending ONCE before draining deferred actions so
    // invalidated pending ops settle their history actions first. Each submitted
    // deferred action advances `this.effectiveDoc` incrementally.
    this.effectiveDoc = this.recomputePendingDoc();
    while (this.deferred.length > 0) {
      const head = this.deferred[0];
      if ((head.kind === "undo" || head.kind === "redo") && this.history.isEntryPending(head.entry)) {
        break;
      }
      this.deferred.shift();
      this._queueRevision += 1;

      if (head.kind === "edit") {
        this.submit(
          head.op,
          head.recordHistory ? { kind: "edit", entryId: head.previewEntry?.id } : null,
          { collectChanged: changed, suppressSink: options.suppressSink },
        );
        continue;
      }

      const liveEntry = this.history.findEntry(head.kind, head.entry.id)
        ?? (head.allowDetachedEntry ? head.entry : undefined);
      if (!liveEntry) continue;
      this.resolveAndSubmitHistoryStep(head.kind, liveEntry, {
        collectChanged: changed,
        suppressSink: options.suppressSink,
      });
    }
    if (this.deferred.length > 0) {
      this.recomputeEffective();
    }
    return [...changed];
  }

  /**
   * Replace confirmed state on full welcome hydration or restore.
   * When `preservePending` is true (normal reconnect), settles any pending ops
   * already acknowledged in `committedClientOpIds`, rebases remaining local ops
   * on top of the hydrated document without firing `onLocalOp` re-entrantly,
   * and returns the complete FIFO list for resend.
   */
  hydrate(
    seq: number,
    doc: BoardDocument,
    options: { preservePending?: boolean; committedClientOpIds?: readonly string[] } = {},
  ): readonly PendingOp[] {
    this._hydrated = true;
    this.confirmedSeq = seq;
    this.confirmedDoc = doc;
    if (options.preservePending) {
      if (options.committedClientOpIds && options.committedClientOpIds.length > 0) {
        const committed = new Set(options.committedClientOpIds);
        for (const id of this.pending.map((item) => item.clientOpId)) {
          if (committed.has(id)) this.settle(id, true, { fromFullSnapshot: true });
        }
      }
      this.flushDeferred({ suppressSink: true });
    } else {
      if (this.pending.length > 0 || this.deferred.length > 0) {
        this._queueRevision += 1;
      }
      this.pending = [];
      this.deferred = [];
      this.history = new BoardHistory();
      this.effectiveDoc = doc;
    }
    this.emit(this.effectiveDoc.pages.map((p) => p.id), false);
    return this.pending;
  }

  /**
   * Restore persisted offline queue state (pending ops, deferred edits/undo/redo,
   * and pending history links), deduplicating against already-committed IDs and
   * rebasing cleanly onto `confirmedDoc`.
   */
  restoreOfflineQueue(
    snapshot: OfflineQueueSnapshot,
    committedClientOpIds?: readonly string[],
  ): readonly PendingOp[] {
    const skip = new Set<string>(committedClientOpIds ?? []);
    for (const item of this.pending) skip.add(item.clientOpId);
    const toAppendPending = snapshot.pending.filter((item) => !skip.has(item.clientOpId));
    const toAppendDeferred = snapshot.deferred;
    if (toAppendPending.length === 0 && toAppendDeferred.length === 0) {
      return this.pending;
    }

    if (toAppendPending.length > 0) {
      this.pending.push(...structuredClone(toAppendPending));
    }
    const activePendingIds = new Set(this.pending.map((item) => item.clientOpId));
    const waitingEntryIds = new Set<string>();
    for (const link of snapshot.pendingHistoryLinks ?? []) {
      const stillWaiting = link.waitingClientOpIds.filter((id) => activePendingIds.has(id));
      if (stillWaiting.length > 0) {
        this.history.record({ kind: link.kind, entry: structuredClone(link.entry) }, stillWaiting);
        waitingEntryIds.add(link.entry.id);
      }
    }
    for (const action of toAppendDeferred) {
      if (action.kind === "edit") {
        this.deferred.push(structuredClone(action));
      } else {
        const cloned = structuredClone(action);
        if (!waitingEntryIds.has(cloned.entry.id)) {
          cloned.allowDetachedEntry = true;
        }
        this.deferred.push(cloned);
      }
    }

    this._queueRevision += 1;
    if (this._hydrated) {
      this.flushDeferred({ suppressSink: true });
    } else {
      this.recomputeEffective();
    }
    this.emit(this.effectiveDoc.pages.map((p) => p.id), false);
    return this.pending;
  }

  /**
   * Restore persisted offline pending ops (e.g. from IndexedDB on page reload),
   * deduplicating against already-committed or queued IDs and rebasing onto `confirmedDoc`.
   */
  restorePendingOps(
    ops: readonly PendingOp[],
    committedClientOpIds?: readonly string[],
  ): readonly PendingOp[] {
    return this.restoreOfflineQueue(
      { pending: [...ops], deferred: [], pendingHistoryLinks: [] },
      committedClientOpIds,
    );
  }

  /**
   * Apply fast delta catch-up ops received in `welcome` transactionally.
   * Validates contiguous sequence numbers and applies every op to a staging
   * document first; if any op is missing or rejected, confirmed state is left
   * untouched and `{ ok: false }` signals the sync client to request full
   * hydration instead of silently diverging.
   */
  applyWelcomeDelta(
    seq: number,
    ops: readonly SequencedOp[],
  ): { ok: true; pending: readonly PendingOp[] } | { ok: false; reason: string } {
    const localActorId = this.actorProvider()?.userId ?? null;
    const changed = new Set<PageId>();
    let workingDoc = this.confirmedDoc;
    let workingSeq = this.confirmedSeq;
    const settledLocal: Array<{ clientOpId: string; prevDoc?: BoardDocument; op?: BoardOp }> = [];

    for (const entry of ops) {
      const isLocalEntry = Boolean(entry.clientOpId && (localActorId === null || entry.actorId === localActorId));
      if (entry.seq <= workingSeq) {
        if (isLocalEntry && entry.clientOpId) {
          settledLocal.push({ clientOpId: entry.clientOpId });
        }
        continue;
      }
      if (entry.seq !== workingSeq + 1) {
        return {
          ok: false,
          reason: `Non-contiguous delta sequence: expected ${workingSeq + 1}, got ${entry.seq}`,
        };
      }
      const res = applyBoardOp(workingDoc, entry.op, {
        userId: entry.actorId,
        userName: "",
        trustAuthorship: true,
      });
      if (!res.ok) {
        return {
          ok: false,
          reason: `Delta op ${entry.seq} rejected: ${res.message}`,
        };
      }
      if (isLocalEntry && entry.clientOpId) {
        settledLocal.push({ clientOpId: entry.clientOpId, prevDoc: workingDoc, op: entry.op });
      }
      workingDoc = res.doc;
      workingSeq = entry.seq;
      for (const p of res.changedPageIds) changed.add(p);
    }

    if (workingSeq !== seq) {
      return {
        ok: false,
        reason: `Incomplete delta sequence: expected ${seq}, reached ${workingSeq}`,
      };
    }

    this._hydrated = true;
    for (const item of settledLocal) {
      if (item.prevDoc && item.op) {
        this.history.rebaseInverse(item.clientOpId, item.prevDoc, item.op);
      }
      this.settle(item.clientOpId, true);
    }
    this.confirmedDoc = workingDoc;
    this.confirmedSeq = workingSeq;
    for (const p of this.flushDeferred({ suppressSink: true })) changed.add(p);
    this.emit([...changed], false);
    return { ok: true, pending: this.pending };
  }

  /**
   * Reconcile a single broadcast server op (including idempotent reconnect echoes).
   * Uses an O(1) head-drop fast path when the server acks `pending[0]` with no
   * deferred actions, avoiding O(P) replay of remaining pending ops.
   * Returns `false` if a forward sequence gap or rejected op indicates local
   * divergence and the caller must request full hydration.
   */
  applyRemoteOp(seq: number, actorId: string, op: BoardOp, clientOpId?: string): boolean {
    if (seq <= this.confirmedSeq) {
      // Idempotent dedupe echo of an already-applied op: recompute if we just cleared a pending entry
      if (clientOpId && this.settle(clientOpId, true)) {
        this.flushDeferred();
        this.emit(this.effectiveDoc.pages.map((p) => p.id));
      }
      return true;
    }
    if (seq !== this.confirmedSeq + 1) {
      return false;
    }
    const res = applyBoardOp(this.confirmedDoc, op, {
      userId: actorId,
      userName: "",
      trustAuthorship: true,
    });
    if (!res.ok) {
      return false;
    }
    const headPending = this.pending[0];
    const isHeadAck = Boolean(clientOpId && headPending && headPending.clientOpId === clientOpId);
    if (clientOpId) {
      this.history.rebaseInverse(clientOpId, this.confirmedDoc, op);
      this.settle(clientOpId, true);
    }
    this.confirmedDoc = res.doc;
    this.confirmedSeq = seq;
    const changed = new Set<PageId>(res.changedPageIds);
    if (this.deferred.length === 0) {
      if (this.pending.length === 0) {
        // O(1): no pending ops remain; effective state IS confirmed state.
        this.effectiveDoc = this.confirmedDoc;
      } else if (
        isHeadAck
        && !headPending.collaborativeGuard
        && serverUpsertAuthorshipMatchesEffective(op, this.effectiveDoc)
      ) {
        // O(1) head-drop fast path: `effectiveDoc` already equals `apply(confirmedDoc, pending[1..N])`.
      } else {
        this.effectiveDoc = this.recomputePendingDoc();
      }
    } else {
      for (const p of this.flushDeferred()) changed.add(p);
    }
    this.emit([...changed]);
    return true;
  }

  private settle(
    id: string,
    accepted: boolean,
    options: { fromFullSnapshot?: boolean } = {},
  ): boolean {
    const index = this.pending.findIndex((item) => item.clientOpId === id);
    if (index === -1) return false;
    this.pending.splice(index, 1);
    this._queueRevision += 1;
    this.history.settle(id, accepted, options);
    return true;
  }

  handleNack(clientOpId: string): void {
    if (!this.settle(clientOpId, false)) return;
    this.flushDeferred();
    this.emit(this.effectiveDoc.pages.map((page) => page.id));
  }

  /**
   * Apply an optimistic local op, automatically chunking oversized batches/deletes
   * so every wire frame respects `MAX_BATCH_OPS`, push to undo history if
   * undoable, and dispatch to sync.
   */
  dispatch(op: BoardOp, options: { recordHistory?: boolean } = {}): boolean {
    const recordHistory = options.recordHistory !== false;
    if (this.onLocalOp && this.deferred.length > 0) {
      const checked = this.validateForLocalApply(this.effectiveDoc, op);
      if (!checked.ok) {
        if (checked.reason !== "not_found") {
          this.onDispatchError?.(checked.message, checked.reason);
        }
        return false;
      }
      const previewInverse = recordHistory ? combineChunkInverses(checked.chunkInverses) : null;
      const previewEntry = previewInverse ? createHistoryEntry(checked.op, previewInverse) : null;
      this.deferred.push({ kind: "edit", op: checked.op, recordHistory, previewEntry });
      this._queueRevision += 1;
      this.effectiveDoc = checked.doc;
      this.emit([...checked.changed], true);
      return true;
    }
    const res = this.submit(op, recordHistory ? { kind: "edit" } : null);
    if (!res.ok && res.reason !== "not_found") {
      this.onDispatchError?.(res.message, res.reason);
    }
    return res.ok;
  }

  private validateForLocalApply(
    before: BoardDocument,
    rawOp: BoardOp,
    options: { collaborativeExpectedOp?: BoardOp; preserveAuthorship?: boolean } = {},
  ):
    | {
        ok: true;
        op: BoardOp;
        chunks: PackedChunk[];
        chunkInverses: AtomicBoardOp[][];
        doc: BoardDocument;
        changed: Set<PageId>;
      }
    | { ok: false; reason: OpRejectReason; message: string } {
    const op = expandPageClearOp(before, rawOp);
    if (!op) return { ok: false, reason: "not_found", message: "Nothing to update" };
    const baseActor = this.actorProvider();
    const actor = options.preserveAuthorship && baseActor
      ? { ...baseActor, preserveIncomingAuthorship: true }
      : baseActor;

    const packed = packBoardOpWithGuard(op, options.collaborativeExpectedOp, Boolean(this.onLocalOp));
    if (!packed.ok) return packed;

    // Validate all chunks transactionally against local state first and record
    // each chunk's optimistic inverse so duplicate reconnect acks never drop chunks.
    let cursor = before;
    const changed = new Set<PageId>();
    const chunkInverses: AtomicBoardOp[][] = [];
    for (const chunk of packed.chunks) {
      const res = applyBoardOp(cursor, chunk.op, actor);
      if (!res.ok) return res;
      const inv = invertBoardOpFull(cursor, chunk.op);
      chunkInverses.push(inv ? (inv.op === "batch" ? inv.ops : [inv]) : []);
      cursor = res.doc;
      for (const pid of res.changedPageIds) changed.add(pid);
    }

    return { ok: true, op, chunks: packed.chunks, chunkInverses, doc: cursor, changed };
  }

  private submit(
    rawOp: BoardOp,
    history: HistoryChange | { kind: "edit"; entryId?: string } | null,
    options: {
      collectChanged?: Set<PageId>;
      suppressSink?: boolean;
      collaborativeExpectedOp?: BoardOp;
    } = {},
  ): SubmitResult {
    const before = this.effectiveDoc;
    const isHistoryReplay = Boolean(history && "entry" in history && (history.kind === "undo" || history.kind === "redo"));
    const checked = this.validateForLocalApply(before, rawOp, {
      collaborativeExpectedOp: options.collaborativeExpectedOp,
      preserveAuthorship: isHistoryReplay,
    });
    if (!checked.ok) return checked;

    const outgoing: PendingOp[] = this.onLocalOp
      ? checked.chunks.map((chunk) => ({
          clientOpId: "op_" + crypto.randomUUID(),
          op: chunk.op,
          ...(chunk.collaborativeGuard ? { collaborativeGuard: chunk.collaborativeGuard } : {}),
          ...(isHistoryReplay && opContainsUpsert(chunk.op) ? { preserveAuthorship: true } : {}),
        }))
      : [];
    const initialChunkInverses = new Map<string, AtomicBoardOp[]>();
    const initialChunkForwards = new Map<string, AtomicBoardOp[]>();
    const isUndo = history && "entry" in history && history.kind === "undo";
    for (let i = 0; i < outgoing.length; i += 1) {
      const chunkOp = outgoing[i].op;
      const chunkList: AtomicBoardOp[] = chunkOp.op === "batch" ? chunkOp.ops : [chunkOp];
      const inverseList = checked.chunkInverses[i];
      if (isUndo) {
        initialChunkInverses.set(outgoing[i].clientOpId, chunkList);
        initialChunkForwards.set(outgoing[i].clientOpId, inverseList);
      } else {
        initialChunkForwards.set(outgoing[i].clientOpId, chunkList);
        initialChunkInverses.set(outgoing[i].clientOpId, inverseList);
      }
    }

    const fullInverse = combineChunkInverses(checked.chunkInverses);
    let resolvedHistory: HistoryChange | null = null;
    if (history && "entry" in history) {
      resolvedHistory = history;
    } else if (history?.kind === "edit") {
      resolvedHistory = fullInverse
        ? { kind: "edit", entry: createHistoryEntry(checked.op, fullInverse, history.entryId) }
        : null;
    }
    if (resolvedHistory) {
      // In local-only mode (no server sink), keep forward/inverse symmetrically
      // narrowed immediately when an undo or redo applied a partial op.
      if (!this.onLocalOp && (resolvedHistory.kind === "undo" || resolvedHistory.kind === "redo")) {
        if (!fullInverse) {
          resolvedHistory = { kind: "forget", entry: resolvedHistory.entry };
        } else if (resolvedHistory.kind === "undo") {
          resolvedHistory.entry.inverse = checked.op;
          resolvedHistory.entry.forward = fullInverse;
        } else {
          resolvedHistory.entry.forward = checked.op;
          resolvedHistory.entry.inverse = fullInverse;
        }
      }
      this.history.record(
        resolvedHistory,
        outgoing.map((item) => item.clientOpId),
        initialChunkInverses,
        initialChunkForwards,
      );
    }
    if (!this.onLocalOp) this.confirmedDoc = checked.doc;
    if (outgoing.length > 0) {
      this.pending.push(...outgoing);
      this._queueRevision += 1;
    }
    this.effectiveDoc = checked.doc;
    if (options.collectChanged) {
      for (const p of checked.changed) options.collectChanged.add(p);
    } else {
      this.emit([...checked.changed], true);
    }
    if (!options.suppressSink) {
      for (const item of outgoing) this.onLocalOp?.(item.clientOpId, item.op, item.collaborativeGuard);
    }
    return { ok: true };
  }

  private move(kind: "undo" | "redo"): boolean {
    for (;;) {
      const entry = this.virtualStacks()[kind].at(-1);
      if (!entry) return false;

      if (this.onLocalOp && (this.deferred.length > 0 || this.history.isEntryPending(entry))) {
        const { expectedOp, targetOp } = historyDirectionOps(kind, entry);
        const resolved = resolveCollaborativeUndoOp(this.effectiveDoc, expectedOp, targetOp);
        if (resolved.kind === "obsolete") return false;
        if (resolved.kind === "conflict") {
          this.onHistoryFailure?.(resolved.message);
          return false;
        }
        const checked = this.validateForLocalApply(this.effectiveDoc, resolved.op, {
          collaborativeExpectedOp: annotateTableResizeDeltas(expectedOp, targetOp),
          preserveAuthorship: true,
        });
        if (!checked.ok) {
          this.onHistoryFailure?.(checked.message);
          return false;
        }
        this.deferred.push({ kind, entry });
        this._queueRevision += 1;
        this.effectiveDoc = checked.doc;
        this.emit([...checked.changed], true);
        return true;
      }

      const outcome = this.resolveAndSubmitHistoryStep(kind, entry, { retireOnConflict: true });
      if (outcome === "applied") return true;
      if (outcome === "obsolete") continue;
      return false;
    }
  }

  undo(): boolean { return this.move("undo"); }
  redo(): boolean { return this.move("redo"); }
}

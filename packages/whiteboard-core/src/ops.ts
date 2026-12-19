import * as v from "valibot";
import { WHITEBOARD_CONFIG } from "./config.ts";
import { isSafeClientFractionalIndex } from "./fractional-index.ts";
import {
  boardAssetSchema,
  boardElementSchema,
  hasUnsafeObjectKeyDeep,
  isValidId,
  MAX_DOCUMENT_DEPTH,
  pageRecordSchema,
  tableElementSchema,
  type BoardAsset,
  type BoardDocument,
  type BoardElement,
  type ElementId,
  type JsonValue,
  type PageId,
  type PageRecord,
} from "./document.ts";
import { pageBackgroundSchema } from "./page-background.ts";
import { shapeAuthorOf, type ShapeAuthor } from "./shape-author.ts";

// --- Operation schemas ------------------------------------------------------

const idSchema = v.custom<string>(isValidId, "Invalid identifier");
const nonNegInt = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

export const pageInsertOpSchema = v.strictObject({
  op: v.literal("page.insert"),
  page: pageRecordSchema,
  index: v.optional(nonNegInt),
});

export const pageUpdateOpSchema = v.strictObject({
  op: v.literal("page.update"),
  pageId: idSchema,
  patch: v.strictObject({
    name: v.optional(v.pipe(v.string(), v.maxLength(WHITEBOARD_CONFIG.MAX_PAGE_NAME_LENGTH))),
    background: v.optional(pageBackgroundSchema),
    width: v.optional(
      v.pipe(
        v.number(),
        v.finite(),
        v.minValue(WHITEBOARD_CONFIG.MIN_PAGE_DIMENSION),
        v.maxValue(WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION),
      ),
    ),
    height: v.optional(
      v.pipe(
        v.number(),
        v.finite(),
        v.minValue(WHITEBOARD_CONFIG.MIN_PAGE_DIMENSION),
        v.maxValue(WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION),
      ),
    ),
    meta: v.optional(
      v.nullable(
        v.pipe(
          v.record(v.string(), v.unknown()),
          v.check((m) => !hasUnsafeObjectKeyDeep(m, 8), "Unsafe metadata key"),
        ) as v.GenericSchema<unknown, Record<string, JsonValue>>,
      ),
    ),
  }),
});

export const pageDeleteOpSchema = v.strictObject({
  op: v.literal("page.delete"),
  pageId: idSchema,
});

export const pageReorderOpSchema = v.strictObject({
  op: v.literal("page.reorder"),
  pageIds: v.pipe(v.array(idSchema), v.minLength(1), v.maxLength(WHITEBOARD_CONFIG.MAX_PAGES)),
});

export const pageClearOpSchema = v.strictObject({
  op: v.literal("page.clear"),
  pageId: idSchema,
  keepBackground: v.optional(v.boolean(), true),
});

// Elements live 2 JSON levels inside `BoardDocument` (`doc.elements[id]`),
// so op-ingress checks subtract those wrapper levels to guarantee every
// accepted op survives snapshot save & reload under `MAX_DOCUMENT_DEPTH`.
const MAX_ELEMENT_DEPTH = MAX_DOCUMENT_DEPTH - 2;

export const elementUpsertOpSchema = v.strictObject({
  op: v.literal("element.upsert"),
  element: v.pipe(
    boardElementSchema,
    v.check((el) => !hasUnsafeObjectKeyDeep(el, MAX_ELEMENT_DEPTH), "Unsafe element key or depth"),
  ),
});

const cellText = v.pipe(v.string(), v.maxLength(WHITEBOARD_CONFIG.MAX_TABLE_CELL_LENGTH));

const tableCellOpSchema = v.strictObject({
  op: v.literal("table.cell"),
  elementId: idSchema,
  row: nonNegInt,
  column: nonNegInt,
  value: cellText,
});

// Resize at the bottom or right edge. Guard removals against an intervening
// resize or a new edit in the row or column being removed.
const tableResizeOpSchema = v.strictObject({
  op: v.literal("table.resize"),
  elementId: idSchema,
  axis: v.picklist(["row", "column"]),
  action: v.picklist(["append", "remove"]),
  index: nonNegInt,
  values: v.pipe(
    v.array(cellText),
    v.maxLength(Math.max(WHITEBOARD_CONFIG.MAX_TABLE_ROWS, WHITEBOARD_CONFIG.MAX_TABLE_COLS)),
  ),
  extent: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION * 2)),
  /**
   * Optional exact pre-clamp extent delta carried in `collaborativeGuard.expectedOp`
   * so client & server never apply table-resize compensation twice.
   */
  extentDelta: v.optional(
    v.pipe(
      v.number(),
      v.finite(),
      v.minValue(-WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION * 2),
      v.maxValue(WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION * 2),
    ),
  ),
});

export const elementPatchOpSchema = v.strictObject({
  op: v.literal("element.patch"),
  elementId: idSchema,
  patch: v.pipe(
    v.record(v.string(), v.unknown()),
    v.check((patch) => !hasUnsafeObjectKeyDeep(patch, MAX_ELEMENT_DEPTH), "Unsafe patch key"),
    v.check((patch) => !("id" in patch) && !("type" in patch) && !("createdBy" in patch), "Cannot patch immutable element fields"),
  ),
});

export const elementDeleteOpSchema = v.strictObject({
  op: v.literal("element.delete"),
  elementIds: v.pipe(v.array(idSchema), v.minLength(1), v.maxLength(WHITEBOARD_CONFIG.MAX_BATCH_OPS)),
});

export const assetUpsertOpSchema = v.strictObject({
  op: v.literal("asset.upsert"),
  asset: boardAssetSchema,
});

export const navSetOpSchema = v.strictObject({
  op: v.literal("nav.set"),
  pageId: v.optional(idSchema),
  presenterId: v.optional(v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(256)))),
  roam: v.optional(v.boolean()),
});

const atomicOpSchemas = [
  pageInsertOpSchema,
  pageUpdateOpSchema,
  pageDeleteOpSchema,
  pageReorderOpSchema,
  pageClearOpSchema,
  elementUpsertOpSchema,
  elementPatchOpSchema,
  tableCellOpSchema,
  tableResizeOpSchema,
  elementDeleteOpSchema,
  assetUpsertOpSchema,
  navSetOpSchema,
] as const;

export const atomicBoardOpSchema = v.variant("op", atomicOpSchemas);
export type AtomicBoardOp = v.InferOutput<typeof atomicBoardOpSchema>;

export const batchBoardOpSchema = v.strictObject({
  op: v.literal("batch"),
  ops: v.pipe(v.array(atomicBoardOpSchema), v.minLength(1), v.maxLength(WHITEBOARD_CONFIG.MAX_BATCH_OPS)),
});

export const boardOpSchema = v.variant("op", [...atomicOpSchemas, batchBoardOpSchema]);

export type BoardOp = v.InferOutput<typeof boardOpSchema>;

// --- Authoritative Reducer --------------------------------------------------

export type OpRejectReason =
  | "invalid"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "limit_exceeded"
  | "rate_limited"
  | "storage_error"
  | "room_too_large";

export interface OpActor {
  userId: string;
  userName: string;
  /** When true, server preserves existing/explicit `createdBy` (e.g., Orb AI or replay). */
  trustAuthorship?: boolean;
  /** Client-only hint for undo/redo restores: keep `incoming.createdBy` when present. */
  preserveIncomingAuthorship?: boolean;
  /** When true, replaying already-persisted operations skips stricter client ingress ceilings. */
  isReplay?: boolean;
  /**
   * Optional server-tracked authors of recently deleted elements so undoing a
   * delete restores the original `createdBy` without allowing arbitrary spoofing.
   */
  deletedAuthors?: ReadonlyMap<ElementId, ShapeAuthor>;
}

export type ApplyOpResult =
  | { ok: true; doc: BoardDocument; changedPageIds: PageId[]; normalizedOp: BoardOp }
  | { ok: false; reason: OpRejectReason; message: string };

type ApplyAtomicResult =
  | { ok: true; doc: BoardDocument; normalizedOp: AtomicBoardOp }
  | { ok: false; reason: OpRejectReason; message: string };

const UTF8_ENCODER = new TextEncoder();

export function estimateJsonBytes(value: unknown): number {
  return UTF8_ENCODER.encode(JSON.stringify(value)).byteLength;
}

function fail(reason: OpRejectReason, message: string): { ok: false; reason: OpRejectReason; message: string } {
  return { ok: false, reason, message };
}

function getOwnElement(
  elements: Record<ElementId, BoardElement>,
  id: ElementId,
): BoardElement | undefined {
  return Object.hasOwn(elements, id) ? elements[id] : undefined;
}

function countElementsOnPage(elements: Record<ElementId, BoardElement>, pageId: PageId): number {
  let count = 0;
  for (const el of Object.values(elements)) {
    if (el.pageId === pageId) count += 1;
  }
  return count;
}

function applyAtomicOp(
  doc: BoardDocument,
  op: AtomicBoardOp,
  actor: OpActor | null,
  changedPages: Set<PageId>,
): ApplyAtomicResult {
  switch (op.op) {
    case "page.insert": {
      if (doc.pages.length >= WHITEBOARD_CONFIG.MAX_PAGES) {
        return fail("limit_exceeded", `Boards may have at most ${WHITEBOARD_CONFIG.MAX_PAGES} pages`);
      }
      if (doc.pages.some((p) => p.id === op.page.id)) {
        return fail("conflict", `Page ${op.page.id} already exists`);
      }
      const insertAt = op.index === undefined
        ? doc.pages.length
        : Math.max(0, Math.min(op.index, doc.pages.length));
      const pages = doc.pages.slice();
      pages.splice(insertAt, 0, op.page);
      changedPages.add(op.page.id);
      return { ok: true, doc: { ...doc, pages }, normalizedOp: op };
    }

    case "page.update": {
      const idx = doc.pages.findIndex((p) => p.id === op.pageId);
      if (idx === -1) return fail("not_found", `Page ${op.pageId} not found`);
      const prev = doc.pages[idx];
      const next: PageRecord = {
        ...prev,
        ...(op.patch.name !== undefined ? { name: op.patch.name } : {}),
        ...(op.patch.background !== undefined ? { background: op.patch.background } : {}),
        ...(op.patch.width !== undefined ? { width: op.patch.width } : {}),
        ...(op.patch.height !== undefined ? { height: op.patch.height } : {}),
      };
      if (op.patch.meta === null) {
        delete next.meta;
      } else if (op.patch.meta !== undefined) {
        next.meta = op.patch.meta;
      }
      const pages = doc.pages.slice();
      pages[idx] = next;
      changedPages.add(op.pageId);
      return { ok: true, doc: { ...doc, pages }, normalizedOp: op };
    }

    case "page.delete": {
      if (doc.pages.length <= 1) {
        return fail("conflict", "Cannot delete the last remaining page");
      }
      const idx = doc.pages.findIndex((p) => p.id === op.pageId);
      if (idx === -1) return fail("not_found", `Page ${op.pageId} not found`);
      const pages = doc.pages.filter((p) => p.id !== op.pageId);
      const elements: Record<ElementId, BoardElement> = {};
      for (const [id, el] of Object.entries(doc.elements)) {
        if (el.pageId !== op.pageId) elements[id] = el;
      }
      const nav = doc.nav.pageId === op.pageId
        ? { ...doc.nav, pageId: pages[Math.min(idx, pages.length - 1)].id }
        : doc.nav;
      changedPages.add(op.pageId);
      return { ok: true, doc: { ...doc, pages, elements, nav }, normalizedOp: op };
    }

    case "page.reorder": {
      if (op.pageIds.length !== doc.pages.length) {
        return fail("invalid", "Reorder must list every page exactly once");
      }
      const byId = new Map(doc.pages.map((p) => [p.id, p]));
      const pages: PageRecord[] = [];
      const seen = new Set<string>();
      for (const pid of op.pageIds) {
        const page = byId.get(pid);
        if (!page || seen.has(pid)) {
          return fail("invalid", "Reorder pageIds do not match existing pages");
        }
        seen.add(pid);
        pages.push(page);
      }
      return { ok: true, doc: { ...doc, pages }, normalizedOp: op };
    }

    case "page.clear": {
      if (!doc.pages.some((p) => p.id === op.pageId)) {
        return fail("not_found", `Page ${op.pageId} not found`);
      }
      const keepBackground = op.keepBackground ?? true;
      const elements: Record<ElementId, BoardElement> = {};
      for (const [id, el] of Object.entries(doc.elements)) {
        const drop = el.pageId === op.pageId && !(keepBackground && el.type === "image" && el.isPageBackground);
        if (!drop) elements[id] = el;
      }
      changedPages.add(op.pageId);
      return { ok: true, doc: { ...doc, elements }, normalizedOp: op };
    }

    case "element.upsert": {
      if (hasUnsafeObjectKeyDeep(op.element, MAX_ELEMENT_DEPTH)) {
        return fail("invalid", "Unsafe element key or depth");
      }
      const parsed = v.safeParse(boardElementSchema, op.element);
      if (!parsed.success) {
        return fail("invalid", parsed.issues[0]?.message ?? "Invalid element");
      }
      const incoming = parsed.output;
      if (!actor?.isReplay && !isSafeClientFractionalIndex(incoming.zIndex)) {
        return fail("invalid", "Element zIndex exceeds safe bounds");
      }
      if (!doc.pages.some((p) => p.id === incoming.pageId)) {
        return fail("not_found", `Target page ${incoming.pageId} not found`);
      }
      const existing = getOwnElement(doc.elements, incoming.id);
      if (!existing) {
        if (Object.keys(doc.elements).length >= WHITEBOARD_CONFIG.MAX_ELEMENTS_TOTAL) {
          return fail("limit_exceeded", `Board reached maximum of ${WHITEBOARD_CONFIG.MAX_ELEMENTS_TOTAL} elements`);
        }
        if (countElementsOnPage(doc.elements, incoming.pageId) >= WHITEBOARD_CONFIG.MAX_ELEMENTS_PER_PAGE) {
          return fail("limit_exceeded", `Page reached maximum of ${WHITEBOARD_CONFIG.MAX_ELEMENTS_PER_PAGE} elements`);
        }
      } else if (existing.pageId !== incoming.pageId) {
        if (countElementsOnPage(doc.elements, incoming.pageId) >= WHITEBOARD_CONFIG.MAX_ELEMENTS_PER_PAGE) {
          return fail("limit_exceeded", `Page reached maximum of ${WHITEBOARD_CONFIG.MAX_ELEMENTS_PER_PAGE} elements`);
        }
      }

      // Server-authoritative immutable authorship
      let createdBy: ShapeAuthor | undefined = existing?.createdBy ?? incoming.createdBy;
      if (actor && !actor.trustAuthorship) {
        const deletedAuthor = !existing ? actor.deletedAuthors?.get(incoming.id) : undefined;
        if (deletedAuthor && incoming.createdBy?.id === deletedAuthor.id) {
          createdBy = deletedAuthor;
        } else if (!existing && actor.preserveIncomingAuthorship && incoming.createdBy) {
          createdBy = incoming.createdBy;
        } else {
          createdBy = existing?.createdBy ?? shapeAuthorOf(actor.userId, actor.userName);
        }
      }

      const nextElement: BoardElement = createdBy
        ? { ...incoming, createdBy }
        : incoming;
      if (estimateJsonBytes(nextElement) > WHITEBOARD_CONFIG.MAX_ELEMENT_BYTES) {
        return fail("limit_exceeded", "Element exceeds maximum size limit");
      }

      const elements = { ...doc.elements, [nextElement.id]: nextElement };
      changedPages.add(nextElement.pageId);
      if (existing && existing.pageId !== nextElement.pageId) {
        changedPages.add(existing.pageId);
      }
      const normalizedOp: AtomicBoardOp = nextElement === incoming
        ? op
        : { op: "element.upsert", element: nextElement };
      return { ok: true, doc: { ...doc, elements }, normalizedOp };
    }

    case "table.resize": {
      const table = getOwnElement(doc.elements, op.elementId);
      if (table?.type !== "table") return fail("not_found", "Table no longer exists");
      const { cells } = table;
      const row = op.axis === "row";
      const append = op.action === "append";
      const size = row ? cells.length : cells[0].length;
      const length = row ? cells[0].length : cells.length;
      if (op.index !== (append ? size : size - 1) || op.values.length !== length) {
        return fail("conflict", "Table dimensions changed");
      }
      if (!append && op.values.some((value, i) => value !== (row ? cells[op.index][i] : cells[i][op.index]))) {
        return fail("conflict", "Table contents changed before removal");
      }
      const resized = row
        ? { h: op.extent, cells: append ? [...cells, op.values] : cells.slice(0, -1) }
        : { w: op.extent, cells: cells.map((line, i) => append ? [...line, op.values[i]] : line.slice(0, -1)) };
      const next = v.safeParse(tableElementSchema, { ...table, ...resized });
      if (!next.success) return fail("invalid", "Invalid table size");
      if (estimateJsonBytes(next.output) > WHITEBOARD_CONFIG.MAX_ELEMENT_BYTES) {
        return fail("limit_exceeded", "Table exceeds maximum size limit");
      }
      const elements = { ...doc.elements, [table.id]: next.output };
      changedPages.add(table.pageId);
      let normalizedOp: AtomicBoardOp = op;
      if (op.extentDelta !== undefined) {
        const { extentDelta: _stripped, ...cleanOp } = op;
        normalizedOp = cleanOp;
      }
      return { ok: true, doc: { ...doc, elements }, normalizedOp };
    }

    case "table.cell": {
      const table = getOwnElement(doc.elements, op.elementId);
      if (table?.type !== "table" || table.cells[op.row]?.[op.column] === undefined) {
        return fail("not_found", "Table cell no longer exists");
      }
      if (op.value.length > WHITEBOARD_CONFIG.MAX_TABLE_CELL_LENGTH) {
        return fail("limit_exceeded", "Table cell is too long");
      }
      const cells = table.cells.slice();
      cells[op.row] = cells[op.row].slice();
      cells[op.row][op.column] = op.value;
      const nextTable = { ...table, cells };
      if (estimateJsonBytes(nextTable) > WHITEBOARD_CONFIG.MAX_ELEMENT_BYTES) {
        return fail("limit_exceeded", "Table exceeds maximum size limit");
      }
      const elements = { ...doc.elements, [table.id]: nextTable };
      changedPages.add(table.pageId);
      return { ok: true, doc: { ...doc, elements }, normalizedOp: op };
    }

    case "element.patch": {
      const existing = getOwnElement(doc.elements, op.elementId);
      if (!existing) return fail("not_found", `Element ${op.elementId} not found`);
      const merged: Record<string, unknown> = { ...existing, ...op.patch, id: existing.id, type: existing.type };
      // Allow patches to clear optional non-nullable fields by passing `null`
      for (const [k, val] of Object.entries(op.patch)) {
        if (val === null && k !== "startBinding" && k !== "endBinding") {
          delete merged[k];
        }
      }
      if (existing.createdBy) {
        merged.createdBy = existing.createdBy;
      } else {
        delete merged.createdBy;
      }
      if (hasUnsafeObjectKeyDeep(merged, MAX_ELEMENT_DEPTH)) {
        return fail("invalid", "Unsafe element patch key or depth");
      }
      const parsed = v.safeParse(boardElementSchema, merged);
      if (!parsed.success) {
        return fail("invalid", parsed.issues[0]?.message ?? "Invalid element patch");
      }
      const next = parsed.output;
      if (!actor?.isReplay && op.patch.zIndex !== undefined && !isSafeClientFractionalIndex(next.zIndex)) {
        return fail("invalid", "Element zIndex exceeds safe bounds");
      }
      if (estimateJsonBytes(next) > WHITEBOARD_CONFIG.MAX_ELEMENT_BYTES) {
        return fail("limit_exceeded", "Element exceeds maximum size limit");
      }
      if (!doc.pages.some((p) => p.id === next.pageId)) {
        return fail("not_found", `Target page ${next.pageId} not found`);
      }
      if (
        existing.pageId !== next.pageId
        && countElementsOnPage(doc.elements, next.pageId) >= WHITEBOARD_CONFIG.MAX_ELEMENTS_PER_PAGE
      ) {
        return fail("limit_exceeded", `Page reached maximum of ${WHITEBOARD_CONFIG.MAX_ELEMENTS_PER_PAGE} elements`);
      }
      const elements = { ...doc.elements, [next.id]: next };
      changedPages.add(next.pageId);
      if (existing.pageId !== next.pageId) changedPages.add(existing.pageId);
      return { ok: true, doc: { ...doc, elements }, normalizedOp: op };
    }

    case "element.delete": {
      const elements = { ...doc.elements };
      let removedAny = false;
      for (const id of op.elementIds) {
        const existing = getOwnElement(elements, id);
        if (existing) {
          changedPages.add(existing.pageId);
          delete elements[id];
          removedAny = true;
        }
      }
      if (!removedAny) {
        return { ok: true, doc, normalizedOp: op };
      }
      return { ok: true, doc: { ...doc, elements }, normalizedOp: op };
    }

    case "asset.upsert": {
      if (!isValidId(op.asset.id)) {
        return fail("invalid", "Invalid asset identifier");
      }
      const asset: BoardAsset = op.asset;
      const assets = { ...doc.assets, [asset.id]: asset };
      return { ok: true, doc: { ...doc, assets }, normalizedOp: op };
    }

    case "nav.set": {
      const nextPageId = op.pageId ?? doc.nav.pageId;
      if (!doc.pages.some((p) => p.id === nextPageId)) {
        return fail("not_found", `Navigation page ${nextPageId} not found`);
      }
      const nav = {
        pageId: nextPageId,
        presenterId: op.presenterId !== undefined ? op.presenterId : doc.nav.presenterId,
        roam: op.roam !== undefined ? op.roam : doc.nav.roam,
      };
      return { ok: true, doc: { ...doc, nav }, normalizedOp: op };
    }
  }
}

/**
 * Apply any `BoardOp` (atomic or transactional `batch`) cleanly against `doc`.
 * Batches are all-or-nothing: if any sub-op fails, the original `doc` is
 * untouched and the failure reason is returned. Returns `normalizedOp` with
 * server-authoritative `createdBy` stamped so persistence & broadcasts match.
 */
export function applyBoardOp(
  doc: BoardDocument,
  op: BoardOp,
  actor: OpActor | null = null,
): ApplyOpResult {
  const changedPages = new Set<PageId>();
  if (op.op !== "batch") {
    const res = applyAtomicOp(doc, op, actor, changedPages);
    if (!res.ok) return res;
    return { ok: true, doc: res.doc, changedPageIds: [...changedPages], normalizedOp: res.normalizedOp };
  }
  let current = doc;
  const normalizedOps: AtomicBoardOp[] = [];
  for (const subOp of op.ops) {
    const res = applyAtomicOp(current, subOp, actor, changedPages);
    if (!res.ok) return res;
    current = res.doc;
    normalizedOps.push(res.normalizedOp);
  }
  return {
    ok: true,
    doc: current,
    changedPageIds: [...changedPages],
    normalizedOp: { op: "batch", ops: normalizedOps },
  };
}

/** Whether `op` (top-level or inside a `batch`) includes any `nav.set` mutation. */
export function opContainsNavSet(op: BoardOp): boolean {
  if (op.op === "nav.set") return true;
  if (op.op === "batch") return op.ops.some((sub) => sub.op === "nav.set");
  return false;
}

/** Whether `op` consists strictly of `nav.set` operations (no document edits). */
export function opIsNavOnly(op: BoardOp): boolean {
  if (op.op === "nav.set") return true;
  if (op.op === "batch") return op.ops.length > 0 && op.ops.every((sub) => sub.op === "nav.set");
  return false;
}

const DEFAULT_MAX_WIRE_CHUNK_BYTES = 512 * 1024;

/**
 * Split any oversized op (`element.delete` > MAX_BATCH_OPS or `batch` > MAX_BATCH_OPS
 * or > 512 KiB serialized JSON) into wire-valid chunks so large user operations,
 * page duplications, and undos never fail schema or WebSocket frame limits.
 */
export function splitBoardOpForWire(
  op: BoardOp,
  maxBatchOps = WHITEBOARD_CONFIG.MAX_BATCH_OPS,
  maxChunkBytes = DEFAULT_MAX_WIRE_CHUNK_BYTES,
): BoardOp[] {
  if (op.op === "element.delete") {
    if (op.elementIds.length <= maxBatchOps) return [op];
    const chunks: BoardOp[] = [];
    for (let i = 0; i < op.elementIds.length; i += maxBatchOps) {
      chunks.push({ op: "element.delete", elementIds: op.elementIds.slice(i, i + maxBatchOps) });
    }
    return chunks;
  }
  if (op.op !== "batch") return [op];

  // Expand any oversized element.delete sub-ops first
  const flat: AtomicBoardOp[] = [];
  for (const sub of op.ops) {
    if (sub.op === "element.delete" && sub.elementIds.length > maxBatchOps) {
      for (let i = 0; i < sub.elementIds.length; i += maxBatchOps) {
        flat.push({ op: "element.delete", elementIds: sub.elementIds.slice(i, i + maxBatchOps) });
      }
    } else {
      flat.push(sub);
    }
  }

  if (flat.length === 0) return [op];

  const chunks: BoardOp[] = [];
  let current: AtomicBoardOp[] = [];
  let currentBytes = 64;
  for (const sub of flat) {
    const subBytes = UTF8_ENCODER.encode(JSON.stringify(sub)).byteLength + 2;
    if (
      current.length > 0
      && (current.length >= maxBatchOps || currentBytes + subBytes > maxChunkBytes)
    ) {
      chunks.push(current.length === 1 ? current[0] : { op: "batch", ops: current });
      current = [];
      currentBytes = 64;
    }
    current.push(sub);
    currentBytes += subBytes;
  }
  if (current.length > 0) {
    chunks.push(current.length === 1 ? current[0] : { op: "batch", ops: current });
  }
  return chunks;
}

function invertAtomicOps(before: BoardDocument, op: AtomicBoardOp): AtomicBoardOp[] {
  switch (op.op) {
    case "element.upsert": {
      const existing = getOwnElement(before.elements, op.element.id);
      return [
        existing
          ? { op: "element.upsert", element: existing }
          : { op: "element.delete", elementIds: [op.element.id] },
      ];
    }
    case "table.resize": {
      const table = getOwnElement(before.elements, op.elementId);
      if (table?.type !== "table") return [];
      return [{
        ...op,
        action: op.action === "append" ? "remove" : "append",
        extent: op.axis === "row" ? table.h : table.w,
      }];
    }
    case "table.cell": {
      const table = getOwnElement(before.elements, op.elementId);
      const value = table?.type === "table" ? table.cells[op.row]?.[op.column] : undefined;
      return value === undefined ? [] : [{ ...op, value }];
    }
    case "element.patch": {
      const existing = getOwnElement(before.elements, op.elementId);
      if (!existing) return [];
      // Field-level inverse patch so undoing one user's move doesn't clobber a peer's color edit!
      const prevRecord = existing as Record<string, unknown>;
      const inversePatch: Record<string, unknown> = {};
      for (const key of Object.keys(op.patch)) {
        if (key === "id" || key === "type" || key === "createdBy") continue;
        inversePatch[key] = Object.hasOwn(prevRecord, key) && prevRecord[key] !== undefined
          ? prevRecord[key]
          : null;
      }
      if (Object.keys(inversePatch).length === 0) return [];
      return [{ op: "element.patch", elementId: existing.id, patch: inversePatch }];
    }
    case "element.delete": {
      const restored: AtomicBoardOp[] = [];
      for (const id of op.elementIds) {
        const existing = getOwnElement(before.elements, id);
        if (existing) restored.push({ op: "element.upsert", element: existing });
      }
      return restored;
    }
    case "page.clear": {
      const keepBackground = op.keepBackground ?? true;
      const restored: AtomicBoardOp[] = [];
      for (const el of Object.values(before.elements)) {
        const dropped = el.pageId === op.pageId && !(keepBackground && el.type === "image" && el.isPageBackground);
        if (dropped) restored.push({ op: "element.upsert", element: el });
      }
      return restored;
    }
    case "page.update": {
      const existing = before.pages.find((p) => p.id === op.pageId);
      if (!existing) return [];
      const patch: {
        name?: string;
        background?: PageRecord["background"];
        width?: number;
        height?: number;
        meta?: Record<string, JsonValue> | null;
      } = {};
      if (op.patch.name !== undefined) patch.name = existing.name;
      if (op.patch.background !== undefined) patch.background = existing.background;
      if (op.patch.width !== undefined) patch.width = existing.width;
      if (op.patch.height !== undefined) patch.height = existing.height;
      if (op.patch.meta !== undefined) patch.meta = existing.meta ?? null;
      return [{ op: "page.update", pageId: existing.id, patch }];
    }
    case "page.reorder":
      return [{ op: "page.reorder", pageIds: before.pages.map((p) => p.id) }];
    case "page.insert":
    case "page.delete":
    case "asset.upsert":
    case "nav.set":
      return [];
  }
}

/**
 * Compute an exact inverse `BoardOp` for local undo/redo given the document
 * state immediately *before* `op` was applied, cleanly handling batches,
 * multi-element deletes, `page.clear`, and field-level `element.patch` undo.
 */
export function invertBoardOpFull(before: BoardDocument, op: BoardOp): BoardOp | null {
  if (op.op === "batch") {
    const snapshots: Array<{ prev: BoardDocument; sub: AtomicBoardOp }> = [];
    let cursor = before;
    for (const sub of op.ops) {
      snapshots.push({ prev: cursor, sub });
      const applied = applyAtomicOp(cursor, sub, null, new Set());
      if (!applied.ok) return null;
      cursor = applied.doc;
    }
    const inverseOps: AtomicBoardOp[] = [];
    for (let i = snapshots.length - 1; i >= 0; i -= 1) {
      inverseOps.push(...invertAtomicOps(snapshots[i].prev, snapshots[i].sub));
    }
    if (inverseOps.length === 0) return null;
    return inverseOps.length === 1 ? inverseOps[0] : { op: "batch", ops: inverseOps };
  }
  const inverseOps = invertAtomicOps(before, op);
  if (inverseOps.length === 0) return null;
  return inverseOps.length === 1 ? inverseOps[0] : { op: "batch", ops: inverseOps };
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec).filter((k) => aRec[k] !== undefined);
  const bKeys = Object.keys(bRec).filter((k) => bRec[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(bRec, key) || !deepEqualJson(aRec[key], bRec[key])) return false;
  }
  return true;
}

function normalizePatchedField(key: string, value: unknown): unknown {
  if (value === null && key !== "startBinding" && key !== "endBinding") return undefined;
  return value;
}

export type CollaborativeUndoResolution =
  | { kind: "apply"; op: BoardOp }
  | { kind: "conflict"; message: string }
  | { kind: "obsolete" };

/**
 * Filter a local undo `inverse` against `currentDoc` using what `forward` wrote,
 * so undoing a local edit never overwrites a collaborator's newer edit to the
 * same table cell, element field, or page field.
 */
export function resolveCollaborativeUndoOp(
  currentDoc: BoardDocument,
  forward: BoardOp,
  inverse: BoardOp,
): CollaborativeUndoResolution {
  const fwdOps: readonly AtomicBoardOp[] = forward.op === "batch" ? forward.ops : [forward];
  const invOps: readonly AtomicBoardOp[] = inverse.op === "batch" ? inverse.ops : [inverse];

  const expectedCells = new Map<string, string>();
  const expectedElementPatches = new Map<ElementId, Record<string, unknown>>();
  const expectedPagePatches = new Map<PageId, Record<string, unknown>>();
  const expectedUpsertedElements = new Map<ElementId, BoardElement>();
  const expectedTableResizes = new Map<string, Extract<AtomicBoardOp, { op: "table.resize" }>>();
  let expectedPageReorder: readonly PageId[] | null = null;

  for (const sub of fwdOps) {
    if (sub.op === "table.cell") {
      expectedCells.set(`${sub.elementId}\0${sub.row}\0${sub.column}`, sub.value);
    } else if (sub.op === "element.patch") {
      const existing = expectedElementPatches.get(sub.elementId) ?? {};
      Object.assign(existing, sub.patch);
      expectedElementPatches.set(sub.elementId, existing);
    } else if (sub.op === "element.upsert") {
      expectedUpsertedElements.set(sub.element.id, sub.element);
    } else if (sub.op === "page.update") {
      const existing = expectedPagePatches.get(sub.pageId) ?? {};
      Object.assign(existing, sub.patch);
      expectedPagePatches.set(sub.pageId, existing);
    } else if (sub.op === "table.resize") {
      expectedTableResizes.set(`${sub.elementId}\0${sub.axis}`, sub);
    } else if (sub.op === "page.reorder") {
      expectedPageReorder = sub.pageIds;
    }
  }

  const stripAuthor = (el: BoardElement): Record<string, unknown> => {
    const { createdBy: _ignored, ...rest } = el;
    return rest;
  };

  const kept: AtomicBoardOp[] = [];
  let sawConflict = false;

  for (const sub of invOps) {
    if (sub.op === "table.cell") {
      const table = getOwnElement(currentDoc.elements, sub.elementId);
      const currentValue = table?.type === "table" ? table.cells[sub.row]?.[sub.column] : undefined;
      if (currentValue === undefined) continue;
      const key = `${sub.elementId}\0${sub.row}\0${sub.column}`;
      if (expectedCells.has(key) && currentValue !== expectedCells.get(key)) {
        sawConflict = true;
        continue;
      }
      kept.push(sub);
      continue;
    }

    if (sub.op === "table.resize") {
      const table = getOwnElement(currentDoc.elements, sub.elementId);
      if (table?.type !== "table") continue;
      const { cells } = table;
      const isRow = sub.axis === "row";
      const isAppend = sub.action === "append";
      const size = isRow ? cells.length : cells[0].length;
      const length = isRow ? cells[0].length : cells.length;
      if (sub.index !== (isAppend ? size : size - 1) || sub.values.length !== length) {
        sawConflict = true;
        continue;
      }
      if (!isAppend && sub.values.some((value, i) => value !== (isRow ? cells[sub.index][i] : cells[i][sub.index]))) {
        sawConflict = true;
        continue;
      }
      const expectedResize = expectedTableResizes.get(`${sub.elementId}\0${sub.axis}`);
      const currentExtent = isRow ? table.h : table.w;
      if (expectedResize) {
        const hasExplicitDelta = expectedResize.extentDelta !== undefined;
        if (hasExplicitDelta || currentExtent !== expectedResize.extent) {
          const delta = expectedResize.extentDelta ?? (expectedResize.extent - sub.extent);
          const minExtent = isRow ? 48 : 120;
          const maxExtent = WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION * 2;
          const rawTarget = currentExtent - delta;
          const adjustedExtent = currentExtent === expectedResize.extent
            ? Math.max(0, Math.min(maxExtent, rawTarget))
            : Math.max(minExtent, Math.min(maxExtent, rawTarget));
          kept.push({ ...sub, extent: adjustedExtent });
        } else {
          kept.push(sub);
        }
      } else {
        kept.push(sub);
      }
      continue;
    }

    if (sub.op === "element.patch") {
      const existing = getOwnElement(currentDoc.elements, sub.elementId);
      if (!existing) continue;
      const expected = expectedElementPatches.get(sub.elementId);
      if (!expected) {
        kept.push(sub);
        continue;
      }
      const existingRec = existing as Record<string, unknown>;
      const filtered: Record<string, unknown> = {};
      for (const [key, invVal] of Object.entries(sub.patch)) {
        if (Object.hasOwn(expected, key)) {
          const expectedNorm = normalizePatchedField(key, expected[key]);
          const currentNorm = normalizePatchedField(key, existingRec[key]);
          if (!deepEqualJson(currentNorm, expectedNorm)) {
            sawConflict = true;
            continue;
          }
        }
        filtered[key] = invVal;
      }
      if (Object.keys(filtered).length > 0) {
        kept.push({ op: "element.patch", elementId: sub.elementId, patch: filtered });
      }
      continue;
    }

    if (sub.op === "page.update") {
      const page = currentDoc.pages.find((p) => p.id === sub.pageId);
      if (!page) continue;
      const expected = expectedPagePatches.get(sub.pageId);
      if (!expected) {
        kept.push(sub);
        continue;
      }
      const pageRec = page as Record<string, unknown>;
      const filtered: Record<string, unknown> = {};
      for (const [key, invVal] of Object.entries(sub.patch)) {
        if (Object.hasOwn(expected, key)) {
          const expectedNorm = expected[key] === null ? undefined : expected[key];
          const currentNorm = pageRec[key] === null ? undefined : pageRec[key];
          if (!deepEqualJson(currentNorm, expectedNorm)) {
            sawConflict = true;
            continue;
          }
        }
        filtered[key] = invVal;
      }
      if (Object.keys(filtered).length > 0) {
        kept.push({ op: "page.update", pageId: sub.pageId, patch: filtered });
      }
      continue;
    }

    if (sub.op === "element.delete") {
      const keptIds: ElementId[] = [];
      for (const elementId of sub.elementIds) {
        const existing = getOwnElement(currentDoc.elements, elementId);
        if (!existing) continue;
        const expectedUpserted = expectedUpsertedElements.get(elementId);
        if (expectedUpserted && !deepEqualJson(stripAuthor(existing), stripAuthor(expectedUpserted))) {
          // Another collaborator modified this element after we created it; never
          // delete their contribution on Undo.
          sawConflict = true;
          continue;
        }
        keptIds.push(elementId);
      }
      if (keptIds.length > 0) {
        kept.push({ op: "element.delete", elementIds: keptIds });
      }
      continue;
    }

    if (sub.op === "page.reorder") {
      // Reconcile the recorded page order against the current page list while
      // keeping newly inserted collaborator pages pinned in their current slots,
      // and refuse to clobber a collaborator's concurrent reorder of known pages.
      const currentIds = currentDoc.pages.map((p) => p.id);
      const currentSet = new Set(currentIds);
      if (expectedPageReorder) {
        const expectedSet = new Set(expectedPageReorder);
        const expectedSurviving = expectedPageReorder.filter((pid) => currentSet.has(pid));
        const currentKnown = currentIds.filter((pid) => expectedSet.has(pid));
        if (
          expectedSurviving.length !== currentKnown.length
          || expectedSurviving.some((pid, i) => pid !== currentKnown[i])
        ) {
          sawConflict = true;
          continue;
        }
      }
      const targetOrder: PageId[] = [];
      const seenTarget = new Set<PageId>();
      for (const pid of sub.pageIds) {
        if (currentSet.has(pid) && !seenTarget.has(pid)) {
          targetOrder.push(pid);
          seenTarget.add(pid);
        }
      }
      let nextTarget = 0;
      const reconciled = currentIds.map((pid) => (seenTarget.has(pid) ? targetOrder[nextTarget++] : pid));
      const changedOrder = reconciled.some((pid, i) => pid !== currentIds[i]);
      if (changedOrder) {
        kept.push({ op: "page.reorder", pageIds: reconciled });
      }
      continue;
    }

    kept.push(sub);
  }

  // Batches and multi-element deletes are atomic: if any sub-op conflicted with
  // a collaborator's edit, abort the entire undo instead of applying a partial subset.
  if (
    sawConflict
    && (inverse.op === "batch"
      || forward.op === "batch"
      || (inverse.op === "element.delete" && inverse.elementIds.length > 1))
  ) {
    return { kind: "conflict", message: "Another collaborator changed this item" };
  }

  if (kept.length > 0) {
    return { kind: "apply", op: kept.length === 1 ? kept[0] : { op: "batch", ops: kept } };
  }
  if (sawConflict) {
    return { kind: "conflict", message: "Another collaborator changed this item" };
  }
  return { kind: "obsolete" };
}

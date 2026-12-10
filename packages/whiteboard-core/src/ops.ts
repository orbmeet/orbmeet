import * as v from "valibot";
import { WHITEBOARD_CONFIG } from "./config.ts";
import {
  boardAssetSchema,
  boardElementSchema,
  hasUnsafeObjectKeyDeep,
  isValidId,
  pageRecordSchema,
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

export const elementUpsertOpSchema = v.strictObject({
  op: v.literal("element.upsert"),
  element: boardElementSchema,
});

export const elementPatchOpSchema = v.strictObject({
  op: v.literal("element.patch"),
  elementId: idSchema,
  patch: v.pipe(
    v.record(v.string(), v.unknown()),
    v.check((patch) => !hasUnsafeObjectKeyDeep(patch, 16), "Unsafe patch key"),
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

export const atomicBoardOpSchema = v.variant("op", [
  pageInsertOpSchema,
  pageUpdateOpSchema,
  pageDeleteOpSchema,
  pageReorderOpSchema,
  pageClearOpSchema,
  elementUpsertOpSchema,
  elementPatchOpSchema,
  elementDeleteOpSchema,
  assetUpsertOpSchema,
  navSetOpSchema,
]);

export type AtomicBoardOp = v.InferOutput<typeof atomicBoardOpSchema>;

export const batchBoardOpSchema = v.strictObject({
  op: v.literal("batch"),
  ops: v.pipe(v.array(atomicBoardOpSchema), v.minLength(1), v.maxLength(WHITEBOARD_CONFIG.MAX_BATCH_OPS)),
});

export const boardOpSchema = v.variant("op", [
  pageInsertOpSchema,
  pageUpdateOpSchema,
  pageDeleteOpSchema,
  pageReorderOpSchema,
  pageClearOpSchema,
  elementUpsertOpSchema,
  elementPatchOpSchema,
  elementDeleteOpSchema,
  assetUpsertOpSchema,
  navSetOpSchema,
  batchBoardOpSchema,
]);

export type BoardOp = v.InferOutput<typeof boardOpSchema>;

// --- Authoritative Reducer --------------------------------------------------

export type OpRejectReason =
  | "invalid"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "limit_exceeded"
  | "room_too_large";

export interface OpActor {
  userId: string;
  userName: string;
  canManagePages?: boolean;
  /** When true, server preserves existing/explicit `createdBy` (e.g., Orb AI or restore). */
  trustAuthorship?: boolean;
}

export type ApplyOpResult =
  | { ok: true; doc: BoardDocument; changedPageIds: PageId[] }
  | { ok: false; reason: OpRejectReason; message: string };

const UTF8_ENCODER = new TextEncoder();

export function estimateJsonBytes(value: unknown): number {
  return UTF8_ENCODER.encode(JSON.stringify(value)).byteLength;
}

function fail(reason: OpRejectReason, message: string): ApplyOpResult {
  return { ok: false, reason, message };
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
): ApplyOpResult {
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
      return { ok: true, doc: { ...doc, pages }, changedPageIds: [...changedPages] };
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
      return { ok: true, doc: { ...doc, pages }, changedPageIds: [...changedPages] };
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
      return { ok: true, doc: { ...doc, pages, elements, nav }, changedPageIds: [...changedPages] };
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
      return { ok: true, doc: { ...doc, pages }, changedPageIds: [...changedPages] };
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
      return { ok: true, doc: { ...doc, elements }, changedPageIds: [...changedPages] };
    }

    case "element.upsert": {
      const incoming = op.element;
      if (!doc.pages.some((p) => p.id === incoming.pageId)) {
        return fail("not_found", `Target page ${incoming.pageId} not found`);
      }
      const existing = doc.elements[incoming.id];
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
        createdBy = existing?.createdBy ?? shapeAuthorOf(actor.userId, actor.userName);
      }

      const nextElement: BoardElement = createdBy
        ? { ...incoming, createdBy }
        : incoming;

      const elements = { ...doc.elements, [nextElement.id]: nextElement };
      changedPages.add(nextElement.pageId);
      if (existing && existing.pageId !== nextElement.pageId) {
        changedPages.add(existing.pageId);
      }
      return { ok: true, doc: { ...doc, elements }, changedPageIds: [...changedPages] };
    }

    case "element.patch": {
      const existing = doc.elements[op.elementId];
      if (!existing) return fail("not_found", `Element ${op.elementId} not found`);
      const merged = { ...existing, ...op.patch, id: existing.id, type: existing.type };
      if (existing.createdBy) {
        merged.createdBy = existing.createdBy;
      } else {
        delete merged.createdBy;
      }
      const parsed = v.safeParse(boardElementSchema, merged);
      if (!parsed.success) {
        return fail("invalid", parsed.issues[0]?.message ?? "Invalid element patch");
      }
      const next = parsed.output;
      if (!doc.pages.some((p) => p.id === next.pageId)) {
        return fail("not_found", `Target page ${next.pageId} not found`);
      }
      const elements = { ...doc.elements, [next.id]: next };
      changedPages.add(next.pageId);
      if (existing.pageId !== next.pageId) changedPages.add(existing.pageId);
      return { ok: true, doc: { ...doc, elements }, changedPageIds: [...changedPages] };
    }

    case "element.delete": {
      const elements = { ...doc.elements };
      let removedAny = false;
      for (const id of op.elementIds) {
        const existing = elements[id];
        if (existing) {
          changedPages.add(existing.pageId);
          delete elements[id];
          removedAny = true;
        }
      }
      if (!removedAny) {
        return { ok: true, doc, changedPageIds: [] };
      }
      return { ok: true, doc: { ...doc, elements }, changedPageIds: [...changedPages] };
    }

    case "asset.upsert": {
      const asset: BoardAsset = op.asset;
      const assets = { ...doc.assets, [asset.id]: asset };
      return { ok: true, doc: { ...doc, assets }, changedPageIds: [...changedPages] };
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
      return { ok: true, doc: { ...doc, nav }, changedPageIds: [...changedPages] };
    }
  }
}

/**
 * Apply any `BoardOp` (atomic or transactional `batch`) cleanly against `doc`.
 * Batches are all-or-nothing: if any sub-op fails, the original `doc` is
 * untouched and the failure reason is returned.
 */
export function applyBoardOp(
  doc: BoardDocument,
  op: BoardOp,
  actor: OpActor | null = null,
): ApplyOpResult {
  const changedPages = new Set<PageId>();
  if (op.op !== "batch") {
    return applyAtomicOp(doc, op, actor, changedPages);
  }
  let current = doc;
  for (const subOp of op.ops) {
    const res = applyAtomicOp(current, subOp, actor, changedPages);
    if (!res.ok) return res;
    current = res.doc;
  }
  return { ok: true, doc: current, changedPageIds: [...changedPages] };
}

/**
 * Compute an inverse `BoardOp` for local undo/redo given the document state
 * immediately *before* `op` was applied. Returns null for non-undoable ops
 * (like `nav.set`, `asset.upsert`, or `page.delete`).
 */
export function invertBoardOp(before: BoardDocument, op: BoardOp): BoardOp | null {
  if (op.op === "batch") {
    const inverseOps: AtomicBoardOp[] = [];
    let cursor = before;
    const snapshots: Array<{ prev: BoardDocument; sub: AtomicBoardOp }> = [];
    for (const sub of op.ops) {
      snapshots.push({ prev: cursor, sub });
      const applied = applyAtomicOp(cursor, sub, null, new Set());
      if (!applied.ok) return null;
      cursor = applied.doc;
    }
    for (let i = snapshots.length - 1; i >= 0; i -= 1) {
      const inv = invertAtomicOp(snapshots[i].prev, snapshots[i].sub);
      if (inv) inverseOps.push(inv);
    }
    if (inverseOps.length === 0) return null;
    return inverseOps.length === 1 ? inverseOps[0] : { op: "batch", ops: inverseOps };
  }
  return invertAtomicOp(before, op);
}

function invertAtomicOp(before: BoardDocument, op: AtomicBoardOp): AtomicBoardOp | null {
  switch (op.op) {
    case "element.upsert": {
      const existing = before.elements[op.element.id];
      return existing
        ? { op: "element.upsert", element: existing }
        : { op: "element.delete", elementIds: [op.element.id] };
    }
    case "element.patch": {
      const existing = before.elements[op.elementId];
      return existing ? { op: "element.upsert", element: existing } : null;
    }
    case "element.delete": {
      const restored: AtomicBoardOp[] = [];
      for (const id of op.elementIds) {
        const existing = before.elements[id];
        if (existing) restored.push({ op: "element.upsert", element: existing });
      }
      if (restored.length === 0) return null;
      if (restored.length === 1) return restored[0];
      return null; // Handled via batch caller if multiple elements deleted
    }
    case "page.update": {
      const existing = before.pages.find((p) => p.id === op.pageId);
      if (!existing) return null;
      return {
        op: "page.update",
        pageId: existing.id,
        patch: {
          name: existing.name,
          background: existing.background,
          width: existing.width,
          height: existing.height,
          meta: existing.meta ?? null,
        },
      };
    }
    case "page.clear":
    case "page.insert":
    case "page.delete":
    case "page.reorder":
    case "asset.upsert":
    case "nav.set":
      return null;
  }
}

/**
 * Full inverse including multi-element deletes and `page.clear` (which invert
 * into a `batch` of `element.upsert` ops).
 */
export function invertBoardOpFull(before: BoardDocument, op: BoardOp): BoardOp | null {
  if (op.op === "element.delete") {
    const ops: AtomicBoardOp[] = [];
    for (const id of op.elementIds) {
      const existing = before.elements[id];
      if (existing) ops.push({ op: "element.upsert", element: existing });
    }
    if (ops.length === 0) return null;
    return ops.length === 1 ? ops[0] : { op: "batch", ops };
  }
  if (op.op === "page.clear") {
    const keepBackground = op.keepBackground ?? true;
    const ops: AtomicBoardOp[] = [];
    for (const el of Object.values(before.elements)) {
      const dropped = el.pageId === op.pageId && !(keepBackground && el.type === "image" && el.isPageBackground);
      if (dropped) ops.push({ op: "element.upsert", element: el });
    }
    if (ops.length === 0) return null;
    return ops.length === 1 ? ops[0] : { op: "batch", ops };
  }
  return invertBoardOp(before, op);
}

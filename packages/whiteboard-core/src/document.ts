import * as v from "valibot";
import { WHITEBOARD_CONFIG } from "./config.ts";
import { isFractionalIndex, type FractionalIndex } from "./fractional-index.ts";
import { richTextDocSchema, richTextToPlainText } from "./math/rich-text.ts";
import { DEFAULT_PAGE_BACKGROUND, pageBackgroundSchema, type PageBackground } from "./page-background.ts";
import { MAX_SHAPE_AUTHOR_NAME_LENGTH, type ShapeAuthor } from "./shape-author.ts";
import { whiteboardAssetKeyOfSrc } from "./whiteboard-asset-key.ts";

// --- Identifiers & safety guards --------------------------------------------

const ID_PATTERN = /^[A-Za-z0-9_:-]{1,128}$/;
const UNSAFE_KEYS = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
  ...Object.getOwnPropertyNames(Object.prototype),
]);

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type PageId = string;
export type ElementId = string;
export type AssetId = string;

export function isValidId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value) && !UNSAFE_KEYS.has(value);
}

/**
 * Single authoritative nesting-depth limit shared across op ingress
 * (`element.upsert`, `element.patch`) and snapshot validation (`validateBoardDocument`).
 * Sized comfortably above the rich-text schema's 32 logical levels (each node adds
 * object + `content` array = 2 JSON levels, plus document/element wrapper levels)
 * so any accepted op is guaranteed to survive save and reload.
 */
export const MAX_DOCUMENT_DEPTH = 96;

/** Reject prototype-pollution keys anywhere in an untrusted JSON value. */
export function hasUnsafeObjectKeyDeep(value: unknown, maxDepth = MAX_DOCUMENT_DEPTH): boolean {
  const stack: Array<{ val: unknown; depth: number }> = [{ val: value, depth: 0 }];
  while (stack.length > 0) {
    const { val, depth } = stack.pop()!;
    if (depth > maxDepth) return true;
    if (!val || typeof val !== "object") continue;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i += 1) {
        stack.push({ val: val[i], depth: depth + 1 });
      }
      continue;
    }
    const keys = Object.keys(val);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (UNSAFE_KEYS.has(k)) return true;
      stack.push({ val: (val as Record<string, unknown>)[k], depth: depth + 1 });
    }
  }
  return false;
}

const idSchema = v.custom<string>(isValidId, "Invalid identifier");
const finiteNumber = v.pipe(v.number(), v.finite());
const positiveDim = v.pipe(
  v.number(),
  v.finite(),
  v.minValue(1),
  v.maxValue(WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION),
);
const opacitySchema = v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1));
const colorSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(32));
const zIndexSchema = v.custom<FractionalIndex>(isFractionalIndex, "Invalid zIndex");

const safeMetaSchema: v.GenericSchema<unknown, Record<string, JsonValue>> = v.pipe(
  v.record(v.string(), v.unknown()),
  v.check((meta) => !hasUnsafeObjectKeyDeep(meta, 8), "Unsafe metadata key"),
) as v.GenericSchema<unknown, Record<string, JsonValue>>;

export const shapeAuthorSchema: v.GenericSchema<unknown, ShapeAuthor> = v.strictObject({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  name: v.pipe(v.string(), v.maxLength(MAX_SHAPE_AUTHOR_NAME_LENGTH)),
});

// --- Pages ------------------------------------------------------------------

export const pageSourceSchema = v.strictObject({
  fileId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  pageNumber: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  importId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
});

export type PageSource = v.InferOutput<typeof pageSourceSchema>;

export const pageRecordSchema = v.strictObject({
  id: idSchema,
  name: v.pipe(v.string(), v.maxLength(WHITEBOARD_CONFIG.MAX_PAGE_NAME_LENGTH)),
  width: v.pipe(
    v.number(),
    v.finite(),
    v.minValue(WHITEBOARD_CONFIG.MIN_PAGE_DIMENSION),
    v.maxValue(WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION),
  ),
  height: v.pipe(
    v.number(),
    v.finite(),
    v.minValue(WHITEBOARD_CONFIG.MIN_PAGE_DIMENSION),
    v.maxValue(WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION),
  ),
  background: pageBackgroundSchema,
  source: v.optional(pageSourceSchema),
  meta: v.optional(safeMetaSchema),
});

export type PageRecord = v.InferOutput<typeof pageRecordSchema>;

// --- Assets -----------------------------------------------------------------

export const boardAssetSchema = v.strictObject({
  id: idSchema,
  src: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(1024),
    v.check(
      (src) => src.startsWith("data:image/") || whiteboardAssetKeyOfSrc(src) !== null,
      "Asset src must be a canonical whiteboard asset path",
    ),
  ),
  mimeType: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  width: positiveDim,
  height: positiveDim,
  name: v.optional(v.pipe(v.string(), v.maxLength(256))),
});

export type BoardAsset = v.InferOutput<typeof boardAssetSchema>;

// --- Elements (5 clean primitives) ------------------------------------------

const baseElementFields = {
  id: idSchema,
  pageId: idSchema,
  zIndex: zIndexSchema,
  x: finiteNumber,
  y: finiteNumber,
  w: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION * 2)),
  h: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION * 2)),
  rotation: v.optional(finiteNumber, 0),
  locked: v.optional(v.boolean(), false),
  createdBy: v.optional(shapeAuthorSchema),
  meta: v.optional(safeMetaSchema),
};

/** `[x, y, pressure]` in element-local coordinates (relative to element `(x, y)`). */
export const strokePointSchema = v.strictTuple([
  finiteNumber,
  finiteNumber,
  v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1)),
]);
export type StrokePoint = v.InferOutput<typeof strokePointSchema>;

export const strokeElementSchema = v.strictObject({
  ...baseElementFields,
  type: v.literal("stroke"),
  tool: v.picklist(["pen", "highlighter"]),
  color: colorSchema,
  size: v.pipe(v.number(), v.finite(), v.minValue(0.5), v.maxValue(128)),
  opacity: opacitySchema,
  points: v.pipe(
    v.array(strokePointSchema),
    v.nonEmpty(),
    v.maxLength(WHITEBOARD_CONFIG.MAX_STROKE_POINTS),
  ),
});
export type StrokeElement = v.InferOutput<typeof strokeElementSchema>;

export const SHAPE_KINDS = [
  "rect",
  "ellipse",
  "diamond",
  "triangle",
  "line",
  "arrow",
  "sticky",
] as const;
export type ShapeKind = (typeof SHAPE_KINDS)[number];

export const DASH_STYLES = ["solid", "dashed", "dotted"] as const;
export type DashStyle = (typeof DASH_STYLES)[number];

export const elementBindingSchema = v.strictObject({
  elementId: idSchema,
  /** Normalized anchor on target element in [0, 1] x [0, 1]. */
  anchorX: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1)),
  anchorY: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1)),
});
export type ElementBinding = v.InferOutput<typeof elementBindingSchema>;

export const shapeElementSchema = v.strictObject({
  ...baseElementFields,
  type: v.literal("shape"),
  kind: v.picklist(SHAPE_KINDS),
  strokeColor: colorSchema,
  fillColor: v.pipe(v.string(), v.maxLength(32)),
  strokeWidth: v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(64)),
  dash: v.optional(v.picklist(DASH_STYLES), "solid"),
  opacity: opacitySchema,
  /** Local polyline points for `line` / `arrow` relative to `(x, y)`. */
  points: v.optional(
    v.pipe(
      v.array(v.strictTuple([finiteNumber, finiteNumber])),
      v.minLength(2),
      v.maxLength(WHITEBOARD_CONFIG.MAX_SHAPE_POINTS),
    ),
  ),
  startBinding: v.optional(v.nullable(elementBindingSchema)),
  endBinding: v.optional(v.nullable(elementBindingSchema)),
  bend: v.optional(finiteNumber),
  label: v.optional(richTextDocSchema),
  fontSize: v.optional(v.pipe(v.number(), v.finite(), v.minValue(10), v.maxValue(96))),
});
export type ShapeElement = v.InferOutput<typeof shapeElementSchema>;

export const TEXT_ALIGNS = ["left", "center", "right"] as const;
export type TextAlign = (typeof TEXT_ALIGNS)[number];

export const textElementSchema = v.strictObject({
  ...baseElementFields,
  type: v.literal("text"),
  content: richTextDocSchema,
  color: colorSchema,
  fontSize: v.pipe(v.number(), v.finite(), v.minValue(10), v.maxValue(96)),
  align: v.optional(v.picklist(TEXT_ALIGNS), "left"),
  autoHeight: v.optional(v.boolean(), true),
});
export type TextElement = v.InferOutput<typeof textElementSchema>;

export const imageElementSchema = v.strictObject({
  ...baseElementFields,
  type: v.literal("image"),
  assetId: idSchema,
  alt: v.optional(v.pipe(v.string(), v.maxLength(512))),
  opacity: opacitySchema,
  /** True for rasterized PDF pages locked underneath annotations. */
  isPageBackground: v.optional(v.boolean(), false),
});
export type ImageElement = v.InferOutput<typeof imageElementSchema>;

const tableCellSchema = v.pipe(v.string(), v.maxLength(WHITEBOARD_CONFIG.MAX_TABLE_CELL_LENGTH));
const tableGridSchema = v.pipe(
  v.array(v.pipe(v.array(tableCellSchema), v.minLength(1), v.maxLength(WHITEBOARD_CONFIG.MAX_TABLE_COLS))),
  v.minLength(1),
  v.maxLength(WHITEBOARD_CONFIG.MAX_TABLE_ROWS),
  v.check((rows) => {
    const cols = rows[0].length;
    return rows.every((row) => row.length === cols);
  }, "Table rows must have equal column counts"),
);

export const tableElementSchema = v.strictObject({
  ...baseElementFields,
  type: v.literal("table"),
  cells: tableGridSchema,
  headerRow: v.boolean(),
  color: colorSchema,
});
export type TableElement = v.InferOutput<typeof tableElementSchema>;

export const boardElementSchema = v.variant("type", [
  strokeElementSchema,
  shapeElementSchema,
  textElementSchema,
  imageElementSchema,
  tableElementSchema,
]);

export type BoardElement = v.InferOutput<typeof boardElementSchema>;
export type BoardElementType = BoardElement["type"];

// --- Navigation & Document --------------------------------------------------

export const boardNavigationSchema = v.strictObject({
  pageId: idSchema,
  presenterId: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(256))),
  roam: v.boolean(),
});

export type BoardNavigation = v.InferOutput<typeof boardNavigationSchema>;

export const boardDocumentSchema = v.pipe(
  v.strictObject({
    version: v.literal(1),
    pages: v.pipe(v.array(pageRecordSchema), v.minLength(1), v.maxLength(WHITEBOARD_CONFIG.MAX_PAGES)),
    elements: v.record(idSchema, boardElementSchema),
    assets: v.record(idSchema, boardAssetSchema),
    nav: boardNavigationSchema,
  }),
  v.check((doc) => {
    const pageIds = new Set<string>();
    for (const page of doc.pages) {
      if (pageIds.has(page.id)) return false;
      pageIds.add(page.id);
    }
    if (!pageIds.has(doc.nav.pageId)) return false;

    let totalElements = 0;
    const perPage = new Map<string, number>();
    for (const [key, el] of Object.entries(doc.elements)) {
      if (key !== el.id) return false;
      if (!pageIds.has(el.pageId)) return false;
      totalElements += 1;
      if (totalElements > WHITEBOARD_CONFIG.MAX_ELEMENTS_TOTAL) return false;
      const count = (perPage.get(el.pageId) ?? 0) + 1;
      if (count > WHITEBOARD_CONFIG.MAX_ELEMENTS_PER_PAGE) return false;
      perPage.set(el.pageId, count);
    }
    for (const [key, asset] of Object.entries(doc.assets)) {
      if (key !== asset.id) return false;
    }
    return true;
  }, "Board document referential or capacity invariant violated"),
);

export type BoardDocument = v.InferOutput<typeof boardDocumentSchema>;

// --- Helpers ----------------------------------------------------------------

export function createPageRecord(overrides: Partial<PageRecord> & { id: PageId }): PageRecord {
  return {
    name: overrides.name ?? "Page 1",
    width: overrides.width ?? WHITEBOARD_CONFIG.PAGE_WIDTH,
    height: overrides.height ?? WHITEBOARD_CONFIG.PAGE_HEIGHT,
    background: overrides.background ?? DEFAULT_PAGE_BACKGROUND,
    ...(overrides.source ? { source: overrides.source } : {}),
    ...(overrides.meta ? { meta: overrides.meta } : {}),
    id: overrides.id,
  };
}

export function createEmptyBoardDocument(firstPageId = "page_1", background: PageBackground = DEFAULT_PAGE_BACKGROUND): BoardDocument {
  const firstPage = createPageRecord({ id: firstPageId, name: "Page 1", background });
  return {
    version: 1,
    pages: [firstPage],
    elements: {},
    assets: {},
    nav: {
      pageId: firstPage.id,
      presenterId: null,
      roam: false,
    },
  };
}

/** Extract canonical plain text from any element (for Orb AI, recaps, and search). */
export function elementPlainText(element: BoardElement): string {
  switch (element.type) {
    case "text":
      return richTextToPlainText(element.content);
    case "shape":
      return element.label ? richTextToPlainText(element.label) : "";
    case "table":
      return element.cells
        .map((row) => row.map((cell) => cell.trim()).join(" | "))
        .filter((line) => line.replace(/[|\s]/g, "").length > 0)
        .join("\n");
    case "image":
      return element.alt?.trim() ?? "";
    case "stroke":
      return "";
  }
}

export const DEFAULT_TABLE_WIDTH = 320;
export const DEFAULT_TABLE_HEIGHT = 120;

/** Create a plain empty 3×3 table with a styled header row. */
export function createDefaultTableElement(params: {
  id: ElementId;
  pageId: PageId;
  zIndex: FractionalIndex;
  x: number;
  y: number;
  w?: number;
  h?: number;
  color?: string;
}): TableElement {
  return {
    id: params.id,
    type: "table",
    pageId: params.pageId,
    zIndex: params.zIndex,
    x: params.x,
    y: params.y,
    w: params.w ?? DEFAULT_TABLE_WIDTH,
    h: params.h ?? DEFAULT_TABLE_HEIGHT,
    rotation: 0,
    locked: false,
    cells: [
      ["", "", ""],
      ["", "", ""],
      ["", "", ""],
    ],
    headerRow: true,
    color: params.color ?? "#111827",
  };
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function elementBounds(element: BoardElement): Rect {
  return { x: element.x, y: element.y, w: element.w, h: element.h };
}

const pageElementsCache = new WeakMap<Record<ElementId, BoardElement>, Map<PageId, BoardElement[]>>();
const EMPTY_PAGE_ELEMENTS: BoardElement[] = [];

export function pageElements(doc: BoardDocument, pageId: PageId): BoardElement[] {
  let byPage = pageElementsCache.get(doc.elements);
  if (!byPage) {
    byPage = new Map<PageId, BoardElement[]>();
    for (const el of Object.values(doc.elements)) {
      let list = byPage.get(el.pageId);
      if (!list) {
        list = [];
        byPage.set(el.pageId, list);
      }
      list.push(el);
    }
    for (const list of byPage.values()) {
      list.sort((a, b) => (a.zIndex < b.zIndex ? -1 : a.zIndex > b.zIndex ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    pageElementsCache.set(doc.elements, byPage);
  }
  return byPage.get(pageId) ?? EMPTY_PAGE_ELEMENTS;
}

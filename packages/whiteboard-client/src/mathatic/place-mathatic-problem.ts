import {
  AssetRecordType,
  createShapeId,
  type Editor,
  type TLShapeId,
  type TLTextShape,
} from "tldraw";
import {
  formatMathaticProblemHeader,
  type MathaticLocale,
  type MathaticPaper,
  type MathaticProblemDetail,
  type MathaticProblemSummary,
} from "@orbmeet/whiteboard-core/mathatic-contract";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import { isPageFrameShape } from "@orbmeet/whiteboard-core/page-frame-model";
import type { PageTarget } from "@orbmeet/whiteboard-core/sync-commands";
import type { PageManager } from "../pages/page-manager";
import type { UploadFileFn } from "../assets/use-whiteboard-asset-store";
import { commitUploadBeforePublish } from "../assets/managed-upload";
import { readImageDimensionsFromFile } from "../assets/read-image-dimensions";
import {
  inferWhiteboardImageMimeTypeFromFileName,
  isSupportedWhiteboardImageMimeType,
  WHITEBOARD_MAX_IMAGE_BYTES,
} from "../assets/whiteboard-image";
import { maybeOptimizeImageForWhiteboard } from "../assets/import-image";
import { buildMathaticShapeMeta, isPageFrameEmpty } from "./mathatic-board-state";
import {
  buildMathaticHeaderRichText,
  buildMathaticRichText,
  parseMathaticHtml,
} from "./mathatic-content";
import type { MathaticProblemSource } from "./mathatic-source";

export type MathaticPlacementMode = "current" | "new-page";
export type MathaticInsertPart = "statement" | "answer" | "solution";

export interface PlaceMathaticProblemOptions {
  editor: Editor;
  pageManager: PageManager;
  currentPage: number;
  problem: MathaticProblemDetail;
  placement: MathaticPlacementMode;
  part: MathaticInsertPart;
  source: MathaticProblemSource;
  uploadFile?: UploadFileFn;
  addPageAfter?: (afterPageNumber: number) => Promise<PageTarget | null>;
  onPagesChanged?: () => void;
  onPageChange?: (pageNumber: number) => void;
  /** Keep the user's current drawing tool active instead of switching to Select. */
  preserveTool?: boolean;
  signal?: AbortSignal;
}

export interface PlaceMathaticProblemResult {
  pageNumber: number;
  shapeIds: TLShapeId[];
  figuresImported: number;
  figuresFailed: number;
}

export interface PlaceMathaticPaperOptions {
  editor: Editor;
  pageManager: PageManager;
  currentPage: number;
  paper: MathaticPaper;
  problems: MathaticProblemSummary[];
  locale: MathaticLocale;
  source: MathaticProblemSource;
  uploadFile?: UploadFileFn;
  addPageAfter?: (afterPageNumber: number) => Promise<PageTarget | null>;
  onPagesChanged?: () => void;
  onPageChange?: (pageNumber: number) => void;
  onProgress?: (placed: number, total: number) => void;
  signal?: AbortSignal;
}

export interface PlaceMathaticPaperResult {
  firstPageNumber: number;
  lastPageNumber: number;
  problemsPlaced: number;
  figuresFailed: number;
}

const PAGE_TOP_MARGIN = 52;
const SECTION_GAP = 14;
const HEADER_GAP = 8;
const FIGURE_GAP = 18;
const MAX_FIGURE_HEIGHT = 360;
const SVG_RASTER_MAX_EDGE = 1600;

function waitForFrameInStore(
  editor: Editor,
  frameId: TLShapeId,
  signal?: AbortSignal,
  timeoutMs = 5_000,
): Promise<boolean> {
  if (editor.getShape(frameId)) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (found: boolean) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(found);
    };
    const onAbort = () => finish(false);
    const unsubscribe = editor.store.listen(
      () => {
        if (editor.getShape(frameId)) finish(true);
      },
      { source: "all", scope: "document" },
    );
    const timer = setTimeout(() => finish(Boolean(editor.getShape(frameId))), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (editor.getShape(frameId)) finish(true);
  });
}

async function resolveTargetFrame(options: {
  editor: Editor;
  pageManager: PageManager;
  currentPage: number;
  placement: MathaticPlacementMode;
  addPageAfter?: (afterPageNumber: number) => Promise<PageTarget | null>;
  onPagesChanged?: () => void;
  signal?: AbortSignal;
}): Promise<{ frameId: TLShapeId; pageNumber: number; isFreshPage: boolean }> {
  const { editor, pageManager, currentPage, placement, addPageAfter, onPagesChanged, signal } =
    options;
  const pages = pageManager.getPages();

  if (placement === "new-page") {
    const afterNumber = pages.length > 0 ? Math.min(Math.max(1, currentPage), pages.length) : 0;
    if (addPageAfter) {
      const target = await addPageAfter(afterNumber);
      signal?.throwIfAborted();
      if (!target) {
        throw new Error("Could not add a new page");
      }
      const frameId = target.pageId as TLShapeId;
      const appeared = await waitForFrameInStore(editor, frameId, signal);
      signal?.throwIfAborted();
      if (!appeared) {
        throw new Error("New whiteboard page did not arrive in time");
      }
      onPagesChanged?.();
      return { frameId, pageNumber: target.pageNumber, isFreshPage: true };
    }
    const inserted = pageManager.insertPagesAt(afterNumber, 1);
    const frameId = inserted[0];
    if (!frameId) {
      throw new Error("Could not create a new page");
    }
    onPagesChanged?.();
    return { frameId, pageNumber: afterNumber + 1, isFreshPage: true };
  }

  if (pages.length === 0) {
    const frameId = pageManager.createPage();
    if (!frameId) throw new Error("Could not create page");
    onPagesChanged?.();
    return { frameId, pageNumber: 1, isFreshPage: true };
  }

  const clamped = Math.min(Math.max(1, currentPage), pages.length);
  return { frameId: pages[clamped - 1].id, pageNumber: clamped, isFreshPage: false };
}

function computeStartY(
  editor: Editor,
  frameId: TLShapeId,
  frameY: number,
  frameHeight: number,
  isFreshPage: boolean,
): number {
  if (isFreshPage) return PAGE_TOP_MARGIN;
  const children = editor.getSortedChildIdsForParent(frameId);
  if (children.length === 0) return PAGE_TOP_MARGIN;

  let lowestBottom = 0;
  for (const childId of children) {
    const bounds = editor.getShapePageBounds(childId);
    if (!bounds) continue;
    const localBottom = bounds.maxY - frameY;
    if (localBottom > lowestBottom) lowestBottom = localBottom;
  }

  if (lowestBottom > 0 && lowestBottom + 32 < frameHeight - 160) {
    return Math.round(lowestBottom + 32);
  }

  const viewport = editor.getViewportPageBounds();
  const preferred = viewport.y - frameY + 48;
  return Math.round(Math.max(PAGE_TOP_MARGIN, Math.min(frameHeight - 180, preferred)));
}

function measureShapeHeight(editor: Editor, id: TLShapeId, fallback: number): number {
  const bounds = editor.getShapePageBounds(id);
  return bounds && Number.isFinite(bounds.h) && bounds.h > 0 ? Math.ceil(bounds.h) : fallback;
}

async function rasterizeSvgToPng(file: File): Promise<File> {
  const svgUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("Could not decode SVG diagram"));
      element.src = svgUrl;
    });
    const naturalW = img.naturalWidth || 640;
    const naturalH = img.naturalHeight || 400;
    const scale = Math.min(2, SVG_RASTER_MAX_EDGE / Math.max(naturalW, naturalH, 1));
    const width = Math.max(1, Math.round(naturalW * scale));
    const height = Math.max(1, Math.round(naturalH * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas context unavailable for SVG diagram");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((result) => resolve(result), "image/png"),
    );
    if (!blob) throw new Error("Could not encode diagram image");
    const pngName = file.name.replace(/\.svg$/i, "") + ".png";
    return new File([blob], pngName, { type: "image/png" });
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

async function prepareFigureFile(rawFile: File): Promise<{ file: File; width: number; height: number }> {
  let file = rawFile;
  if (file.type === "image/svg+xml" || /\.svg$/i.test(file.name)) {
    file = await rasterizeSvgToPng(file);
  } else if (!isSupportedWhiteboardImageMimeType(file.type)) {
    const inferred = inferWhiteboardImageMimeTypeFromFileName(file.name);
    if (!inferred) {
      throw new Error(`Unsupported figure format: ${file.type || file.name}`);
    }
    file = new File([file], file.name, { type: inferred });
  }

  if (file.size > WHITEBOARD_MAX_IMAGE_BYTES) {
    throw new Error("Diagram image exceeds the 10MB upload limit");
  }

  const dims = await readImageDimensionsFromFile(file);
  const width = dims?.width && dims.width > 0 ? dims.width : 600;
  const height = dims?.height && dims.height > 0 ? dims.height : 400;
  return maybeOptimizeImageForWhiteboard(file, width, height);
}

async function uploadAndPlaceFigure(options: {
  editor: Editor;
  frameId: TLShapeId;
  frameWidth: number;
  marginX: number;
  y: number;
  rawFile: File;
  uploadFile: UploadFileFn;
  signal?: AbortSignal;
}): Promise<{ shapeId: TLShapeId; height: number }> {
  const { editor, frameId, frameWidth, marginX, y, rawFile, uploadFile, signal } = options;
  const { file, width, height } = await prepareFigureFile(rawFile);
  signal?.throwIfAborted();

  const managedUpload = await uploadFile(file, signal);
  if (signal?.aborted) {
    await managedUpload.rollback().catch(() => {});
    signal.throwIfAborted();
  }

  const maxW = Math.max(200, (frameWidth - marginX * 2) * 0.72);
  const scale = Math.min(1, maxW / width, MAX_FIGURE_HEIGHT / height);
  const placedW = Math.max(48, Math.round(width * scale));
  const placedH = Math.max(48, Math.round(height * scale));
  const placedX = Math.round((frameWidth - placedW) / 2);

  const assetId = AssetRecordType.createId();
  const shapeId = createShapeId();
  const asset = AssetRecordType.create({
    id: assetId,
    type: "image",
    typeName: "asset",
    props: {
      name: file.name,
      src: managedUpload.url,
      w: width,
      h: height,
      mimeType: file.type,
      isAnimated: false,
      fileSize: file.size,
    },
    meta: {},
  });

  try {
    await commitUploadBeforePublish(managedUpload, () => {
      signal?.throwIfAborted();
      editor.run(() => {
        editor.createAssets([asset]);
        editor.createShape({
          id: shapeId,
          type: "image",
          parentId: frameId,
          x: placedX,
          y,
          props: {
            assetId,
            w: placedW,
            h: placedH,
          },
        });
      });
    });
  } catch (error) {
    if (editor.getShape(shapeId)) editor.deleteShape(shapeId);
    if (editor.getAsset(assetId)) editor.deleteAssets([assetId]);
    throw error;
  }

  return { shapeId, height: placedH };
}

function sectionLabel(part: MathaticInsertPart, locale: MathaticLocale): string {
  if (part === "answer") return locale === "bn" ? "উত্তর" : "Answer";
  if (part === "solution") return locale === "bn" ? "সমাধান" : "Solution";
  return "";
}

/**
 * Places a Mathatic problem (statement, answer, or solution) onto the whiteboard
 * as editable text shapes with rendered KaTeX inline math, plus any diagrams.
 */
export async function placeMathaticProblemOnWhiteboard(
  options: PlaceMathaticProblemOptions,
): Promise<PlaceMathaticProblemResult> {
  const {
    editor,
    pageManager,
    currentPage,
    problem,
    placement,
    part,
    source,
    uploadFile,
    addPageAfter,
    onPagesChanged,
    onPageChange,
    preserveTool = false,
    signal,
  } = options;

  signal?.throwIfAborted();

  const { frameId, pageNumber, isFreshPage } = await resolveTargetFrame({
    editor,
    pageManager,
    currentPage,
    placement,
    addPageAfter,
    onPagesChanged,
    signal,
  });

  const frame = editor.getShape(frameId);
  if (!frame || !isPageFrameShape(frame)) {
    throw new Error("Target whiteboard page not found");
  }

  const frameWidth = frame.props.w;
  const frameHeight = frame.props.h;
  const marginX = Math.round(Math.min(64, Math.max(32, frameWidth * 0.06)));
  const contentWidth = Math.max(320, frameWidth - marginX * 2);

  const displayLang = part === "solution" && problem.solutionLang ? problem.solutionLang : problem.lang;
  const baseHeader = formatMathaticProblemHeader(problem.paper, problem.number, displayLang);
  const label = sectionLabel(part, displayLang);
  const headerText = label ? `${baseHeader} · ${label}` : baseHeader;
  const shapeMeta = buildMathaticShapeMeta(problem, part, displayLang);

  const targetHtml =
    part === "answer"
      ? problem.answerHtml
      : part === "solution"
        ? problem.solutionHtml
        : problem.statementHtml;

  if (!targetHtml?.trim()) {
    throw new Error(`No ${part} is available for this problem`);
  }

  const bodyBlocks = parseMathaticHtml(targetHtml);
  const bodyRichText = buildMathaticRichText(bodyBlocks);
  const noteRichText =
    part === "statement" && problem.noteHtml?.trim()
      ? buildMathaticRichText(parseMathaticHtml(problem.noteHtml), {
          heading: displayLang === "bn" ? "দ্রষ্টব্য:" : "Note:",
          italic: true,
        })
      : null;

  const createdIds: TLShapeId[] = [];
  let cursorY = computeStartY(editor, frameId, frame.y, frameHeight, isFreshPage);

  editor.markHistoryStoppingPoint("insert mathatic problem");
  editor.run(() => {
    const headerId = createShapeId();
    editor.createShape<TLTextShape>({
      id: headerId,
      type: "text",
      parentId: frameId,
      x: marginX,
      y: cursorY,
      meta: { mathatic: shapeMeta },
      props: {
        richText: buildMathaticHeaderRichText(headerText),
        color: "blue",
        size: "s",
        font: "sans",
        textAlign: "start",
        autoSize: false,
        w: contentWidth,
      },
    });
    createdIds.push(headerId);
    cursorY += measureShapeHeight(editor, headerId, 28) + HEADER_GAP;

    const bodyId = createShapeId();
    editor.createShape<TLTextShape>({
      id: bodyId,
      type: "text",
      parentId: frameId,
      x: marginX,
      y: cursorY,
      meta: { mathatic: shapeMeta },
      props: {
        richText: bodyRichText,
        color: "black",
        size: "m",
        font: "sans",
        textAlign: "start",
        autoSize: false,
        w: contentWidth,
      },
    });
    createdIds.push(bodyId);
    cursorY += measureShapeHeight(editor, bodyId, 120) + SECTION_GAP;

    if (noteRichText) {
      const noteId = createShapeId();
      editor.createShape<TLTextShape>({
        id: noteId,
        type: "text",
        parentId: frameId,
        x: marginX,
        y: cursorY,
        meta: { mathatic: shapeMeta },
        props: {
          richText: noteRichText,
          color: "grey",
          size: "s",
          font: "sans",
          textAlign: "start",
          autoSize: false,
          w: contentWidth,
        },
      });
      createdIds.push(noteId);
      cursorY += measureShapeHeight(editor, noteId, 44) + SECTION_GAP;
    }
  });

  const figures =
    part === "statement"
      ? problem.figures
      : part === "solution"
        ? problem.solutionFigures
        : [];
  let figuresImported = 0;
  let figuresFailed = 0;

  if (figures.length > 0 && uploadFile) {
    cursorY += FIGURE_GAP - SECTION_GAP;
    for (const figure of figures) {
      if (signal?.aborted) break;
      try {
        const rawFile = await source.fetchFigureFile(figure.src, signal);
        const placed = await uploadAndPlaceFigure({
          editor,
          frameId,
          frameWidth,
          marginX,
          y: cursorY,
          rawFile,
          uploadFile,
          signal,
        });
        createdIds.push(placed.shapeId);
        cursorY += placed.height + FIGURE_GAP;
        figuresImported += 1;
      } catch (error) {
        if (signal?.aborted) throw error;
        figuresFailed += 1;
      }
    }
  }

  if (placement === "new-page") {
    onPageChange?.(pageNumber);
  }

  if (!preserveTool) {
    const activeTool = editor.getCurrentToolId();
    if (activeTool !== "draw") {
      editor.setCurrentTool("select");
      if (createdIds.length > 0) {
        editor.setSelectedShapes(createdIds);
      }
    }
  }

  return {
    pageNumber,
    shapeIds: createdIds,
    figuresImported,
    figuresFailed,
  };
}

/**
 * Places every problem from a Mathatic paper sequentially (one question per page).
 * Reuses the current page for the first question if it is completely empty;
 * otherwise inserts new pages starting right after the current page.
 */
export async function placeMathaticPaperOnWhiteboard(
  options: PlaceMathaticPaperOptions,
): Promise<PlaceMathaticPaperResult> {
  const {
    editor,
    pageManager,
    currentPage,
    paper,
    problems,
    locale,
    source,
    uploadFile,
    addPageAfter,
    onPagesChanged,
    onPageChange,
    onProgress,
    signal,
  } = options;

  if (problems.length === 0) {
    throw new Error("This paper has no problems to import");
  }

  const pages = pageManager.getPages();
  const clampedCurrent = pages.length > 0 ? Math.min(Math.max(1, currentPage), pages.length) : 1;
  const currentFrame = pages.length > 0 ? pages[clampedCurrent - 1] : null;
  const reuseCurrentPage = currentFrame ? isPageFrameEmpty(editor, currentFrame.id) : true;
  const newPagesNeeded = Math.max(0, problems.length - (reuseCurrentPage ? 1 : 0));
  if (pages.length + newPagesNeeded > WHITEBOARD_CONFIG.MAX_PAGES) {
    const remaining = Math.max(0, WHITEBOARD_CONFIG.MAX_PAGES - pages.length);
    throw new Error(
      `This paper needs ${newPagesNeeded} new page${newPagesNeeded === 1 ? "" : "s"}, but this board only has room for ${remaining} more (max ${WHITEBOARD_CONFIG.MAX_PAGES}).`,
    );
  }

  let cursorPage = clampedCurrent;
  let firstPageNumber = clampedCurrent;
  let figuresFailed = 0;
  let problemsPlaced = 0;

  for (let i = 0; i < problems.length; i += 1) {
    signal?.throwIfAborted();
    const summary = problems[i];
    onProgress?.(i + 1, problems.length);

    const detail = await source.getProblem(
      {
        id: summary.problemId,
        paper: paper.id,
        number: summary.number,
        lang: locale,
        includeAnswer: false,
        includeSolution: false,
      },
      signal,
    );
    signal?.throwIfAborted();

    const placement: MathaticPlacementMode = i === 0 && reuseCurrentPage ? "current" : "new-page";
    const result = await placeMathaticProblemOnWhiteboard({
      editor,
      pageManager,
      currentPage: cursorPage,
      problem: detail,
      placement,
      part: "statement",
      source,
      uploadFile,
      addPageAfter,
      onPagesChanged,
      preserveTool: true,
      signal,
    });

    if (i === 0) {
      firstPageNumber = result.pageNumber;
    }
    cursorPage = result.pageNumber;
    figuresFailed += result.figuresFailed;
    problemsPlaced += 1;
  }

  onPageChange?.(firstPageNumber);

  return {
    firstPageNumber,
    lastPageNumber: cursorPage,
    problemsPlaced,
    figuresFailed,
  };
}

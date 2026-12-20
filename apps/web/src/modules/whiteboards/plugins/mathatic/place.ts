import {
  pageElements,
  type BoardAsset,
  type BoardElement,
  type ImageElement,
  type PageId,
  type PageRecord,
  type TextElement,
} from "@orbmeet/whiteboard-core/document";
import { isDarkPageBackground } from "@orbmeet/whiteboard-core/page-background";
import type { BoardController, WhiteboardUploadResult } from "@orbmeet/whiteboard-client/react";
import { isAbortError, type MathaticClient } from "./client";
import { estimateRichTextHeight, mathaticHtmlToRichText } from "./content";
import {
  formatMathaticProblemHeader,
  type MathaticFigure,
  type MathaticLocale,
  type MathaticProblemDetail,
} from "./contract";
import { serializeMathaticMeta, type MathaticElementMeta, type MathaticPart } from "./meta";

export type MathaticPlacementMode = "current" | "new";
export type MathaticUploadImageFn = (blob: Blob, fileName?: string) => Promise<WhiteboardUploadResult>;

const MARGIN_X = 56;
const MARGIN_TOP = 40;
const FIGURE_GAP = 24;
const SINGLE_FIGURE_MAX_W = 340;
const SINGLE_FIGURE_MAX_H = 260;
const MULTI_FIGURE_MAX_H = 220;
const TEXT_FONT_SIZE = 20;
const PAGE_WAIT_TIMEOUT_MS = 6_000;

function waitForPage(controller: BoardController, pageId: PageId, signal?: AbortSignal): Promise<PageRecord | null> {
  const existing = controller.document.pages.find((p) => p.id === pageId);
  if (existing) return Promise.resolve(existing);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (page: PageRecord | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener("abort", onAbort);
      resolve(page);
    };
    const onAbort = () => finish(null);
    const unsubscribe = controller.subscribe(() => {
      const found = controller.document.pages.find((p) => p.id === pageId);
      if (found) finish(found);
    });
    const timer = window.setTimeout(() => {
      finish(controller.document.pages.find((p) => p.id === pageId) ?? null);
    }, PAGE_WAIT_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function findNextVerticalAnchor(elements: readonly BoardElement[], pageHeight: number): number {
  let maxBottom = 0;
  for (const el of elements) {
    if (el.type === "image" && el.isPageBackground) continue;
    maxBottom = Math.max(maxBottom, el.y + el.h);
  }
  if (maxBottom <= 0) return MARGIN_TOP;
  return Math.min(Math.max(MARGIN_TOP, Math.round(maxBottom + 28)), Math.max(MARGIN_TOP, pageHeight - 160));
}

function fitAspect(natW: number, natH: number, maxW: number, maxH: number): { w: number; h: number } {
  const safeW = Math.max(1, natW);
  const safeH = Math.max(1, natH);
  const scale = Math.min(1, maxW / safeW, maxH / safeH);
  return {
    w: Math.max(48, Math.round(safeW * scale)),
    h: Math.max(48, Math.round(safeH * scale)),
  };
}

function partHeader(
  detail: MathaticProblemDetail,
  part: MathaticPart,
  locale: MathaticLocale,
): string {
  const base = formatMathaticProblemHeader(detail.paper, detail.number, locale);
  if (part === "answer") {
    return locale === "bn" ? `${base} · উত্তর` : `${base} · Answer`;
  }
  if (part === "solution") {
    return locale === "bn" ? `${base} · সমাধান` : `${base} · Solution`;
  }
  return base;
}

export interface PlaceMathaticProblemOptions {
  controller: BoardController;
  client: MathaticClient;
  uploadImage?: MathaticUploadImageFn;
  detail: MathaticProblemDetail;
  locale: MathaticLocale;
  part?: MathaticPart;
  targetMode?: MathaticPlacementMode;
  signal?: AbortSignal;
}

export interface PlaceMathaticProblemResult {
  ok: boolean;
  pageId: PageId | null;
  failedFigures: number;
}

/**
 * Places a Mathatic problem (statement + diagrams), answer, or solution onto
 * either the current whiteboard page or a newly created page.
 */
export async function placeMathaticProblem({
  controller,
  client,
  uploadImage,
  detail,
  locale,
  part = "problem",
  targetMode = "current",
  signal,
}: PlaceMathaticProblemOptions): Promise<PlaceMathaticProblemResult> {
  if (!controller.canMutate) {
    controller.showToast("Whiteboard edit access is required", "error");
    return { ok: false, pageId: null, failedFigures: 0 };
  }

  const bodyHtml =
    part === "answer"
      ? detail.answerHtml
      : part === "solution"
        ? detail.solutionHtml
        : detail.statementHtml;
  const noteHtml = part === "problem" ? detail.noteHtml : null;
  const figures: readonly MathaticFigure[] =
    part === "problem"
      ? detail.figures
      : part === "solution"
        ? detail.solutionFigures
        : [];

  if (!bodyHtml?.trim() && figures.length === 0) {
    controller.showToast(
      part === "answer"
        ? "No answer available for this problem"
        : part === "solution"
          ? "No solution available for this problem"
          : "This problem has no statement content",
      "error",
    );
    return { ok: false, pageId: null, failedFigures: 0 };
  }

  const taskId = `mathatic_place_${Date.now()}`;
  const label = partHeader(detail, part, locale);
  controller.setProgressTask({ id: taskId, label: `Placing ${label}…` }, taskId);

  try {
    // 1. Download and upload any diagrams first so we fail cleanly before mutating pages.
    const uploadedFigures: Array<{
      figure: MathaticFigure;
      upload: WhiteboardUploadResult;
      mimeType: string;
      filename: string;
    }> = [];
    let failedFigures = 0;

    if (figures.length > 0 && uploadImage) {
      for (const figure of figures) {
        if (signal?.aborted) return { ok: false, pageId: null, failedFigures };
        try {
          const { blob, filename } = await client.fetchFigureBlob(figure.src, signal);
          if (signal?.aborted) return { ok: false, pageId: null, failedFigures };
          const upload = await uploadImage(blob, filename);
          uploadedFigures.push({
            figure,
            upload,
            mimeType: upload.mimeType || blob.type || "image/png",
            filename,
          });
        } catch (error) {
          if (isAbortError(error)) return { ok: false, pageId: null, failedFigures };
          failedFigures += 1;
        }
      }
    } else if (figures.length > 0) {
      failedFigures = figures.length;
    }

    if (signal?.aborted) return { ok: false, pageId: null, failedFigures };

    // 2. Resolve target page (create one after the active page if requested).
    let targetPage: PageRecord | null = null;
    if (targetMode === "new") {
      const activeIdx = controller.document.pages.findIndex((p) => p.id === controller.ui.activePageId);
      const afterPageNumber = activeIdx >= 0 ? activeIdx + 1 : controller.document.pages.length;
      const createdId = await controller.addPage(afterPageNumber);
      if (!createdId) {
        return { ok: false, pageId: null, failedFigures };
      }
      targetPage = await waitForPage(controller, createdId, signal);
    } else {
      targetPage =
        controller.document.pages.find((p) => p.id === controller.ui.activePageId)
        ?? controller.document.pages[0]
        ?? null;
    }

    if (!targetPage) {
      controller.showToast("Could not resolve target whiteboard page", "error");
      return { ok: false, pageId: null, failedFigures };
    }

    const existingOnPage = pageElements(controller.document, targetPage.id);
    const startY = targetMode === "new" ? MARGIN_TOP : findNextVerticalAnchor(existingOnPage, targetPage.height);
    const contentWidth = Math.max(320, targetPage.width - MARGIN_X * 2);
    const textColor = isDarkPageBackground(targetPage.background) ? "#f8fafc" : "#0f172a";

    const meta: MathaticElementMeta = {
      problemId: detail.problemId,
      paperId: detail.paper?.id ?? null,
      paperTitle: detail.paper?.title ?? null,
      category: detail.paper?.category ?? null,
      year: detail.paper?.year ?? null,
      round: detail.paper?.round ?? null,
      number: detail.number,
      lang: detail.lang,
      label: formatMathaticProblemHeader(detail.paper, detail.number, locale),
      part,
      hasAnswer: detail.hasAnswer,
      hasSolution: detail.hasSolution,
      url: detail.url,
      interactiveSrc: detail.figures.find((f) => f.interactiveSrc)?.interactiveSrc ?? null,
    };

    const serializedMeta = serializeMathaticMeta(meta);
    const richDoc = mathaticHtmlToRichText(label, bodyHtml, noteHtml);

    // Side-by-side layout when there's a single figure and plenty of horizontal room.
    const sideBySide = uploadedFigures.length === 1 && contentWidth >= 780;
    const textWidth = sideBySide
      ? contentWidth - SINGLE_FIGURE_MAX_W - FIGURE_GAP
      : contentWidth;
    const textHeight = estimateRichTextHeight(richDoc, textWidth, TEXT_FONT_SIZE);

    const elements: BoardElement[] = [];
    const assets: BoardAsset[] = [];
    const zIndices = controller.nextZIndices(targetPage.id, 1 + uploadedFigures.length);

    const textElementId = `mathatic_${crypto.randomUUID().slice(0, 12)}`;
    const textElement: TextElement = {
      id: textElementId,
      type: "text",
      pageId: targetPage.id,
      zIndex: zIndices[0],
      x: MARGIN_X,
      y: startY,
      w: textWidth,
      h: textHeight,
      rotation: 0,
      locked: false,
      content: richDoc,
      color: textColor,
      fontSize: TEXT_FONT_SIZE,
      align: "left",
      autoHeight: true,
      meta: { mathatic: serializedMeta },
    };
    elements.push(textElement);

    if (sideBySide) {
      const item = uploadedFigures[0];
      const sized = fitAspect(
        item.upload.width ?? 600,
        item.upload.height ?? 450,
        SINGLE_FIGURE_MAX_W,
        SINGLE_FIGURE_MAX_H,
      );
      const assetId = `asset_${crypto.randomUUID().slice(0, 12)}`;
      const imgId = `img_${crypto.randomUUID().slice(0, 12)}`;
      assets.push({
        id: assetId,
        src: item.upload.src,
        mimeType: item.mimeType,
        width: item.upload.width ?? sized.w,
        height: item.upload.height ?? sized.h,
        name: item.filename,
      });
      const imgEl: ImageElement = {
        id: imgId,
        type: "image",
        pageId: targetPage.id,
        zIndex: zIndices[1],
        x: MARGIN_X + textWidth + FIGURE_GAP,
        y: startY,
        w: sized.w,
        h: sized.h,
        rotation: 0,
        locked: false,
        assetId,
        alt: item.figure.alt || `${label} diagram`,
        opacity: 1,
        isPageBackground: false,
        meta: { mathatic: serializedMeta },
      };
      elements.push(imgEl);
    } else if (uploadedFigures.length > 0) {
      const perFigMaxW = Math.min(
        420,
        Math.floor((contentWidth - FIGURE_GAP * (uploadedFigures.length - 1)) / uploadedFigures.length),
      );
      let cursorX = MARGIN_X;
      const figY = Math.min(
        startY + textHeight + 18,
        Math.max(MARGIN_TOP, targetPage.height - MULTI_FIGURE_MAX_H - 24),
      );
      uploadedFigures.forEach((item, idx) => {
        const sized = fitAspect(
          item.upload.width ?? 600,
          item.upload.height ?? 450,
          perFigMaxW,
          MULTI_FIGURE_MAX_H,
        );
        const assetId = `asset_${crypto.randomUUID().slice(0, 12)}`;
        const imgId = `img_${crypto.randomUUID().slice(0, 12)}`;
        assets.push({
          id: assetId,
          src: item.upload.src,
          mimeType: item.mimeType,
          width: item.upload.width ?? sized.w,
          height: item.upload.height ?? sized.h,
          name: item.filename,
        });
        const imgEl: ImageElement = {
          id: imgId,
          type: "image",
          pageId: targetPage.id,
          zIndex: zIndices[1 + idx],
          x: cursorX,
          y: figY,
          w: sized.w,
          h: sized.h,
          rotation: 0,
          locked: false,
          assetId,
          alt: item.figure.alt || `${label} diagram`,
          opacity: 1,
          isPageBackground: false,
          meta: { mathatic: serializedMeta },
        };
        elements.push(imgEl);
        cursorX += sized.w + FIGURE_GAP;
      });
    }

    const inserted = controller.insertElements(elements, assets);
    if (!inserted) {
      controller.showToast("Could not place problem on the board", "error");
      return { ok: false, pageId: targetPage.id, failedFigures };
    }

    controller.navigateToPage(targetPage.id);
    controller.select(elements.map((e) => e.id));

    if (failedFigures > 0) {
      controller.showToast(
        `Placed problem, but ${failedFigures} diagram${failedFigures === 1 ? "" : "s"} could not be loaded`,
        "info",
      );
    }

    return { ok: true, pageId: targetPage.id, failedFigures };
  } finally {
    controller.setProgressTask(null, taskId);
  }
}

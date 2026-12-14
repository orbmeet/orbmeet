import type { BoardElement, StrokeElement } from "@orbmeet/whiteboard-core/document";
import { plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import {
  MATHINK_RECOGNIZE_PATH,
  mathInkRecognitionResponseSchema,
} from "@orbmeet/whiteboard-core/mathink-contract";
import type { BoardController, BoardPlugin } from "@orbmeet/whiteboard-client/react";
import { Wand2 } from "lucide-react";
import * as v from "valibot";

function isStroke(el: BoardElement): el is StrokeElement {
  return el.type === "stroke";
}

function rotatePoint(px: number, py: number, cx: number, cy: number, angle: number): [number, number] {
  if (!angle) return [px, py];
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const dx = px - cx;
  const dy = py - cy;
  return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
}

const activeControllers = new WeakSet<BoardController>();

/**
 * MathInk plugin — converts selected handwritten strokes (math equations or
 * messy handwritten text) into a clean unified rich-text + KaTeX math block.
 */
export function createMathInkPlugin(getToken: () => string): BoardPlugin {
  return {
    id: "mathink",
    selectionActions: [
      {
        id: "recognize-handwriting",
        label: "Clean up ink",
        icon: <Wand2 size={14} />,
        isVisible: (selected, controller) =>
          controller.canMutate && selected.length > 0 && selected.every(isStroke),
        onSelect: (selected, controller) => {
          const strokes = selected.filter(isStroke);
          if (strokes.length === 0) return;
          if (activeControllers.has(controller)) return;
          void recognizeAndReplace(strokes, getToken(), controller);
        },
      },
    ],
  };
}

async function recognizeAndReplace(
  strokes: readonly StrokeElement[],
  token: string,
  controller: BoardController,
): Promise<void> {
  if (activeControllers.has(controller)) return;
  activeControllers.add(controller);
  const taskId = `mathink_${Date.now()}`;
  controller.setProgressTask({ id: taskId, label: "Recognizing handwriting…" }, taskId);
  try {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    const payloadStrokes: Array<Array<[number, number]>> = [];
    for (const s of strokes) {
      const cx = s.x + s.w / 2;
      const cy = s.y + s.h / 2;
      const pts: Array<[number, number]> = [];
      for (const [px, py] of s.points) {
        const [ax, ay] = rotatePoint(s.x + px, s.y + py, cx, cy, s.rotation);
        minX = Math.min(minX, ax);
        minY = Math.min(minY, ay);
        maxX = Math.max(maxX, ax);
        maxY = Math.max(maxY, ay);
        pts.push([ax, ay]);
      }
      if (pts.length > 0) payloadStrokes.push(pts);
    }

    if (payloadStrokes.length === 0) {
      throw new Error("No ink points selected");
    }

    const res = await fetch(MATHINK_RECOGNIZE_PATH, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ strokes: payloadStrokes }),
      signal: AbortSignal.timeout(35_000),
    });
    if (!res.ok) {
      throw new Error(`Recognition failed (${res.status})`);
    }
    const parsed = v.safeParse(mathInkRecognitionResponseSchema, await res.json());
    if (!parsed.success) {
      throw new Error("Invalid recognition response");
    }

    const pageId = strokes[0].pageId;
    const currentDoc = controller.document;
    if (!currentDoc.pages.some((p) => p.id === pageId)) {
      controller.showToast("Target page was removed before recognition completed", "error");
      return;
    }
    const remainingIds = strokes
      .map((s) => s.id)
      .filter((id) => Object.hasOwn(currentDoc.elements, id));
    if (remainingIds.length === 0) {
      controller.showToast("Selected strokes were removed before recognition completed", "error");
      return;
    }

    const outputText = parsed.output.text?.trim() || `$${parsed.output.latex}$`;
    const textId = `txt_${crypto.randomUUID().slice(0, 12)}`;
    const width = Math.max(220, Math.min(720, Math.round(maxX - minX + 40)));
    const height = Math.max(48, Math.round(maxY - minY + 16));

    const replaced = controller.replaceElements(
      remainingIds,
      [
        {
          id: textId,
          type: "text",
          pageId,
          zIndex: controller.topZIndex(pageId),
          x: Math.round(minX),
          y: Math.round(minY),
          w: width,
          h: height,
          rotation: 0,
          locked: false,
          content: plainTextToRichText(outputText),
          color: strokes[0].color,
          fontSize: 22,
          align: "left",
          autoHeight: true,
        },
      ],
    );
    if (!replaced) {
      controller.showToast("Could not replace strokes on the board", "error");
    }
  } catch (error) {
    controller.showToast(
      error instanceof Error ? error.message : "Could not recognize handwriting",
      "error",
    );
  } finally {
    activeControllers.delete(controller);
    controller.setProgressTask(null, taskId);
  }
}

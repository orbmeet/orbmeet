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
  const taskId = `mathink_${Date.now()}`;
  controller.setProgressTask({ id: taskId, label: "Recognizing handwriting…" }, taskId);
  try {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    const payloadStrokes: Array<Array<[number, number]>> = [];
    for (const s of strokes) {
      const pts: Array<[number, number]> = [];
      for (const [px, py] of s.points) {
        const ax = s.x + px;
        const ay = s.y + py;
        minX = Math.min(minX, ax);
        minY = Math.min(minY, ay);
        maxX = Math.max(maxX, ax);
        maxY = Math.max(maxY, ay);
        pts.push([ax, ay]);
      }
      if (pts.length > 0) payloadStrokes.push(pts);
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

    const outputText = parsed.output.text?.trim() || `$${parsed.output.latex}$`;
    const pageId = strokes[0].pageId;
    const textId = `txt_${crypto.randomUUID().slice(0, 12)}`;
    const width = Math.max(220, Math.min(720, Math.round(maxX - minX + 40)));
    const height = Math.max(48, Math.round(maxY - minY + 16));

    controller.replaceElements(
      strokes.map((s) => s.id),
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
  } catch (error) {
    controller.showToast(
      error instanceof Error ? error.message : "Could not recognize handwriting",
      "error",
    );
  } finally {
    controller.setProgressTask(null, taskId);
  }
}

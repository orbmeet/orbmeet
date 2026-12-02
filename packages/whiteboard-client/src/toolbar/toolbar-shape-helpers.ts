import { createShapeId, type Editor, type TLParentId } from "tldraw";
import {
  DEFAULT_TABLE_COLS,
  DEFAULT_TABLE_HEIGHT,
  DEFAULT_TABLE_ROWS,
  DEFAULT_TABLE_WIDTH,
  TABLE_SHAPE_TYPE,
  type TableShapeProps,
} from "@orbmeet/whiteboard-core/table-shape-schema";
import {
  CODE_SHAPE_TYPE,
  createCodeShapeProps,
  DEFAULT_CODE_HEIGHT,
  DEFAULT_CODE_WIDTH,
  type CodeShapeProps,
} from "@orbmeet/whiteboard-core/code-shape-schema";
import { isPageFrameShape } from "@orbmeet/whiteboard-core/page-frame-model";

const PAGE_INSERT_PADDING = 24;

/** The shapes the toolbar creates and opens for editing straight away. */
type EditableShapeSpec =
  | { type: typeof TABLE_SHAPE_TYPE; props: TableShapeProps }
  | { type: typeof CODE_SHAPE_TYPE; props: CodeShapeProps };

function clampToFrameAxis(
  raw: number,
  shapeSize: number,
  frameSize: number,
  padding: number,
): number {
  const maxAllowed = frameSize - shapeSize;
  if (maxAllowed <= 0) return maxAllowed / 2;
  const pad = Math.min(padding, maxAllowed / 2);
  return Math.min(Math.max(raw, pad), maxAllowed - pad);
}

function createCenteredEditableShape(
  editor: Editor,
  options: EditableShapeSpec & {
    width: number;
    height: number;
    getVisibleViewportCenter?: () => { x: number; y: number } | null;
  },
) {
  const { type, width, height, props, getVisibleViewportCenter } = options;
  const center =
    getVisibleViewportCenter?.() ?? editor.getViewportPageBounds().center;

  // Parent the shape to whichever page frame contains the viewport center, or
  // fall back to the nearest page frame when the viewport center sits outside
  // all pages (e.g. a 1-page board pinned to the top on portrait phones/tablets
  // or zoomed-out desktops).
  let targetFrame: {
    id: TLParentId;
    x: number;
    y: number;
    w: number;
    h: number;
  } | null = null;
  let nearestDistSq = Number.POSITIVE_INFINITY;

  for (const shape of editor.getCurrentPageShapes()) {
    if (!isPageFrameShape(shape)) continue;
    const frameBounds = editor.getShapePageBounds(shape);
    const minX = frameBounds?.minX ?? shape.x;
    const minY = frameBounds?.minY ?? shape.y;
    const maxX = frameBounds?.maxX ?? shape.x + shape.props.w;
    const maxY = frameBounds?.maxY ?? shape.y + shape.props.h;
    const frameW = Math.max(0, maxX - minX);
    const frameH = Math.max(0, maxY - minY);

    if (
      frameBounds?.containsPoint?.(center) ??
      (center.x >= minX && center.x <= maxX && center.y >= minY && center.y <= maxY)
    ) {
      targetFrame = { id: shape.id, x: shape.x, y: shape.y, w: frameW, h: frameH };
      break;
    }

    const clampedX = Math.min(Math.max(center.x, minX), maxX);
    const clampedY = Math.min(Math.max(center.y, minY), maxY);
    const dx = center.x - clampedX;
    const dy = center.y - clampedY;
    const distSq = dx * dx + dy * dy;
    if (distSq < nearestDistSq) {
      nearestDistSq = distSq;
      targetFrame = { id: shape.id, x: shape.x, y: shape.y, w: frameW, h: frameH };
    }
  }

  let parentId: TLParentId = editor.getCurrentPageId();
  let x = center.x - width / 2;
  let y = center.y - height / 2;
  if (targetFrame) {
    parentId = targetFrame.id;
    x = clampToFrameAxis(x - targetFrame.x, width, targetFrame.w, PAGE_INSERT_PADDING);
    y = clampToFrameAxis(y - targetFrame.y, height, targetFrame.h, PAGE_INSERT_PADDING);
  }

  const id = createShapeId();
  editor.createShape({
    id,
    type,
    parentId,
    x,
    y,
    props,
  });

  editor.setCurrentTool("select");
  editor.setSelectedShapes([id]);
  // Defer entering edit mode until after the shape mounts so the inner
  // editor can receive focus reliably.
  queueMicrotask(() => {
    if (!editor.isDisposed && editor.getShape(id)) editor.setEditingShape(id);
  });
}

export function createCenteredTableShape(
  editor: Editor,
  getVisibleViewportCenter?: () => { x: number; y: number } | null,
) {
  createCenteredEditableShape(editor, {
    type: TABLE_SHAPE_TYPE,
    width: DEFAULT_TABLE_WIDTH,
    height: DEFAULT_TABLE_HEIGHT,
    props: {
      w: DEFAULT_TABLE_WIDTH,
      h: DEFAULT_TABLE_HEIGHT,
      headerRow: true,
      cells: Array.from({ length: DEFAULT_TABLE_ROWS }, () =>
        Array.from({ length: DEFAULT_TABLE_COLS }, () => ""),
      ),
    },
    getVisibleViewportCenter,
  });
}

export function createCenteredCodeShape(
  editor: Editor,
  getVisibleViewportCenter?: () => { x: number; y: number } | null,
) {
  createCenteredEditableShape(editor, {
    type: CODE_SHAPE_TYPE,
    width: DEFAULT_CODE_WIDTH,
    height: DEFAULT_CODE_HEIGHT,
    props: createCodeShapeProps(),
    getVisibleViewportCenter,
  });
}

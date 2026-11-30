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

/** The shapes the toolbar creates and opens for editing straight away. */
type EditableShapeSpec =
  | { type: typeof TABLE_SHAPE_TYPE; props: TableShapeProps }
  | { type: typeof CODE_SHAPE_TYPE; props: CodeShapeProps };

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

  // Parent the shape to whichever page frame contains the viewport center.
  let parentId: TLParentId = editor.getCurrentPageId();
  for (const shape of editor.getCurrentPageShapes()) {
    if (!isPageFrameShape(shape)) continue;
    const frameBounds = editor.getShapePageBounds(shape);
    if (frameBounds?.containsPoint(center)) {
      parentId = shape.id;
      break;
    }
  }

  let x = center.x - width / 2;
  let y = center.y - height / 2;
  if (parentId !== editor.getCurrentPageId()) {
    const parentShape = editor.getShape(parentId);
    if (parentShape) {
      x -= parentShape.x;
      y -= parentShape.y;
    }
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
    if (editor.getShape(id)) editor.setEditingShape(id);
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

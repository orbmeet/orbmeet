import { Box, type Editor, type TLParentId, type TLShapeId } from "tldraw";
import { isPageFrameShape } from "@orbmeet/whiteboard-core/page-frame-model";

export interface DrawableShapeEntry {
  id: TLShapeId;
  /** Only computed for top-level (unparented) shapes; frame children match by parentId. */
  bounds: Box | null;
  parentId: TLParentId;
}

export interface ExportFrameContent {
  shapeIds: TLShapeId[];
}

export function getDrawableShapeEntries(editor: Editor): DrawableShapeEntry[] {
  const entries: DrawableShapeEntry[] = [];
  for (const shape of editor.getCurrentPageShapesSorted()) {
    if (isPageFrameShape(shape)) continue;
    if (editor.getShape(shape.parentId)) {
      entries.push({ id: shape.id, bounds: null, parentId: shape.parentId });
      continue;
    }
    const bounds = editor.getShapePageBounds(shape.id);
    if (bounds) {
      entries.push({ id: shape.id, bounds, parentId: shape.parentId });
    }
  }
  return entries;
}

function boundsIntersect(a: Box, b: Box): boolean {
  return (
    a.x < b.x + b.w &&
    a.x + a.w > b.x &&
    a.y < b.y + b.h &&
    a.y + a.h > b.y
  );
}

export function getFrameExportContent(
  editor: Editor,
  frameId: TLShapeId,
  frameBounds: Box,
  entries?: DrawableShapeEntry[],
): ExportFrameContent {
  const shapeIds: TLShapeId[] = [];

  if (!entries && typeof editor.getSortedChildIdsForParent === "function") {
    for (const childId of editor.getSortedChildIdsForParent(frameId)) {
      shapeIds.push(childId);
    }
    const pageId = editor.getCurrentPageId?.();
    if (pageId) {
      for (const topId of editor.getSortedChildIdsForParent(pageId)) {
        const shape = editor.getShape(topId);
        if (!shape || isPageFrameShape(shape)) continue;
        const bounds = editor.getShapePageBounds(topId);
        if (bounds && boundsIntersect(bounds, frameBounds)) {
          shapeIds.push(topId);
        }
      }
    }
    return { shapeIds };
  }

  const list = entries ?? getDrawableShapeEntries(editor);
  for (const entry of list) {
    if (entry.parentId === frameId) {
      shapeIds.push(entry.id);
      continue;
    }

    // Descendants render with their top-level parent. Including them again by
    // page overlap duplicates grouped/frame content in multi-page exports.
    if (!entry.bounds || editor.getShape(entry.parentId)) continue;

    if (boundsIntersect(entry.bounds, frameBounds)) {
      shapeIds.push(entry.id);
    }
  }

  return { shapeIds };
}

export function forceRenderSingleFrameLikeShape(shapeIds: TLShapeId[]): TLShapeId[] {
  // tldraw treats an export of exactly one frame-like shape as "use this frame
  // only as bounds" and skips the frame's own SVG. Passing the id twice keeps
  // the exported shape set identical while ensuring custom page paper renders.
  return shapeIds.length === 1 ? [shapeIds[0], shapeIds[0]] : shapeIds;
}

export function collectShapeAndDescendantIds(
  editor: Editor,
  rootIds: readonly TLShapeId[],
): TLShapeId[] {
  if (typeof editor.getShapeAndDescendantIds === "function") {
    return [...editor.getShapeAndDescendantIds([...rootIds])];
  }
  const seen = new Set<TLShapeId>();
  const stack: TLShapeId[] = [...rootIds];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    if (typeof editor.getSortedChildIdsForParent === "function") {
      for (const childId of editor.getSortedChildIdsForParent(id)) {
        if (!seen.has(childId)) stack.push(childId);
      }
    }
  }
  return [...seen];
}

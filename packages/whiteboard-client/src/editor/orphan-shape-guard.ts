import { isShapeId, type Editor } from "tldraw";

/**
 * A shape never exists under a parent that does not.
 *
 * Undo and redo replay a client's own history as it was recorded, whatever
 * has happened to the document since. When a page is deleted — by this
 * client, or by another one — every stroke drawn on it is still in someone's
 * history, and redoing one recreates it under a frame that is gone: drawn
 * loose over the canvas, and synced to the whole room. The same holds for a
 * shape whose group or frame was removed from under it.
 *
 * Such a shape is removed in the same transaction that created it, so nothing
 * of it is drawn or synced. The check runs once the whole transaction is in
 * the store (tldraw defers after-create effects to its end), so a parent
 * restored together with its children — undoing the delete of a group — is
 * found and the children stay.
 */
export function registerOrphanShapeGuard(editor: Editor): () => void {
  return editor.sideEffects.registerAfterCreateHandler("shape", (shape, source) => {
    if (source !== "user") return;
    if (!isShapeId(shape.parentId) || editor.getShape(shape.parentId)) return;
    editor.deleteShape(shape.id);
  });
}

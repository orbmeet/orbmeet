import { useEffect, useMemo, useRef, useState } from "react";
import { elementPlainText, type ShapeElement } from "@orbmeet/whiteboard-core/document";
import * as stylex from "@stylexjs/stylex";
import type { BoardResetReason } from "../engine/controller.ts";

const styles = stylex.create({
  shapeLabelBox: (
    left: number,
    top: number,
    width: number,
    height: number,
    rotationDeg: number,
    isSticky: boolean,
  ) => ({
    position: "absolute",
    left,
    top,
    width,
    height,
    transform: rotationDeg ? `rotate(${rotationDeg}deg)` : "none",
    transformOrigin: "center center",
    display: "flex",
    alignItems: isSticky ? "flex-start" : "center",
    justifyContent: isSticky ? "flex-start" : "center",
    paddingBlock: isSticky ? 10 : 6,
    paddingInline: isSticky ? 12 : 8,
    boxSizing: "border-box",
    pointerEvents: "auto",
  }),
  shapeLabelInput: (fontSize: number, color: string, isSticky: boolean) => ({
    width: "100%",
    height: "100%",
    resize: "none",
    borderWidth: 0,
    outline: "none",
    backgroundColor: "transparent",
    fontFamily: "inherit",
    fontSize,
    fontWeight: 500,
    lineHeight: 1.35,
    color,
    textAlign: isSticky ? "left" : "center",
  }),
});

export function InlineShapeLabelEditor({
  element,
  onCommit,
  onExit,
  subscribeReset,
}: {
  element: ShapeElement;
  onCommit: (text: string) => void;
  onExit: () => void;
  subscribeReset?: (listener: (reason: BoardResetReason) => void) => () => void;
}) {
  const initial = useMemo(() => elementPlainText(element), [element]);
  const [draft, setDraft] = useState(initial);
  const draftRef = useRef(draft);
  const dirtyRef = useRef(false);
  const onCommitRef = useRef(onCommit);
  useEffect(() => {
    onCommitRef.current = onCommit;
  }, [onCommit]);
  useEffect(() => {
    if (!subscribeReset) return;
    return subscribeReset((reason) => {
      if (reason === "document-reset") {
        dirtyRef.current = false;
      }
    });
  }, [subscribeReset]);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    return () => {
      // Canvas `pointerdown` unmounts the inline editor before `blur` fires;
      // flush any dirty draft on unmount so label edits are never lost.
      if (dirtyRef.current) {
        dirtyRef.current = false;
        onCommitRef.current(draftRef.current);
      }
    };
  }, []);

  const isSticky = element.kind === "sticky";
  const fontSize = element.fontSize ?? (isSticky ? 16 : 15);
  const color = isSticky ? "#1f2937" : element.strokeColor;
  const rotDeg = ((element.rotation ?? 0) * 180) / Math.PI;

  const commit = () => {
    if (dirtyRef.current) {
      dirtyRef.current = false;
      onCommit(draftRef.current);
    }
    onExit();
  };

  return (
    <div
      role="presentation"
      data-wb-editor-ui="true"
      {...stylex.props(styles.shapeLabelBox(element.x, element.y, element.w, element.h, rotDeg, isSticky))}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        if (e.target !== inputRef.current) {
          e.preventDefault();
          inputRef.current?.focus();
        }
      }}
    >
      <textarea
        ref={inputRef}
        value={draft}
        placeholder={isSticky ? "Write a note…" : "Label…"}
        {...stylex.props(styles.shapeLabelInput(fontSize, color, isSticky))}
        onChange={(e) => {
          dirtyRef.current = true;
          draftRef.current = e.target.value;
          setDraft(e.target.value);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
            e.preventDefault();
            commit();
          }
        }}
      />
    </div>
  );
}

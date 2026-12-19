import { useEffect, useMemo, useRef, useState } from "react";
import type { TextElement } from "@orbmeet/whiteboard-core/document";
import {
  markdownToRichText,
  richTextToMarkdown,
  type RichTextBlockNode,
  type RichTextMark,
  type RichTextNode,
} from "@orbmeet/whiteboard-core/math";
import * as stylex from "@stylexjs/stylex";
import type { BoardResetReason } from "../engine/controller.ts";
import { MathSpan } from "./math-span.tsx";

const styles = stylex.create({
  box: (
    left: number,
    top: number,
    width: number,
    minHeight: number,
    color: string,
    fontSize: number,
    textAlign: "left" | "center" | "right",
    rotationDeg: number,
  ) => ({
    position: "absolute",
    boxSizing: "border-box",
    lineHeight: 1.4,
    wordBreak: "break-word",
    paddingBlock: 4,
    paddingInline: 6,
    left,
    top,
    width,
    minHeight,
    color,
    fontSize,
    textAlign,
    transform: rotationDeg ? `rotate(${rotationDeg}deg)` : "none",
    transformOrigin: "center center",
  }),
  interactive: {
    pointerEvents: "auto",
  },
  passthrough: {
    pointerEvents: "none",
  },
  previewStrip: {
    marginTop: 6,
    paddingBlock: 4,
    paddingInline: 8,
    borderRadius: 6,
    backgroundColor: "rgba(255, 255, 255, 0.96)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.14)",
    boxShadow: "0 4px 12px rgba(15, 23, 42, 0.08)",
    color: "#111827",
  },
  formatBar: {
    display: "inline-flex",
    gap: 4,
    marginBottom: 4,
    paddingBlock: 3,
    paddingInline: 5,
    borderRadius: 7,
    backgroundColor: "rgba(255, 255, 255, 0.98)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "rgba(15, 23, 42, 0.14)",
    boxShadow: "0 2px 8px rgba(15, 23, 42, 0.1)",
  },
  fmtBtn: {
    paddingBlock: 2,
    paddingInline: 6,
    borderRadius: 5,
    borderWidth: 0,
    backgroundColor: "#f1f5f9",
    color: "#0f172a",
    fontSize: 11,
    fontWeight: 600,
    cursor: "pointer",
  },
  hint: {
    fontSize: 11,
    color: "#64748b",
    marginTop: 4,
  },
});

function wrapMarks(el: React.ReactNode, marks: readonly RichTextMark[] | undefined, key: string): React.ReactNode {
  let wrapped = el;
  for (const mark of marks ?? []) {
    if (mark.type === "bold") wrapped = <strong key={`${key}-b`}>{wrapped}</strong>;
    else if (mark.type === "italic") wrapped = <em key={`${key}-i`}>{wrapped}</em>;
    else if (mark.type === "strike") wrapped = <s key={`${key}-s`}>{wrapped}</s>;
    else if (mark.type === "code") wrapped = <code key={`${key}-c`}>{wrapped}</code>;
  }
  return wrapped;
}

function renderInlineNodes(nodes: readonly RichTextNode[] | undefined, keyPrefix: string) {
  if (!nodes || nodes.length === 0) return "\u00A0";
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    if (node.type === "text") {
      return <span key={key}>{wrapMarks(node.text, node.marks, key)}</span>;
    }
    if (node.type === "inlineMath") {
      const mathEl = (
        <MathSpan
          input={node.attrs.latex || node.attrs.input}
          fallback={`$${node.attrs.input}$`}
          display={false}
          syntax="latex"
        />
      );
      return node.marks && node.marks.length > 0 ? (
        <span key={key}>{wrapMarks(mathEl, node.marks, key)}</span>
      ) : (
        <MathSpan
          key={key}
          input={node.attrs.latex || node.attrs.input}
          fallback={`$${node.attrs.input}$`}
          display={false}
          syntax="latex"
        />
      );
    }
    if (node.type === "displayMath") {
      const attrs = node.attrs as { input: string; latex: string };
      const marks = "marks" in node ? node.marks : undefined;
      const mathEl = (
        <MathSpan
          input={attrs.latex || attrs.input}
          fallback={`$$${attrs.input}$$`}
          display={true}
          syntax="latex"
        />
      );
      return marks && marks.length > 0 ? (
        <span key={key}>{wrapMarks(mathEl, marks, key)}</span>
      ) : (
        <MathSpan
          key={key}
          input={attrs.latex || attrs.input}
          fallback={`$$${attrs.input}$$`}
          display={true}
          syntax="latex"
        />
      );
    }
    if (node.type === "hardBreak") return <br key={key} />;
    return null;
  });
}

function renderBlockNodes(blocks: readonly RichTextBlockNode[], keyPrefix = "b") {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`;
    if (block.type === "displayMath") {
      const attrs = (block.attrs ?? {}) as { input?: string; latex?: string };
      return (
        <MathSpan
          key={key}
          input={attrs.latex || attrs.input || ""}
          fallback={`$$${attrs.input ?? ""}$$`}
          display={true}
          syntax="latex"
        />
      );
    }
    if (block.type === "heading") {
      return <p key={key} style={{ fontWeight: 700 }}>{renderInlineNodes(block.content, key)}</p>;
    }
    if (block.type === "paragraph") {
      return <p key={key}>{renderInlineNodes(block.content, key)}</p>;
    }
    if (block.type === "bulletList") {
      return (
        <ul key={key} style={{ margin: "0.2em 0", paddingLeft: "1.4em" }}>
          {(block.content ?? []).map((item, idx) => (
            <li key={`${key}-li-${idx}`}>
              {item.type === "listItem" && item.content
                ? renderBlockNodes(item.content as RichTextBlockNode[], `${key}-li-${idx}`)
                : null}
            </li>
          ))}
        </ul>
      );
    }
    if (block.type === "orderedList") {
      return (
        <ol key={key} style={{ margin: "0.2em 0", paddingLeft: "1.4em" }}>
          {(block.content ?? []).map((item, idx) => (
            <li key={`${key}-li-${idx}`}>
              {item.type === "listItem" && item.content
                ? renderBlockNodes(item.content as RichTextBlockNode[], `${key}-li-${idx}`)
                : null}
            </li>
          ))}
        </ol>
      );
    }
    if (block.type === "blockquote") {
      return (
        <blockquote key={key} style={{ margin: "0.2em 0", paddingLeft: "0.8em", borderLeft: "3px solid currentColor", opacity: 0.85 }}>
          {renderBlockNodes((block.content ?? []) as RichTextBlockNode[], key)}
        </blockquote>
      );
    }
    return null;
  });
}

interface RichTextBlockProps {
  element: TextElement;
  isEditing: boolean;
  canEdit: boolean;
  onCommit: (nextContent: TextElement["content"], nextHeight?: number) => void;
  onExitEdit: () => void;
  subscribeReset?: (listener: (reason: BoardResetReason) => void) => () => void;
}

/**
 * Unified text + inline/display KaTeX math block.
 *
 * Typing `$a^2 + b^2$` or `$$int_0^1 x^2 dx$$` compiles in linear time via
 * `whiteboard-core/math` with live KaTeX preview, eliminating the dual
 * MathShape / TipTap split and multi-client measurement ping-pong.
 */
export function RichTextBlock({
  element,
  isEditing,
  canEdit,
  onCommit,
  onExitEdit,
  subscribeReset,
}: RichTextBlockProps) {
  const initialSource = useMemo(() => richTextToMarkdown(element.content), [element.content]);
  const [draft, setDraft] = useState(initialSource);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const draftRef = useRef(draft);
  const dirtyRef = useRef(false);
  const measuredHeightRef = useRef<number | null>(null);
  const onCommitRef = useRef(onCommit);
  const elementHRef = useRef(element.h);
  const elementFontSizeRef = useRef(element.fontSize);
  const elementAutoHeightRef = useRef(element.autoHeight);
  useEffect(() => {
    onCommitRef.current = onCommit;
    elementHRef.current = element.h;
    elementFontSizeRef.current = element.fontSize;
    elementAutoHeightRef.current = element.autoHeight;
  }, [onCommit, element.h, element.fontSize, element.autoHeight]);

  const measureTextareaHeight = () => {
    const ta = textareaRef.current;
    if (!ta) return;
    const prevHeight = ta.style.height;
    ta.style.height = "0px";
    const scrollH = ta.scrollHeight;
    ta.style.height = prevHeight;
    if (scrollH > 0) {
      const minH = Math.max(36, Math.ceil(elementFontSizeRef.current * 1.4) + 12);
      measuredHeightRef.current = Math.max(minH, Math.ceil(scrollH));
    }
  };

  useEffect(() => {
    if (!isEditing) return;
    measureTextareaHeight();
  }, [isEditing, draft, element.w, element.fontSize]);

  const commitIfDirty = () => {
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    const text = draftRef.current;
    const nextDoc = markdownToRichText(text);
    measureTextareaHeight();
    const measuredH = measuredHeightRef.current;
    const canShrink = elementAutoHeightRef.current !== false;
    const shouldResize = measuredH !== null
      && Math.abs(measuredH - elementHRef.current) >= 2
      && (canShrink || measuredH > elementHRef.current);
    onCommitRef.current(nextDoc, shouldResize ? measuredH : undefined);
  };

  useEffect(() => {
    if (!isEditing) {
      // Clicking blank canvas or switching tools flips `isEditing` false before
      // `<textarea>` fires `blur`; flush any dirty draft before resetting state.
      commitIfDirty();
      measuredHeightRef.current = null;
      draftRef.current = initialSource;
      setDraft(initialSource);
    } else {
      textareaRef.current?.focus();
    }
  }, [isEditing, initialSource]);

  useEffect(() => {
    if (!subscribeReset) return;
    return subscribeReset((reason) => {
      if (reason === "document-reset") {
        // Discard unsaved pre-restore drafts so `welcome { reset: true }`
        // cannot be overwritten when `isEditing` flips false or unmounts.
        dirtyRef.current = false;
        measuredHeightRef.current = null;
      }
    });
  }, [subscribeReset]);

  useEffect(() => () => {
    commitIfDirty();
  }, []);

  const previewDoc = useMemo(() => markdownToRichText(draft), [draft]);
  const hasRichPreview = draft.includes("$") || draft.includes("**") || draft.includes("`") || draft.startsWith("# ");

  const updateDraft = (next: string) => {
    dirtyRef.current = true;
    draftRef.current = next;
    setDraft(next);
  };

  const wrapSelection = (before: string, after: string, fallback: string) => {
    const ta = textareaRef.current;
    if (!ta) return;
    const start = ta.selectionStart ?? draft.length;
    const end = ta.selectionEnd ?? draft.length;
    const selected = draft.slice(start, end) || fallback;
    const next = `${draft.slice(0, start)}${before}${selected}${after}${draft.slice(end)}`;
    updateDraft(next);
    requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(start + before.length, start + before.length + selected.length);
    });
  };

  const flushAndExit = () => {
    commitIfDirty();
    onExitEdit();
  };

  const rotDeg = ((element.rotation ?? 0) * 180) / Math.PI;

  return (
    <div
      ref={boxRef}
      role="presentation"
      data-wb-editor-ui={isEditing ? "true" : undefined}
      {...stylex.props(
        styles.box(
          element.x,
          element.y,
          element.w,
          element.h,
          element.color,
          element.fontSize,
          element.align,
          rotDeg,
        ),
        isEditing ? styles.interactive : styles.passthrough,
      )}
      onPointerDown={(e) => {
        if (isEditing) e.stopPropagation();
      }}
      onMouseDown={(e) => {
        // Keep focus in the textarea when clicking padding, toolbar buttons, or
        // the math preview instead of letting mousedown focus `.om-wb-root`.
        if (isEditing && e.target !== textareaRef.current) {
          e.preventDefault();
        }
      }}
      onBlur={(e) => {
        if (!isEditing) return;
        const next = e.relatedTarget as Node | null;
        if (next && boxRef.current?.contains(next)) return;
        flushAndExit();
      }}
    >
      {isEditing && canEdit ? (
        <div>
          <div
            role="toolbar"
            aria-label="Text formatting"
            tabIndex={-1}
            {...stylex.props(styles.formatBar)}
            onMouseDown={(e) => e.preventDefault()}
          >
            <button type="button" {...stylex.props(styles.fmtBtn)} onClick={() => wrapSelection("**", "**", "bold")}>
              B
            </button>
            <button type="button" {...stylex.props(styles.fmtBtn)} onClick={() => wrapSelection("*", "*", "italic")}>
              I
            </button>
            <button type="button" {...stylex.props(styles.fmtBtn)} onClick={() => wrapSelection("`", "`", "code")}>
              Code
            </button>
            <button type="button" {...stylex.props(styles.fmtBtn)} onClick={() => wrapSelection("$", "$", "x^2")}>
              $Math$
            </button>
            <button type="button" {...stylex.props(styles.fmtBtn)} onClick={() => wrapSelection("\n$$", "$$\n", "int_0^1 x^2 dx")}>
              $$Block$$
            </button>
          </div>
          <textarea
            ref={textareaRef}
            className="om-wb-text-editor"
            rows={Math.max(2, draft.split("\n").length)}
            value={draft}
            placeholder="Type text, **bold**, or $math$..."
            onChange={(e) => updateDraft(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
                e.preventDefault();
                flushAndExit();
              }
            }}
          />
          {hasRichPreview && (
            <div {...stylex.props(styles.previewStrip)}>
              <div className="om-wb-text-content">
                {renderBlockNodes(previewDoc.content)}
              </div>
              <div {...stylex.props(styles.hint)}>Use **bold**, *italic*, $x^2$, or $$…$$ · Esc or ⌘↵ to finish</div>
            </div>
          )}
        </div>
      ) : (
        <div className="om-wb-text-content">
          {renderBlockNodes(element.content.content)}
        </div>
      )}
    </div>
  );
}

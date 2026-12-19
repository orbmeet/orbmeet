import { useEffect, useRef, useState } from "react";
import type { TableElement } from "@orbmeet/whiteboard-core/document";
import type { AtomicBoardOp } from "@orbmeet/whiteboard-core/ops";
import { parseDelimitedMathSpans } from "@orbmeet/whiteboard-core/math";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import * as stylex from "@stylexjs/stylex";
import type { BoardResetReason } from "../engine/controller.ts";
import { MathSpan } from "./math-span.tsx";

const styles = stylex.create({
  root: (left: number, top: number, width: number, height: number, color: string, rotationDeg: number) => ({
    position: "absolute",
    boxSizing: "border-box",
    borderRadius: 6,
    backgroundColor: "#ffffff",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#cbd5e1",
    boxShadow: "0 1px 4px rgba(15, 23, 42, 0.08)",
    overflow: "visible",
    left,
    top,
    width,
    height,
    color,
    transform: rotationDeg ? `rotate(${rotationDeg}deg)` : "none",
    transformOrigin: "center center",
  }),
  interactive: {
    pointerEvents: "auto",
  },
  passthrough: {
    pointerEvents: "none",
  },
  table: {
    width: "100%",
    height: "100%",
    borderCollapse: "collapse",
    tableLayout: "fixed",
    fontSize: 14,
  },
  cell: {
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#cbd5e1",
    paddingBlock: 4,
    paddingInline: 8,
    textAlign: "center",
    verticalAlign: "middle",
    overflow: "hidden",
  },
  headerCell: {
    backgroundColor: "#f1f5f9",
    fontWeight: 600,
  },
  input: {
    width: "100%",
    borderWidth: 0,
    outline: "none",
    backgroundColor: "transparent",
    textAlign: "center",
    fontSize: 14,
    fontFamily: "inherit",
    color: "inherit",
  },
  bar: {
    position: "absolute",
    left: 0,
    top: "calc(100% + 6px)",
    display: "flex",
    gap: 4,
    paddingBlock: 4,
    paddingInline: 6,
    borderRadius: 8,
    backgroundColor: "#ffffff",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#e2e8f0",
    boxShadow: "0 4px 12px rgba(15, 23, 42, 0.12)",
    zIndex: 10,
  },
  btn: {
    paddingBlock: 2,
    paddingInline: 8,
    fontSize: 12,
    fontWeight: 500,
    borderRadius: 5,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#e2e8f0",
    backgroundColor: "#f8fafc",
    color: "#0f172a",
    cursor: "pointer",
  },
});

function renderCellContent(value: string) {
  if (!value.includes("$")) return value || "\u00A0";
  const spans = parseDelimitedMathSpans(value);
  return spans.map((span, idx) => {
    if (span.type === "text") return <span key={idx}>{span.content}</span>;
    return (
      <MathSpan
        key={idx}
        input={span.content}
        fallback={`$${span.content}$`}
        display={false}
      />
    );
  });
}

interface TableBlockProps {
  element: TableElement;
  showToolbar: boolean;
  isEditing: boolean;
  canEdit: boolean;
  onEdit: (op: Extract<AtomicBoardOp, { op: "table.cell" | "table.resize" | "element.patch" }>) => void;
  onExitEdit: () => void;
  subscribeReset?: (listener: (reason: BoardResetReason) => void) => () => void;
}

interface FocusedCellDraft {
  row: number;
  column: number;
  value: string;
}

/** Structured grid / table block with inline KaTeX math in cells. */
export function TableBlock({
  element,
  showToolbar,
  isEditing,
  canEdit,
  onEdit,
  onExitEdit,
  subscribeReset,
}: TableBlockProps) {
  // Buffer ONLY the actively edited single cell so typing a word commits as one
  // undoable `table.cell` op while peer edits to all other cells render live.
  const { cells } = element;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const firstInputRef = useRef<HTMLInputElement | null>(null);
  const [cellDraft, setCellDraft] = useState<FocusedCellDraft | null>(null);
  const cellDraftRef = useRef<FocusedCellDraft | null>(null);
  const onEditRef = useRef(onEdit);
  const elementRef = useRef(element);
  useEffect(() => {
    onEditRef.current = onEdit;
    elementRef.current = element;
  }, [onEdit, element]);

  const flushCellDraft = (): FocusedCellDraft | null => {
    const current = cellDraftRef.current;
    if (!current) return null;
    cellDraftRef.current = null;
    setCellDraft(null);
    const latestEl = elementRef.current;
    const latestCell = latestEl.cells[current.row]?.[current.column];
    if (latestCell === undefined || current.value === latestCell) return null;
    onEditRef.current({
      op: "table.cell",
      elementId: latestEl.id,
      row: current.row,
      column: current.column,
      value: current.value,
    });
    return current;
  };

  useEffect(() => {
    if (isEditing && canEdit) {
      firstInputRef.current?.focus();
    } else {
      flushCellDraft();
    }
  }, [isEditing, canEdit]);

  useEffect(() => {
    if (!subscribeReset) return;
    return subscribeReset((reason) => {
      if (reason === "document-reset") {
        cellDraftRef.current = null;
        setCellDraft(null);
      }
    });
  }, [subscribeReset]);

  useEffect(() => () => {
    flushCellDraft();
  }, []);

  const resize = (axis: "row" | "column", action: "append" | "remove") => {
    const flushed = flushCellDraft();
    const liveCells = flushed
      ? cells.map((r, ri) =>
          ri === flushed.row
            ? r.map((v, ci) => (ci === flushed.column ? flushed.value : v))
            : r,
        )
      : cells;
    const row = axis === "row";
    const size = row ? liveCells.length : liveCells[0].length;
    const limit = row ? WHITEBOARD_CONFIG.MAX_TABLE_ROWS : WHITEBOARD_CONFIG.MAX_TABLE_COLS;
    const append = action === "append";
    if (append ? size >= limit : size <= 1) return;
    const index = append ? size : size - 1;
    const values = append
      ? Array<string>(row ? liveCells[0].length : liveCells.length).fill("")
      : row ? liveCells[index] : liveCells.map(line => line[index]);
    const extent = row
      ? Math.max(48, element.h + (append ? 36 : -36))
      : Math.max(120, element.w + (append ? 90 : -90));
    onEdit({ op: "table.resize", elementId: element.id, axis, action, index, values, extent });
  };

  const rotDeg = ((element.rotation ?? 0) * 180) / Math.PI;

  return (
    <div
      ref={rootRef}
      role="presentation"
      data-wb-editor-ui={isEditing ? "true" : undefined}
      {...stylex.props(
        styles.root(element.x, element.y, element.w, element.h, element.color, rotDeg),
        isEditing ? styles.interactive : styles.passthrough,
      )}
      onPointerDown={(e) => {
        if (isEditing) e.stopPropagation();
      }}
      onMouseDown={(e) => {
        if (!isEditing) return;
        const target = e.target as Element | null;
        if (target?.closest("input")) return;
        e.preventDefault();
        target?.closest("td")?.querySelector<HTMLInputElement>("input")?.focus();
      }}
      onBlur={(e) => {
        if (!isEditing) return;
        const next = e.relatedTarget as Node | null;
        if (!next || !rootRef.current?.contains(next)) {
          flushCellDraft();
          onExitEdit();
        }
      }}
    >
      <table {...stylex.props(styles.table)}>
        <tbody>
          {cells.map((row, r) => (
            <tr key={r}>
              {row.map((val, c) => {
                const isBufferedCell = cellDraft !== null && cellDraft.row === r && cellDraft.column === c;
                const displayVal = isBufferedCell ? cellDraft.value : val;
                return (
                  <td
                    key={c}
                    {...stylex.props(styles.cell, element.headerRow && r === 0 && styles.headerCell)}
                  >
                    {isEditing && canEdit ? (
                      <input
                        ref={r === 0 && c === 0 ? firstInputRef : undefined}
                        {...stylex.props(styles.input)}
                        value={displayVal}
                        maxLength={WHITEBOARD_CONFIG.MAX_TABLE_CELL_LENGTH}
                        onFocus={() => {
                          if (cellDraftRef.current && (cellDraftRef.current.row !== r || cellDraftRef.current.column !== c)) {
                            flushCellDraft();
                          }
                        }}
                        onChange={(e) => {
                          if (cellDraftRef.current && (cellDraftRef.current.row !== r || cellDraftRef.current.column !== c)) {
                            flushCellDraft();
                          }
                          const nextDraft: FocusedCellDraft = { row: r, column: c, value: e.target.value };
                          cellDraftRef.current = nextDraft;
                          setCellDraft(nextDraft);
                        }}
                        onBlur={() => {
                          flushCellDraft();
                        }}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Enter") {
                            e.preventDefault();
                            flushCellDraft();
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            flushCellDraft();
                            onExitEdit();
                          }
                        }}
                      />
                    ) : (
                      <span>{renderCellContent(val)}</span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {showToolbar && (
        <div
          data-wb-editor-ui="true"
          {...stylex.props(styles.bar, styles.interactive)}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button type="button" {...stylex.props(styles.btn)} onClick={() => resize("row", "append")}>+Row</button>
          <button type="button" {...stylex.props(styles.btn)} onClick={() => resize("row", "remove")}>-Row</button>
          <button type="button" {...stylex.props(styles.btn)} onClick={() => resize("column", "append")}>+Col</button>
          <button type="button" {...stylex.props(styles.btn)} onClick={() => resize("column", "remove")}>-Col</button>
          <button
            type="button"
            {...stylex.props(styles.btn)}
            onClick={() => {
              flushCellDraft();
              onEdit({
                op: "element.patch", elementId: element.id, patch: { headerRow: !element.headerRow },
              });
            }}
          >
            {element.headerRow ? "Header ✓" : "Header"}
          </button>
        </div>
      )}
    </div>
  );
}

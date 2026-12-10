import { useMemo, useRef, useState } from "react";
import type { TableElement } from "@orbmeet/whiteboard-core/document";
import { parseDelimitedMathSpans } from "@orbmeet/whiteboard-core/math";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import * as stylex from "@stylexjs/stylex";
import { renderMathToHtml } from "../engine/katex.ts";

const styles = stylex.create({
  root: (left: number, top: number, width: number, height: number, color: string) => ({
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
    const html = renderMathToHtml(span.content, { display: false }).html;
    return <span key={idx} dangerouslySetInnerHTML={{ __html: html || span.content }} />;
  });
}

interface TableBlockProps {
  element: TableElement;
  isSelected: boolean;
  isEditing: boolean;
  canEdit: boolean;
  onPatch: (patch: Partial<TableElement>) => void;
  onExitEdit: () => void;
}

/** Lightweight truth-table / structured grid block with inline KaTeX math in cells. */
export function TableBlock({
  element,
  isSelected,
  isEditing,
  canEdit,
  onPatch,
  onExitEdit,
}: TableBlockProps) {
  const [dirtyCells, setDirtyCells] = useState<Map<string, string>>(() => new Map());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cells = useMemo(() => {
    if (dirtyCells.size === 0) return element.cells;
    return element.cells.map((row, r) =>
      row.map((val, c) => dirtyCells.get(`${r}:${c}`) ?? val),
    );
  }, [element.cells, dirtyCells]);

  const flushCells = (nextDirty: Map<string, string>) => {
    if (nextDirty.size === 0) return;
    const nextGrid = element.cells.map((row, r) =>
      row.map((val, c) => (nextDirty.get(`${r}:${c}`) ?? val).slice(0, WHITEBOARD_CONFIG.MAX_TABLE_CELL_LENGTH)),
    );
    setDirtyCells(new Map());
    onPatch({ cells: nextGrid });
  };

  const updateCell = (r: number, c: number, value: string) => {
    const next = new Map(dirtyCells);
    next.set(`${r}:${c}`, value);
    setDirtyCells(next);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => flushCells(next), 150);
  };

  const addRow = () => {
    if (cells.length >= WHITEBOARD_CONFIG.MAX_TABLE_ROWS) return;
    const cols = cells[0]?.length ?? 2;
    onPatch({
      cells: [...cells, Array.from({ length: cols }, () => "")],
      h: element.h + 36,
    });
  };

  const removeRow = () => {
    if (cells.length <= 1) return;
    onPatch({ cells: cells.slice(0, -1), h: Math.max(48, element.h - 36) });
  };

  const addCol = () => {
    const cols = cells[0]?.length ?? 1;
    if (cols >= WHITEBOARD_CONFIG.MAX_TABLE_COLS) return;
    onPatch({
      cells: cells.map((row) => [...row, ""]),
      w: element.w + 90,
    });
  };

  const removeCol = () => {
    const cols = cells[0]?.length ?? 1;
    if (cols <= 1) return;
    onPatch({
      cells: cells.map((row) => row.slice(0, -1)),
      w: Math.max(120, element.w - 90),
    });
  };

  return (
    <div
      {...stylex.props(
        styles.root(element.x, element.y, element.w, element.h, element.color),
        isEditing || isSelected ? styles.interactive : styles.passthrough,
      )}
      onPointerDown={(e) => {
        if (isEditing) e.stopPropagation();
      }}
    >
      <table {...stylex.props(styles.table)}>
        <tbody>
          {cells.map((row, r) => (
            <tr key={r}>
              {row.map((val, c) => (
                <td
                  key={c}
                  {...stylex.props(styles.cell, element.headerRow && r === 0 && styles.headerCell)}
                >
                  {isEditing && canEdit ? (
                    <input
                      {...stylex.props(styles.input)}
                      value={val}
                      onChange={(e) => updateCell(r, c, e.target.value)}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Escape") {
                          flushCells(dirtyCells);
                          onExitEdit();
                        }
                      }}
                    />
                  ) : (
                    <span>{renderCellContent(val)}</span>
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {canEdit && (isSelected || isEditing) && (
        <div
          {...stylex.props(styles.bar)}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button type="button" {...stylex.props(styles.btn)} onClick={addRow}>+Row</button>
          <button type="button" {...stylex.props(styles.btn)} onClick={removeRow}>-Row</button>
          <button type="button" {...stylex.props(styles.btn)} onClick={addCol}>+Col</button>
          <button type="button" {...stylex.props(styles.btn)} onClick={removeCol}>-Col</button>
          <button
            type="button"
            {...stylex.props(styles.btn)}
            onClick={() => onPatch({ headerRow: !element.headerRow })}
          >
            {element.headerRow ? "Header ✓" : "Header"}
          </button>
        </div>
      )}
    </div>
  );
}

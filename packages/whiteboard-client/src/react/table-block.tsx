import type { TableElement } from "@orbmeet/whiteboard-core/document";
import type { AtomicBoardOp } from "@orbmeet/whiteboard-core/ops";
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
  onEdit: (op: Extract<AtomicBoardOp, { op: "table.cell" | "table.resize" | "element.patch" }>) => void;
  onExitEdit: () => void;
}

/** Lightweight truth-table / structured grid block with inline KaTeX math in cells. */
export function TableBlock({
  element,
  isSelected,
  isEditing,
  canEdit,
  onEdit,
  onExitEdit,
}: TableBlockProps) {
  // BoardStore already applies edits optimistically. Keeping a second draft grid
  // here would allow a delayed keystroke to overwrite a peer's newer cells.
  const { cells } = element;

  const resize = (axis: "row" | "column", action: "append" | "remove") => {
    const row = axis === "row";
    const size = row ? cells.length : cells[0].length;
    const limit = row ? WHITEBOARD_CONFIG.MAX_TABLE_ROWS : WHITEBOARD_CONFIG.MAX_TABLE_COLS;
    const append = action === "append";
    if (append ? size >= limit : size <= 1) return;
    const index = append ? size : size - 1;
    const values = append
      ? Array<string>(row ? cells[0].length : cells.length).fill("")
      : row ? cells[index] : cells.map(line => line[index]);
    const extent = row
      ? Math.max(48, element.h + (append ? 36 : -36))
      : Math.max(120, element.w + (append ? 90 : -90));
    onEdit({ op: "table.resize", elementId: element.id, axis, action, index, values, extent });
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
                      maxLength={WHITEBOARD_CONFIG.MAX_TABLE_CELL_LENGTH}
                      onChange={(e) => onEdit({
                        op: "table.cell", elementId: element.id, row: r, column: c, value: e.target.value,
                      })}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Escape") {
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
          <button type="button" {...stylex.props(styles.btn)} onClick={() => resize("row", "append")}>+Row</button>
          <button type="button" {...stylex.props(styles.btn)} onClick={() => resize("row", "remove")}>-Row</button>
          <button type="button" {...stylex.props(styles.btn)} onClick={() => resize("column", "append")}>+Col</button>
          <button type="button" {...stylex.props(styles.btn)} onClick={() => resize("column", "remove")}>-Col</button>
          <button
            type="button"
            {...stylex.props(styles.btn)}
            onClick={() => onEdit({
              op: "element.patch", elementId: element.id, patch: { headerRow: !element.headerRow },
            })}
          >
            {element.headerRow ? "Header ✓" : "Header"}
          </button>
        </div>
      )}
    </div>
  );
}

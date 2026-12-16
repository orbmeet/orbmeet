import {
  parseDelimitedMathSpans,
  type RichTextDoc,
  type RichTextNode,
} from "@orbmeet/whiteboard-core/math";

/**
 * Convert a LaTeX expression (already extracted from a math node or delimited math span)
 * into readable WinAnsi/ASCII text without touching literal `$` characters in plain prose.
 */
function formatReadableLatex(latex: string): string {
  return latex
    .replace(/\\frac\{([^}]+)\}\{([^}]+)\}/g, "($1)/($2)")
    .replace(/\\sqrt\{([^}]+)\}/g, "sqrt($1)")
    .replace(/\\times(?![A-Za-z])/g, "×")
    .replace(/\\div(?![A-Za-z])/g, "÷")
    .replace(/\\pm(?![A-Za-z])/g, "±")
    .replace(/\\cdot(?![A-Za-z])/g, "·")
    .replace(/\\(?:le|leq)(?![A-Za-z])/g, "<=")
    .replace(/\\(?:ge|geq)(?![A-Za-z])/g, ">=")
    .replace(/\\(?:ne|neq)(?![A-Za-z])/g, "!=")
    .replace(/\\leftrightarrow(?![A-Za-z])/g, "<->")
    .replace(/\\(?:to|rightarrow)(?![A-Za-z])/g, "->")
    .replace(/\\leftarrow(?![A-Za-z])/g, "<-")
    .replace(/\\pi(?![A-Za-z])/g, "pi")
    .replace(/\\infty(?![A-Za-z])/g, "inf")
    .replace(/\\(?:left|right)(?![A-Za-z])/g, "");
}

/**
 * Walk a `RichTextDoc` AST directly for PDF export: literal text nodes retain `$`
 * (e.g. `$25`) verbatim while only `inlineMath`/`displayMath` nodes are formatted.
 */
export function richTextToReadablePdfText(doc: RichTextDoc): string {
  const lines: string[] = [];

  const renderInline = (nodes: readonly RichTextNode[] | undefined): string => {
    if (!nodes) return "";
    let out = "";
    for (const node of nodes) {
      if (node.type === "text") {
        out += node.text;
      } else if (node.type === "inlineMath") {
        out += formatReadableLatex(node.attrs.latex || node.attrs.input);
      } else if (node.type === "displayMath") {
        const attrs = node.attrs as { input?: string; latex?: string } | undefined;
        out += formatReadableLatex(attrs?.latex || attrs?.input || "");
      } else if (node.type === "hardBreak") {
        out += "\n";
      } else if ("content" in node) {
        out += renderInline(node.content);
      }
    }
    return out;
  };

  const walkBlocks = (blocks: readonly RichTextNode[] | undefined): void => {
    if (!blocks) return;
    for (const block of blocks) {
      if (block.type === "displayMath") {
        const attrs = block.attrs as { input?: string; latex?: string } | undefined;
        lines.push(formatReadableLatex(attrs?.latex || attrs?.input || ""));
      } else if (block.type === "paragraph" || block.type === "heading") {
        lines.push(renderInline(block.content));
      } else if (
        block.type === "bulletList"
        || block.type === "orderedList"
        || block.type === "blockquote"
        || block.type === "listItem"
      ) {
        walkBlocks(block.content);
      }
    }
  };

  walkBlocks(doc.content);
  return lines.join("\n").trim();
}

export function formatTableCellForPdf(cell: string): string {
  const spans = parseDelimitedMathSpans(cell);
  return spans
    .map((span) => (span.type === "math" ? formatReadableLatex(span.content) : span.content))
    .join("");
}

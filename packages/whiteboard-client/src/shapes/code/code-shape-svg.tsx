import type { CodeLanguage, CodeShape } from "@orbmeet/whiteboard-core/code-shape-schema";
import { CODE_SVG_PALETTE, type CodeSvgPalette } from "./code-shape-theme";

export const LANGUAGE_LABELS: Record<CodeLanguage, string> = {
  python: "Python",
  javascript: "JavaScript",
  typescript: "TypeScript",
  java: "Java",
  c: "C",
  cpp: "C++",
  go: "Go",
  rust: "Rust",
};

const SVG_HEADER_HEIGHT = 28;
const SVG_LINE_HEIGHT = 16;
const SVG_PADDING = 12;
const SVG_MAX_CHARS_PER_LINE = 72;

/**
 * The export view of a cell: source, and the output it produced.
 *
 * Exports are read away from the board — in a PDF, in a thumbnail — where a
 * code block without its result is only half the record of what happened in
 * the meeting. Both are clipped to what the shape's own box can hold rather
 * than scaled down, so an export stays legible instead of becoming grey texture.
 */
export function renderCodeSvg(shape: CodeShape, isDarkMode: boolean) {
  const { w, h, language, code, output, status } = shape.props;
  const palette: CodeSvgPalette = isDarkMode ? CODE_SVG_PALETTE.dark : CODE_SVG_PALETTE.light;

  const outputLines = output ? clip(output, 4) : [];
  const outputHeight = outputLines.length
    ? outputLines.length * SVG_LINE_HEIGHT + SVG_PADDING
    : 0;
  const codeAreaHeight = h - SVG_HEADER_HEIGHT - outputHeight;
  const codeLines = clip(code, Math.max(0, Math.floor((codeAreaHeight - SVG_PADDING) / SVG_LINE_HEIGHT)));

  return (
    <g>
      <rect width={w} height={h} rx={8} fill={palette.surface} stroke={palette.border} strokeWidth={1} />
      <rect width={w} height={SVG_HEADER_HEIGHT} fill={palette.chrome} />
      <text x={SVG_PADDING} y={18} fill={palette.muted} fontSize={10} fontFamily="monospace">
        {LANGUAGE_LABELS[language].toUpperCase()}
      </text>

      {codeLines.map((line, index) => (
        <text
          key={index}
          x={SVG_PADDING}
          y={SVG_HEADER_HEIGHT + SVG_PADDING + index * SVG_LINE_HEIGHT}
          fill={palette.text}
          fontSize={11}
          fontFamily="monospace"
        >
          {line}
        </text>
      ))}

      {outputLines.length > 0 && (
        <>
          <rect y={h - outputHeight} width={w} height={outputHeight} fill={palette.outputSurface} />
          {outputLines.map((line, index) => (
            <text
              key={index}
              x={SVG_PADDING}
              y={h - outputHeight + SVG_PADDING + index * SVG_LINE_HEIGHT}
              fill={status === "error" ? palette.errorText : palette.muted}
              fontSize={10}
              fontFamily="monospace"
            >
              {line}
            </text>
          ))}
        </>
      )}
    </g>
  );
}

/** First `maxLines` lines, each clipped to the width the box can show. */
function clip(text: string, maxLines: number): string[] {
  if (maxLines <= 0) return [];
  return text
    .split("\n")
    .slice(0, maxLines)
    .map((line) => (line.length > SVG_MAX_CHARS_PER_LINE ? `${line.slice(0, SVG_MAX_CHARS_PER_LINE - 1)}…` : line));
}

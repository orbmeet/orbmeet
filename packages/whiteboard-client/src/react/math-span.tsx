import type { MathSyntax } from "@orbmeet/whiteboard-core/math";
import { renderMathToHtml } from "../engine/katex.ts";

interface MathSpanProps {
  input: string;
  fallback: string;
  display?: boolean;
  syntax?: MathSyntax;
}

/**
 * Single safe KaTeX rendering boundary shared by `RichTextBlock` and `TableBlock`.
 * Only KaTeX-generated HTML ever enters `dangerouslySetInnerHTML`; any empty or
 * failed render falls back to plain escaped React text so untrusted input can never XSS.
 */
export function MathSpan({ input, fallback, display = false, syntax }: MathSpanProps) {
  const rendered = renderMathToHtml(input, { display, syntax });
  if (display) {
    return rendered.html ? (
      <div dangerouslySetInnerHTML={{ __html: rendered.html }} />
    ) : (
      <div>{fallback}</div>
    );
  }
  return rendered.html ? (
    <span dangerouslySetInnerHTML={{ __html: rendered.html }} />
  ) : (
    <span>{fallback}</span>
  );
}

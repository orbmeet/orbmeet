import { compileMathInput, type MathSyntax } from "@orbmeet/whiteboard-core/math";
import katex from "katex";

export interface RenderedMath {
  html: string;
  latex: string;
  syntax: MathSyntax;
  error: string | null;
}

const cache = new Map<string, RenderedMath>();
const MAX_CACHE = 400;

/** Compile AsciiMath/LaTeX and render HTML safely via KaTeX with true LRU memoization. */
export function renderMathToHtml(
  input: string,
  options: { display?: boolean; syntax?: MathSyntax } = {},
): RenderedMath {
  const display = options.display ?? false;
  const cacheKey = `${display ? "D" : "I"}:${options.syntax ?? "auto"}:${input}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    // Refresh recency order for true LRU eviction.
    cache.delete(cacheKey);
    cache.set(cacheKey, cached);
    return cached;
  }

  let html = "";
  let latex = "";
  let syntax: MathSyntax = options.syntax === "latex" ? "latex" : "asciimath";
  let error: string | null = null;

  try {
    const compiled = compileMathInput(input, options.syntax);
    latex = compiled.latex;
    syntax = compiled.syntax;
    if (compiled.latex) {
      html = katex.renderToString(compiled.latex, {
        displayMode: display,
        throwOnError: false,
        strict: false,
        trust: false,
        output: "html",
        maxSize: 20,
        maxExpand: 1000,
      });
    }
  } catch (err) {
    error = err instanceof Error ? err.message : "Invalid math expression";
    html = "";
  }

  const result: RenderedMath = { html, latex, syntax, error };
  if (cache.size >= MAX_CACHE) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(cacheKey, result);
  return result;
}

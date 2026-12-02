import type { TLRichText } from "tldraw";
import {
  INLINE_MATH_NODE,
  MAX_MATH_INPUT_LENGTH,
  MAX_RICH_TEXT_LENGTH,
  MAX_RICH_TEXT_NODES,
} from "@orbmeet/whiteboard-core/math/constants";
import { compileMathInput } from "../shapes/math/math-input";

type MathaticInlineMark = "bold" | "italic" | "code";

export type MathaticInlineSegment =
  | { type: "text"; text: string; marks?: readonly MathaticInlineMark[] }
  | { type: "math"; latex: string; displayMode: boolean }
  | { type: "break" };

export interface MathaticBlock {
  kind: "paragraph" | "heading" | "list-item" | "quote";
  prefix?: string;
  segments: MathaticInlineSegment[];
}

const ZERO_ARG_MACROS: Readonly<Record<string, string>> = {
  N: "\\mathbb{N}",
  Z: "\\mathbb{Z}",
  Q: "\\mathbb{Q}",
  R: "\\mathbb{R}",
  C: "\\mathbb{C}",
};

const ONE_ARG_MACROS: Readonly<Record<string, [string, string]>> = {
  abs: ["\\left|", "\\right|"],
  floor: ["\\left\\lfloor ", " \\right\\rfloor"],
  ceil: ["\\left\\lceil ", " \\right\\rceil"],
};

function isAsciiLetter(char: string | undefined): boolean {
  if (!char) return false;
  const code = char.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Reads one TeX macro argument starting at `start` (skipping leading spaces):
 * either a balanced `{...}` group or a single token/command.
 */
function readTexArg(source: string, start: number): { arg: string; end: number } | null {
  let i = start;
  while (i < source.length && (source[i] === " " || source[i] === "\t" || source[i] === "\n")) {
    i += 1;
  }
  if (i >= source.length) return null;
  if (source[i] === "{") {
    let depth = 0;
    const contentStart = i + 1;
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\" && i + 1 < source.length) {
        i += 2;
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          return { arg: source.slice(contentStart, i), end: i + 1 };
        }
      }
      i += 1;
    }
    return null;
  }
  if (source[i] === "\\") {
    let j = i + 1;
    if (j < source.length && isAsciiLetter(source[j])) {
      while (j < source.length && isAsciiLetter(source[j])) j += 1;
    } else if (j < source.length) {
      j += 1;
    }
    return { arg: source.slice(i, j), end: j };
  }
  return { arg: source[i], end: i + 1 };
}

/**
 * Expands Mathatic's shared KaTeX macros (`\N`, `\Z`, `\Q`, `\R`, `\C`,
 * `\abs{...}`, `\floor{...}`, `\ceil{...}`) into standard LaTeX so Orb Meet's
 * strict KaTeX renderer compiles every expression without custom macros.
 */
export function expandMathaticMacros(latex: string, depth = 0): string {
  if (!latex.includes("\\") || depth > 8) return latex;
  let out = "";
  let i = 0;
  while (i < latex.length) {
    if (latex[i] !== "\\") {
      out += latex[i];
      i += 1;
      continue;
    }
    if (i + 1 >= latex.length || !isAsciiLetter(latex[i + 1])) {
      out += latex.slice(i, i + 2);
      i += 2;
      continue;
    }
    let j = i + 1;
    while (j < latex.length && isAsciiLetter(latex[j])) j += 1;
    const name = latex.slice(i + 1, j);

    if (Object.hasOwn(ZERO_ARG_MACROS, name)) {
      const expanded = ZERO_ARG_MACROS[name];
      out += expanded;
      if (isAsciiLetter(latex[j])) out += " ";
      i = j;
      continue;
    }

    if (Object.hasOwn(ONE_ARG_MACROS, name)) {
      const parsed = readTexArg(latex, j);
      if (parsed) {
        const [open, close] = ONE_ARG_MACROS[name];
        const inner = expandMathaticMacros(parsed.arg, depth + 1);
        out += `${open}${inner}${close}`;
        i = parsed.end;
        continue;
      }
    }

    out += latex.slice(i, j);
    i = j;
  }
  return out;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t\n]+/g, " ");
}

function pushText(
  segments: MathaticInlineSegment[],
  text: string,
  marks: readonly MathaticInlineMark[],
): void {
  if (!text) return;
  const last = segments.at(-1);
  if (
    last &&
    last.type === "text" &&
    marksEqual(last.marks ?? [], marks)
  ) {
    last.text += text;
    return;
  }
  segments.push(marks.length > 0 ? { type: "text", text, marks: [...marks] } : { type: "text", text });
}

function marksEqual(a: readonly MathaticInlineMark[], b: readonly MathaticInlineMark[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function withMark(
  marks: readonly MathaticInlineMark[],
  mark: MathaticInlineMark,
): readonly MathaticInlineMark[] {
  return marks.includes(mark) ? marks : [...marks, mark];
}

function extractKatexAnnotation(element: Element): string | null {
  const annotation = element.querySelector('annotation[encoding="application/x-tex"]');
  const raw = annotation?.textContent?.trim();
  return raw ? expandMathaticMacros(raw) : null;
}

function collectInlineSegments(
  node: Node,
  marks: readonly MathaticInlineMark[],
  out: MathaticInlineSegment[],
): void {
  if (node.nodeType === 3) {
    const raw = node.textContent ?? "";
    const text = normalizeWhitespace(raw);
    if (text) pushText(out, text, marks);
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  const tag = el.tagName.toLowerCase();

  if (tag === "script" || tag === "style" || tag === "img") return;

  if (el.classList.contains("katex-display")) {
    const latex = extractKatexAnnotation(el);
    if (latex) {
      out.push({ type: "math", latex, displayMode: true });
    }
    return;
  }
  if (el.classList.contains("katex")) {
    const latex = extractKatexAnnotation(el);
    if (latex) {
      out.push({ type: "math", latex, displayMode: false });
    }
    return;
  }

  if (tag === "br") {
    out.push({ type: "break" });
    return;
  }

  let nextMarks = marks;
  if (tag === "strong" || tag === "b") nextMarks = withMark(nextMarks, "bold");
  else if (tag === "em" || tag === "i") nextMarks = withMark(nextMarks, "italic");
  else if (tag === "code") nextMarks = withMark(nextMarks, "code");

  for (const child of Array.from(el.childNodes)) {
    collectInlineSegments(child, nextMarks, out);
  }
}

function trimSegments(segments: MathaticInlineSegment[]): MathaticInlineSegment[] {
  const copy = segments.map((seg) => (seg.type === "text" ? { ...seg } : seg));
  while (copy.length > 0) {
    const first = copy[0];
    if (first.type === "text") {
      first.text = first.text.replace(/^\s+/, "");
      if (!first.text) {
        copy.shift();
        continue;
      }
    }
    break;
  }
  while (copy.length > 0) {
    const last = copy[copy.length - 1];
    if (last.type === "text") {
      last.text = last.text.replace(/\s+$/, "");
      if (!last.text) {
        copy.pop();
        continue;
      }
    }
    break;
  }
  return copy;
}

function collectBlocks(container: Element, blocks: MathaticBlock[]): void {
  let looseInline: MathaticInlineSegment[] = [];

  const flushLoose = () => {
    const trimmed = trimSegments(looseInline);
    looseInline = [];
    if (trimmed.length > 0) {
      blocks.push({ kind: "paragraph", segments: trimmed });
    }
  };

  for (const child of Array.from(container.childNodes)) {
    if (child.nodeType === 3) {
      const text = normalizeWhitespace(child.textContent ?? "");
      if (text.trim()) pushText(looseInline, text, []);
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as Element;
    const tag = el.tagName.toLowerCase();

    if (tag === "script" || tag === "style" || tag === "hr") {
      flushLoose();
      continue;
    }

    if (el.classList.contains("katex-display")) {
      flushLoose();
      const latex = extractKatexAnnotation(el);
      if (latex) {
        blocks.push({
          kind: "paragraph",
          segments: [{ type: "math", latex, displayMode: true }],
        });
      }
      continue;
    }

    if (tag === "p") {
      flushLoose();
      const segments: MathaticInlineSegment[] = [];
      collectInlineSegments(el, [], segments);
      const trimmed = trimSegments(segments);
      if (trimmed.length > 0) {
        blocks.push({ kind: "paragraph", segments: trimmed });
      }
      continue;
    }

    if (/^h[1-6]$/.test(tag)) {
      flushLoose();
      const segments: MathaticInlineSegment[] = [];
      collectInlineSegments(el, ["bold"], segments);
      const trimmed = trimSegments(segments);
      if (trimmed.length > 0) {
        blocks.push({ kind: "heading", segments: trimmed });
      }
      continue;
    }

    if (tag === "ul" || tag === "ol") {
      flushLoose();
      let index = Number(el.getAttribute("start")) || 1;
      for (const item of Array.from(el.children)) {
        if (item.tagName.toLowerCase() !== "li") continue;
        const segments: MathaticInlineSegment[] = [];
        collectInlineSegments(item, [], segments);
        const trimmed = trimSegments(segments);
        if (trimmed.length > 0) {
          blocks.push({
            kind: "list-item",
            prefix: tag === "ol" ? `${index}. ` : "• ",
            segments: trimmed,
          });
        }
        index += 1;
      }
      continue;
    }

    if (tag === "blockquote") {
      flushLoose();
      const inner: MathaticBlock[] = [];
      collectBlocks(el, inner);
      for (const b of inner) {
        blocks.push({ ...b, kind: "quote" });
      }
      continue;
    }

    if (tag === "table") {
      flushLoose();
      for (const row of Array.from(el.querySelectorAll("tr"))) {
        const segments: MathaticInlineSegment[] = [];
        const cells = Array.from(row.children).filter((c) => {
          const t = c.tagName.toLowerCase();
          return t === "th" || t === "td";
        });
        cells.forEach((cell, idx) => {
          if (idx > 0) pushText(segments, "  |  ", []);
          const cellMarks: MathaticInlineMark[] = cell.tagName.toLowerCase() === "th" ? ["bold"] : [];
          collectInlineSegments(cell, cellMarks, segments);
        });
        const trimmed = trimSegments(segments);
        if (trimmed.length > 0) {
          blocks.push({ kind: "paragraph", segments: trimmed });
        }
      }
      continue;
    }

    if (tag === "pre") {
      flushLoose();
      const text = (el.textContent ?? "").trim();
      if (text) {
        blocks.push({
          kind: "paragraph",
          segments: [{ type: "text", text, marks: ["code"] }],
        });
      }
      continue;
    }

    if (tag === "div" || tag === "section" || tag === "article") {
      flushLoose();
      collectBlocks(el, blocks);
      continue;
    }

    collectInlineSegments(el, [], looseInline);
  }

  flushLoose();
}

/**
 * Parses Mathatic's rendered Markdown+KaTeX HTML into safe structured blocks
 * (paragraphs, headings, list items, inline formatting, and LaTeX math).
 */
export function parseMathaticHtml(html: string | null | undefined): MathaticBlock[] {
  if (!html?.trim()) return [];
  if (typeof DOMParser === "undefined") {
    return [{ kind: "paragraph", segments: [{ type: "text", text: html.replace(/<[^>]+>/g, " ").trim() }] }];
  }
  const doc = new DOMParser().parseFromString(html, "text/html");
  const blocks: MathaticBlock[] = [];
  collectBlocks(doc.body, blocks);
  return blocks;
}

type TipTapMark = { type: "bold" | "italic" | "code" };
type TipTapInlineNode =
  | { type: "text"; text: string; marks?: TipTapMark[] }
  | { type: typeof INLINE_MATH_NODE; attrs: { input: string; latex: string; displayMode: boolean } }
  | { type: "hardBreak" };

type TipTapParagraph = {
  type: "paragraph";
  content?: TipTapInlineNode[];
};

const SAFE_NODE_BUDGET = MAX_RICH_TEXT_NODES - 32;
const SAFE_TEXT_BUDGET = MAX_RICH_TEXT_LENGTH - 128;

function toTipTapMarks(
  marks: readonly MathaticInlineMark[] | undefined,
  forceItalic?: boolean,
): TipTapMark[] | undefined {
  const result: TipTapMark[] = [];
  if (marks) {
    for (const mark of marks) {
      if (!result.some((m) => m.type === mark)) {
        result.push({ type: mark });
      }
    }
  }
  if (forceItalic && !result.some((m) => m.type === "italic")) {
    result.push({ type: "italic" });
  }
  return result.length > 0 ? result : undefined;
}

/**
 * Converts structured Mathatic blocks into bounded tldraw/TipTap richText JSON
 * with baked KaTeX inline-math nodes compiled in explicit LaTeX mode.
 */
export function buildMathaticRichText(
  blocks: readonly MathaticBlock[],
  options: {
    heading?: string;
    italic?: boolean;
  } = {},
): TLRichText {
  const paragraphs: TipTapParagraph[] = [];
  let usedNodes = 1; // doc root
  let usedChars = 0;
  let truncated = false;

  const canTakeNode = (extraChars = 0) =>
    usedNodes + 1 <= SAFE_NODE_BUDGET && usedChars + extraChars <= SAFE_TEXT_BUDGET;

  const pushParagraph = (nodes: TipTapInlineNode[]) => {
    if (usedNodes + 1 > SAFE_NODE_BUDGET) {
      truncated = true;
      return;
    }
    usedNodes += 1;
    paragraphs.push(nodes.length > 0 ? { type: "paragraph", content: nodes } : { type: "paragraph" });
  };

  if (options.heading?.trim() && canTakeNode(options.heading.length)) {
    usedNodes += 1;
    usedChars += options.heading.length;
    pushParagraph([
      {
        type: "text",
        text: options.heading.trim(),
        marks: [{ type: "bold" }],
      },
    ]);
  }

  for (const block of blocks) {
    if (truncated) break;
    const inlineNodes: TipTapInlineNode[] = [];

    if (block.prefix) {
      if (canTakeNode(block.prefix.length)) {
        usedNodes += 1;
        usedChars += block.prefix.length;
        inlineNodes.push({
          type: "text",
          text: block.prefix,
          marks: toTipTapMarks(undefined, options.italic),
        });
      }
    }

    for (const seg of block.segments) {
      if (truncated) break;
      if (seg.type === "break") {
        if (!canTakeNode(0)) {
          truncated = true;
          break;
        }
        usedNodes += 1;
        inlineNodes.push({ type: "hardBreak" });
        continue;
      }

      if (seg.type === "text") {
        if (!seg.text) continue;
        const remaining = SAFE_TEXT_BUDGET - usedChars;
        if (remaining <= 0 || !canTakeNode(1)) {
          truncated = true;
          break;
        }
        const slice = seg.text.length > remaining ? `${seg.text.slice(0, Math.max(0, remaining - 1))}…` : seg.text;
        if (slice.length < seg.text.length) truncated = true;
        usedNodes += 1;
        usedChars += slice.length;
        const marks = toTipTapMarks(seg.marks, options.italic || block.kind === "quote");
        inlineNodes.push(marks ? { type: "text", text: slice, marks } : { type: "text", text: slice });
        continue;
      }

      const latexInput = seg.latex.trim();
      if (!latexInput) continue;
      if (!canTakeNode(0)) {
        truncated = true;
        break;
      }
      const compiled =
        latexInput.length <= MAX_MATH_INPUT_LENGTH
          ? compileMathInput(latexInput, "latex", seg.displayMode)
          : { latex: null, error: "Too long", hint: null };

      if (compiled.latex) {
        usedNodes += 1;
        inlineNodes.push({
          type: INLINE_MATH_NODE,
          attrs: {
            input: latexInput,
            latex: compiled.latex,
            displayMode: seg.displayMode,
          },
        });
      } else {
        const delim = seg.displayMode ? "$$" : "$";
        const fallbackText = `${delim}${latexInput}${delim}`;
        const remaining = SAFE_TEXT_BUDGET - usedChars;
        if (remaining <= 0) {
          truncated = true;
          break;
        }
        const slice = fallbackText.slice(0, remaining);
        usedNodes += 1;
        usedChars += slice.length;
        inlineNodes.push({ type: "text", text: slice });
      }
    }

    if (inlineNodes.length > 0) {
      pushParagraph(inlineNodes);
    }
  }

  if (paragraphs.length === 0) {
    paragraphs.push({ type: "paragraph" });
  }

  return {
    type: "doc",
    content: paragraphs,
  };
}

/** Builds plain-text richText for a single-line bold header. */
export function buildMathaticHeaderRichText(headerText: string): TLRichText {
  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: headerText,
            marks: [{ type: "bold" }],
          },
        ],
      },
    ],
  };
}

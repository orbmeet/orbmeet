import {
  MAX_MATH_INPUT_LENGTH,
  MAX_MATH_LATEX_LENGTH,
  MAX_RICH_TEXT_CHARS,
  MAX_RICH_TEXT_NODES,
  createEmptyRichTextDoc,
  type RichTextBlockNode,
  type RichTextDoc,
  type RichTextInlineNode,
  type RichTextMark,
} from "@orbmeet/whiteboard-core/math";

type MathaticInlineMark = "bold" | "italic" | "code";

export type MathaticInlineSegment =
  | { type: "text"; text: string; marks?: readonly MathaticInlineMark[] }
  | { type: "math"; latex: string; displayMode: boolean }
  | { type: "break" };

export interface MathaticBlock {
  kind: "paragraph" | "heading" | "list-item" | "quote";
  listType?: "ul" | "ol";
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
 * KaTeX renderer compiles every expression identically without custom macros.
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
      out += ZERO_ARG_MACROS[name];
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

function pushText(
  segments: MathaticInlineSegment[],
  text: string,
  marks: readonly MathaticInlineMark[],
): void {
  if (!text) return;
  const last = segments.at(-1);
  if (last && last.type === "text" && marksEqual(last.marks ?? [], marks)) {
    last.text += text;
    return;
  }
  segments.push(marks.length > 0 ? { type: "text", text, marks: [...marks] } : { type: "text", text });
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
    const text = normalizeWhitespace(node.textContent ?? "");
    if (text) pushText(out, text, marks);
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  const tag = el.tagName.toLowerCase();

  if (tag === "script" || tag === "style" || tag === "img") return;

  if (el.classList.contains("katex-display")) {
    const latex = extractKatexAnnotation(el);
    if (latex) out.push({ type: "math", latex, displayMode: true });
    return;
  }
  if (el.classList.contains("katex")) {
    const latex = extractKatexAnnotation(el);
    if (latex) out.push({ type: "math", latex, displayMode: false });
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

function collectListBlocks(
  listEl: Element,
  listType: "ul" | "ol",
  depth: number,
  blocks: MathaticBlock[],
): void {
  let index = Number(listEl.getAttribute("start")) || 1;
  const indent = depth > 0 ? "  ".repeat(depth) : "";
  for (const item of Array.from(listEl.children)) {
    if (item.tagName.toLowerCase() !== "li") continue;
    const segments: MathaticInlineSegment[] = [];
    const nestedLists: Array<{ el: Element; tag: "ul" | "ol" }> = [];
    for (const child of Array.from(item.childNodes)) {
      if (child.nodeType === 1) {
        const childEl = child as Element;
        const childTag = childEl.tagName.toLowerCase();
        if (childTag === "ul" || childTag === "ol") {
          nestedLists.push({ el: childEl, tag: childTag });
          continue;
        }
      }
      collectInlineSegments(child, [], segments);
    }
    const trimmed = trimSegments(segments);
    if (trimmed.length > 0) {
      blocks.push({
        kind: "list-item",
        listType,
        prefix: `${indent}${listType === "ol" ? `${index}. ` : "• "}`,
        segments: trimmed,
      });
    }
    for (const nested of nestedLists) {
      collectListBlocks(nested.el, nested.tag, depth + 1, blocks);
    }
    index += 1;
  }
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
      collectListBlocks(el, tag, 0, blocks);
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

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&");
}

/**
 * Fallback parser used only in non-DOM environments (e.g. Node unit tests
 * without jsdom/happy-dom). Extracts KaTeX `<annotation>` LaTeX and strips HTML.
 */
function parseMathaticHtmlFallback(html: string): MathaticBlock[] {
  const withoutScripts = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  const replacedKatex = withoutScripts.replace(
    /<span\b[^>]*class="[^"]*katex(?:-display)?[^"]*"[^>]*>[\s\S]*?<annotation\b[^>]*encoding="application\/x-tex"[^>]*>([\s\S]*?)<\/annotation>[\s\S]*?<\/span>/gi,
    (_m, tex: string) => `$${expandMathaticMacros(decodeHtmlEntities(tex).trim())}$`,
  );
  const plain = decodeHtmlEntities(
    replacedKatex
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  );
  return plain
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((text): MathaticBlock => ({
      kind: "paragraph",
      segments: [{ type: "text", text }],
    }));
}

/**
 * Parses Mathatic's rendered Markdown+KaTeX HTML into safe structured blocks
 * (paragraphs, headings, list items, quotes, inline formatting, and LaTeX math).
 */
export function parseMathaticHtml(html: string | null | undefined): MathaticBlock[] {
  if (!html?.trim()) return [];
  if (typeof DOMParser === "undefined") {
    return parseMathaticHtmlFallback(html);
  }
  const doc = new DOMParser().parseFromString(html, "text/html");
  const blocks: MathaticBlock[] = [];
  collectBlocks(doc.body, blocks);
  return blocks;
}

const SAFE_NODE_BUDGET = MAX_RICH_TEXT_NODES - 32;
const SAFE_CHAR_BUDGET = MAX_RICH_TEXT_CHARS - 256;

function toRichTextMarks(
  marks: readonly MathaticInlineMark[] | undefined,
  extra?: MathaticInlineMark,
): RichTextMark[] | undefined {
  const result: RichTextMark[] = [];
  for (const m of marks ?? []) {
    if (!result.some((existing) => existing.type === m)) {
      result.push({ type: m });
    }
  }
  if (extra && !result.some((existing) => existing.type === extra)) {
    result.push({ type: extra });
  }
  return result.length > 0 ? result : undefined;
}

/**
 * Converts a header + Mathatic HTML (and optional note HTML) into a validated
 * `@orbmeet/whiteboard-core` `RichTextDoc` preserving inline & display KaTeX math.
 */
export function mathaticHtmlToRichText(
  header: string | null,
  bodyHtml: string | null | undefined,
  noteHtml?: string | null,
): RichTextDoc {
  const blocks: RichTextBlockNode[] = [];
  let nodeCount = 0;
  let charCount = 0;

  const canSpend = (nodes: number, chars: number): boolean =>
    nodeCount + nodes <= SAFE_NODE_BUDGET && charCount + chars <= SAFE_CHAR_BUDGET;

  if (header?.trim()) {
    const cleanHeader = header.trim();
    if (canSpend(2, cleanHeader.length)) {
      blocks.push({
        type: "heading",
        attrs: { level: 3 },
        content: [{ type: "text", text: cleanHeader, marks: [{ type: "bold" }] }],
      });
      nodeCount += 2;
      charCount += cleanHeader.length;
    }
  }

  const pushInlineFromSegments = (
    segments: readonly MathaticInlineSegment[],
    extraMark?: MathaticInlineMark,
    prefix?: string,
  ): RichTextInlineNode[] => {
    const content: RichTextInlineNode[] = [];
    if (prefix && canSpend(1, prefix.length)) {
      const marks = toRichTextMarks(undefined, extraMark);
      content.push(marks ? { type: "text", text: prefix, marks } : { type: "text", text: prefix });
      nodeCount += 1;
      charCount += prefix.length;
    }
    for (const seg of segments) {
      if (seg.type === "break") {
        if (!canSpend(1, 0)) break;
        content.push({ type: "hardBreak" });
        nodeCount += 1;
        continue;
      }
      if (seg.type === "math") {
        const latex = seg.latex.slice(0, MAX_MATH_LATEX_LENGTH);
        const input = latex.slice(0, MAX_MATH_INPUT_LENGTH);
        if (!input || !canSpend(1, input.length)) continue;
        content.push({
          type: seg.displayMode ? "displayMath" : "inlineMath",
          attrs: { input, latex, syntax: "latex" },
        });
        nodeCount += 1;
        charCount += input.length;
        continue;
      }
      const remaining = SAFE_CHAR_BUDGET - charCount;
      if (remaining <= 0 || !canSpend(1, 1)) break;
      const text = seg.text.slice(0, remaining);
      if (!text) continue;
      const marks = toRichTextMarks(seg.marks, extraMark);
      content.push(marks ? { type: "text", text, marks } : { type: "text", text });
      nodeCount += 1;
      charCount += text.length;
    }
    return content;
  };

  const appendParsedBlocks = (parsed: readonly MathaticBlock[], forceItalic = false): void => {
    for (const block of parsed) {
      if (!canSpend(2, 0)) break;

      // Standalone display math block renders cleanly as a top-level displayMath node.
      if (
        block.kind === "paragraph"
        && block.segments.length === 1
        && block.segments[0].type === "math"
        && block.segments[0].displayMode
      ) {
        const latex = block.segments[0].latex.slice(0, MAX_MATH_LATEX_LENGTH);
        const input = latex.slice(0, MAX_MATH_INPUT_LENGTH);
        if (input && canSpend(1, input.length)) {
          blocks.push({
            type: "displayMath",
            attrs: { input, latex, syntax: "latex" },
          });
          nodeCount += 1;
          charCount += input.length;
        }
        continue;
      }

      const inline = pushInlineFromSegments(
        block.segments,
        forceItalic ? "italic" : undefined,
        block.kind === "list-item" ? block.prefix : undefined,
      );
      if (inline.length === 0) continue;

      if (block.kind === "heading") {
        blocks.push({ type: "heading", attrs: { level: 3 }, content: inline });
        nodeCount += 1;
      } else if (block.kind === "quote") {
        if (canSpend(2, 0)) {
          blocks.push({
            type: "blockquote",
            content: [{ type: "paragraph", content: inline }],
          });
          nodeCount += 2;
        }
      } else {
        blocks.push({ type: "paragraph", content: inline });
        nodeCount += 1;
      }
    }
  };

  appendParsedBlocks(parseMathaticHtml(bodyHtml));
  if (noteHtml?.trim()) {
    appendParsedBlocks(parseMathaticHtml(noteHtml), true);
  }

  return blocks.length > 0 ? { type: "doc", content: blocks } : createEmptyRichTextDoc();
}

/**
 * Estimates the rendered pixel height of a `RichTextDoc` at a given width and
 * font size so figures placed below a problem don't overlap the text.
 */
export function estimateRichTextHeight(
  doc: RichTextDoc,
  widthPx: number,
  fontSize: number,
): number {
  const lineHeight = fontSize * 1.48;
  const charsPerLine = Math.max(24, Math.floor((widthPx - 16) / (fontSize * 0.54)));
  let totalHeight = 16;

  const measureBlock = (block: RichTextBlockNode): void => {
    if (block.type === "displayMath") {
      totalHeight += lineHeight * 2.1;
      return;
    }
    if (block.type === "blockquote" || block.type === "bulletList" || block.type === "orderedList" || block.type === "listItem") {
      for (const child of block.content ?? []) {
        if ("type" in child && child.type !== "text" && child.type !== "inlineMath" && child.type !== "hardBreak") {
          measureBlock(child as RichTextBlockNode);
        }
      }
      return;
    }
    let chars = 0;
    let extraBreaks = 0;
    let hasInlineDisplay = false;
    for (const node of block.content ?? []) {
      if (node.type === "text") chars += node.text.length;
      else if (node.type === "inlineMath") chars += Math.max(4, Math.ceil(node.attrs.latex.length * 0.65));
      else if (node.type === "displayMath") {
        extraBreaks += 2;
        hasInlineDisplay = true;
      } else if (node.type === "hardBreak") extraBreaks += 1;
    }
    const wrappedLines = Math.max(1, Math.ceil(chars / charsPerLine)) + extraBreaks;
    totalHeight += wrappedLines * lineHeight + (hasInlineDisplay ? lineHeight * 0.6 : fontSize * 0.35);
  };

  for (const block of doc.content) {
    measureBlock(block);
  }
  return Math.max(64, Math.ceil(totalHeight));
}

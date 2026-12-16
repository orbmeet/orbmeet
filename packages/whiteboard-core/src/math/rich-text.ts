import * as v from "valibot";
import {
  compileMathInput,
  MAX_MATH_INPUT_LENGTH,
  MAX_MATH_LATEX_LENGTH,
  parseDelimitedMathSpans,
  type MathSyntax,
} from "./asciimath.ts";

/**
 * Bounded rich-text AST shared by text blocks, shape labels, and Orb AI.
 *
 * Mirrors TipTap/ProseMirror JSON so the browser editor binds directly without
 * translation, while iterative validation enforces strict depth, node-count,
 * and character budgets on both client and server.
 */

export const MAX_RICH_TEXT_DEPTH = 32;
export const MAX_RICH_TEXT_NODES = 10_000;
export const MAX_RICH_TEXT_CHARS = 100_000;

export const RICH_TEXT_MARKS = ["bold", "italic", "strike", "code"] as const;
export type RichTextMarkType = (typeof RICH_TEXT_MARKS)[number];

export interface RichTextMark {
  type: RichTextMarkType;
}

export interface RichTextTextNode {
  type: "text";
  text: string;
  marks?: RichTextMark[];
}

export interface RichTextMathNode {
  type: "inlineMath" | "displayMath";
  attrs: {
    input: string;
    latex: string;
    syntax: MathSyntax;
  };
  marks?: RichTextMark[];
}

export interface RichTextHardBreakNode {
  type: "hardBreak";
}

export type RichTextInlineNode =
  | RichTextTextNode
  | RichTextMathNode
  | RichTextHardBreakNode;

export type RichTextJsonValue =
  | string
  | number
  | boolean
  | null
  | RichTextJsonValue[]
  | { [key: string]: RichTextJsonValue };

export interface RichTextBlockNode {
  type: "paragraph" | "heading" | "bulletList" | "orderedList" | "listItem" | "blockquote" | "displayMath";
  attrs?: Record<string, RichTextJsonValue>;
  content?: RichTextNode[];
}

export type RichTextNode = RichTextInlineNode | RichTextBlockNode;

export interface RichTextDoc {
  type: "doc";
  content: RichTextBlockNode[];
}

const VALID_MARKS = new Set<string>(RICH_TEXT_MARKS);
const VALID_BLOCK_TYPES = new Set<string>([
  "paragraph",
  "heading",
  "bulletList",
  "orderedList",
  "listItem",
  "blockquote",
  "displayMath",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

const DOC_KEYS = new Set(["type", "content"]);
const TEXT_KEYS = new Set(["type", "text", "marks"]);
const MARK_KEYS = new Set(["type"]);
const MATH_NODE_KEYS = new Set(["type", "attrs", "marks"]);
const DISPLAY_BLOCK_MATH_NODE_KEYS = new Set(["type", "attrs"]);
const MATH_ATTR_KEYS = new Set(["input", "latex", "syntax"]);
const HARD_BREAK_KEYS = new Set(["type"]);
const HEADING_KEYS = new Set(["type", "attrs", "content"]);
const HEADING_ATTR_KEYS = new Set(["level"]);
const BLOCK_KEYS = new Set(["type", "content"]);

function isValidMarks(marks: unknown): boolean {
  if (marks === undefined) return true;
  if (!Array.isArray(marks) || marks.length > 8) return false;
  for (const mark of marks) {
    if (
      !isPlainRecord(mark)
      || !hasOnlyKeys(mark, MARK_KEYS)
      || typeof mark.type !== "string"
      || !VALID_MARKS.has(mark.type)
    ) {
      return false;
    }
  }
  return true;
}

function isValidMathAttrs(attrs: unknown): boolean {
  if (!isPlainRecord(attrs) || !hasOnlyKeys(attrs, MATH_ATTR_KEYS)) return false;
  const { input, latex, syntax } = attrs;
  return (
    typeof input === "string" && input.length <= MAX_MATH_INPUT_LENGTH
    && typeof latex === "string" && latex.length <= MAX_MATH_LATEX_LENGTH
    && (syntax === "asciimath" || syntax === "latex")
  );
}

/** Iterative bounded validation of a RichTextDoc. */
export function isValidRichTextDoc(value: unknown): value is RichTextDoc {
  if (!isPlainRecord(value) || value.type !== "doc" || !Array.isArray(value.content) || !hasOnlyKeys(value, DOC_KEYS)) {
    return false;
  }

  let nodes = 0;
  let chars = 0;
  const stack: Array<{ node: unknown; depth: number; isBlock: boolean }> = [];
  for (let i = value.content.length - 1; i >= 0; i -= 1) {
    stack.push({ node: value.content[i], depth: 1, isBlock: true });
  }

  while (stack.length > 0) {
    const { node, depth, isBlock } = stack.pop()!;
    if (depth > MAX_RICH_TEXT_DEPTH) return false;
    nodes += 1;
    if (nodes > MAX_RICH_TEXT_NODES) return false;
    if (!isPlainRecord(node) || typeof node.type !== "string") return false;

    if (node.type === "text") {
      if (isBlock || !hasOnlyKeys(node, TEXT_KEYS)) return false;
      if (typeof node.text !== "string") return false;
      chars += node.text.length;
      if (chars > MAX_RICH_TEXT_CHARS) return false;
      if (!isValidMarks(node.marks)) return false;
      continue;
    }

    if (node.type === "inlineMath") {
      if (isBlock || !hasOnlyKeys(node, MATH_NODE_KEYS) || !isValidMathAttrs(node.attrs) || !isValidMarks(node.marks)) {
        return false;
      }
      chars += (node.attrs as { input: string }).input.length;
      if (chars > MAX_RICH_TEXT_CHARS) return false;
      continue;
    }

    if (node.type === "displayMath") {
      const allowedKeys = isBlock ? DISPLAY_BLOCK_MATH_NODE_KEYS : MATH_NODE_KEYS;
      if (!hasOnlyKeys(node, allowedKeys) || !isValidMathAttrs(node.attrs) || (!isBlock && !isValidMarks(node.marks))) {
        return false;
      }
      chars += (node.attrs as { input: string }).input.length;
      if (chars > MAX_RICH_TEXT_CHARS) return false;
      continue;
    }

    if (node.type === "hardBreak") {
      if (isBlock || !hasOnlyKeys(node, HARD_BREAK_KEYS)) return false;
      continue;
    }

    if (!isBlock || !VALID_BLOCK_TYPES.has(node.type)) return false;

    if (node.type === "heading") {
      if (!hasOnlyKeys(node, HEADING_KEYS)) return false;
      if (node.attrs !== undefined) {
        if (!isPlainRecord(node.attrs) || !hasOnlyKeys(node.attrs, HEADING_ATTR_KEYS)) return false;
        const level = node.attrs.level;
        if (level !== undefined && (typeof level !== "number" || !Number.isInteger(level) || level < 1 || level > 3)) {
          return false;
        }
      }
    } else if (!hasOnlyKeys(node, BLOCK_KEYS)) {
      return false;
    }

    if (node.content !== undefined) {
      if (!Array.isArray(node.content)) return false;
      const childrenAreBlocks =
        node.type === "bulletList"
        || node.type === "orderedList"
        || node.type === "listItem"
        || node.type === "blockquote";
      for (let i = node.content.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node.content[i], depth: depth + 1, isBlock: childrenAreBlocks });
      }
    }
  }

  return true;
}

export const richTextDocSchema = v.custom<RichTextDoc>(
  isValidRichTextDoc,
  "Invalid rich text document",
);

export function createEmptyRichTextDoc(): RichTextDoc {
  return { type: "doc", content: [{ type: "paragraph" }] };
}

function isStandaloneDisplayMathLine(trimmed: string): boolean {
  return (
    trimmed.startsWith("$$")
    && trimmed.endsWith("$$")
    && trimmed.length > 4
    && !trimmed.slice(2, -2).includes("$$")
  );
}

/**
 * Build a RichTextDoc from plain text, converting `$...$` into `inlineMath`
 * nodes and standalone `$$...$$` lines into `displayMath` blocks.
 */
export function plainTextToRichText(text: string): RichTextDoc {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: RichTextBlockNode[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (isStandaloneDisplayMathLine(trimmed)) {
      const compiled = compileMathInput(trimmed.slice(2, -2));
      blocks.push({
        type: "displayMath",
        attrs: { ...compiled },
      });
      continue;
    }

    const spans = parseDelimitedMathSpans(line);
    if (spans.length === 0) {
      blocks.push({ type: "paragraph" });
      continue;
    }

    const content: RichTextInlineNode[] = [];
    for (const span of spans) {
      if (span.type === "text") {
        content.push({ type: "text", text: span.content });
      } else {
        const compiled = compileMathInput(span.content);
        content.push({
          type: span.display ? "displayMath" : "inlineMath",
          attrs: compiled,
        });
      }
    }
    blocks.push({ type: "paragraph", content });
  }

  return blocks.length > 0 ? { type: "doc", content: blocks } : createEmptyRichTextDoc();
}

/** Extract readable plain text (preserving `$latex$` for math) for AI, search, and recaps. */
export function richTextToPlainText(doc: RichTextDoc): string {
  const lines: string[] = [];

  const renderInline = (nodes: readonly RichTextNode[] | undefined): string => {
    if (!nodes) return "";
    let out = "";
    for (const node of nodes) {
      if (node.type === "text") {
        out += node.text;
      } else if (node.type === "inlineMath") {
        out += `$${node.attrs.latex || node.attrs.input}$`;
      } else if (node.type === "displayMath") {
        const attrs = node.attrs as { input?: string; latex?: string } | undefined;
        out += `$$${attrs?.latex || attrs?.input || ""}$$`;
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
        lines.push(`$$${attrs?.latex || attrs?.input || ""}$$`);
      } else if (block.type === "paragraph" || block.type === "heading") {
        lines.push(renderInline(block.content));
      } else if (block.type === "bulletList" || block.type === "orderedList" || block.type === "blockquote" || block.type === "listItem") {
        walkBlocks(block.content);
      }
    }
  };

  walkBlocks(doc.content);
  return lines.join("\n").trim();
}

/** Whether a RichTextDoc contains any inline or display math node. */
export function richTextHasMath(doc: RichTextDoc): boolean {
  const stack: RichTextNode[] = [...doc.content];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "inlineMath" || node.type === "displayMath") return true;
    if ("content" in node && Array.isArray(node.content)) {
      for (const child of node.content) stack.push(child);
    }
  }
  return false;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

function isSpaceChar(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch);
}

function appendMarks(
  nodes: RichTextInlineNode[],
  extra: readonly RichTextMark[],
): RichTextInlineNode[] {
  if (extra.length === 0) return nodes;
  return nodes.map((node) => {
    if (node.type !== "text") return node;
    const existing = node.marks ?? [];
    const merged = [...existing];
    for (const mark of extra) {
      if (!merged.some((m) => m.type === mark.type)) merged.push(mark);
    }
    return { ...node, marks: merged };
  });
}

function parseInlineMarkdownMarks(
  text: string,
  inheritedMarks: readonly RichTextMark[] = [],
  depth = 0,
): RichTextInlineNode[] {
  if (!text) return [];
  if (depth > 4) {
    return [{ type: "text", text, ...(inheritedMarks.length > 0 ? { marks: [...inheritedMarks] } : {}) }];
  }
  const nodes: RichTextInlineNode[] = [];
  const pushPlain = (slice: string) => {
    if (!slice) return;
    nodes.push({
      type: "text",
      text: slice,
      ...(inheritedMarks.length > 0 ? { marks: [...inheritedMarks] } : {}),
    });
  };

  let i = 0;
  let plainStart = 0;
  const n = text.length;

  while (i < n) {
    const ch = text[i];

    if (ch === "`") {
      const close = text.indexOf("`", i + 1);
      if (close > i + 1) {
        pushPlain(text.slice(plainStart, i));
        nodes.push(...appendMarks([{ type: "text", text: text.slice(i + 1, close) }], [...inheritedMarks, { type: "code" }]));
        i = close + 1;
        plainStart = i;
        continue;
      }
    }

    if (ch === "~" && text[i + 1] === "~" && !isSpaceChar(text[i + 2])) {
      let close = text.indexOf("~~", i + 2);
      while (close !== -1 && isSpaceChar(text[close - 1])) {
        close = text.indexOf("~~", close + 2);
      }
      if (close > i + 2) {
        pushPlain(text.slice(plainStart, i));
        nodes.push(...parseInlineMarkdownMarks(text.slice(i + 2, close), [...inheritedMarks, { type: "strike" }], depth + 1));
        i = close + 2;
        plainStart = i;
        continue;
      }
    }

    if (ch === "*") {
      let run = 1;
      while (i + run < n && text[i + run] === "*" && run < 3) run += 1;
      const prev = i > 0 ? text[i - 1] : undefined;
      const next = text[i + run];
      const canOpen = !isSpaceChar(next) && !(run === 1 && isWordChar(prev) && isWordChar(next));
      if (canOpen) {
        const delim = "*".repeat(run);
        let searchFrom = i + run;
        let close = -1;
        while (searchFrom < n) {
          const candidate = text.indexOf(delim, searchFrom);
          if (candidate === -1) break;
          const beforeClose = text[candidate - 1];
          const afterClose = text[candidate + run];
          const exactRun = run === 3 || (text[candidate - 1] !== "*" && text[candidate + run] !== "*");
          const intraword = run === 1 && isWordChar(beforeClose) && isWordChar(afterClose);
          if (exactRun && candidate > i + run && !isSpaceChar(beforeClose) && !intraword) {
            close = candidate;
            break;
          }
          searchFrom = candidate + 1;
        }
        if (close !== -1) {
          pushPlain(text.slice(plainStart, i));
          const addedMarks: RichTextMark[] =
            run === 3
              ? [{ type: "bold" }, { type: "italic" }]
              : run === 2
                ? [{ type: "bold" }]
                : [{ type: "italic" }];
          nodes.push(
            ...parseInlineMarkdownMarks(
              text.slice(i + run, close),
              [...inheritedMarks, ...addedMarks],
              depth + 1,
            ),
          );
          i = close + run;
          plainStart = i;
          continue;
        }
      }
      i += run;
      continue;
    }

    i += 1;
  }

  pushPlain(text.slice(plainStart));
  return nodes;
}

const MATH_PLACEHOLDER_PREFIX = "\uE000";
const MATH_PLACEHOLDER_SUFFIX = "\uE001";
const MATH_PLACEHOLDER_RE = /\uE000(\d+)\uE001/g;

function parseInlineMarkdownWithMath(line: string): RichTextInlineNode[] {
  const spans = parseDelimitedMathSpans(line);
  const mathNodes: RichTextInlineNode[] = [];
  // Replace each math span with an opaque placeholder token so Markdown marks
  // (`**...**`, `*...*`, `~~...~~`) can wrap math cleanly without parsing inside it.
  let tokenized = "";
  for (const span of spans) {
    if (span.type === "text") {
      tokenized += span.content;
    } else {
      const idx = mathNodes.length;
      const compiled = compileMathInput(span.content);
      mathNodes.push({
        type: span.display ? "displayMath" : "inlineMath",
        attrs: compiled,
      });
      tokenized += `${MATH_PLACEHOLDER_PREFIX}${idx}${MATH_PLACEHOLDER_SUFFIX}`;
    }
  }

  if (mathNodes.length === 0) {
    return parseInlineMarkdownMarks(tokenized);
  }

  const marked = parseInlineMarkdownMarks(tokenized);
  const out: RichTextInlineNode[] = [];
  for (const node of marked) {
    if (node.type !== "text" || !node.text.includes(MATH_PLACEHOLDER_PREFIX)) {
      out.push(node);
      continue;
    }
    let last = 0;
    MATH_PLACEHOLDER_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MATH_PLACEHOLDER_RE.exec(node.text)) !== null) {
      if (match.index > last) {
        out.push({
          type: "text",
          text: node.text.slice(last, match.index),
          ...(node.marks && node.marks.length > 0 ? { marks: [...node.marks] } : {}),
        });
      }
      const mathNode = mathNodes[Number(match[1])];
      if (mathNode) {
        out.push(
          node.marks && node.marks.length > 0 && (mathNode.type === "inlineMath" || mathNode.type === "displayMath")
            ? { ...mathNode, marks: [...node.marks] }
            : mathNode,
        );
      }
      last = match.index + match[0].length;
    }
    if (last < node.text.length) {
      out.push({
        type: "text",
        text: node.text.slice(last),
        ...(node.marks && node.marks.length > 0 ? { marks: [...node.marks] } : {}),
      });
    }
  }
  return out;
}

/**
 * Parse Markdown + `$math$` / `$$displayMath$$` into a bounded `RichTextDoc`
 * preserving headings, bullet/ordered lists, blockquotes, and inline marks.
 */
export function markdownToRichText(source: string): RichTextDoc {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: RichTextBlockNode[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (isStandaloneDisplayMathLine(trimmed)) {
      const compiled = compileMathInput(trimmed.slice(2, -2));
      blocks.push({ type: "displayMath", attrs: { ...compiled } });
      continue;
    }

    // Multiline `$$` display math block: opening line starts with `$$` without
    // an already-matched closing `$$` on the same line, and a later line closes
    // with a standalone/trailing `$$`.
    if (trimmed.startsWith("$$") && !trimmed.slice(2).includes("$$")) {
      const bodyLines: string[] = [];
      const firstRest = trimmed.slice(2).trim();
      if (firstRest) bodyLines.push(firstRest);
      let closingIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        const candidate = lines[j].trim();
        if (candidate === "$$" || (candidate.endsWith("$$") && !candidate.slice(0, -2).includes("$$"))) {
          const beforeClose = candidate.slice(0, -2).trim();
          if (beforeClose) bodyLines.push(beforeClose);
          closingIdx = j;
          break;
        }
        bodyLines.push(lines[j]);
      }
      if (closingIdx !== -1 && bodyLines.join("\n").trim().length > 0) {
        const compiled = compileMathInput(bodyLines.join("\n").trim());
        blocks.push({ type: "displayMath", attrs: { ...compiled } });
        i = closingIdx;
        continue;
      }
    }

    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (headingMatch) {
      blocks.push({
        type: "heading",
        attrs: { level: headingMatch[1].length },
        content: parseInlineMarkdownWithMath(headingMatch[2]),
      });
      continue;
    }

    if (/^[-*]\s+/.test(line)) {
      const items: RichTextBlockNode[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        const body = lines[i].replace(/^[-*]\s+/, "");
        items.push({
          type: "listItem",
          content: [{ type: "paragraph", content: parseInlineMarkdownWithMath(body) }],
        });
        i += 1;
      }
      i -= 1;
      blocks.push({ type: "bulletList", content: items });
      continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      const items: RichTextBlockNode[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
        const body = lines[i].replace(/^\d+\.\s+/, "");
        items.push({
          type: "listItem",
          content: [{ type: "paragraph", content: parseInlineMarkdownWithMath(body) }],
        });
        i += 1;
      }
      i -= 1;
      blocks.push({ type: "orderedList", content: items });
      continue;
    }

    if (line.startsWith("> ")) {
      blocks.push({
        type: "blockquote",
        content: [{ type: "paragraph", content: parseInlineMarkdownWithMath(line.slice(2)) }],
      });
      continue;
    }

    const inline = parseInlineMarkdownWithMath(line);
    blocks.push(inline.length > 0 ? { type: "paragraph", content: inline } : { type: "paragraph" });
  }

  return blocks.length > 0 ? { type: "doc", content: blocks } : createEmptyRichTextDoc();
}

/** Serialize a `RichTextDoc` back to editable Markdown + `$math$` without losing marks or blocks. */
export function richTextToMarkdown(doc: RichTextDoc): string {
  const lines: string[] = [];

  const markDelimiter = (type: RichTextMarkType): string => {
    if (type === "bold") return "**";
    if (type === "italic") return "*";
    if (type === "strike") return "~~";
    return "`";
  };

  const renderInline = (nodes: readonly RichTextNode[] | undefined): string => {
    if (!nodes || nodes.length === 0) return "";
    interface Leaf {
      text: string;
      marks: RichTextMarkType[];
    }
    const leaves: Leaf[] = [];
    const collect = (list: readonly RichTextNode[]): void => {
      for (const node of list) {
        if (node.type === "text") {
          const marks = (node.marks ?? []).map((m) => m.type);
          const isCode = marks.includes("code");
          // Preserve literal `$` characters across edit round-trips so `\$5, \$6`
          // doesn't re-parse as inline math the next time the text box is edited.
          const text = isCode ? node.text : node.text.replace(/\$/g, "\\$");
          leaves.push({ text, marks });
        } else if (node.type === "inlineMath") {
          const marks = (node.marks ?? []).map((m) => m.type);
          leaves.push({ text: `$${node.attrs.input || node.attrs.latex}$`, marks });
        } else if (node.type === "displayMath") {
          const attrs = node.attrs as { input?: string; latex?: string } | undefined;
          const marks = "marks" in node && Array.isArray(node.marks) ? node.marks.map((m) => m.type) : [];
          leaves.push({ text: `$$${attrs?.input || attrs?.latex || ""}$$`, marks });
        } else if (node.type === "hardBreak") {
          leaves.push({ text: "\n", marks: [] });
        } else if ("content" in node && node.content) {
          collect(node.content);
        }
      }
    };
    collect(nodes);

    // Emit strictly balanced, coalesced Markdown mark spans across adjacent
    // text and math nodes so `**area $x$ units**` and `**$x$**` round-trip
    // cleanly without dropping marks or multiplying delimiters.
    let out = "";
    const openStack: RichTextMarkType[] = [];
    for (let i = 0; i < leaves.length; i += 1) {
      const target = new Set(leaves[i].marks);
      // Find lowest index in openStack that is no longer active; close down to it (LIFO).
      let closeFrom = openStack.length;
      for (let j = 0; j < openStack.length; j += 1) {
        if (!target.has(openStack[j])) {
          closeFrom = j;
          break;
        }
      }
      while (openStack.length > closeFrom) {
        const closing = openStack.pop();
        if (closing) out += markDelimiter(closing);
      }
      // Open any newly active marks, longest upcoming run first so outer marks stay outside.
      const toOpen = [...target].filter((m) => !openStack.includes(m));
      toOpen.sort((a, b) => {
        let runA = 0;
        while (i + runA < leaves.length && leaves[i + runA].marks.includes(a)) runA += 1;
        let runB = 0;
        while (i + runB < leaves.length && leaves[i + runB].marks.includes(b)) runB += 1;
        if (runB !== runA) return runB - runA;
        return RICH_TEXT_MARKS.indexOf(a) - RICH_TEXT_MARKS.indexOf(b);
      });
      for (const mark of toOpen) {
        openStack.push(mark);
        out += markDelimiter(mark);
      }
      out += leaves[i].text;
    }
    while (openStack.length > 0) {
      const closing = openStack.pop();
      if (closing) out += markDelimiter(closing);
    }
    return out;
  };

  const renderBlocks = (blocks: readonly RichTextNode[] | undefined, prefix = ""): string[] => {
    if (!blocks || blocks.length === 0) return [];
    const out: string[] = [];
    for (const block of blocks) {
      if (block.type === "displayMath") {
        const attrs = block.attrs as { input?: string; latex?: string } | undefined;
        out.push(`${prefix}$$${attrs?.input || attrs?.latex || ""}$$`);
      } else if (block.type === "heading") {
        const level = typeof block.attrs?.level === "number" ? block.attrs.level : 1;
        out.push(`${prefix}${"#".repeat(Math.max(1, Math.min(3, level)))} ${renderInline(block.content)}`);
      } else if (block.type === "paragraph") {
        out.push(`${prefix}${renderInline(block.content)}`);
      } else if (block.type === "bulletList") {
        for (const item of block.content ?? []) {
          if (item.type === "listItem") {
            const inner = renderBlocks(item.content);
            if (inner.length === 0) {
              out.push(`${prefix}- `);
            } else {
              out.push(`${prefix}- ${inner[0]}`);
              for (let i = 1; i < inner.length; i += 1) {
                out.push(`${prefix}${inner[i]}`);
              }
            }
          }
        }
      } else if (block.type === "orderedList") {
        let n = 1;
        for (const item of block.content ?? []) {
          if (item.type === "listItem") {
            const inner = renderBlocks(item.content);
            if (inner.length === 0) {
              out.push(`${prefix}${n}. `);
            } else {
              out.push(`${prefix}${n}. ${inner[0]}`);
              for (let i = 1; i < inner.length; i += 1) {
                out.push(`${prefix}${inner[i]}`);
              }
            }
            n += 1;
          }
        }
      } else if (block.type === "blockquote") {
        const inner = renderBlocks(block.content);
        if (inner.length === 0) {
          out.push(`${prefix}> `);
        } else {
          for (const line of inner) {
            out.push(`${prefix}> ${line}`);
          }
        }
      }
    }
    return out;
  };

  lines.push(...renderBlocks(doc.content));

  return lines.join("\n");
}

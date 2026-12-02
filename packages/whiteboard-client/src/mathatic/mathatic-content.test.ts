// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { boundedRichTextValidator } from "@orbmeet/whiteboard-core/math/math-rich-text-schema";
import { INLINE_MATH_NODE } from "@orbmeet/whiteboard-core/math/constants";
import {
  buildMathaticHeaderRichText,
  buildMathaticRichText,
  expandMathaticMacros,
  parseMathaticHtml,
} from "./mathatic-content";

describe("expandMathaticMacros", () => {
  it("expands Mathatic blackboard and delimiter macros without touching unrelated commands", () => {
    expect(expandMathaticMacros("x \\in \\N, y \\in \\Z, z \\in \\R")).toBe(
      "x \\in \\mathbb{N}, y \\in \\mathbb{Z}, z \\in \\mathbb{R}",
    );
    expect(expandMathaticMacros("\\abs{a - b} = \\floor{\\frac{n}{2}} + \\ceil{x}")).toBe(
      "\\left|a - b\\right| = \\left\\lfloor \\frac{n}{2} \\right\\rfloor + \\left\\lceil x \\right\\rceil",
    );
    expect(expandMathaticMacros("a \\Rightarrow b \\land \\Not c")).toBe(
      "a \\Rightarrow b \\land \\Not c",
    );
    expect(expandMathaticMacros("\\abs{\\floor{x} - \\N}")).toBe(
      "\\left|\\left\\lfloor x \\right\\rfloor - \\mathbb{N}\\right|",
    );
  });
});

describe("parseMathaticHtml and buildMathaticRichText", () => {
  it("extracts KaTeX inline and display math and builds valid bounded richText", () => {
    const html = `
      <p>Find all <strong>integers</strong> <span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">n \\in \\N</annotation></semantics></math></span><span class="katex-html">n ∈ N</span></span> such that:</p>
      <span class="katex-display"><span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">0 \\le \\abs{a - b} \\le 3</annotation></semantics></math></span><span class="katex-html">0 ≤ |a-b| ≤ 3</span></span></span>
      <ul>
        <li>First case: <em>even</em></li>
        <li>Second case: <code>odd</code></li>
      </ul>
    `;

    const blocks = parseMathaticHtml(html);
    expect(blocks).toHaveLength(4);
    expect(blocks[0]?.kind).toBe("paragraph");
    expect(blocks[1]?.segments).toEqual([
      { type: "math", latex: "0 \\le \\left|a - b\\right| \\le 3", displayMode: true },
    ]);
    expect(blocks[2]?.prefix).toBe("• ");

    const richText = buildMathaticRichText(blocks);
    expect(() => boundedRichTextValidator.validate(richText)).not.toThrow();

    const doc = richText as unknown as {
      type: string;
      content: Array<{ content?: Array<{ type: string; attrs?: Record<string, unknown> }> }>;
    };
    expect(doc.type).toBe("doc");
    const firstMath = doc.content[0]?.content?.find((n) => n.type === INLINE_MATH_NODE);
    expect(firstMath?.attrs).toEqual({
      input: "n \\in \\mathbb{N}",
      latex: "n \\in \\mathbb{N}",
      displayMode: false,
    });
    const displayMath = doc.content[1]?.content?.find((n) => n.type === INLINE_MATH_NODE);
    expect(displayMath?.attrs).toEqual({
      input: "0 \\le \\left|a - b\\right| \\le 3",
      latex: "0 \\le \\left|a - b\\right| \\le 3",
      displayMode: true,
    });
  });

  it("ignores scripts and builds valid header rich text", () => {
    const blocks = parseMathaticHtml('<p>Hello<script>alert(1)</script> world</p>');
    expect(blocks).toEqual([
      { kind: "paragraph", segments: [{ type: "text", text: "Hello world" }] },
    ]);
    const header = buildMathaticHeaderRichText("BDMO 2024 · Regional · Junior · #1");
    expect(() => boundedRichTextValidator.validate(header)).not.toThrow();
  });
});

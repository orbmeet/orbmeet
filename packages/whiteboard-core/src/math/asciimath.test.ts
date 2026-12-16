import { describe, expect, it } from "vitest";
import {
  asciiMathToLatex,
  compileMathInput,
  parseDelimitedMathSpans,
} from "./asciimath.ts";
import {
  isValidRichTextDoc,
  plainTextToRichText,
  richTextHasMath,
  richTextToMarkdown,
  richTextToPlainText,
} from "./rich-text.ts";

describe("asciiMathToLatex", () => {
  it("compiles fractions, scripts, roots, greek, and logic symbols", () => {
    expect(asciiMathToLatex("(a+b)/c")).toBe("\\frac{a + b}{c}");
    expect(asciiMathToLatex("x^2 + y_1")).toBe("x^{2} + y_{1}");
    expect(asciiMathToLatex("sqrt(x^2 + 1)")).toBe("\\sqrt{x^{2} + 1}");
    expect(asciiMathToLatex("root(3)(x)")).toBe("\\sqrt[3]{x}");
    expect(asciiMathToLatex("alpha + beta <= gamma")).toBe("\\alpha + \\beta \\le \\gamma");
    expect(asciiMathToLatex("p and not q => r")).toBe("p \\land \\neg q \\implies r");
    expect(asciiMathToLatex("x in RR")).toBe("x \\in \\mathbb{R}");
  });

  it("compiles bars, norms, and matrices", () => {
    expect(asciiMathToLatex("|x - 1|")).toBe("\\left|x - 1\\right|");
    expect(asciiMathToLatex("||v||")).toBe("\\left\\|v\\right\\|");
    expect(asciiMathToLatex("[[1, 2], [3, 4]]")).toBe("\\begin{bmatrix}1 & 2 \\\\ 3 & 4\\end{bmatrix}");
  });

  it("completes in linear time on adversarial deeply nested input", () => {
    const hostile = "(".repeat(200) + "x" + ")".repeat(200);
    const start = performance.now();
    const out = asciiMathToLatex(hostile);
    const elapsedMs = performance.now() - start;
    expect(typeof out).toBe("string");
    expect(elapsedMs).toBeLessThan(50);
  });

  it("respects explicit latex vs asciimath syntax without \\relax hacks", () => {
    expect(compileMathInput("x^2 + 1", "latex")).toEqual({
      input: "x^2 + 1",
      latex: "x^2 + 1",
      syntax: "latex",
    });
    expect(compileMathInput("\\frac{1}{2}")).toEqual({
      input: "\\frac{1}{2}",
      latex: "\\frac{1}{2}",
      syntax: "latex",
    });
    expect(compileMathInput("1/2")).toEqual({
      input: "1/2",
      latex: "\\frac{1}{2}",
      syntax: "asciimath",
    });
  });
});

describe("rich-text & delimited math spans", () => {
  it("parses inline and display spans while honoring escaped dollar signs", () => {
    const spans = parseDelimitedMathSpans("Price is \\$5, area is $pi r^2$, total $$a^2 + b^2 = c^2$$");
    expect(spans).toEqual([
      { type: "text", content: "Price is $5, area is " },
      { type: "math", content: "pi r^2", display: false },
      { type: "text", content: ", total " },
      { type: "math", content: "a^2 + b^2 = c^2", display: true },
    ]);
  });

  it("round-trips plainTextToRichText and richTextToPlainText with math", () => {
    const doc = plainTextToRichText("Solve $x^2 - 4 = 0$\n$$(x-2)(x+2)=0$$");
    expect(isValidRichTextDoc(doc)).toBe(true);
    expect(richTextHasMath(doc)).toBe(true);
    expect(richTextToPlainText(doc)).toBe("Solve $x^{2} - 4 = 0$\n$$\\left(x - 2\\right) \\left(x + 2\\right) = 0$$");
  });

  it("rejects excessively nested rich text documents", () => {
    let node: Record<string, unknown> = { type: "paragraph", content: [{ type: "text", text: "deep" }] };
    for (let i = 0; i < 40; i += 1) {
      node = { type: "blockquote", content: [node] };
    }
    expect(isValidRichTextDoc({ type: "doc", content: [node] })).toBe(false);
  });

  it("escapes LaTeX metacharacters, merges double primes, and handles astral code points in AsciiMath", () => {
    const tex = asciiMathToLatex("f''(x) + 50% & #1");
    expect(tex).toContain("''");
    expect(tex).toContain("\\%");
    expect(tex).toContain("\\&");
    expect(tex).toContain("\\#");
    // Astral code point does not split surrogate pairs
    expect(asciiMathToLatex("𝑥 + 1")).toContain("𝑥");
  });

  it("parses multiple $$ on one line without collapsing into display math and honors CommonMark flanking *", () => {
    const multiDisplay = plainTextToRichText("$$a$$ + $$b$$");
    expect(multiDisplay.content[0]?.type).toBe("paragraph");

    // 2 * 3 * 4 has non-flanking asterisks and must stay plain text
    const mathMult = plainTextToRichText("2 * 3 * 4");
    expect(richTextToPlainText(mathMult)).toBe("2 * 3 * 4");
    const firstPara = mathMult.content[0];
    expect(firstPara?.type === "paragraph" && firstPara.content?.every((n) => n.type === "text" && !n.marks?.length)).toBe(true);

    // Nested bold + italic survives cleanly
    const nested = plainTextToRichText("**bold *and italic* end**");
    expect(isValidRichTextDoc(nested)).toBe(true);
    expect(richTextToPlainText(nested)).toContain("bold");
    expect(richTextToPlainText(nested)).toContain("and italic");
  });

  it("treats Object.prototype property names as plain identifiers instead of crashing", () => {
    expect(asciiMathToLatex("hasOwnProperty")).toBe("hasOwnProperty");
    expect(asciiMathToLatex("constructor + valueOf + toString")).toBe("constructor + valueOf + toString");
  });

  it("handles chained scripts, text() escaping, sup2, and bounded compileMathInput", () => {
    expect(asciiMathToLatex("x_a_b")).toBe("x_{{a}_{b}}");
    expect(asciiMathToLatex("x^2^3")).toBe("x^{{2}^{3}}");
    expect(asciiMathToLatex('text("a\\\\b^c~d")')).toContain("\\text{");
    expect(asciiMathToLatex('text("a\\\\b^c~d")')).toContain("\\textbackslash{}");
    expect(asciiMathToLatex('text("a\\\\b^c~d")')).toContain("\\textasciicircum{}");
    expect(asciiMathToLatex('text("a\\\\b^c~d")')).toContain("\\textasciitilde{}");
    expect(asciiMathToLatex("A sup2 B")).toBe("A \\supset B");

    const huge = "x + ".repeat(1_000);
    const compiled = compileMathInput(huge);
    expect(compiled.input.length).toBeLessThanOrEqual(2_000);
  });

  it("rejects unknown rich-text keys/block-in-inline nodes and preserves multi-block markdown", () => {
    expect(
      isValidRichTextDoc({
        type: "doc",
        extra: true,
        content: [{ type: "paragraph", content: [{ type: "text", text: "ok" }] }],
      }),
    ).toBe(false);
    expect(
      isValidRichTextDoc({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "paragraph", content: [{ type: "text", text: "nested" }] }],
          },
        ],
      }),
    ).toBe(false);

    const md = richTextToMarkdown({
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                { type: "paragraph", content: [{ type: "text", text: "First para" }] },
                { type: "paragraph", content: [{ type: "text", text: "Second para" }] },
              ],
            },
          ],
        },
        {
          type: "blockquote",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "Quote 1" }] },
            { type: "displayMath", attrs: { input: "x^2", latex: "x^{2}", syntax: "asciimath" } },
          ],
        },
      ],
    });
    expect(md).toContain("First para");
    expect(md).toContain("Second para");
    expect(md).toContain("> Quote 1");
    expect(md).toContain("$$x^2$$");
  });

  it("handles negative inequalities (x<-1) and adjacent absolute values (|a||b|)", () => {
    const neg = asciiMathToLatex("x<-1");
    expect(neg).not.toContain("\\leftarrow");
    expect(neg).toContain("<");
    expect(neg).toContain("- 1");

    const abs = asciiMathToLatex("|a||b|");
    expect(abs).toBe("\\left|a\\right| \\left|b\\right|");

    const norm = asciiMathToLatex("||v||");
    expect(norm).toBe("\\left\\|v\\right\\|");
  });
});

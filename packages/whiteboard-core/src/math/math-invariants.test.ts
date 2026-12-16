import { describe, expect, it } from "vitest";
import {
  asciiMathToLatex,
  formatReadableLatex,
  isValidRichTextDoc,
  markdownToRichText,
  richTextToMarkdown,
  richTextToPlainText,
} from "./index.ts";

describe("math parser, rich-text round-trip, and LaTeX formatting invariants", () => {
  it("binds tight function calls tighter than division without swallowing space-separated groups", () => {
    expect(asciiMathToLatex("sin(x)/x")).toBe("\\frac{\\sin\\left(x\\right)}{x}");
    expect(asciiMathToLatex("f(x)/g(x)")).toBe("\\frac{f\\left(x\\right)}{g\\left(x\\right)}");
    expect(asciiMathToLatex("f'(x)/g'(x)")).toBe("\\frac{f'\\left(x\\right)}{g'\\left(x\\right)}");
    expect(asciiMathToLatex("log(n)/n")).toBe("\\frac{\\log\\left(n\\right)}{n}");
    expect(asciiMathToLatex("d/dx (x^2)")).toBe("\\frac{d}{dx} \\left(x^{2}\\right)");
    expect(asciiMathToLatex("1/n (x_1 + x_2)")).toBe("\\frac{1}{n} \\left(x_{1} + x_{2}\\right)");
  });

  it("handles unary signs in exponents without stripping grouping or consuming separated tokens", () => {
    expect(asciiMathToLatex("x^-1")).toBe("x^{-1}");
    expect(asciiMathToLatex("e^-x")).toBe("e^{-x}");
    expect(asciiMathToLatex("10^-3")).toBe("10^{-3}");
    expect(asciiMathToLatex("x^-(a+b)")).toBe("x^{-\\left(a + b\\right)}");
    expect(asciiMathToLatex("e^-(x+1)")).toBe("e^{-\\left(x + 1\\right)}");
    expect(asciiMathToLatex("x^+ + 1")).toBe("x^{+} + 1");
    expect(asciiMathToLatex("A^- B")).toBe("A^{-} B");
  });

  it("preserves Markdown formatting across math nodes and avoids swallowing text after inline $$", () => {
    const boldMath = markdownToRichText("Check **$x + 1$** now");
    expect(isValidRichTextDoc(boldMath)).toBe(true);
    const para = boldMath.content[0];
    expect(para?.type).toBe("paragraph");
    const paraContent = para?.type === "paragraph" ? para.content : undefined;
    const mathNode = paraContent?.find((n) => n.type === "inlineMath");
    expect(mathNode?.type).toBe("inlineMath");
    expect(mathNode?.type === "inlineMath" ? mathNode.marks : undefined).toEqual([{ type: "bold" }]);
    expect(richTextToPlainText(boldMath)).not.toContain("**");
    expect(richTextToMarkdown(boldMath)).toBe("Check **$x + 1$** now");

    const spanned = markdownToRichText("**area $x$ units**");
    expect(isValidRichTextDoc(spanned)).toBe(true);
    expect(richTextToMarkdown(spanned)).toBe("**area $x$ units**");
    expect(richTextToMarkdown(markdownToRichText(richTextToMarkdown(spanned)))).toBe("**area $x$ units**");

    const multiline = markdownToRichText("Before\n$$\n\\frac{a}{b}\n$$\nAfter");
    expect(multiline.content.map((b) => b.type)).toEqual(["paragraph", "displayMath", "paragraph"]);

    const inlineDoubleDollar = markdownToRichText("$$x$$ is big\nplain paragraph\nso $$y$$");
    expect(inlineDoubleDollar.content.map((b) => b.type)).toEqual(["paragraph", "paragraph", "paragraph"]);
    expect(richTextToPlainText(inlineDoubleDollar)).toContain("plain paragraph");
  });

  it("round-trips escaped literal dollar signs without turning prose into math", () => {
    const initial = markdownToRichText("Prices are \\$5 and \\$6 today");
    expect(initial.content[0]?.type).toBe("paragraph");
    const serialized = richTextToMarkdown(initial);
    expect(serialized).toContain("\\$5");
    expect(serialized).toContain("\\$6");

    const reparsed = markdownToRichText(serialized);
    const para = reparsed.content[0];
    expect(para?.type).toBe("paragraph");
    const reparsedContent = para?.type === "paragraph" ? para.content : undefined;
    expect(reparsedContent?.every((n) => n.type === "text")).toBe(true);
    expect(richTextToPlainText(reparsed)).toBe("Prices are $5 and $6 today");
  });

  it("formats nested LaTeX braces and symbols cleanly for PDF/plain text", () => {
    expect(formatReadableLatex("\\sqrt{x^{2} + 1}")).toBe("sqrt(x^2 + 1)");
    expect(formatReadableLatex("\\frac{x^{2}}{3}")).toBe("(x^2)/(3)");
    expect(formatReadableLatex("\\alpha + \\beta")).toBe("α + β");
    expect(formatReadableLatex("\\frac{\\sqrt{a^{2}+b^{2}}}{c+1}")).toBe("(sqrt(a^2+b^2))/(c+1)");
  });
});

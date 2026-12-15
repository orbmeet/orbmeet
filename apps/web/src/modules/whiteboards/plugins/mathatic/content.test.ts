// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { isValidRichTextDoc, richTextToPlainText } from "@orbmeet/whiteboard-core/math";
import { expandMathaticMacros, mathaticHtmlToRichText, parseMathaticHtml } from "./content";

describe("Mathatic content parsing", () => {
  it("expands Mathatic custom KaTeX macros including nested arguments", () => {
    expect(expandMathaticMacros("x \\in \\N, y \\in \\Z, z \\in \\R")).toBe(
      "x \\in \\mathbb{N}, y \\in \\mathbb{Z}, z \\in \\mathbb{R}",
    );
    expect(expandMathaticMacros("\\abs{\\floor{x/2}} + \\ceil{y}")).toBe(
      "\\left|\\left\\lfloor x/2 \\right\\rfloor\\right| + \\left\\lceil y \\right\\rceil",
    );
    expect(expandMathaticMacros("\\N\\text{ and }\\C")).toBe("\\mathbb{N}\\text{ and }\\mathbb{C}");
  });

  it("extracts KaTeX annotations, lists, formatting, and produces a valid RichTextDoc", () => {
    const html = `
      <p>Find all <strong>positive</strong> integers <span class="katex"><math><semantics><annotation encoding="application/x-tex">n \\in \\N</annotation></semantics></math></span> such that:</p>
      <span class="katex-display"><span class="katex"><math><semantics><annotation encoding="application/x-tex">\\abs{n-3} = 5</annotation></semantics></math></span></span>
      <ul><li>Case <em>one</em></li><li>Case two</li></ul>
      <script>alert(1)</script>
    `;

    const blocks = parseMathaticHtml(html);
    expect(blocks.some((b) => b.kind === "list-item")).toBe(true);
    expect(blocks.some((b) => b.segments.some((s) => s.type === "math" && s.displayMode))).toBe(true);

    const doc = mathaticHtmlToRichText("BDMO 2024 National · Junior · #1", html, "<p>Hint: check cases.</p>");
    expect(isValidRichTextDoc(doc)).toBe(true);
    expect(doc.content.some((b) => b.type === "displayMath")).toBe(true);

    const plain = richTextToPlainText(doc);
    expect(plain).toContain("BDMO 2024 National · Junior · #1");
    expect(plain).toContain("\\mathbb{N}");
    expect(plain).toContain("\\left|n-3\\right| = 5");
    expect(plain).toContain("Case one");
    expect(plain).toContain("Hint: check cases.");
    expect(plain).not.toContain("alert(1)");
  });
});

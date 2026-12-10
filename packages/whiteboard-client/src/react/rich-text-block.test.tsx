import { renderToStaticMarkup } from "react-dom/server";
import { isValidRichTextDoc, type RichTextDoc } from "@orbmeet/whiteboard-core/math";
import { describe, expect, it } from "vitest";
import { RichTextBlock } from "./rich-text-block.tsx";

describe("RichTextBlock security", () => {
  it("escapes untrusted math input when KaTeX produces an empty fallback", () => {
    const content: RichTextDoc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "inlineMath",
              attrs: {
                input: '<img src=x onerror="alert(1)">',
                latex: " ",
                syntax: "latex",
              },
            },
          ],
        },
        {
          type: "displayMath",
          attrs: {
            input: "<script>alert(2)</script>",
            latex: " ",
            syntax: "latex",
          },
        },
      ],
    };
    expect(isValidRichTextDoc(content)).toBe(true);
    const html = renderToStaticMarkup(
      <RichTextBlock
        element={{
          id: "t_xss",
          pageId: "page_1",
          zIndex: "a0",
          type: "text",
          x: 0,
          y: 0,
          w: 240,
          h: 120,
          rotation: 0,
          locked: false,
          color: "#000000",
          fontSize: 18,
          align: "left",
          autoHeight: true,
          content,
        }}
        isEditing={false}
        canEdit={false}
        onCommit={() => {}}
        onExitEdit={() => {}}
      />,
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;img");
    expect(html).toContain("&lt;script");
  });
});

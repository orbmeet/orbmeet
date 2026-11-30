// @vitest-environment jsdom

import * as stylex from "@stylexjs/stylex";
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Textarea } from "./textarea";

const overrides = stylex.create({ tall: { minHeight: 200 } });

function render(markup: string): HTMLElement {
  const container = document.createElement("div");
  container.innerHTML = markup;
  return container;
}

describe("Textarea", () => {
  it("renders a textarea that its label names", () => {
    const container = render(renderToStaticMarkup(<Textarea label="Reason" rows={3} />));
    const control = container.querySelector("textarea");
    const label = container.querySelector("label");
    expect(control).not.toBeNull();
    expect(container.querySelector("input")).toBeNull();
    expect(control?.getAttribute("rows")).toBe("3");
    expect(label?.textContent).toBe("Reason");
    expect(label?.getAttribute("for")).toBe(control?.id);
  });

  it("drives Field's invalid state from the error prop and says why", () => {
    const container = render(renderToStaticMarkup(
      <Textarea label="Guests" description="Up to 10 people" error="“sam@example” isn’t complete." />,
    ));
    expect(container.querySelector("textarea")?.getAttribute("aria-invalid")).toBe("true");
    expect(container.textContent).toContain("“sam@example” isn’t complete.");
    // The error takes the description's place rather than stacking under it.
    expect(container.textContent).not.toContain("Up to 10 people");
  });

  it("stays valid without an error and describes itself with its description", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Textarea label="Guests" description="Up to 10 people" />));
      const control = container.querySelector("textarea");
      expect(control?.getAttribute("aria-invalid")).not.toBe("true");
      const describedBy = control?.getAttribute("aria-describedby") ?? "";
      expect(describedBy).not.toBe("");
      expect(document.getElementById(describedBy)?.textContent).toBe("Up to 10 people");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("supports an explicit accessible name without a visible label", () => {
    const container = render(renderToStaticMarkup(<Textarea aria-label="Cancellation reason" />));
    expect(container.querySelector("label")).toBeNull();
    expect(container.querySelector("textarea")?.getAttribute("aria-label")).toBe("Cancellation reason");
  });

  it("applies sx to the textarea", () => {
    const container = render(renderToStaticMarkup(<Textarea aria-label="Notes" sx={overrides.tall} />));
    const classes = container.querySelector("textarea")?.className.split(" ") ?? [];
    for (const cls of (stylex.props(overrides.tall).className ?? "").split(" ")) {
      expect(classes).toContain(cls);
    }
  });

  it("forwards its ref and change events to the textarea", async () => {
    const ref = createRef<HTMLTextAreaElement>();
    const values: string[] = [];
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <Textarea aria-label="Notes" ref={ref} onChange={(event) => values.push(event.target.value)} />,
      ));
      expect(ref.current).toBeInstanceOf(HTMLTextAreaElement);
      await act(async () => {
        const control = ref.current!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(control, "hello");
        control.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(values).toEqual(["hello"]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

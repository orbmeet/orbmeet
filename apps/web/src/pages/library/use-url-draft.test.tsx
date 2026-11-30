// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { useUrlDraft } from "./use-url-draft";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function mount(initial: string) {
  let api!: ReturnType<typeof useUrlDraft>;
  function Probe({ routeQuery }: { routeQuery: string }) {
    api = useUrlDraft(routeQuery);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const route = (routeQuery: string) => act(() => root.render(<Probe routeQuery={routeQuery} />));
  route(initial);
  return { api: () => api, route, unmount: () => act(() => root.unmount()) };
}

describe("useUrlDraft", () => {
  it("keeps what was typed while the URL catches up with what was sent", () => {
    const box = mount("");
    act(() => box.api().setDraft("ab"));
    act(() => box.api().noteSent("ab"));
    act(() => box.api().setDraft("abc"));
    box.route("ab");
    expect(box.api().draft).toBe("abc");
    box.unmount();
  });

  it("takes the URL's query when Back returns to one this box sent earlier", () => {
    const box = mount("");
    act(() => box.api().setDraft("abc"));
    act(() => box.api().noteSent("abc"));
    box.route("abc");
    // Search elsewhere clears the box; Back returns to ?q=abc.
    box.route("");
    expect(box.api().draft).toBe("");
    box.route("abc");
    expect(box.api().draft).toBe("abc");
    box.unmount();
  });

  it("clears a stale sentQuery when an external URL change intervenes before it lands", () => {
    const box = mount("");
    act(() => box.api().setDraft("foo"));
    act(() => box.api().noteSent("foo"));
    // External navigation lands on ?q=bar before ?q=foo ever commits.
    box.route("bar");
    expect(box.api().draft).toBe("bar");
    // Navigating back to ?q=foo must update the draft instead of skipping it.
    box.route("foo");
    expect(box.api().draft).toBe("foo");
    box.unmount();
  });
});

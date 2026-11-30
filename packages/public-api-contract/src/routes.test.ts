import { describe, expect, it } from "vitest";

import { publicApiRoutes, withQuery } from "./routes.ts";

describe("publicApiRoutes", () => {
  it("names the v1 collection endpoints with their trailing slash", () => {
    expect(publicApiRoutes).toMatchObject({
      me: "/api/v1/me",
      targets: "/api/v1/targets",
      schedules: "/api/v1/schedules/",
      meetings: "/api/v1/meetings/",
    });
  });

  it("encodes a schedule id into its path segment", () => {
    expect(publicApiRoutes.schedule("schedule_abc")).toBe("/api/v1/schedules/schedule_abc");
    expect(publicApiRoutes.schedule("a/b?c")).toBe("/api/v1/schedules/a%2Fb%3Fc");
  });
});

describe("withQuery", () => {
  it("leaves the path alone without parameters", () => {
    expect(withQuery("/api/v1/schedules/")).toBe("/api/v1/schedules/");
    expect(withQuery("/api/v1/schedules/", new URLSearchParams())).toBe("/api/v1/schedules/");
  });

  it("appends encoded parameters", () => {
    expect(withQuery("/api/v1/targets", new URLSearchParams({ q: "Ada & co" })))
      .toBe("/api/v1/targets?q=Ada+%26+co");
  });
});

import { describe, expect, it, vi } from "vitest";

const callbacks = vi.hoisted(() => ({
  signIn: vi.fn(),
  link: vi.fn(),
}));

vi.mock("@/modules/identity/server/oauth-google-callback.server", () => ({
  handleGoogleCallbackRequest: callbacks.signIn,
}));
vi.mock("@/modules/identity/server/oauth-google-link-callback.server", () => ({
  linkGoogleAccountFromCallback: callbacks.link,
}));

import { Route as GoogleCallbackRoute } from "./google";
import { Route as GoogleLinkCallbackRoute } from "./google-link";

type RouteWithHandlers = {
  options: {
    server: {
      handlers: {
        GET: (ctx: { request: Request }) => Promise<Response>;
      };
    };
  };
};

describe("OAuth callback Service Worker navigation preload guard", () => {
  it("ignores navigation preload requests on /api/auth/callback/google without consuming OAuth state", async () => {
    const get = (GoogleCallbackRoute as unknown as RouteWithHandlers).options.server.handlers.GET;
    const response = await get({
      request: new Request("https://orbmeet.test/api/auth/callback/google?code=abc&state=xyz", {
        headers: { "Service-Worker-Navigation-Preload": "true" },
      }),
    });

    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(callbacks.signIn).not.toHaveBeenCalled();
  });

  it("ignores navigation preload requests on /api/auth/callback/google-link without consuming OAuth state", async () => {
    const get = (GoogleLinkCallbackRoute as unknown as RouteWithHandlers).options.server.handlers.GET;
    const response = await get({
      request: new Request("https://orbmeet.test/api/auth/callback/google-link?code=abc&state=xyz", {
        headers: { "Service-Worker-Navigation-Preload": "true" },
      }),
    });

    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(callbacks.link).not.toHaveBeenCalled();
  });
});

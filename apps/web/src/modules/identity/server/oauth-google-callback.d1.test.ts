import { env as workerEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accounts, users, verifications } from "@orbmeet/db/schema";
import { createTestDb, type TestDb } from "@/test/db";

const env = {
  ...workerEnv,
  APP_URL: "https://orbmeet.test",
  AUTH_SECRET: "test-auth-secret-with-at-least-32-characters",
} as Env;
let googlePayload: { sub: string; email: string; hd?: string; name?: string };

vi.mock("@tanstack/react-start/server", async (original) => ({
  ...await original<typeof import("@tanstack/react-start/server")>(),
  getRequest: () => new Request("https://orbmeet.test/api/auth/callback/google", { headers: { "User-Agent": "test" } }),
}));
vi.mock("@/platform/runtime/server-runtime.server", () => ({ getEnv: async () => env, getOptionalEnv: async () => env }));
vi.mock("@/platform/http/rate-limit.server", () => ({
  enforceIpRateLimit: async () => {},
  enforceRateLimit: async () => {},
}));
vi.mock("@/platform/http/cookies.server", async (original) => ({
  ...await original<typeof import("@/platform/http/cookies.server")>(),
  appendCookies: () => {},
}));
vi.mock("./oauth-state", () => ({ findOAuthStateCookie: () => ({ name: "oauth_state" }) }));
vi.mock("./oauth-cookies", () => ({ clearOAuthStateCookies: () => [] }));
vi.mock("./disposable-email", () => ({ checkDisposableEmail: async () => {} }));
vi.mock("./oauth-google.server", async (original) => ({
  ...await original<typeof import("./oauth-google.server")>(),
  decryptVerifier: async () => "verifier",
  exchangeAndVerifyGoogleCode: async () => googlePayload,
}));

import { handleGoogleCallbackRequest } from "./oauth-google-callback.server";

let db: TestDb;
beforeEach(async () => {
  db = await createTestDb();
});

async function callback() {
  const state = crypto.randomUUID();
  const now = new Date();
  await db.insert(verifications).values({
    id: crypto.randomUUID(),
    type: "oauth_pkce",
    identifier: `oauth:${state}`,
    value: "encrypted-verifier",
    data: null,
    expiresAt: new Date(now.getTime() + 600_000),
    createdAt: now,
    updatedAt: now,
  });
  return handleGoogleCallbackRequest(new Request("https://orbmeet.test/api/auth/callback/google"), { code: "code", state });
}

describe("Google sign-up", () => {
  it("does not create an account for an address Google does not host", async () => {
    googlePayload = { sub: "google-1", email: "alice@company.example", name: "Alice" };

    await expect(callback()).rejects.toMatchObject({ code: "EMAIL_SIGNUP_REQUIRED" });

    await expect(db.select().from(users)).resolves.toEqual([]);
    await expect(db.select().from(accounts)).resolves.toEqual([]);
  });

  it("creates the account when Google hosts the mailbox", async () => {
    googlePayload = { sub: "google-2", email: "bob@company.example", hd: "company.example", name: "Bob" };

    const result = await callback();

    expect(result.user.email).toBe("bob@company.example");
    await expect(db.select().from(accounts)).resolves.toHaveLength(1);
  });
});

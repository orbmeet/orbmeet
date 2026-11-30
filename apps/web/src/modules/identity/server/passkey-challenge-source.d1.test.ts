import { env as workerEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "@/test/db";
import { networkOf } from "@/platform/http/client-ip";

const env = { ...workerEnv, APP_URL: "https://orbmeet.test", AUTH_SECRET: "test-auth-secret-with-at-least-32-characters" } as Env;
let clientIp = "";
vi.mock("@/platform/runtime/server-runtime.server", () => ({ getEnv: async () => env }));
vi.mock("@/platform/http/rate-limit.server", () => ({ enforceIpRateLimit: async () => {}, enforceRateLimit: async () => {} }));
vi.mock("@/platform/http/client-ip.server", () => ({
  getClientIP: () => clientIp,
  getClientNetwork: () => networkOf(clientIp) ?? clientIp,
}));

import { MAX_ACTIVE_PASSKEY_AUTH_CHALLENGES_PER_SOURCE, startPasskeyAuthenticationImpl } from "./passkey.server";

beforeEach(async () => {
  await createTestDb();
});

describe("passkey sign-in challenge pool", () => {
  it("gives one IPv6 network one share of the pool, however many addresses it uses", async () => {
    clientIp = "2001:db8:1:2::1";
    for (let index = 0; index < MAX_ACTIVE_PASSKEY_AUTH_CHALLENGES_PER_SOURCE; index += 1) {
      await startPasskeyAuthenticationImpl();
    }
    const attempt = () => startPasskeyAuthenticationImpl().then(() => "started", (error: { code?: string }) => error.code);

    clientIp = "2001:db8:1:2:ffff:1:2:3";
    expect(await attempt()).toBe("RATE_LIMITED");
    clientIp = "2001:db8:1:3::1";
    expect(await attempt()).toBe("started");
  }, 120_000);
});

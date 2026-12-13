// Ports, URLs and shared secrets of the smoke-test stack. Every port sits
// outside what a dev stack (3000, 27880) or a production media node
// (7880-7885) uses, so the suite can run beside either.
import { fileURLToPath } from "node:url";

export const WEB_PORT = 13000;
export const LIVEKIT_PORT = 17880;

export const WEB_URL = `http://localhost:${WEB_PORT}`;

export const WEB_DIR = fileURLToPath(new URL("..", import.meta.url));
/** Everything a run writes outside the D1/DO state; wiped by e2e/run.ts. */
export const RUN_DIR = fileURLToPath(new URL("../.cloudflare/e2e-run", import.meta.url));

export const LIVEKIT_CONTAINER = "orbmeet-e2e-livekit";
// Test-only, like the secrets below.
export const LIVEKIT_API_KEY = "e2ekey";
export const LIVEKIT_KEYS = { [LIVEKIT_API_KEY]: "e2e-livekit-secret-0123456789abcdef" };

/** The Worker's `.dev.vars.e2e`. */
export const WEB_VARS: Record<string, string> = {
  APP_URL: WEB_URL,
  ENVIRONMENT: "development",
  AUTH_SECRET: "e2e-auth-secret-0123456789abcdef0123456789",
  EMAIL_FROM_ADDRESS: "Orb Meet <noreply@example.com>",
  NODES: JSON.stringify({
    e2e: {
      media: { url: `ws://localhost:${LIVEKIT_PORT}`, capacity: 100, keys: LIVEKIT_KEYS },
    },
  }),
  TRANSCRIPTION_INTERNAL_KEYS: JSON.stringify({ "agent-e2e": "e2e-transcription-key-0123456789abcdef" }),
  // No R2 credentials: the bucket is simulated in the e2e state dir.
  R2_ACCESS_KEY_ID: "",
  R2_SECRET_ACCESS_KEY: "",
  R2_ACCOUNT_ID: "",
  R2_BUCKET_NAME: "orbmeet-storage-e2e",
  MATHINK_ORIGIN_URL: "http://127.0.0.1:9",
  MATHINK_ORIGIN_SECRET: "e2e-mathink-secret",
};

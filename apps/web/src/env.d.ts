import type { MeetingRoom } from "@/app/durable-objects/meeting-room";
import type { WhiteboardRoom } from "@/app/durable-objects/whiteboard-room";
import type { SerialScope } from "@/app/serial/serial-scope";

// Config-derived types bind Durable Object namespaces unparameterized; these
// restore the RPC surfaces the classes actually expose, for both the global
// Env and the `Cloudflare.Env` the vitest plugin types `cloudflare:workers`
// with.
declare global {
  namespace Cloudflare {
    interface Env {
      MEETING_ROOM: DurableObjectNamespace<MeetingRoom>;
      WHITEBOARD_ROOM: DurableObjectNamespace<WhiteboardRoom>;
      SERIAL_SCOPES: DurableObjectNamespace<SerialScope>;
    }
  }

  const __STYLEX_DEV__: boolean;

  interface Env {
    MEETING_ROOM: DurableObjectNamespace<MeetingRoom>;
    WHITEBOARD_ROOM: DurableObjectNamespace<WhiteboardRoom>;
    SERIAL_SCOPES: DurableObjectNamespace<SerialScope>;
    AI_API_KEY?: string;
    GOOGLE_CLIENT_ID?: string;
    GOOGLE_CLIENT_SECRET?: string;
    UPTIMEROBOT_API_KEY?: string;
    /** Polar organization access token; billing is off without it. */
    POLAR_ACCESS_TOKEN?: string;
    /** The Polar webhook endpoint's `whsec_…` secret. */
    POLAR_WEBHOOK_SECRET?: string;
    EMAIL_FROM_ADDRESS?: string;
    MATHINK_ORIGIN_SECRET?: string;
    /** Base URL of the Mathatic problem archive (e.g. https://mathatic.com or http://localhost:5173). */
    MATHATIC_ORIGIN_URL?: string;
    /** Shared bearer secret for Mathatic's private /api/* endpoints. */
    MATHATIC_API_SECRET?: string;
  }
}

export {};

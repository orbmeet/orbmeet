import { createFileRoute } from "@tanstack/react-router";
import * as v from "valibot";
import { resolveRequestContext } from "@/app/bootstrap/middleware.server";
import { AppError } from "@/lib/app-errors";
import { ownConnectionSchema } from "@/modules/meetings/contract/schemas";
import { leaveMeeting } from "@/modules/meetings/server/runtime/live.server";
import { RequestBodyTimeoutError, RequestBodyTooLargeError, readRequestBodyText } from "@/platform/http/request-body";

const MAX_LEAVE_BODY_BYTES = 4 * 1024;

/**
 * Unload-safe leave endpoint called with `fetch(..., { keepalive: true })`
 * from `pagehide` when a tab closes. Server functions do not set `keepalive`,
 * so their requests were aborted on tab close and the room waited out
 * `ABSENT_GRACE_MS` before learning the participant had gone.
 */
export const Route = createFileRoute("/api/meetings/leave")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let text: string;
        try {
          text = await readRequestBodyText(request, MAX_LEAVE_BODY_BYTES);
        } catch (error) {
          if (error instanceof RequestBodyTooLargeError) {
            return new Response("Payload too large", { status: 413 });
          }
          if (error instanceof RequestBodyTimeoutError) {
            return new Response("Request timeout", { status: 408 });
          }
          throw error;
        }
        let body: unknown;
        try {
          body = text ? JSON.parse(text) : {};
        } catch {
          return new Response("Invalid JSON", { status: 400 });
        }
        const parsed = v.safeParse(ownConnectionSchema, body);
        if (!parsed.success) {
          return new Response("Invalid request", { status: 400 });
        }

        try {
          const context = await resolveRequestContext("meeting:leave-preauth");
          // Skip clearing shared wb_asset_* cookies on keepalive unload: a slow
          // pagehide response arriving after reload or while another tab is open
          // would delete the active tab's image cookies, and leaving already ends
          // this connection in D1 so its token is rejected server-side anyway.
          await leaveMeeting(parsed.output, context, { clearWhiteboardCookies: false });
          return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
        } catch (error) {
          if (error instanceof AppError) {
            if (error.code === "MEETING_ENDED" || error.code === "NOT_FOUND") {
              return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
            }
            return new Response(null, { status: error.statusCode, headers: { "Cache-Control": "no-store" } });
          }
          throw error;
        }
      },
    },
  },
});

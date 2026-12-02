import "@tanstack/react-start/server-only";
import type { MeetingJoinSurfaceResolver } from "@/modules/meetings/server/lifecycle/join.server";
import type { MeetingWhiteboardEffects } from "@/modules/meetings/server/runtime/effects.server";
import { isWhiteboardConfigured } from "@/modules/whiteboards/server/config.server";
import { pinMeetingWhiteboardSharedState } from "@/modules/whiteboards/server/document-revisions";
import { findMeetingWhiteboardDocument } from "@/modules/whiteboards/server/documents";
import { refreshBoardAuthority } from "@/modules/whiteboards/server/meeting/authority.server";
import {
  buildWhiteboardJoinAccessExtras,
  getWhiteboardRecorderCustomBaseUrl,
} from "@/modules/whiteboards/server/orchestration.server";

/**
 * App-layer wiring that bridges `modules/meetings` to `modules/whiteboards`
 * without introducing a circular dependency between feature modules.
 */
export const meetingWhiteboardEffects: MeetingWhiteboardEffects = {
  getRecorderCustomBaseUrl: (env, meetingId, options) =>
    getWhiteboardRecorderCustomBaseUrl(env, meetingId, options),
  pinSharedState: async (db, env, input) => {
    if (!isWhiteboardConfigured(env)) return;
    await pinMeetingWhiteboardSharedState(db, env, input);
  },
  refreshAuthority: (env, syncRoomId, principalKey) =>
    refreshBoardAuthority(env, syncRoomId, principalKey),
};

export const resolveMeetingJoinSurface: MeetingJoinSurfaceResolver = async ({
  db,
  env,
  meetingId,
}) => {
  const whiteboardDocument = await findMeetingWhiteboardDocument(db, meetingId);

  return buildWhiteboardJoinAccessExtras(env, {
    whiteboardDocument: whiteboardDocument
      ? {
          whiteboardId: whiteboardDocument.whiteboardId,
          title: whiteboardDocument.title,
          surfaceOpen: whiteboardDocument.status === "active" && whiteboardDocument.surfaceOpen,
        }
      : undefined,
  });
};

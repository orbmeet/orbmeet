import "@tanstack/react-start/server-only";
import type { JoinResult } from "@/modules/meetings/contract/types";
import { buildRecorderUrl } from "@/modules/whiteboards/server/recorder-url";
import { createRecorderBootstrapToken } from "@/modules/whiteboards/server/recorder-bootstrap-token";
import { isWhiteboardConfigured } from "@/modules/whiteboards/server/config.server";
import { logInfo } from "@/lib/logger";

export interface JoinAccessHookParams {
  whiteboardDocument?: {
    whiteboardId: string;
    title: string;
    surfaceOpen: boolean;
  };
}

/**
 * Reports whiteboard surface availability and open state directly from D1 on
 * meeting join — deliberately without calling `placeBoard` or minting a JWT.
 * Meeting join must never block or fail on whiteboard placement/handoff; the
 * client's `WhiteboardSession` mints whiteboard credentials asynchronously once
 * the meeting connects.
 */
export function buildWhiteboardJoinAccessExtras(
  env: Env,
  params: JoinAccessHookParams,
): Partial<JoinResult> {
  if (!isWhiteboardConfigured(env)) {
    return {
      surface: {
        availability: "unavailable",
        surfaceOpen: false,
      },
    };
  }

  const document = params.whiteboardDocument;
  return {
    surface: {
      availability: "available",
      surfaceOpen: document?.surfaceOpen ?? false,
      documentId: document?.whiteboardId ?? null,
      documentTitle: document?.title ?? null,
    },
  };
}

export async function getWhiteboardRecorderCustomBaseUrl(
  env: Env,
  meetingId: string,
  options: {
    livekitUrl?: string | null;
    livekitToken?: string | null;
    meetingCode?: string | null;
    egressMode?: "recording" | "streaming" | null;
  } = {},
): Promise<string | undefined> {
  if (!isWhiteboardConfigured(env)) return undefined;

  const recorderBootstrapToken = await createRecorderBootstrapToken(env, meetingId);

  logInfo("[whiteboard] Issued recorder bootstrap token", {
    meetingId,
  });

  return buildRecorderUrl(env.APP_URL, env.APP_URL, recorderBootstrapToken, {
    livekitUrl: options.livekitUrl,
    livekitToken: options.livekitToken,
    egressMode: options.egressMode,
    meetingCode: options.meetingCode,
  });
}

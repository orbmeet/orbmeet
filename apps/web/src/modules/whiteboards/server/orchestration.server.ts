import "@tanstack/react-start/server-only";
import type { JoinResult } from "@/modules/meetings/contract/types";
import { buildRecorderUrl } from "@/modules/whiteboards/server/recorder-url";
import { createRecorderBootstrapToken } from "@/modules/whiteboards/server/recorder-bootstrap-token";
import { isWhiteboardConfigured, whiteboardNodes } from "@/modules/whiteboards/server/config.server";
import { mediaNodes } from "@/platform/realtime/nodes";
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
        disabledReason: null,
        surfaceOpen: false,
        token: null,
        url: null,
      },
    };
  }

  const document = params.whiteboardDocument;
  return {
    surface: {
      availability: "available",
      disabledReason: null,
      surfaceOpen: document?.surfaceOpen ?? false,
      token: null,
      url: null,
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

  // Issued even before the Meeting presents a board: the recorder follows
  // whichever one it presents, from its room state, and each exchange of
  // this token names the node holding that board. The URL here is only where
  // to start: the whiteboard of the node recording.
  const recorderBootstrapToken = await createRecorderBootstrapToken(env, meetingId);
  const nodes = whiteboardNodes(env);
  const recording = [...mediaNodes(env).values()].find((node) => node.url === options.livekitUrl);
  const whiteboardUrl = (nodes.find((node) => node.id === recording?.id) ?? nodes[0]).whiteboardUrl;

  logInfo("[whiteboard] Issued recorder bootstrap token", {
    meetingId,
  });

  return buildRecorderUrl(env.APP_URL, whiteboardUrl, recorderBootstrapToken, {
    livekitUrl: options.livekitUrl,
    livekitToken: options.livekitToken,
    egressMode: options.egressMode,
    meetingCode: options.meetingCode,
  });
}

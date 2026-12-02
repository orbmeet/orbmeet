import "@tanstack/react-start/server-only";
import { normalizeSpeechLanguageTag } from "@orbmeet/caption-protocol";
import { Errors } from "@/lib/app-errors";
import type { RequestFnContext } from "@/app/bootstrap/middleware";
import { enforceRateLimit } from "@/platform/http/rate-limit.server";
import { callCoordinator, requestSubject } from "../runtime/client.server";

export async function updateCaptionLanguageForRequest(
  data: { meetingId: string; connectionId: string; language: string },
  { env, db, user, clientNetwork }: RequestFnContext,
) {
  const language = normalizeSpeechLanguageTag(data.language);
  if (!language) throw Errors.VALIDATION("Unsupported caption language");

  const userId = user?.id ?? null;
  await enforceRateLimit(
    env,
    userId ? `caption-language:user:${userId}` : `caption-language:ip:${clientNetwork}`,
  );

  const meeting = await db.query.meetings.findFirst({
    where: { id: data.meetingId },
    columns: { id: true },
  });
  if (!meeting) throw Errors.NOT_FOUND("Meeting");

  const subject = await requestSubject(db, meeting.id, user, { attemptId: data.connectionId });
  await callCoordinator(env, {
    kind: "command",
    meetingId: meeting.id,
    command: {
      kind: "setCaptionLanguage",
      subject,
      attemptId: data.connectionId,
      language,
    },
  });
  return { language };
}

// Commands for ended Meetings: their summary, transcript, recordings, and
// Whiteboard PDF, one kind per command or several through `retrieve`.

import { option, optionList, type ParsedArgs } from "./args.ts";
import type { ApiRequest } from "./api.ts";
import { emitResult, type CommandHandler } from "./command.ts";
import { publicRetrievedMeeting } from "./output.ts";
import { parseTranscriptLimit, retrieveMeeting } from "./retrieval.ts";
import { normalizeMeetingIncludes, type MeetingInclude } from "./selectors.ts";

async function emitMeeting(
  request: ApiRequest,
  args: ParsedArgs,
  includes: readonly MeetingInclude[],
): Promise<void> {
  const maxSegments = parseTranscriptLimit(option(args, "transcript-limit"));
  const result = await retrieveMeeting(request, args, includes, maxSegments);
  emitResult(args, result.raw, publicRetrievedMeeting(result.data));
}

/** A command that fetches a fixed set of Meeting content. */
export function meetingContent(includes: readonly MeetingInclude[]): CommandHandler {
  return ({ args, request }) => emitMeeting(request, args, includes);
}

/** `retrieve`: the content kinds named by --include, the summary by default. */
export const retrieve: CommandHandler = async ({ args, request }) => {
  const requested = optionList(args, "include");
  return emitMeeting(
    request,
    args,
    normalizeMeetingIncludes(requested.length > 0 ? requested : ["summary"]),
  );
};

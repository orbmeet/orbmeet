// Commands for upcoming Meetings: search for targets, list, schedule,
// reschedule, cancel. Request bodies are typed against the shared contract's
// inputs; a schedule's id travels in the path, not the body.

import {
  publicApiMeResponseSchema,
  publicApiRoutes,
  publicApiTargetsResponseSchema,
  publicScheduleCancelResponseSchema,
  publicScheduleCreateResponseSchema,
  publicScheduleListResponseSchema,
  publicScheduleResponseSchema,
  publicScheduleUpdateResponseSchema,
  withQuery,
  type CancelMeetingScheduleInput,
  type CreateAutomationMeetingScheduleInput,
  type RescheduleMeetingInput,
} from "@orbmeet/public-api-contract";

import {
  MAX_PAGINATION_PAGES,
  parseResponse,
  type ApiRequest,
  type ApiSchedule,
} from "./api.ts";
import { flag, option, optionList, requiredOption, type ParsedArgs } from "./args.ts";
import { emitResult, type CommandHandler } from "./command.ts";
import { apiBaseUrl } from "./config.ts";
import { publicSchedule, publicSearchResults } from "./output.ts";
import { buildSelectorParams, looksLikeScheduleId, selectionTitle } from "./selectors.ts";
import {
  assertTimeZone,
  minutesBetween,
  parseDurationMinutes,
  requireLocalTimeZone,
  wallClockToIso,
  type TimeZoneSource,
} from "./time.ts";

type RescheduleBody = Omit<RescheduleMeetingInput, "scheduleId">;
type CancelBody = Omit<CancelMeetingScheduleInput, "scheduleId">;

interface TimeZoneChoice {
  timeZone: string;
  source: TimeZoneSource;
  warning?: string;
}

async function scheduleTimeZone(request: ApiRequest, args: ParsedArgs): Promise<TimeZoneChoice> {
  const explicit = option(args, "timezone");
  if (explicit) {
    return { timeZone: assertTimeZone(explicit, "--timezone"), source: "option" };
  }
  const environment = process.env.ORBMEET_TIMEZONE;
  if (environment) {
    return {
      timeZone: assertTimeZone(environment, "ORBMEET_TIMEZONE"),
      source: "environment",
    };
  }
  const me = parseResponse(publicApiMeResponseSchema, await request(publicApiRoutes.me)).data;
  const homeTimeZone = me.user?.timeZone;
  if (homeTimeZone) {
    return {
      timeZone: assertTimeZone(homeTimeZone, "Account home time zone"),
      source: "account",
    };
  }
  const timeZone = requireLocalTimeZone();
  return {
    timeZone,
    source: "machine",
    warning: "No account home time zone is set; this schedule used the machine time zone. Set one in Orb Meet Settings, pass --timezone, or set ORBMEET_TIMEZONE.",
  };
}

async function retrieveAllSchedules(request: ApiRequest): Promise<{ raw: unknown; schedules: ApiSchedule[] }> {
  const schedules: ApiSchedule[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let firstResult: unknown = null;
  let pages = 0;
  do {
    if (++pages > MAX_PAGINATION_PAGES) {
      throw new Error(
        `Schedule pagination did not finish within ${MAX_PAGINATION_PAGES} pages; aborting`,
      );
    }
    const params = new URLSearchParams();
    if (cursor) params.set("cursor", cursor);
    const result = await request(withQuery(publicApiRoutes.schedules, params));
    firstResult ??= result;
    const page = parseResponse(publicScheduleListResponseSchema, result);
    schedules.push(...page.data);
    const nextCursor = page.nextCursor || null;
    if (nextCursor && seenCursors.has(nextCursor)) {
      throw new Error("Schedule pagination entered a cursor cycle; aborting to avoid an infinite loop");
    }
    if (nextCursor) seenCursors.add(nextCursor);
    cursor = nextCursor;
  } while (cursor);

  return {
    raw: { ...(firstResult as Record<string, unknown>), data: schedules, nextCursor: null },
    schedules,
  };
}

async function resolveSchedule(
  request: ApiRequest,
  args: ParsedArgs,
  { includeCanceled = false }: { includeCanceled?: boolean } = {},
): Promise<ApiSchedule> {
  const titleOrId = selectionTitle(args);
  if (looksLikeScheduleId(titleOrId)) {
    const params = new URLSearchParams(includeCanceled ? { includeCanceled: "true" } : {});
    const result = await request(withQuery(publicApiRoutes.schedule(titleOrId), params));
    return parseResponse(publicScheduleResponseSchema, result).data;
  }
  const params = buildSelectorParams(args, "schedule");
  if (includeCanceled) params.set("includeCanceled", "true");
  const result = await request(withQuery(publicApiRoutes.schedules, params));
  return parseResponse(publicScheduleResponseSchema, result).data;
}

/** The fields every schedule-shaped response carries for summarizing. */
type ScheduleSummarySource = Pick<
  ApiSchedule,
  "id" | "title" | "startsAt" | "endsAt" | "timeZone"
> & { spaceName?: string | null };

function scheduleSummary(schedule: ScheduleSummarySource) {
  return {
    id: schedule.id,
    title: schedule.title,
    startsAt: schedule.startsAt,
    endsAt: schedule.endsAt,
    timeZone: schedule.timeZone,
    space: schedule.spaceName || undefined,
  };
}

export const search: CommandHandler = async ({ args, request }) => {
  const query = args.positional.slice(1).join(" ").trim();
  if (!query) throw new Error("Usage: orbmeet search <name, email, or Space>");
  const result = await request(withQuery(publicApiRoutes.targets, new URLSearchParams({ q: query })));
  emitResult(
    args,
    result,
    publicSearchResults(parseResponse(publicApiTargetsResponseSchema, result).data),
  );
};

export const schedules: CommandHandler = async ({ args, request }) => {
  const { raw, schedules } = await retrieveAllSchedules(request);
  emitResult(args, raw, { meetings: schedules.map(publicSchedule) });
};

export const schedule: CommandHandler = async ({ args, request }) => {
  const spaceName = option(args, "space") || undefined;
  const spaceId = option(args, "space-id");
  if (spaceName && spaceId) throw new Error("Provide either --space or --space-id, not both");
  const timeZoneChoice = await scheduleTimeZone(request, args);
  const timeZone = timeZoneChoice.timeZone;
  const body: CreateAutomationMeetingScheduleInput = {
    title: option(args, "title") || undefined,
    startsAt: wallClockToIso(requiredOption(args, "at"), timeZone),
    timeZone,
    durationMinutes: parseDurationMinutes(option(args, "duration"), 30),
    attendees: optionList(args, "email").map((email) => ({ email })),
    contactIds: optionList(args, "contact"),
    contactNames: optionList(args, "with"),
    spaceName,
    spaceId,
    joinPolicy: flag(args, "approval") ? "approval_required" : "open",
  };
  const idempotencyKey = option(args, "idempotency-key") || crypto.randomUUID();
  const result = await request(publicApiRoutes.schedules, {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(body),
  });
  const data = parseResponse(publicScheduleCreateResponseSchema, result).data;
  emitResult(args, result, {
    status: "scheduled",
    timeZoneSource: timeZoneChoice.source,
    ...(timeZoneChoice.warning ? { warning: timeZoneChoice.warning } : {}),
    meeting: {
      ...scheduleSummary(data),
      attendeeCount: data.attendeeCount,
      joinUrl: data.code ? `${apiBaseUrl()}/${data.code}` : undefined,
    },
  });
};

export const reschedule: CommandHandler = async ({ args, request }) => {
  const at = requiredOption(args, "at");
  const schedule = await resolveSchedule(request, args);
  const explicitTimeZone = option(args, "timezone");
  const timeZone = explicitTimeZone ? assertTimeZone(explicitTimeZone, "--timezone") : schedule.timeZone;
  const change = {
    startsAt: wallClockToIso(at, timeZone),
    timeZone,
    durationMinutes: parseDurationMinutes(
      option(args, "duration"),
      minutesBetween(schedule.startsAt, schedule.endsAt),
    ),
  } satisfies Partial<RescheduleBody>;
  if (flag(args, "dry-run")) {
    return emitResult(args, { data: schedule }, {
      status: "dry_run",
      action: "reschedule",
      meeting: scheduleSummary(schedule),
      change,
    });
  }
  const body: RescheduleBody = { expectedRevision: schedule.revision, ...change };
  const result = await request(publicApiRoutes.schedule(schedule.id), {
    method: "PATCH",
    body: JSON.stringify(body),
  });
  const data = parseResponse(publicScheduleUpdateResponseSchema, result).data;
  emitResult(args, result, {
    status: "rescheduled",
    meeting: {
      ...scheduleSummary(schedule),
      startsAt: data.startsAt,
      endsAt: data.endsAt,
      timeZone: data.timeZone,
    },
  });
};

export const cancel: CommandHandler = async ({ args, request }) => {
  const schedule = await resolveSchedule(request, args, { includeCanceled: true });
  if (flag(args, "dry-run")) {
    return emitResult(args, { data: schedule }, {
      status: "dry_run",
      action: "cancel",
      meeting: scheduleSummary(schedule),
    });
  }
  const body: CancelBody = {
    expectedRevision: schedule.revision,
    reason: option(args, "reason") || undefined,
  };
  const result = await request(publicApiRoutes.schedule(schedule.id), {
    method: "DELETE",
    body: JSON.stringify(body),
  });
  const data = parseResponse(publicScheduleCancelResponseSchema, result).data;
  emitResult(args, result, {
    status: data.alreadyCanceled ? "already_canceled" : "canceled",
    meeting: scheduleSummary(schedule),
  });
};

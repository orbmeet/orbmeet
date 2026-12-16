import { useMemo, useRef, useState } from "react";
import { useNow } from "@/lib/hooks/use-now";
import { deviceTimeZone } from "@/lib/time-zone";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";

import { createMeetingSchedule, rescheduleMeeting } from "@/modules/scheduling/server/api.functions";
import { getErrorMessage } from "@/lib/error-inspection";
import { queryKeys } from "@/lib/query-keys";
import {
  Alert,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
  Textarea,
  TimeZoneSelect,
} from "@orbmeet/ui/react";
import { danger, neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { bp } from "@orbmeet/ui/tokens/media.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import { mySpacesQueryOptions } from "@/modules/spaces/client/spaces.queries";
import { myThreadsQueryOptions } from "@/modules/meetings/client/meetings.queries";
import { sessionQueryOptions } from "@/modules/identity/client/session.queries";
import {
  MeetingEntryModeField,
  type EntryModeChoice,
} from "@/modules/meetings/client/components/meeting-policy-fields";
import {
  guestEmailProblem,
  invalidGuestEmails,
  parseGuestEmails,
  readableScheduleError,
} from "@/modules/scheduling/client/schedule-form";
import {
  defaultStartIso,
  isoToWallClock,
  MIN_START_LEAD_MS,
  resolveSubmittedStartIso,
  wallClockToIso,
} from "@/modules/scheduling/client/schedule-time-zone";
import { ScheduledConfirmation, type CreatedSchedule } from "@/modules/scheduling/client/scheduled-confirmation";
import type { UpcomingMeetingSchedule } from "@/modules/scheduling/client/schedules.queries";

// Callers import the scheduling dialogs and their schedule type from here.
export { CancelScheduledMeetingDialog } from "@/modules/scheduling/client/cancel-scheduled-meeting-dialog";
export type { UpcomingMeetingSchedule };

const MAX_NOTIFICATIONS = 10;

const styles = stylex.create({
  body: { display: "flex", flexDirection: "column", gap: space.s5 },
  /**
   * Outside the scrolling body, on purpose: an error at the end of the form
   * landed below the fold, and pressing Schedule looked like doing nothing.
   */
  alertSlot: { flexShrink: 0, paddingInline: space.s6, paddingTop: space.s4 },
  /** When it happens on one side, who it is for on the other. */
  columns: {
    display: "grid",
    alignItems: "start",
    gap: space.s5,
    gridTemplateColumns: { default: "minmax(0, 1fr)", [bp.md]: "repeat(2, minmax(0, 1fr))" },
  },
  stack: { display: "flex", minWidth: 0, flexDirection: "column", gap: space.s4 },
  grid: {
    display: "grid",
    gap: space.s3,
    gridTemplateColumns: { default: "minmax(0, 1fr)", [bp.sm]: "repeat(2, minmax(0, 1fr))" },
  },
  startGrid: {
    display: "grid",
    gap: space.s3,
    gridTemplateColumns: { default: "minmax(0, 1fr)", [bp.sm]: "minmax(0, 1fr) 7rem" },
  },
  optional: { fontWeight: weight.normal, color: neutral.n400 },
  count: {
    marginTop: space.s1,
    display: "block",
    fontSize: text.xs,
    lineHeight: leading.sm,
  },
  countOver: { fontWeight: weight.medium, color: danger.d600 },
  countOk: { fontWeight: weight.normal, color: neutral.n500 },
  note: {
    margin: 0,
    fontSize: text.xs,
    lineHeight: leading.sm,
    color: neutral.n500,
  },
  finePrint: { margin: 0, fontSize: text.xs, lineHeight: leading.sm, color: neutral.n400 },
});

function durationMinutes(schedule: UpcomingMeetingSchedule): number {
  return Math.round((Date.parse(schedule.endsAt) - Date.parse(schedule.startsAt)) / 60_000);
}

export function ScheduleMeetingDialog({
  open,
  onOpenChange,
  schedule,
  initialSpace,
  initialStartsAt,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  schedule?: UpcomingMeetingSchedule | null;
  initialSpace?: { id: string; name: string; timeZone: string };
  /** A new meeting's proposed start, as an instant — the slot picked on the Calendar. */
  initialStartsAt?: string;
}) {
  // Latch open-time props so clearing `schedule` while closing never morphs
  // the dialog's width/title during its 260ms exit transition, and bump the
  // session counter on each fresh open so stale errors never survive reopen.
  const [latched, setLatched] = useState({
    wasOpen: open,
    session: 0,
    schedule,
    initialSpace,
    initialStartsAt,
  });

  if (open && !latched.wasOpen) {
    setLatched({
      wasOpen: true,
      session: latched.session + 1,
      schedule,
      initialSpace,
      initialStartsAt,
    });
  } else if (
    open
    && (latched.schedule !== schedule
      || latched.initialSpace !== initialSpace
      || latched.initialStartsAt !== initialStartsAt)
  ) {
    setLatched({
      ...latched,
      schedule,
      initialSpace,
      initialStartsAt,
    });
  } else if (!open && latched.wasOpen) {
    setLatched({ ...latched, wasOpen: false });
  }

  const activeSchedule = open ? schedule : latched.schedule;
  const activeSpace = open ? initialSpace : latched.initialSpace;
  const activeStartsAt = open ? initialStartsAt : latched.initialStartsAt;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* A new meeting asks when and who, side by side; a new time is one short column. */}
      <DialogContent size={activeSchedule ? "md" : "xl"}>
        <ScheduleMeetingDialogForm
          key={`${latched.session}:${activeSchedule?.id ?? activeSpace?.id ?? activeStartsAt ?? "new"}`}
          schedule={activeSchedule}
          initialSpace={activeSpace}
          initialStartsAt={activeStartsAt}
          onOpenChange={onOpenChange}
        />
      </DialogContent>
    </Dialog>
  );
}

function ScheduleMeetingDialogForm({
  schedule,
  initialSpace,
  initialStartsAt,
  onOpenChange,
}: {
  schedule?: UpcomingMeetingSchedule | null;
  initialSpace?: { id: string; name: string; timeZone: string };
  initialStartsAt?: string;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const spacesQuery = useQuery(mySpacesQueryOptions());
  const threadsQuery = useQuery(myThreadsQueryOptions());
  const sessionQuery = useQuery(sessionQueryOptions());
  const isRescheduling = Boolean(schedule);
  const homeTimeZone = sessionQuery.data?.user.timeZone ?? null;
  const manageableSpaces = useMemo(
    () => (spacesQuery.data?.spaces ?? []).filter((space) => space.capabilities.canManage),
    [spacesQuery.data?.spaces],
  );
  const personalLinks = useMemo(
    () => (threadsQuery.data?.threads ?? []).filter((thread) => thread.kind === "personal"),
    [threadsQuery.data?.threads],
  );

  const [contextOverride, setContextOverride] = useState<string | null>(null);
  const [timeZoneOverride, setTimeZoneOverride] = useState<string | null>(null);
  const [startsAtOverride, setStartsAtOverride] = useState<string | null>(null);
  // Keep an untouched default start fresh while the dialog stays open so the
  // displayed value never drifts inside the server's reminder lead window.
  const now = useNow(5_000, !schedule && startsAtOverride === null);
  const [duration, setDuration] = useState(schedule ? durationMinutes(schedule) : 30);
  const [title, setTitle] = useState(schedule?.title ?? "");
  const [attendeeText, setAttendeeText] = useState("");
  const [joinPolicy, setJoinPolicy] = useState<EntryModeChoice>("open");
  const [reminder, setReminder] = useState(
    schedule?.reminderMinutesBefore == null
      ? schedule ? "off" : "60"
      : String(schedule.reminderMinutesBefore),
  );
  const [error, setError] = useState<string | null>(null);
  const [guestProblem, setGuestProblem] = useState<string | null>(null);
  const guestField = useRef<HTMLTextAreaElement>(null);
  const [created, setCreated] = useState<CreatedSchedule | null>(null);

  const defaultContext = schedule?.spaceId
    ? `space:${schedule.spaceId}`
    : initialSpace
      ? `space:${initialSpace.id}`
      : schedule?.meetingLinkReusePolicy === "reusable"
        ? `link:${schedule.meetingLinkId}`
        : personalLinks[0]
          ? `link:${personalLinks[0].id}`
          : "new-personal";
  const context = contextOverride ?? defaultContext;

  const isSpaceMeeting = context.startsWith("space:");
  const isReusablePersonalMeeting = context.startsWith("link:");
  const selectedSpace = manageableSpaces.find(
    (space) => space.id === context.slice("space:".length),
  );
  const selectedSpaceName = selectedSpace?.name
    ?? (context === `space:${initialSpace?.id}` ? initialSpace?.name : undefined);

  const defaultTimeZone = schedule?.timeZone
    ?? (isSpaceMeeting
      ? (selectedSpace?.timeZone ?? (context === `space:${initialSpace?.id}` ? initialSpace?.timeZone : undefined))
      : undefined)
    ?? homeTimeZone
    ?? deviceTimeZone();
  const timeZone = timeZoneOverride ?? defaultTimeZone;

  // Buffer covers the 5s refresh interval plus submit latency so an untouched
  // default start never drifts inside the server's 1-minute reminder lead floor.
  const defaultNow = now + 15_000;
  const original = schedule ?? {
    startsAt: initialStartsAt && Date.parse(initialStartsAt) > defaultNow + MIN_START_LEAD_MS
      ? initialStartsAt
      : defaultStartIso(defaultNow),
    timeZone,
  };
  const startsAt = startsAtOverride ?? isoToWallClock(original.startsAt, original.timeZone);

  // One key per intent. A submit whose response never arrived — a dropped
  // connection, a reloaded tab, a second click while the first request is
  // still in flight — replays the schedule that was already created instead of
  // putting a second identical meeting on the calendar and mailing every
  // attendee twice. Retying the *same* form keeps the key; changing any field
  // makes it a different request, which the server refuses to fold into the
  // first, so it has to mint a new one. Two deliberately identical meetings
  // scheduled in separate sittings come from separate dialogs, and so from
  // separate keys.
  const idempotency = useRef<{ signature: string; key: string } | null>(null);
  const createIdempotencyKey = (signature: string): string => {
    if (idempotency.current?.signature !== signature) {
      idempotency.current = { signature, key: crypto.randomUUID() };
    }
    return idempotency.current.key;
  };

  const mutation = useMutation({
    mutationFn: async (): Promise<CreatedSchedule | null> => {
      const startsAtIso = resolveSubmittedStartIso({
        startsAt,
        original,
        timeZone,
      });
      if (schedule) {
        const chosenReminder = reminder === "off" ? null : Number(reminder);
        await rescheduleMeeting({
          data: {
            scheduleId: schedule.id,
            expectedRevision: schedule.revision,
            startsAt: startsAtIso,
            durationMinutes: duration,
            timeZone: timeZone.trim(),
            // Sent only when the reminder itself was changed. Left as it was,
            // the server keeps it — or retires it, when the new time leaves no
            // room for it — rather than refusing a move closer to now.
            ...(chosenReminder !== schedule.reminderMinutesBefore ? { reminderMinutesBefore: chosenReminder } : {}),
          },
        });
        return null;
      }
      const attendees = parseGuestEmails(attendeeText).map((email) => ({ email }));
      const request = {
        title: title.trim() || undefined,
        startsAt: startsAtIso,
        durationMinutes: duration,
        timeZone: timeZone.trim(),
        spaceId: context.startsWith("space:") ? context.slice("space:".length) : undefined,
        meetingLinkId: context.startsWith("link:") ? context.slice("link:".length) : undefined,
        attendees: context.startsWith("space:") ? [] : attendees,
        joinPolicy,
        reminderMinutesBefore: reminder === "off" ? null : Number(reminder),
      };
      const result = await createMeetingSchedule({
        data: {
          ...request,
          idempotencyKey: createIdempotencyKey(JSON.stringify(request)),
        },
      });
      return {
        code: result.code,
        startsAt: result.startsAt,
        timeZone: result.timeZone,
        attendeeCount: result.attendeeCount,
        spaceName: result.spaceName,
        reminderMinutesBefore: result.reminderMinutesBefore,
      };
    },
    onMutate: () => setError(null),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.meetings.upcomingSchedules(),
      });
      if (!result) {
        onOpenChange(false);
        return;
      }
      setCreated(result);
    },
    onError: (caught) => {
      setError(readableScheduleError(getErrorMessage(caught, "Could not save the scheduled meeting.")));
    },
  });

  const attendeeCount = useMemo(() => parseGuestEmails(attendeeText).length, [attendeeText]);
  const dialogTitle = isRescheduling
    ? isSpaceMeeting
      ? `Reschedule the meeting in ${selectedSpaceName ?? "this Space"}`
      : "Reschedule a personal meeting"
    : isSpaceMeeting
      ? `Schedule the next meeting in ${selectedSpaceName ?? "this Space"}`
      : "Schedule a personal meeting";

  const submit = () => {
    const problem = isRescheduling || isSpaceMeeting
      ? null
      : guestEmailProblem(invalidGuestEmails(parseGuestEmails(attendeeText)));
    setGuestProblem(problem);
    if (problem) {
      setError("Check the guest addresses before scheduling.");
      guestField.current?.focus();
      return;
    }
    mutation.mutate();
  };

  if (created) {
    return (
      <ScheduledConfirmation
        created={created}
        onDone={() => onOpenChange(false)}
      />
    );
  }

  return (
    <>
        <DialogHeader>
          <DialogTitle>{dialogTitle}</DialogTitle>
          <DialogDescription>
            {isRescheduling
              ? isSpaceMeeting
                ? "Current Space members will receive the updated time after you save."
                : "Guests will receive the updated time after you save."
              : isSpaceMeeting
                ? "Pick a time for the Space's current members."
                : "Pick a time and invite guests by email or share the join link yourself."}
          </DialogDescription>
        </DialogHeader>

        {error && (
          <div {...stylex.props(styles.alertSlot)}>
            <Alert variant="error">{error}</Alert>
          </div>
        )}

        <DialogBody sx={styles.body}>
          {!isRescheduling && (
            <div {...stylex.props(styles.grid)}>
              <Input
                label={<>Title <span {...stylex.props(styles.optional)}>(optional)</span></>}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                maxLength={200}
                placeholder="Weekly planning"
              />
              <Select
                label="Meet using"
                value={context}
                onValueChange={(value) => {
                  setContextOverride(value ?? "new-personal");
                  setTimeZoneOverride(null);
                }}
                options={[
                  ...personalLinks.map((link) => ({
                    label: `Your permanent link · ${link.code}`,
                    value: `link:${link.id}`,
                  })),
                  { label: "New one-time link", value: "new-personal" },
                  ...manageableSpaces.map((space) => ({
                    label: `Space · ${space.name}`,
                    value: `space:${space.id}`,
                  })),
                ]}
              />
            </div>
          )}

          <div {...stylex.props(!isRescheduling && styles.columns)}>
            <div {...stylex.props(styles.stack)}>
              <div {...stylex.props(styles.startGrid)}>
                <Input
                  label="Starts"
                  type="datetime-local"
                  value={startsAt}
                  onChange={(event) => setStartsAtOverride(event.target.value)}
                  required
                />
                <Select
                  label="Duration"
                  value={String(duration)}
                  onValueChange={(value) => setDuration(Number(value ?? duration))}
                  options={[
                    { label: "15 min", value: "15" },
                    { label: "30 min", value: "30" },
                    { label: "45 min", value: "45" },
                    { label: "1 hour", value: "60" },
                    { label: "1.5 hours", value: "90" },
                    { label: "2 hours", value: "120" },
                  ]}
                />
              </div>

              <div>
                <TimeZoneSelect
                  label="Time zone"
                  value={timeZone}
                  onChange={setTimeZoneOverride}
                  referenceDate={(() => {
                    if (!startsAt) return undefined;
                    try {
                      return new Date(wallClockToIso(startsAt, timeZone));
                    } catch {
                      return new Date(`${startsAt.slice(0, 10)}T12:00:00Z`);
                    }
                  })()}
                />
                <p {...stylex.props(styles.count, styles.countOk)}>
                  {timeZoneOverride !== null
                    ? "Overridden for this meeting only."
                    : isSpaceMeeting
                      ? "Defaults to this Space’s time zone. This meeting can override it."
                      : homeTimeZone
                        ? "Defaults to your home time zone. This meeting can override it."
                        : "Using this device’s time zone. Set a home time zone in Settings to keep it the same on every device."}
                </p>
              </div>

              <div>
                <Select
                  label="Email reminder"
                  value={reminder}
                  onValueChange={(value) => setReminder(value ?? reminder)}
                  options={[
                    { label: "No reminder", value: "off" },
                    { label: "10 minutes before", value: "10" },
                    { label: "30 minutes before", value: "30" },
                    { label: "1 hour before", value: "60" },
                    { label: "2 hours before", value: "120" },
                    { label: "1 day before", value: "1440" },
                  ]}
                />
                <p {...stylex.props(styles.count, styles.countOk)}>
                  Sent to the same people as the invitation. Default is 1 hour before.
                </p>
              </div>
            </div>

            {!isRescheduling && (
              <div {...stylex.props(styles.stack)}>
                {!isSpaceMeeting && (
                  <Textarea
                    ref={guestField}
                    label={<>Notify by email <span {...stylex.props(styles.optional)}>(optional)</span></>}
                    value={attendeeText}
                    onChange={(event) => {
                      setAttendeeText(event.target.value);
                      if (guestProblem) {
                        setGuestProblem(null);
                        setError(null);
                      }
                    }}
                    rows={4}
                    placeholder="maruf@example.com, sam@example.com"
                    error={guestProblem ?? undefined}
                    description={
                      <span {...stylex.props(attendeeCount > MAX_NOTIFICATIONS ? styles.countOver : null)}>
                        {attendeeCount > MAX_NOTIFICATIONS
                          ? `Email notifications are limited to ${MAX_NOTIFICATIONS} per Meeting — remove ${attendeeCount - MAX_NOTIFICATIONS}.`
                          : attendeeCount > 0
                            ? `${attendeeCount} of ${MAX_NOTIFICATIONS} — each person gets the scheduled time and join link. Orb Meet does not collect RSVPs.`
                            : "Skip this to share the join link yourself — you'll get it next."}
                      </span>
                    }
                  />
                )}

                <MeetingEntryModeField
                  name="schedule-join-policy"
                  value={joinPolicy}
                  onChange={setJoinPolicy}
                  audience={isSpaceMeeting ? "space" : "link"}
                />

                {isSpaceMeeting && (
                  <p {...stylex.props(styles.note)}>
                    Current Space members are emailed the scheduled time. The permanent meeting link remains member-only, and membership at entry controls access.
                  </p>
                )}
              </div>
            )}
          </div>

          <p {...stylex.props(styles.finePrint)}>
            {isSpaceMeeting
              ? "Can start 15 minutes early · the Space keeps the same permanent meeting link."
              : isReusablePersonalMeeting
                ? "Can start 15 minutes early · your permanent link still works for meetings you don’t schedule."
                : "Can start 15 minutes early · if unused, the one-time link expires 24 hours after the scheduled end."}
          </p>
        </DialogBody>

        <DialogFooter>
          <DialogClose render={<Button variant="ghost" size="sm" />}>Cancel</DialogClose>
          <Button
            size="sm"
            loading={mutation.isPending}
            disabled={!startsAt || !timeZone.trim() || (!isSpaceMeeting && attendeeCount > MAX_NOTIFICATIONS)}
            onClick={submit}
          >
            {/* The dialog's title already says personal or Space. */}
            {isRescheduling ? "Save new time" : "Schedule meeting"}
          </Button>
        </DialogFooter>
    </>
  );
}

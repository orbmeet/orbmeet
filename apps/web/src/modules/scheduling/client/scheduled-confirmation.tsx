import { CalendarCheck, Check, Copy } from "lucide-react";
import * as stylex from "@stylexjs/stylex";

import { useCopyToClipboard } from "@/lib/hooks/use-copy-to-clipboard";
import { formatInstant } from "@/lib/time-zone";
import {
  Button,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@orbmeet/ui/react";
import { focus, motion, pressable } from "@orbmeet/ui/styles/atoms";
import { accent, neutral, success, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { fonts, text, weight } from "@orbmeet/ui/tokens/typography.stylex";

const styles = stylex.create({
  confirmTitle: { display: "inline-flex", alignItems: "center", gap: space.s2 },
  confirmGlyph: { color: success.s600 },
  copyButton: {
    display: "flex",
    width: "100%",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s3,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: { default: neutral.n200, [env.hoverable]: { default: neutral.n200, ":hover": accent.a300 } },
    backgroundColor: { default: neutral.n50, [env.hoverable]: { default: neutral.n50, ":hover": surface.raised } },
    paddingInline: space.s3,
    paddingBlock: space.s2_5,
    textAlign: "left",
  },
  copyCode: {
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontFamily: fonts.mono,
    fontSize: text.sm,
    color: neutral.n700,
  },
  copiedLabel: {
    display: "inline-flex",
    flexShrink: 0,
    alignItems: "center",
    gap: space.s1_5,
    fontSize: text.xs,
    fontWeight: weight.medium,
    color: success.s600,
  },
  /** Colours when the whole row is hovered, not just the label under the pointer. */
  copyLabel: { color: { default: neutral.n500, [env.hoverable]: { default: neutral.n500, [stylex.when.ancestor(":hover")]: accent.a700 } } },
});

/** What the create call hands back — enough to share the link without email. */
export interface CreatedSchedule {
  code: string;
  startsAt: string;
  timeZone: string;
  attendeeCount: number;
  spaceName: string | null;
  reminderMinutesBefore: number | null;
}

/** The moment email becomes optional: the join link is right here to copy. */
export function ScheduledConfirmation({
  created,
  onDone,
}: {
  created: CreatedSchedule;
  onDone: () => void;
}) {
  const { copied, copy } = useCopyToClipboard();
  const when = formatInstant(new Date(created.startsAt), created.timeZone, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const reminderCopy = created.attendeeCount > 0 && created.reminderMinutesBefore
    ? ` A reminder will be sent ${created.reminderMinutesBefore === 60 ? "1 hour" : created.reminderMinutesBefore === 1440 ? "1 day" : `${created.reminderMinutesBefore} minutes`} before it starts.`
    : "";

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <span {...stylex.props(styles.confirmTitle)}>
            <CalendarCheck size={18} {...stylex.props(styles.confirmGlyph)} />
            Scheduled for {when}
          </span>
        </DialogTitle>
        <DialogDescription>
          {created.spaceName
            ? `Current members of ${created.spaceName} were notified.${reminderCopy} Its permanent meeting link works only for people who are Space members when they enter:`
            : created.attendeeCount > 0
              ? `${created.attendeeCount === 1 ? "One person was notified" : `${created.attendeeCount} people were notified`} with the scheduled time and join link.${reminderCopy} Orb Meet does not collect RSVPs:`
              : "Share the join link with everyone you want there:"}
        </DialogDescription>
      </DialogHeader>

      <DialogBody>
        <button
          onClick={() => {
            void copy(`${window.location.origin}/${created.code}`);
          }}
          {...stylex.props(pressable.base, motion.tint, focus.ring, styles.copyButton, stylex.defaultMarker())}
          title="Copy link"
        >
          <span {...stylex.props(styles.copyCode)}>
            {typeof window === "undefined" ? created.code : `${window.location.host}/${created.code}`}
          </span>
          {copied ? (
            <span {...stylex.props(styles.copiedLabel)}>
              <Check size={14} /> Copied
            </span>
          ) : (
            <span {...stylex.props(styles.copiedLabel, styles.copyLabel)}>
              <Copy size={14} /> Copy
            </span>
          )}
        </button>
      </DialogBody>

      <DialogFooter>
        <Button size="sm" onClick={onDone}>Done</Button>
      </DialogFooter>
    </>
  );
}

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";

import { cancelMeetingSchedule } from "@/modules/scheduling/server/api.functions";
import { getErrorMessage } from "@/lib/error-inspection";
import { queryKeys } from "@/lib/query-keys";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Textarea,
} from "@orbmeet/ui/react";
import { danger, neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import type { UpcomingMeetingSchedule } from "@/modules/scheduling/client/schedules.queries";

const styles = stylex.create({
  body: { display: "flex", flexDirection: "column", gap: space.s3 },
  optional: { fontWeight: weight.normal, color: neutral.n400 },
  error: {
    margin: 0,
    fontSize: text.xs,
    fontWeight: weight.semibold,
    color: danger.d600,
  },
});

export function CancelScheduledMeetingDialog({
  schedule,
  open,
  onOpenChange,
}: {
  schedule: UpcomingMeetingSchedule | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm">
        <CancelScheduledMeetingDialogForm
          key={schedule?.id ?? "missing"}
          schedule={schedule}
          onOpenChange={onOpenChange}
        />
      </DialogContent>
    </Dialog>
  );
}

function CancelScheduledMeetingDialogForm({
  schedule,
  onOpenChange,
}: {
  schedule: UpcomingMeetingSchedule | null;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: () => {
      if (!schedule) throw new Error("Scheduled meeting not found.");
      return cancelMeetingSchedule({
        data: {
          scheduleId: schedule.id,
          expectedRevision: schedule.revision,
          reason: reason.trim() || undefined,
        },
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.meetings.upcomingSchedules(),
      });
      onOpenChange(false);
    },
    onError: (caught) => {
      setError(getErrorMessage(caught, "Could not cancel the scheduled meeting."));
    },
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>Cancel scheduled meeting?</DialogTitle>
        <DialogDescription>
          {schedule?.meetingLinkReusePolicy === "reusable"
            ? "Every guest will receive a cancellation email. The permanent link keeps working for unscheduled meetings."
            : "The join link will stop working and every guest will receive a cancellation email."}
        </DialogDescription>
      </DialogHeader>
      <DialogBody sx={styles.body}>
        <Textarea
          label={<>Reason <span {...stylex.props(styles.optional)}>(optional)</span></>}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          maxLength={500}
          rows={3}
        />
        {error && <p role="alert" {...stylex.props(styles.error)}>{error}</p>}
      </DialogBody>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" size="sm" />}>Keep meeting</DialogClose>
        <Button
          variant="danger"
          size="sm"
          loading={mutation.isPending}
          disabled={!schedule}
          onClick={() => mutation.mutate()}
        >
          Cancel meeting
        </Button>
      </DialogFooter>
    </>
  );
}

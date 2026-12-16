import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button, buttonStyles, openExternalUrl, Spinner } from "@orbmeet/ui/react";
import { ReadOnlyWhiteboard } from "@orbmeet/whiteboard-client/react";
import { AlertTriangle, Check, Copy, Download, RefreshCw, SquarePen } from "lucide-react";
import * as stylex from "@stylexjs/stylex";
import { accent, border, danger, ink, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import { getErrorMessage } from "@/lib/error-inspection";
import { getWhiteboardPdfDownloadUrl } from "@/modules/meetings/server/history/output-downloads.functions";
import {
  exportMeetingWhiteboardPdf,
  getMeetingWhiteboardHistory,
  getWhiteboardSnapshot,
  saveMeetingWhiteboardCopy,
} from "@/modules/whiteboards/server/export.functions";
import { retryWhiteboardCapture } from "@/modules/whiteboards/server/meeting-actions.functions";
import { setMeetingWhiteboardCopyPolicy } from "@/modules/whiteboards/server/api.functions";
import { queryKeys } from "@/lib/query-keys";
import { endedMeetingQueryOptions } from "@/modules/transcripts/client/transcripts.queries";
import type { getEndedMeeting } from "@/modules/transcripts/server/meeting-summary.functions";
import { revisionAssetUrl } from "./revision-asset-url";

type EndedMeeting = NonNullable<Awaited<ReturnType<typeof getEndedMeeting>>["meeting"]>;

const styles = stylex.create({
  section: {
    display: "flex",
    flexDirection: "column",
    gap: space.s3,
  },
  header: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s3,
  },
  tabs: {
    display: "flex",
    flexWrap: "wrap",
    gap: space.s2,
  },
  tab: {
    paddingBlock: space.s1_5,
    paddingInline: space.s3,
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    backgroundColor: surface.raised,
    color: ink.muted,
    fontSize: text.sm,
    fontWeight: weight.medium,
    cursor: "pointer",
  },
  tabActive: {
    borderColor: accent.a500,
    backgroundColor: accent.a50,
    color: accent.a700,
  },
  actions: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.s2,
  },
  viewerFrame: {
    position: "relative",
    width: "100%",
    height: 540,
    borderRadius: radii.card,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    overflow: "hidden",
    backgroundColor: neutral.n50,
  },
  notice: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s3,
    paddingBlock: space.s3,
    paddingInline: space.s4,
    borderRadius: radii.card,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    backgroundColor: surface.raised,
    fontSize: text.sm,
    color: ink.muted,
  },
  noticeStatus: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s2_5,
  },
  errorText: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1_5,
    color: danger.d600,
    fontSize: text.sm,
  },
});

export function MeetingWhiteboardPanel({
  meeting,
  onGenerated,
}: {
  meeting: EndedMeeting;
  onGenerated?: () => void;
}) {
  const queryClient = useQueryClient();
  const meetingId = meeting.meetingId;

  const isCapturing = meeting.whiteboardCaptureState === "capturing";

  const historyQuery = useQuery({
    queryKey: queryKeys.whiteboards.meetingHistory(meetingId),
    queryFn: () => getMeetingWhiteboardHistory({ data: { meetingId } }),
    refetchInterval: isCapturing ? 3_000 : false,
  });

  // When the parent poll observes capture finishing, immediately pull the
  // newly persisted whiteboard revisions instead of waiting for a manual reload.
  useEffect(() => {
    if (meeting.whiteboardCaptureState === "captured") {
      void queryClient.invalidateQueries({ queryKey: queryKeys.whiteboards.meetingHistory(meetingId) });
    }
  }, [meeting.whiteboardCaptureState, meetingId, queryClient]);

  const whiteboards = historyQuery.data?.whiteboards ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [copiedBoardId, setCopiedBoardId] = useState<string | null>(null);
  const selected = whiteboards.find((w) => w.whiteboardId === selectedId) ?? whiteboards[0] ?? null;
  const canOpenSelectedBoard = Boolean(
    selected && meeting.whiteboardsShown.find((b) => b.whiteboardId === selected.whiteboardId)?.openable,
  );

  const snapshotQuery = useQuery({
    queryKey: queryKeys.whiteboards.meetingSnapshot(
      meetingId,
      selected?.whiteboardId ?? null,
      selected?.revisionId ?? null,
    ),
    queryFn: () =>
      getWhiteboardSnapshot({
        data: { meetingId, whiteboardId: selected.whiteboardId },
      }),
    enabled: Boolean(selected?.revisionId),
    staleTime: Infinity,
  });

  const retryMutation = useMutation({
    mutationFn: () => retryWhiteboardCapture({ data: { meetingId } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.whiteboards.meetingHistory(meetingId) });
      void queryClient.invalidateQueries({ queryKey: endedMeetingQueryOptions(meetingId).queryKey });
      onGenerated?.();
    },
  });

  const downloadPdfMutation = useMutation({
    mutationFn: async () => {
      const { downloadUrl } = await getWhiteboardPdfDownloadUrl({ data: { meetingId } });
      openExternalUrl(downloadUrl);
    },
  });

  const exportPdfMutation = useMutation({
    mutationFn: async () => {
      await exportMeetingWhiteboardPdf({ data: { meetingId } });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.whiteboards.meetingHistory(meetingId) }),
        queryClient.invalidateQueries({ queryKey: endedMeetingQueryOptions(meetingId).queryKey }),
      ]);
      onGenerated?.();
      const { downloadUrl } = await getWhiteboardPdfDownloadUrl({ data: { meetingId } });
      openExternalUrl(downloadUrl);
    },
  });

  const saveCopyMutation = useMutation({
    mutationFn: (whiteboardId: string) =>
      saveMeetingWhiteboardCopy({ data: { meetingId, whiteboardId } }),
    onSuccess: (_result, whiteboardId) => {
      setCopiedBoardId(whiteboardId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.whiteboards.list() });
    },
  });

  const toggleCopyPolicyMutation = useMutation({
    mutationFn: (input: { whiteboardId: string; allowParticipantCopy: boolean }) =>
      setMeetingWhiteboardCopyPolicy({
        data: { meetingId, ...input },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.whiteboards.meetingHistory(meetingId) });
    },
  });

  const resolveAsset = useMemo(() => {
    const scope = selected?.whiteboardId && selected?.revisionId
      ? { whiteboardId: selected.whiteboardId, revisionId: selected.revisionId }
      : null;
    return (src: string) => revisionAssetUrl(src, scope) ?? "";
  }, [selected]);

  const mutationError =
    retryMutation.error
    ?? downloadPdfMutation.error
    ?? exportPdfMutation.error
    ?? saveCopyMutation.error
    ?? toggleCopyPolicyMutation.error;

  if (historyQuery.isPending) {
    return (
      <div {...stylex.props(styles.notice)}>
        <span {...stylex.props(styles.noticeStatus)}>
          <Spinner size="sm" />
          Loading meeting whiteboards…
        </span>
      </div>
    );
  }

  if (historyQuery.isError) {
    return (
      <div {...stylex.props(styles.notice)} role="alert">
        <span {...stylex.props(styles.errorText)}>
          <AlertTriangle size={14} /> {getErrorMessage(historyQuery.error, "Could not load meeting whiteboards.")}
        </span>
        <Button size="sm" variant="secondary" onClick={() => void historyQuery.refetch()}>
          <RefreshCw size={14} />
          Retry
        </Button>
      </div>
    );
  }

  if (whiteboards.length === 0) {
    if (isCapturing) {
      return (
        <div {...stylex.props(styles.notice)}>
          <span {...stylex.props(styles.noticeStatus)}>
            <Spinner size="sm" />
            Finalizing meeting whiteboard…
          </span>
        </div>
      );
    }
    if (meeting.whiteboardCaptureState === "failed") {
      return (
        <div {...stylex.props(styles.section)}>
          <div {...stylex.props(styles.notice)}>
            <span {...stylex.props(styles.errorText)}>
              <AlertTriangle size={14} /> Capturing the meeting whiteboard failed.
            </span>
            {meeting.canManageMeeting && (
              <Button size="sm" variant="secondary" loading={retryMutation.isPending} onClick={() => retryMutation.mutate()}>
                <RefreshCw size={14} />
                Retry capture
              </Button>
            )}
          </div>
          {retryMutation.error && (
            <div {...stylex.props(styles.notice)} role="alert">
              <span {...stylex.props(styles.errorText)}>
                <AlertTriangle size={14} /> {getErrorMessage(retryMutation.error)}
              </span>
            </div>
          )}
        </div>
      );
    }
    return <div {...stylex.props(styles.notice)}>No whiteboards were shared in this meeting.</div>;
  }

  return (
    <section {...stylex.props(styles.section)}>
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.tabs)}>
          {whiteboards.map((board) => (
            <button
              key={board.whiteboardId}
              type="button"
              {...stylex.props(styles.tab, selected?.whiteboardId === board.whiteboardId && styles.tabActive)}
              onClick={() => setSelectedId(board.whiteboardId)}
            >
              {board.title}
            </button>
          ))}
        </div>

        <div {...stylex.props(styles.actions)}>
          {(meeting.hasWhiteboardPdf || selected?.hasPdf) ? (
            <Button
              size="sm"
              variant="secondary"
              loading={downloadPdfMutation.isPending}
              onClick={() => downloadPdfMutation.mutate()}
            >
              <Download size={14} />
              Download PDF
            </Button>
          ) : meeting.canManageMeeting ? (
            <Button
              size="sm"
              variant="secondary"
              loading={exportPdfMutation.isPending}
              onClick={() => exportPdfMutation.mutate()}
            >
              <Download size={14} />
              Export PDF
            </Button>
          ) : null}

          {selected && meeting.canManageMeeting && (
            <Button
              size="sm"
              variant="secondary"
              loading={toggleCopyPolicyMutation.isPending}
              onClick={() =>
                toggleCopyPolicyMutation.mutate({
                  whiteboardId: selected.whiteboardId,
                  allowParticipantCopy: !selected.allowParticipantCopy,
                })
              }
            >
              {selected.allowParticipantCopy ? "Copies enabled" : "Allow copies"}
            </Button>
          )}

          {selected?.revisionId && (selected.allowParticipantCopy || meeting.canManageMeeting) && (
            <Button
              size="sm"
              variant="secondary"
              loading={saveCopyMutation.isPending}
              onClick={() => saveCopyMutation.mutate(selected.whiteboardId)}
            >
              {copiedBoardId === selected.whiteboardId ? <Check size={14} /> : <Copy size={14} />}
              {copiedBoardId === selected.whiteboardId ? "Saved to library" : "Save a copy"}
            </Button>
          )}

          {selected && canOpenSelectedBoard && (
            <Link
              to="/whiteboards/$whiteboardId"
              params={{ whiteboardId: selected.whiteboardId }}
              {...stylex.props(...buttonStyles({ variant: "secondary", size: "sm" }))}
            >
              <SquarePen size={14} />
              Open live board
            </Link>
          )}
        </div>
      </div>

      {mutationError && (
        <div {...stylex.props(styles.notice)} role="alert">
          <span {...stylex.props(styles.errorText)}>
            <AlertTriangle size={14} /> {getErrorMessage(mutationError)}
          </span>
        </div>
      )}

      {meeting.whiteboardCaptureState === "failed" && meeting.canManageMeeting && (
        <div {...stylex.props(styles.notice)}>
          <span {...stylex.props(styles.errorText)}>
            <AlertTriangle size={14} /> Capturing the meeting whiteboard failed.
          </span>
          <Button size="sm" variant="secondary" loading={retryMutation.isPending} onClick={() => retryMutation.mutate()}>
            <RefreshCw size={14} />
            Retry capture
          </Button>
        </div>
      )}

      {snapshotQuery.data?.snapshot ? (
        <div {...stylex.props(styles.viewerFrame)}>
          <ReadOnlyWhiteboard
            key={selected?.whiteboardId ?? "none"}
            document={snapshotQuery.data.snapshot}
            whiteboardId={selected?.whiteboardId}
            resolveAssetUrl={resolveAsset}
          />
        </div>
      ) : (
        <div {...stylex.props(styles.notice)}>
          {snapshotQuery.isLoading || isCapturing ? (
            <span {...stylex.props(styles.noticeStatus)}>
              <Spinner size="sm" />
              {isCapturing ? "Finalizing whiteboard snapshot…" : "Loading whiteboard snapshot…"}
            </span>
          ) : snapshotQuery.isError ? (
            <span {...stylex.props(styles.errorText)}>
              <AlertTriangle size={14} /> {getErrorMessage(snapshotQuery.error, "Could not load whiteboard snapshot.")}
            </span>
          ) : (
            "This whiteboard snapshot is not ready yet."
          )}
        </div>
      )}
    </section>
  );
}

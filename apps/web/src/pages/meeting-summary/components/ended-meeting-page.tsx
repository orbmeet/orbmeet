import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { sessionQueryOptions } from "@/modules/identity/client/session.queries";
import { meetingAttendanceQueryOptions } from "@/modules/meetings/client/meetings.queries";
import { formatMeetingLength, formatTimeRange, meetingDisplayTitle } from "@/modules/meetings/client/components/meeting-format";
import * as stylex from "@stylexjs/stylex";
import { meetingTranscriptsInfiniteQueryOptions } from "@/modules/transcripts/client/transcripts.queries";
import { groupTranscriptTurns } from "./transcript-turns";
import { MeetingWhiteboardPanel } from "@/pages/meeting-summary/components/whiteboard-dashboard";
import { useEndedMeeting, type EndedMeeting } from "@/pages/meeting-summary/lib/use-ended-meeting";
import { queryKeys } from "@/lib/query-keys";
import { Avatar, Button, Card, DotList, EmptyState, Spinner } from "@orbmeet/ui/react";
import { QueryErrorNotice } from "@orbmeet/ui/react";
import { RecordingDownloadButton } from "@/modules/meetings/client/components/recording-download";
import { BackLink } from "@/app/shell/back-link";
import { List, ListGlyph, ListRow } from "@/app/shell/list";
import { Page } from "@/app/shell/page";
import { PageHeader } from "@/app/shell/page-header";
import { Section } from "@orbmeet/ui/react";
import { focus, motion } from "@orbmeet/ui/styles/atoms";
import { accent, danger, ink, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { bp, env } from "@orbmeet/ui/tokens/media.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { fonts, leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import { AlertTriangle, Clock, Download, MicOff, PenTool, RefreshCw } from "lucide-react";

export type MeetingView = "pdf" | "recording" | "transcript";

/** Vidstack is most of this page's own code, and only the Recording tab needs it. */
const RecordingPlayer = lazy(() =>
  import("@/modules/meetings/client/components/recording-player").then((module) => ({ default: module.RecordingPlayer })));

const VIEW_LABELS: Record<MeetingView, string> = { pdf: "PDF", recording: "Recording", transcript: "Transcript" };

const styles = stylex.create({
  downloadError: { margin: 0, marginTop: space.s2, fontSize: text.sm, color: danger.d700 },
  page: {
    maxWidth: 1100,
    marginInline: "auto",
    display: "flex",
    flexDirection: "column",
    gap: space.s6,
    paddingTop: { default: space.s4, [bp.lg]: space.s7 },
  },
  header: { display: "flex", flexDirection: "column", gap: space.s3 },
  crumbs: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.s2, fontSize: "0.84375rem", color: ink.muted },
  title: {
    margin: 0,
    fontFamily: fonts.heading,
    fontWeight: weight.semibold,
    fontSize: { default: "2rem", [bp.sm]: "2.5rem" },
    lineHeight: 1.05,
    letterSpacing: "-0.045em",
    color: ink.strong,
    overflowWrap: "anywhere",
  },
  facts: { fontSize: text.sm, color: ink.muted },
  mono: { fontFamily: fonts.mono, fontSize: "0.8125rem" },
  people: { display: "inline-flex", alignItems: "center", gap: space.s2, color: ink.body },
  faces: { display: "flex", paddingInlineStart: 3 },
  // A light overlap: at -6 the next face's ring hid the end of two-letter initials ("AR" read "AF").
  face: { marginInlineStart: -3, fontWeight: weight.semibold, boxShadow: `0 0 0 2px ${surface.raised}` },
  spaceLink: {
    color: { default: accent.a700, [env.hoverable]: { default: accent.a700, ":hover": accent.a800 } },
    textDecorationLine: "none",
  },

  tabBar: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.s2 },
  tabs: { display: "flex", gap: space.s1 },
  tab: {
    height: 40,
    paddingInline: space.s4,
    borderWidth: 0,
    borderRadius: 10,
    cursor: "pointer",
    fontFamily: "inherit",
    fontSize: text.sm,
    fontWeight: weight.semibold,
    color: ink.body,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
  },
  tabOn: { color: accent.a700, backgroundColor: accent.a100 },
  tabAction: { marginInlineStart: "auto" },
  clipBar: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.s1_5 },
  clipButton: {
    height: 32,
    paddingInline: space.s3,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    borderRadius: 8,
    cursor: "pointer",
    fontFamily: "inherit",
    fontSize: text.xs,
    fontWeight: weight.medium,
    color: ink.body,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": neutral.n100 } },
  },
  clipButtonActive: {
    borderColor: accent.a300,
    color: accent.a700,
    backgroundColor: accent.a100,
  },
  panel: { display: "flex", flexDirection: "column", gap: space.s4, minWidth: 0 },
  panelHidden: { display: "none" },

  transcriptCard: { display: "flex", flexDirection: "column", gap: space.s4 },
  transcriptLoading: { display: "flex", alignItems: "center", justifyContent: "center", paddingBlock: space.s8 },
  transcriptLine: {
    // The last line keeps no border: the card's own edge is the divider there.
    borderBottomWidth: { default: 1, ":last-child": 0 },
    borderBottomStyle: "solid",
    borderBottomColor: neutral.n100,
    paddingBottom: { default: space.s4, ":last-child": 0 },
  },
  transcriptMeta: { marginBottom: space.s1, display: "flex", alignItems: "center", gap: space.s2, fontSize: text.xs, color: ink.muted },
  transcriptSpeaker: { fontWeight: weight.semibold, color: ink.strong },
  transcriptText: { margin: 0, fontSize: text.sm, lineHeight: leading.relaxed, color: ink.body },
  boardStatus: { color: ink.muted },
});

type BackDestination = "/home" | "/library";

/**
 * A single ended meeting: the title, then what it left behind — the PDF, the
 * recording if one was made, and the transcript — one at a time. A tab only
 * exists when there is something behind it.
 */
export function EndedMeetingPage({
  meetingId,
  backTo = "/library",
  backLabel = "Library",
  backSpaceSlug,
  view,
}: {
  meetingId: string;
  backTo?: BackDestination;
  backLabel?: string;
  backSpaceSlug?: string;
  view?: MeetingView;
}) {
  const queryClient = useQueryClient();
  const viewerName = useQuery(sessionQueryOptions()).data?.user.name ?? undefined;
  const { meeting, meetingError, hasTranscript, retryMeetingLoad } = useEndedMeeting({ meetingId });
  const [openedPdfMeetingId, setOpenedPdfMeetingId] = useState<string | null>(null);
  const [picked, setPicked] = useState<MeetingView | undefined>(view);
  const [selectedRecordingId, setSelectedRecordingId] = useState<string | null>(null);
  useEffect(() => {
    setPicked(view);
  }, [meetingId, view]);
  useEffect(() => {
    setSelectedRecordingId(null);
  }, [meetingId]);
  const hasPdfView = Boolean(meeting && meeting.whiteboardCaptureState !== "none");
  const activeView = meeting
    ? (() => {
        const availableViews = [
          hasPdfView && "pdf",
          meeting.recordings.length > 0 && "recording",
          hasTranscript && "transcript",
        ].filter((item): item is MeetingView => Boolean(item));
        return picked && availableViews.includes(picked) ? picked : availableViews[0];
      })()
    : undefined;
  useEffect(() => {
    if (meeting && hasPdfView && activeView === "pdf") {
      setOpenedPdfMeetingId(meeting.meetingId);
    }
  }, [activeView, hasPdfView, meeting]);

  // A newly generated PDF must invalidate the archive lists so their
  // PDF buttons download straight away.
  const refreshMeetingLists = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.meetings.lists() });
  }, [queryClient]);

  const backLink = backSpaceSlug ? (
    <BackLink link={{ to: "/space/$spaceSlug", params: { spaceSlug: backSpaceSlug }, search: { tab: "meetings" } }}>
      {meeting?.spaceName ?? "Space"}
    </BackLink>
  ) : (
    <BackLink link={{ to: backTo }}>{backLabel}</BackLink>
  );

  if (meetingError) {
    return (
      <Page width="default">
        <PageHeader back={backLink} title="Meeting" />
        <EmptyState
          icon={AlertTriangle}
          title="Couldn't load this meeting"
          description="Something went wrong loading this meeting. Please try again."
          action={
            <Button variant="secondary" size="sm" onClick={() => void retryMeetingLoad()}>
              <RefreshCw size={14} />
              Retry
            </Button>
          }
        />
      </Page>
    );
  }

  if (!meeting) {
    return (
      <Page width="default">
        <PageHeader back={backLink} title="Meeting" />
        <EmptyState
          icon={Clock}
          title="Meeting unavailable"
          description="This Meeting does not exist, has not ended, or you no longer have access to it."
        />
      </Page>
    );
  }

  const recordings = meeting.recordings;
  const activeRecording =
    recordings.find((clip) => clip.id === selectedRecordingId) ?? recordings[0] ?? null;
  const startedAt = meeting.startedAt ? new Date(meeting.startedAt) : null;
  const endedAt = meeting.endedAt ? new Date(meeting.endedAt) : null;
  const title = meetingDisplayTitle(meeting.title, meeting.participantNames, viewerName);
  const hasPdf = meeting.whiteboardCaptureState !== "none";
  const views = [hasPdf && "pdf", activeRecording && "recording", hasTranscript && "transcript"].filter(
    (item): item is MeetingView => Boolean(item),
  );
  const active = picked && views.includes(picked) ? picked : views[0];
  // "Boards used" earns its place only when there was more than one board, or
  // when the one board has no saved copy to show above it.
  const showBoardsList =
    meeting.whiteboardsShown.length > 1 ||
    (meeting.whiteboardsShown.length === 1 && meeting.whiteboardCaptureState === "none");

  return (
    <div {...stylex.props(styles.page)}>
      <header {...stylex.props(styles.header)}>
        <nav aria-label="Breadcrumb" {...stylex.props(styles.crumbs)}>
          {meeting.spaceKind === "shared" && meeting.spaceName && meeting.spaceSlug ? (
            <Link
              to="/space/$spaceSlug"
              params={{ spaceSlug: meeting.spaceSlug }}
              search={{ tab: "meetings" }}
              {...stylex.props(styles.spaceLink, motion.tint)}
            >
              {meeting.spaceName}
            </Link>
          ) : backSpaceSlug ? (
            backLink
          ) : (
            <Link to={backTo} {...stylex.props(styles.spaceLink, motion.tint)}>
              {backLabel}
            </Link>
          )}
          {startedAt ? (
            <>
              <span aria-hidden="true">/</span>
              <span>{startedAt.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" })}</span>
            </>
          ) : null}
        </nav>
        <h1 {...stylex.props(styles.title)}>{title}</h1>
        <MeetingFacts meetingId={meetingId} startedAt={startedAt?.toISOString() ?? null} endedAt={endedAt?.toISOString() ?? null} />
      </header>

      {views.length === 0 ? (
        <EmptyState icon={MicOff} title="Nothing was saved from this meeting" description="There’s no board, recording or transcript to show." />
      ) : (
        <>
          <div {...stylex.props(styles.tabBar)}>
            <div role="tablist" aria-label="What this meeting left" {...stylex.props(styles.tabs)}>
              {views.map((item) => (
                <button
                  key={item}
                  type="button"
                  role="tab"
                  id={`meeting-tab-${item}`}
                  aria-selected={item === active}
                  aria-controls={`meeting-panel-${item}`}
                  onClick={() => setPicked(item)}
                  {...stylex.props(styles.tab, motion.tint, focus.ring, item === active && styles.tabOn)}
                >
                  {VIEW_LABELS[item]}
                </button>
              ))}
            </div>
            {active === "recording" && activeRecording ? (
              <span {...stylex.props(styles.tabAction)}>
                <RecordingDownloadButton artifactId={activeRecording.id} filename={activeRecording.filename} />
              </span>
            ) : null}
          </div>

          {/* Mount the board on first visit to the PDF tab (never inside a 0x0 hidden
              container), then keep it mounted so leaving the tab preserves an in-progress PDF. */}
          {hasPdf && (active === "pdf" || openedPdfMeetingId === meeting.meetingId) ? (
            <div role="tabpanel" id="meeting-panel-pdf" aria-labelledby="meeting-tab-pdf" hidden={active !== "pdf"} {...stylex.props(styles.panel, active !== "pdf" && styles.panelHidden)}>
              {/* Keyed: the route keeps this page mounted from one meeting to the
                  next, and nothing the panel holds (the selected board, a cached
                  snapshot's viewer, a PDF in progress) belongs to the next one. */}
              <MeetingWhiteboardPanel key={meeting.meetingId} meeting={meeting} onGenerated={refreshMeetingLists} />
            </div>
          ) : null}
          {active === "recording" && activeRecording ? (
            <div role="tabpanel" id="meeting-panel-recording" aria-labelledby="meeting-tab-recording" {...stylex.props(styles.panel)}>
              {recordings.length > 1 ? (
                <div role="group" aria-label="Recording parts" {...stylex.props(styles.clipBar)}>
                  {recordings.map((clip, index) => {
                    const isSelected = clip.id === activeRecording.id;
                    return (
                      <button
                        key={clip.id}
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => setSelectedRecordingId(clip.id)}
                        {...stylex.props(styles.clipButton, motion.tint, focus.ring, isSelected && styles.clipButtonActive)}
                      >
                        Part {index + 1}
                      </button>
                    );
                  })}
                </div>
              ) : null}
              <Suspense fallback={<Spinner size="md" brand />}>
                <RecordingPlayer key={activeRecording.id} artifactId={activeRecording.id} seek={null} />
              </Suspense>
            </div>
          ) : null}
          {active === "transcript" ? (
            <div role="tabpanel" id="meeting-panel-transcript" aria-labelledby="meeting-tab-transcript" {...stylex.props(styles.panel)}>
              <TranscriptList meetingId={meetingId} filename={title} />
            </div>
          ) : null}
        </>
      )}

      {showBoardsList ? (
        <Section id="whiteboards-shown" title="Boards used">
          <WhiteboardsShownList whiteboards={meeting.whiteboardsShown} />
        </Section>
      ) : null}
    </div>
  );
}

/** When it ran, for how long, and who was there. */
function MeetingFacts({ meetingId, startedAt, endedAt }: { meetingId: string; startedAt: string | null; endedAt: string | null }) {
  const attendance = useInfiniteQuery(meetingAttendanceQueryOptions(meetingId));
  const names = [
    ...new Set((attendance.data?.pages[0]?.participants ?? []).map((participant) => participant.displayName)),
  ];
  const length = formatMeetingLength(startedAt, endedAt);
  return (
    <DotList sx={styles.facts}>
      {startedAt ? <span {...stylex.props(styles.mono)}>{formatTimeRange(startedAt, endedAt)}</span> : null}
      {length ? <span>{length}</span> : null}
      {names.length > 0 ? (
        <span {...stylex.props(styles.people)}>
          <span aria-hidden="true" {...stylex.props(styles.faces)}>
            {names.slice(0, 4).map((name) => (
              <Avatar key={name} name={name} sizePx={24} sx={styles.face} />
            ))}
          </span>
          {names.join(", ")}
        </span>
      ) : null}
    </DotList>
  );
}

/**
 * The boards a meeting used. Each gets its own capture when the meeting ends,
 * and the board keeps changing afterwards, so the title shown is the one it
 * carried at the end rather than whatever it is called now.
 */
function WhiteboardsShownList({ whiteboards }: { whiteboards: EndedMeeting["whiteboardsShown"] }) {
  return (
    <List label="Whiteboards used">
      {whiteboards.map((board) => (
        <ListRow
          key={board.whiteboardId}
          leading={<ListGlyph><PenTool size={16} /></ListGlyph>}
          title={board.title}
          link={
            board.openable
              ? { to: "/whiteboards/$whiteboardId", params: { whiteboardId: board.whiteboardId } }
              : undefined
          }
          meta={
            <span {...stylex.props(styles.boardStatus)}>
              {board.snapshotId
                ? "Captured as participants saw it"
                : board.captureStatus === "skipped"
                  ? "Nothing was shared"
                  : board.captureStatus === "failed"
                    ? "This Whiteboard could not be saved"
                    : "Capturing…"}
            </span>
          }
        />
      ))}
    </List>
  );
}

type TranscriptPage = { transcripts: Parameters<typeof groupTranscriptTurns>[0] };

/** A meeting's words as a plain text file: "[3:04 PM] Maya: So it's a quadratic?". */
function downloadTranscript(pages: readonly TranscriptPage[], filename: string) {
  const text = groupTranscriptTurns(pages.flatMap((page) => page.transcripts))
    .map((turn) => {
      const time = turn.startedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      return `[${time}] ${turn.participantName}: ${turn.text}`;
    })
    .join("\n\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${filename} transcript.txt`;
  link.click();
  // Defer revocation so Safari finishes initiating the download before the blob URL disappears.
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function TranscriptList({ meetingId, filename }: { meetingId: string; filename: string }) {
  const { data, isPending, isError, refetch, hasNextPage, fetchNextPage, isFetchingNextPage } =
    useInfiniteQuery(meetingTranscriptsInfiniteQueryOptions(meetingId));
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const transcripts = data?.pages.flatMap((page) => page.transcripts) ?? [];

  if (isPending) {
    return (
      <Card sx={styles.transcriptLoading}>
        <Spinner size="md" brand />
      </Card>
    );
  }

  if (isError) {
    return <QueryErrorNotice message="Transcript could not be loaded." onRetry={() => { void refetch(); }} />;
  }

  if (transcripts.length === 0) {
    return <EmptyState icon={MicOff} title="Transcript unavailable" />;
  }

  // The whole transcript, however little of it has been scrolled to yet —
  // or nothing: a file that silently stops partway reads as the whole meeting.
  const download = async () => {
    setDownloading(true);
    setDownloadFailed(false);
    try {
      let pages = data?.pages ?? [];
      let more = hasNextPage;
      while (more) {
        const result = await fetchNextPage();
        if (result.isError) {
          setDownloadFailed(true);
          return;
        }
        pages = result.data?.pages ?? pages;
        more = result.hasNextPage;
      }
      downloadTranscript(pages, filename);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <>
      <div>
        <Button variant="secondary" size="sm" loading={downloading} onClick={() => void download()}>
          <Download size={14} aria-hidden="true" />
          Download transcript
        </Button>
        {downloadFailed ? (
          <p role="alert" {...stylex.props(styles.downloadError)}>
            Part of the transcript could not be loaded, so nothing was downloaded. Try again.
          </p>
        ) : null}
      </div>
      <Card sx={styles.transcriptCard}>
        {groupTranscriptTurns(transcripts).map((turn) => (
          <div key={turn.key} {...stylex.props(styles.transcriptLine)}>
            <div {...stylex.props(styles.transcriptMeta)}>
              <span {...stylex.props(styles.transcriptSpeaker)}>{turn.participantName}</span>
              <span>{turn.startedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</span>
            </div>
            <p {...stylex.props(styles.transcriptText)}>{turn.text}</p>
          </div>
        ))}
        {hasNextPage ? (
          <div>
            <Button variant="secondary" size="sm" onClick={() => void fetchNextPage()} disabled={isFetchingNextPage}>
              {isFetchingNextPage ? "Loading..." : "Load more"}
            </Button>
          </div>
        ) : null}
      </Card>
    </>
  );
}

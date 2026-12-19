import { getRouteApi, Link } from "@tanstack/react-router";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import { RoomAudioRenderer } from "@/modules/meetings/client/livekit-react";

import { useDocumentTitle } from "@/app/shell/use-document-title";
import { MeetingConnection } from "@/modules/meetings/client/components/meeting-connection";
import { sendLeaveKeepalive } from "@/modules/meetings/client/leave-keepalive";
import { MeetingViewBoundary } from "@/modules/meetings/client/components/meeting-view-boundary";
import { useLiveCallPage } from "@/modules/meetings/client/use-live-call-page";
import { PlaybackBlockedBanner } from "@/modules/meetings/client/components/playback-blocked-banner";
import { PreJoinScreen } from "@/modules/meetings/client/components/pre-join-screen";
import { useOwnedMeetingMedia } from "@/modules/meetings/client/media/use-meeting-media";
import { MeetingStatusScreen } from "@/modules/meetings/client/components/meeting-status-screen";
import { selectJoinErrorPresentation } from "@/modules/meetings/client/join-error-presentation";
import { markMeetingEntryMetric } from "@/modules/meetings/client/entry-metrics";
import { emitMeetingEntryDiagnostic } from "@/modules/meetings/client/entry/diagnostics";
import {
  MEETING_ROOM_CONNECT_OPTIONS,
  reportMeetingMediaDeviceFailure,
  useMeetingEntry,
} from "./use-meeting-entry";
import {
  clearReconnectAdmissionId,
  clearReconnectConnectionId,
  loadReconnectConnectionId,
} from "@/modules/meetings/client/reconnect-storage";
import { meetingHistoryPath } from "@/modules/meetings/client/urls";
import { sessionQueryOptions } from "@/modules/identity/client/session.queries";
import { SITE_NAME } from "@/lib/seo";
import { ToastProvider } from "@orbmeet/ui/react";
import { TooltipProvider } from "@orbmeet/ui/react";
import { ambient, progress, spinner, stagger } from "@orbmeet/ui/styles/animations";
import { focus, motion, pressable } from "@orbmeet/ui/styles/atoms";
import { glow, surfaces } from "@orbmeet/ui/styles/surfaces";
import { accent, border, decor, ink, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { fonts, leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { preloadWhiteboard } from "@/modules/whiteboards/client/meeting/whiteboard-runtime";
import { logWarn } from "@/lib/logger";
import { glass } from "@orbmeet/ui/tokens/wash.stylex";
import { env } from "@orbmeet/ui/tokens/media.stylex";

const routeApi = getRouteApi("/$code");

const loadLiveMeeting = () => import("@/pages/meeting/live-meeting");
const LazyLiveMeeting = React.lazy(() =>
  loadLiveMeeting().then((m) => ({ default: m.LiveMeeting })),
);

/**
 * Load the live meeting bundle while the participant is still on the pre-join
 * screen, then preload the whiteboard bundle when the page is idle. Preloading
 * `LiveMeeting` as one unit avoids mid-call chunk misses after a deploy.
 */
function scheduleMeetingUiPreload() {
  const report = (error: unknown) => logWarn("[meeting] Could not preload the meeting UI:", error);
  loadLiveMeeting().catch(report);
  const preload = () => {
    preloadWhiteboard().catch(report);
  };

  if ("requestIdleCallback" in window) {
    const idleId = window.requestIdleCallback(preload, { timeout: 3_000 });
    return () => window.cancelIdleCallback(idleId);
  }

  const timer = globalThis.setTimeout(preload, 1_500);
  return () => globalThis.clearTimeout(timer);
}

const styles = stylex.create({
  /**
   * The pre-join desk. A warm paper-grey specific to the join flow, kept
   * literal: it is the surface the pre-join screen was tuned against.
   */
  desk: {
    backgroundColor: decor.paper,
  },
  connecting: {
    position: "relative",
    display: "flex",
    height: "100dvh",
    width: "100%",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  /**
   * The one drifting bloom behind the connecting card.
   *
   * `opacity` restates the reduced-motion step `ambient.orb1` sets, because a
   * property's conditional variants merge as one unit: a flat value here takes
   * the whole set with it, and the orb — parked mid-drift with its animation
   * off — loses the compensating opacity that keeps it visible.
   */
  connectingOrb: {
    width: 600,
    height: 600,
    top: "50%",
    left: "50%",
    transform: "translate(-50%, -50%)",
    opacity: { default: 0.5, [env.reducedMotion]: 0.55 },
  },
  connectingCard: {
    position: "relative",
    borderRadius: radii.card,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: glass.solid,
    paddingInline: space.s12,
    paddingBlock: space.s10,
    textAlign: "center",
    boxShadow: shadows.lift3,
  },
  connectingGlyph: {
    marginInline: "auto",
    marginBottom: space.s4,
    display: "flex",
    height: 48,
    width: 48,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.control,
    backgroundImage: `linear-gradient(to bottom right, ${accent.a50}, ${accent.a100})`,
    boxShadow: shadows.hairline,
  },
  connectingSpinner: { width: 24, height: 24, borderWidth: 2 },
  connectingMessage: {
    margin: 0,
    fontSize: text.base,
    fontWeight: weight.semibold,
    color: neutral.n700,
  },
  connectingDots: {
    marginTop: space.s3,
    display: "flex",
    justifyContent: "center",
    gap: space.s1_5,
  },
  connectingDot: {
    height: 6,
    width: 6,
    borderRadius: radii.pill,
    backgroundColor: accent.a400,
  },
  connectingActions: {
    marginTop: space.s5,
    display: "flex",
    justifyContent: "center",
  },
  connectingLeave: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": surface.sunken } },
    paddingInline: space.s4,
    paddingBlock: space.s2,
    fontSize: text.sm,
    fontWeight: weight.medium,
    color: ink.strong,
    cursor: "pointer",
  },

  /** The pre-join screen paints its own ground; the route just frames it. */
  preJoinGround: {
    position: "relative",
    width: "100%",
  },

  endedGround: {
    display: "flex",
    height: "100dvh",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: surface.canvas,
    paddingInline: space.s4,
  },
  endedCard: {
    maxWidth: "28rem",
    paddingInline: space.s8,
    paddingBlock: space.s9,
    textAlign: "center",
  },
  endedTitle: {
    margin: 0,
    fontFamily: fonts.heading,
    fontSize: text.xl,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  endedDetail: {
    marginTop: space.s2,
    marginBottom: 0,
    fontSize: text.sm,
    lineHeight: leading.xl,
    color: ink.muted,
  },
  endedActions: {
    marginTop: space.s5,
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: space.s2,
  },
  endedSecondary: {
    display: "inline-flex",
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": surface.sunken } },
    paddingInline: space.s4,
    paddingBlock: space.s2,
    fontSize: text.sm,
    fontWeight: weight.medium,
    color: ink.strong,
    textDecorationLine: "none",
  },
  endedAction: {
    display: "inline-flex",
    borderRadius: radii.control,
    backgroundColor: { default: accent.a700, [env.hoverable]: { default: accent.a700, ":hover": accent.a800 } },
    paddingInline: space.s4,
    paddingBlock: space.s2,
    fontSize: text.sm,
    fontWeight: weight.medium,
    color: ink.onAccent,
    textDecorationLine: "none",
  },
});

function ConnectingCard({ message, onLeave }: { message: string; onLeave?: () => void }) {
  return (
    <div {...stylex.props(styles.connecting, styles.desk)}>
      <div
        {...stylex.props(
          // The old `liquid-blob-teal` stylesheet class, restated: the shared
          // orb treatment with the same tint, blur, and 18s drift.
          glow.orb(`color-mix(in oklab, ${accent.a500} 18%, transparent)`, 80),
          ambient.orb1,
          styles.connectingOrb,
        )}
      />
      <div {...stylex.props(styles.connectingCard)}>
        <div {...stylex.props(styles.connectingGlyph)}>
          {/* The old `liquid-spinner-light` class, at 24px/2px instead of 36/2.5. */}
          <div {...stylex.props(spinner.ring, spinner.brand, styles.connectingSpinner)} />
        </div>
        <p {...stylex.props(styles.connectingMessage)}>{message}</p>
        <div {...stylex.props(styles.connectingDots)}>
          <div {...stylex.props(styles.connectingDot, progress.bounceDot, stagger.by(0))} />
          <div {...stylex.props(styles.connectingDot, progress.bounceDot, stagger.by(150))} />
          <div {...stylex.props(styles.connectingDot, progress.bounceDot, stagger.by(300))} />
        </div>
        {onLeave && (
          <div {...stylex.props(styles.connectingActions)}>
            <button
              type="button"
              onClick={onLeave}
              {...stylex.props(pressable.base, focus.ring, motion.tint, styles.connectingLeave)}
            >
              Leave meeting
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function MeetingRoute() {
  const { code } = routeApi.useParams();
  const { lookup } = routeApi.useLoaderData();
  const { data: sessionData } = useQuery(sessionQueryOptions());

  if ("ended" in lookup && lookup.ended) {
    if (sessionData?.user) return <EndedMeetingRedirect meetingId={lookup.meetingId} />;
    return <EndedMeetingNotice />;
  }

  return <LiveMeetingRoute key={code} />;
}

/**
 * The ended-meeting dead end for someone who is not signed in.
 *
 * Deliberately says nothing about the Meeting page: that is where the recording
 * and summary land, but a signed-out guest cannot open it, and promising them
 * something they cannot reach is worse than saying nothing.
 */
function EndedMeetingNotice() {
  useDocumentTitle(`Meeting ended — ${SITE_NAME}`);
  return (
    <div {...stylex.props(styles.endedGround)}>
      <div {...stylex.props(surfaces.card, styles.endedCard)}>
        <h1 {...stylex.props(styles.endedTitle)}>This meeting has ended</h1>
        <p {...stylex.props(styles.endedDetail)}>
          {/* A room's code outlives its meetings, so this is not a used-up
              link: "already been used" sent people asking for a new one. */}
          Nobody is in this room right now. If you were in the meeting and have an account,
          sign in to see what it left. Otherwise, ask the person who invited you when the next one starts.
        </p>
        <div {...stylex.props(styles.endedActions)}>
          <Link
            to="/auth"
            search={{ mode: "login", redirect: typeof window === "undefined" ? undefined : window.location.pathname }}
            {...stylex.props(pressable.base, focus.ring, motion.tint, styles.endedAction)}
          >
            Sign in
          </Link>
          <a
            href="/"
            {...stylex.props(pressable.base, focus.ring, motion.tint, styles.endedSecondary)}
          >
            Go to Orb Meet
          </a>
        </div>
      </div>
    </div>
  );
}

function EndedMeetingRedirect({ meetingId }: { meetingId: string }) {
  const navigate = useNavigate();

  React.useEffect(() => {
    void navigate({
      to: "/meetings/$meetingId",
      params: { meetingId },
      replace: true,
    });
  }, [meetingId, navigate]);

  return <ConnectingCard message="Opening Meeting history..." />;
}

function LiveMeetingRoute() {
  const { code } = routeApi.useParams();
  const { lookup } = routeApi.useLoaderData();
  const navigate = useNavigate();

  const { data: sessionData } = useQuery(sessionQueryOptions());
  const sessionUser = sessionData?.user;
  const authenticatedUser = React.useMemo(
    () => sessionUser ? { name: sessionUser.name } : undefined,
    [sessionUser],
  );
  const isSignedIn = Boolean(sessionUser);
  const navigateHome = React.useCallback(() => {
    if (authenticatedUser) {
      void navigate({ to: "/home" });
    } else {
      void navigate({ to: "/" });
    }
  }, [authenticatedUser, navigate]);

  const { session, entry } = useMeetingEntry({
    code,
    authenticatedUserName: authenticatedUser?.name,
  });
  const { phase, access, link, clock } = entry;
  // `MeetingRoute` keys `<LiveMeetingRoute key={code} />` and `/$code` sets
  // `remountDeps`, so each meeting code mounts fresh media state cleanly.
  const media = useOwnedMeetingMedia({ code });
  const handlePrepareJoin = React.useCallback(() => {
    media.prepareForJoin();
  }, [media]);

  // The route head is fixed at "Join Meeting" because one head covers the join
  // screen, the room and the ended state, so the tab has to be set here.
  //
  // All three states, not two: a tab left open when the host ends the meeting
  // used to keep claiming to be a join screen while the page said the meeting
  // had ended — the exact symptom `use-document-title.ts` exists to fix.
  const meetingEnded =
    phase === "ended" || (phase === "failed" && entry.failure?.code === "MEETING_ENDED");
  useDocumentTitle(
    meetingEnded
      ? `Meeting ended — ${SITE_NAME}`
      : link
        ? `${access?.meetingTitle || code} — ${SITE_NAME}`
        : `Join Meeting — ${SITE_NAME}`,
  );

  React.useEffect(() => {
    markMeetingEntryMetric("routeMountedAt", { code });
    emitMeetingEntryDiagnostic("route_mounted", { code });
    const cancelPreload = scheduleMeetingUiPreload();
    return () => {
      cancelPreload();
    };
  }, [code]);

  // The join screen's facts — is the meeting open, can you start it — come
  // from the route's loader, which ran when you first arrived. Coming back to
  // it later (a takeover handed back with "Bring it back here", a failed join, a
  // retry) showed what was true then: a host returning to a room with three
  // people in it read "Not started yet. Joining starts it." Re-read them on
  // every return to the join screen.
  const router = useRouter();
  const previousPhase = React.useRef(phase);
  React.useEffect(() => {
    const returned = phase === "prejoin" && previousPhase.current !== "prejoin";
    previousPhase.current = phase;
    if (returned) void router.invalidate();
  }, [phase, router]);

  // If pre-join loaded before the host started and the participant later moved
  // into the approval lobby, refresh the loader once so lookup metadata matches.
  const invalidatedForApprovalRef = React.useRef(false);
  const waitingForApproval = entry.lobby?.reason === "approval";
  React.useEffect(() => {
    if (!waitingForApproval) {
      invalidatedForApprovalRef.current = false;
      return;
    }
    if (!lookup.hasOpenMeeting && !invalidatedForApprovalRef.current) {
      invalidatedForApprovalRef.current = true;
      void router.invalidate();
    }
  }, [lookup.hasOpenMeeting, router, waitingForApproval]);

  // In the meeting on another tab or device: present under a connection that
  // is not this tab's. Keying on connectionId (not admissionId) ensures two
  // devices sharing one signed-in user admission still show the takeover
  // warning on return, while a same-tab reload does not.
  const viewerConnections = ("viewerConnectionsInMeeting" in lookup ? lookup.viewerConnectionsInMeeting : []).join(" ");
  const [inMeetingElsewhere, setInMeetingElsewhere] = React.useState(false);
  React.useEffect(() => {
    const ownConnectionId = loadReconnectConnectionId(code);
    setInMeetingElsewhere(
      viewerConnections.split(" ").some((connectionId) => Boolean(connectionId) && connectionId !== ownConnectionId),
    );
  }, [code, viewerConnections]);

  // Only guard browser Back while actively connecting or connected; allow free
  // navigation out while recovering (especially when offline).
  useLiveCallPage(phase === "connecting" || phase === "connected", router.history);

  // Clean up audio session & hardware tracks when the join fails, recovers, or ends.
  React.useEffect(() => {
    if (phase === "recovering") {
      media.audioSession.discardPreUnlockedRoom();
    } else if (phase === "failed" || phase === "ended") {
      media.stopAllHardware();
    }
  }, [media, phase]);

  // The meeting ended around this participant: a member goes to the Meeting's
  // record, a guest to the handoff page their admission can open.
  const endedMeetingId = phase === "ended" ? access?.meetingId : undefined;
  const endedAdmissionId = phase === "ended" ? access?.admissionId : undefined;
  React.useEffect(() => {
    if (!endedMeetingId) return;
    if (isSignedIn) {
      clearReconnectAdmissionId(code);
      clearReconnectConnectionId(code);
      window.location.assign(meetingHistoryPath(endedMeetingId));
      return;
    }
    void navigate({
      to: "/handoff/$meetingId",
      params: { meetingId: endedMeetingId },
      search: { admissionId: endedAdmissionId },
    });
  }, [code, endedAdmissionId, endedMeetingId, isSignedIn, navigate]);

  // ── Phase rendering ────────────────────────────────────────────────────────

  if (phase === "prejoin" || phase === "joining") {
    return (
      <div {...stylex.props(styles.preJoinGround, styles.desk)}>
        <PreJoinScreen
          meetingCode={code}
          meetingTitle={lookup.title ?? undefined}
          spaceName={lookup.spaceName ?? null}
          hostName={lookup.ownerName ?? null}
          media={media}
          onJoin={(submission) => session.submitPreJoin(submission)}
          onPrepareJoin={handlePrepareJoin}
          onWaitingSettingsChange={(submission) => session.updateLobbyChoices(submission)}
          onScheduledWindowOpen={() => {
            void router.invalidate();
          }}
          waitingForHost={entry.lobby !== null}
          waitingReason={entry.lobby?.reason ?? null}
          waitingRequestId={entry.lobby?.requestId ?? null}
          waitingExpiresAtMs={entry.lobby?.waitingExpiresAtMs ?? null}
          noOpenMeeting={!lookup.hasOpenMeeting}
          alreadyInMeeting={inMeetingElsewhere}
          canStartMeeting={lookup.canStartMeeting ?? false}
          scheduledStartsAt={lookup.scheduledStartsAt ?? null}
          scheduledTimeZone={lookup.scheduledTimeZone ?? null}
          scheduledNotOpenYet={lookup.scheduledNotOpenYet ?? false}
          isJoining={phase === "joining"}
          user={authenticatedUser}
        />
      </div>
    );
  }

  if (phase === "failed") {
    const presentation = selectJoinErrorPresentation(entry.failure?.code, {
      message: entry.failure?.message,
      isSignedIn,
    });
    // A member whose meeting just ended is one tap from the record the copy
    // above promises them. A guest has no such page, and is offered the way out
    // instead of a link they cannot follow.
    const recordMeetingId = meetingEnded ? access?.meetingId : undefined;
    const settledAction =
      recordMeetingId && sessionUser
        ? {
            label: "Open Meeting page",
            onClick: () => {
              void navigate({
                to: "/meetings/$meetingId",
                params: { meetingId: recordMeetingId },
              });
            },
          }
        : {
            label: "Back home",
            onClick: () => {
              navigateHome();
            },
          };
    return (
      <MeetingStatusScreen
        kind={presentation.kind}
        title={presentation.title}
        detail={presentation.detail}
        meetingCode={code}
        primaryAction={
          presentation.canRetry
            ? {
                label: presentation.retryLabel,
                onClick: () => session.retry(),
              }
            : settledAction
        }
        secondaryAction={
          presentation.canRetry
            ? {
                label: "Back home",
                onClick: () => {
                  navigateHome();
                },
              }
            : undefined
        }
      />
    );
  }

  if (phase === "ended") {
    return <ConnectingCard message="Opening Meeting history..." />;
  }

  const handleLeaveConnecting = () => {
    const snapshot = session.getSnapshot();
    if (snapshot.access) {
      sendLeaveKeepalive(snapshot.access.meetingId, snapshot.access.connectionId);
    }
    session.beginLeave();
    clearReconnectAdmissionId(code);
    clearReconnectConnectionId(code);
    navigateHome();
  };

  const waitingMessage =
    phase === "leaving"
      ? "Leaving meeting..."
      : phase === "recovering"
        ? entry.heldOffline
          ? "You're offline. Reconnecting when back online..."
          : "Reconnecting to meeting..."
        : "Joining meeting...";
  const leaveAction =
    phase === "recovering" || phase === "connecting" ? handleLeaveConnecting : undefined;
  if (!link || !access || !clock) {
    return <ConnectingCard message={waitingMessage} onLeave={leaveAction} />;
  }

  return (
    <MeetingConnection
      key={link.id}
      linkId={link.id}
      serverUrl={link.serverUrl}
      token={link.token}
      connectOptions={MEETING_ROOM_CONNECT_OPTIONS}
      options={media.buildRoomOptions()}
      media={media}
      fallback={<ConnectingCard message={waitingMessage} onLeave={leaveAction} />}
      onConnected={() => session.linkConnected(link.id)}
      onDisconnected={(reason) => session.linkDisconnected(link.id, reason)}
      onPageUnload={() => {
        const snapshot = session.getSnapshot();
        if (
          (snapshot.phase === "connected" || snapshot.phase === "connecting") &&
          snapshot.access
        ) {
          sendLeaveKeepalive(snapshot.access.meetingId, snapshot.access.connectionId);
        }
        session.beginLeave();
      }}
      onError={(error) => session.linkError(link.id, error)}
      onMediaDeviceFailure={(failure, kind) => reportMeetingMediaDeviceFailure(code, failure, kind)}
    >
      <RoomAudioRenderer />
      <PlaybackBlockedBanner onUnlockAttempt={() => media.audioSession.unlockAnchor()} />
      {/* The board keeps its pager and zoom along the bottom edge. */}
      <MeetingViewBoundary>
        <ToastProvider liftAboveBottomControls>
          <TooltipProvider>
            <React.Suspense fallback={<ConnectingCard message={waitingMessage} />}>
              <LazyLiveMeeting
                code={code}
                joinResult={access}
                entry={session}
                media={media}
                meetingClock={clock}
                isAuthenticated={isSignedIn}
              />
            </React.Suspense>
          </TooltipProvider>
        </ToastProvider>
      </MeetingViewBoundary>
    </MeetingConnection>
  );
}

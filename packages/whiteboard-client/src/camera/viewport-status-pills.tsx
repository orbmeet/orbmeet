import { Eye, Pencil, X } from "lucide-react";
import { accent, border, ink, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { bp, env } from "@orbmeet/ui/tokens/media.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import type { WhiteboardFollowState } from "./whiteboard-follow";

const styles = stylex.create({
  /** One end of the band, or the status between them: the parts that take a pointer. */
  bandPart: { display: "flex", alignItems: "center", gap: space.s2, minWidth: 0, pointerEvents: "auto" },

  /** Who is driving the pages, when it is not you. */
  navStatus: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: `color-mix(in oklab, ${accent.a500} 50%, transparent)`,
    backgroundColor: `color-mix(in oklab, ${accent.a600} 90%, transparent)`,
    paddingInline: space.s3,
    paddingBlock: space.s1_5,
    fontSize: text.control,
    lineHeight: leading.control,
    fontWeight: weight.medium,
    color: ink.onDark,
    boxShadow: shadows.hairline,
    backdropFilter: { default: "blur(16px)", [env.cheapPaint]: "blur(6px)" },
  },
  navStatusBand: {
    marginBottom: { default: space.s2, [bp.md]: 0 },
    maxWidth: "min(22rem, calc(100vw - 2rem))",
    alignSelf: "center",
  },
  /**
   * Following the presenter. Quiet while it is happening — it is the room's
   * normal state, and a class of thirty does not need it shouted at them —
   * and an accent call to action once you have stepped away, because that is
   * when you need to find your way back.
   */
  follow: {
    display: "flex",
    height: 36,
    boxSizing: "border-box",
    flexShrink: 0,
    alignItems: "center",
    gap: space.s1_5,
    borderRadius: radii.field,
    paddingInlineStart: space.s2_5,
    paddingInlineEnd: space.s1,
    fontSize: text.control,
    lineHeight: leading.control,
    fontWeight: weight.medium,
    whiteSpace: "nowrap",
  },
  followQuiet: {
    color: neutral.n600,
    backgroundColor: surface.raised,
    boxShadow: `inset 0 0 0 1px ${border.subtle}, ${shadows.hairline}`,
  },
  followIcon: { flexShrink: 0, color: accent.a600 },
  editRequestWaiting: { paddingInlineEnd: space.s2_5 },
  followStop: {
    height: 28,
    borderRadius: radii.field,
    borderWidth: 0,
    paddingInline: space.s2,
    fontFamily: "inherit",
    fontSize: text.control,
    fontWeight: weight.medium,
    color: { default: neutral.n500, [env.hoverable]: { default: neutral.n500, ":hover": neutral.n900 } },
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    cursor: "pointer",
  },
  /** On a phone: a cross, a thumb's width. */
  followStopIcon: { display: "grid", width: 32, height: 32, placeItems: "center", paddingInline: 0 },
  followAgain: {
    borderWidth: 0,
    paddingInlineEnd: space.s3,
    fontFamily: "inherit",
    fontWeight: weight.medium,
    color: ink.onDark,
    backgroundColor: { default: accent.a600, [env.hoverable]: { default: accent.a600, ":hover": accent.a700 } },
    boxShadow: shadows.hairline,
    cursor: "pointer",
  },
  /** Following and asking to edit, side by side: one row, never one over the other. */
  statusRow: { display: "flex", alignItems: "center", gap: space.s2, minWidth: 0 },
  statusRowCompact: { marginBottom: { default: space.s2, [bp.md]: 0 }, alignSelf: "center", maxWidth: "100%" },
  /**
   * A reader's way to ask for the pen: filled in the accent, the one action
   * on a board they can only watch. Pale, it sat beside the follow pill as one
   * more status, and readers looked past it.
   */
  editRequest: {
    paddingInlineEnd: space.s2_5,
    borderWidth: 0,
    fontFamily: "inherit",
    fontWeight: weight.semibold,
    color: ink.onDark,
    backgroundColor: { default: accent.a600, [env.hoverable]: { default: accent.a600, ":hover": accent.a700 } },
    boxShadow: shadows.hairline,
    cursor: "pointer",
  },
  /** The presenter's chip: accent while carrying the room along, quiet once it roams. */
  presenting: {
    display: "flex",
    height: 36,
    boxSizing: "border-box",
    alignItems: "center",
    gap: space.s2,
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: accent.a200,
    backgroundColor: accent.a50,
    paddingInlineStart: space.s2_5,
    paddingInlineEnd: space.s1,
    fontSize: text.control,
    lineHeight: leading.control,
    color: accent.a800,
    whiteSpace: "nowrap",
  },
  presentingRoam: { borderColor: border.subtle, backgroundColor: surface.raised, color: neutral.n700 },
  presentingDot: { width: 8, height: 8, flexShrink: 0, borderRadius: radii.pill, backgroundColor: accent.a600 },
  presentingDotRoam: { backgroundColor: neutral.n400 },
  presentingStrong: { fontWeight: weight.semibold },
  presentingAction: {
    height: 28,
    borderWidth: 0,
    borderRadius: radii.field,
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": neutral.n100 } },
    paddingInline: space.s2_5,
    fontFamily: "inherit",
    fontSize: text.control,
    fontWeight: weight.semibold,
    color: "inherit",
    cursor: "pointer",
  },
  navStatusLandscape: { flexGrow: 0, flexShrink: 1, flexBasis: "14rem", maxWidth: "min(22rem, 100%)" },
  navStatusDot: { height: 8, width: 8, flexShrink: 0, borderRadius: radii.pill, backgroundColor: ink.onDark },
  navStatusLabel: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  navStatusRelease: {
    display: "flex",
    height: space.s5,
    width: space.s5,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.pill,
    borderWidth: 0,
    padding: 0,
    color: accent.a100,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": accent.a500 } },
    cursor: "pointer",
  },
});

function firstWord(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

export function ViewportStatusPills({
  regular,
  sideways,
  presenting,
  follow,
  editAccess,
  canManageNavigation,
  isNavigationController,
  navigationControllerName,
  onReleaseNavigationController,
}: {
  regular: boolean;
  sideways: boolean;
  presenting: { roam: boolean; onToggleRoam: () => void } | null;
  follow: WhiteboardFollowState | null;
  editAccess: { requested: boolean; onRequest: () => void } | null;
  canManageNavigation: boolean;
  isNavigationController: boolean;
  navigationControllerName: string | null;
  onReleaseNavigationController?: () => Promise<void>;
}) {
  const hasNavigationController = navigationControllerName !== null;

  const handleReleaseNavigationController = async () => {
    try {
      await onReleaseNavigationController?.();
    } catch (error) {
      console.error("Failed to release navigation controller:", error);
    }
  };

  // The follow pill names the presenter, so for a plain follower it says
  // everything "Maya controls navigation" did. The navigation status stays for
  // whoever holds or can release control, which is a different message.
  const showNavigationStatus =
    hasNavigationController && (!follow || isNavigationController || canManageNavigation);

  const presentingStatus = presenting && (
    <div role="status" {...stylex.props(styles.presenting, presenting.roam && styles.presentingRoam)}>
      <span aria-hidden="true" {...stylex.props(styles.presentingDot, presenting.roam && styles.presentingDotRoam)} />
      <span {...stylex.props(styles.navStatusLabel)}>
        <b {...stylex.props(styles.presentingStrong)}>
          {presenting.roam ? "Everyone's browsing" : "You're presenting"}
        </b>
      </span>
      <button
        type="button"
        onClick={presenting.onToggleRoam}
        title={presenting.roam ? "Bring everyone back to your view" : "Let everyone look around on their own"}
        {...stylex.props(styles.presentingAction)}
      >
        {presenting.roam ? "Lead again" : "Let them look around"}
      </button>
    </div>
  );

  const followStatus = follow && (
    follow.roam && !follow.following ? (
      <div role="status" {...stylex.props(styles.follow, styles.followQuiet)}>
        <span {...stylex.props(styles.navStatusLabel)}>{follow.presenterName} let everyone look around</span>
        <button
          type="button"
          onClick={follow.follow}
          title={`Jump to ${follow.presenterName}'s view and stay with them`}
          {...stylex.props(styles.followStop)}
        >
          Follow
        </button>
      </div>
    ) : follow.following ? (
      <div role="status" {...stylex.props(styles.follow, styles.followQuiet)}>
        <Eye size={14} strokeWidth={2} aria-hidden="true" {...stylex.props(styles.followIcon)} />
        {/* A phone has the width for a first name and a cross beside "Ask to
            edit", not for the whole sentence: it pushed the request off the
            screen's edge. */}
        <span {...stylex.props(styles.navStatusLabel)}>
          Following {regular ? follow.presenterName : firstWord(follow.presenterName)}
        </span>
        <button
          type="button"
          onClick={follow.stopFollowing}
          aria-label={`Stop following ${follow.presenterName}`}
          title="Look around the board on your own"
          {...stylex.props(styles.followStop, !regular && styles.followStopIcon)}
        >
          {regular ? "Stop following" : <X size={16} strokeWidth={2} aria-hidden="true" />}
        </button>
      </div>
    ) : (
      <button
        type="button"
        onClick={follow.follow}
        title={`Jump to ${follow.presenterName}'s page and stay with them`}
        {...stylex.props(styles.follow, styles.followAgain)}
      >
        <Eye size={14} strokeWidth={2} aria-hidden="true" />
        Back to {follow.presenterName}
      </button>
    )
  );

  const editRequest = editAccess && (
    editAccess.requested ? (
      <span role="status" {...stylex.props(styles.follow, styles.followQuiet, styles.editRequestWaiting)}>
        Asked to edit…
      </span>
    ) : (
      <button
        type="button"
        onClick={editAccess.onRequest}
        title="Ask the host to let you draw on the board"
        {...stylex.props(styles.follow, styles.editRequest)}
      >
        <Pencil size={14} aria-hidden="true" />
        Ask to edit
      </button>
    )
  );

  // Following and asking to edit share one row: the request used to float
  // centred over the band and covered the follow pill on a narrow board.
  const statusRow = (followStatus || editRequest) && (
    <div {...stylex.props(styles.statusRow, !regular && styles.statusRowCompact)}>
      {followStatus}
      {editRequest}
    </div>
  );

  const navigationStatus = showNavigationStatus && (
    <div
      data-viewport-status-placement={regular ? "beside" : "band"}
      {...stylex.props(
        styles.navStatus,
        !regular && styles.navStatusBand,
        sideways && styles.navStatusLandscape,
      )}
    >
      <span {...stylex.props(styles.navStatusDot)} />
      <span {...stylex.props(styles.navStatusLabel)}>
        {isNavigationController ? "You control navigation" : `${navigationControllerName} controls navigation`}
      </span>
      {(isNavigationController || canManageNavigation) && onReleaseNavigationController && (
        <button
          type="button"
          onClick={() => void handleReleaseNavigationController()}
          {...stylex.props(styles.navStatusRelease)}
          aria-label="Release navigation control"
        >
          <X size={12} />
        </button>
      )}
    </div>
  );

  if (!presentingStatus && !statusRow && !navigationStatus) return null;

  if (regular) {
    return (
      <div {...stylex.props(styles.bandPart)}>
        {presentingStatus}
        {statusRow}
        {navigationStatus}
      </div>
    );
  }

  return (
    <>
      {presentingStatus}
      {statusRow}
      {navigationStatus}
    </>
  );
}

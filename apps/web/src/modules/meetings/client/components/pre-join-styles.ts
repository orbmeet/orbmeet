import { accent, danger, ink, live, neutral, surface, warning } from "@orbmeet/ui/tokens/colors.stylex";
import { bp, env, safeArea } from "@orbmeet/ui/tokens/media.stylex";
import { duration } from "@orbmeet/ui/tokens/motion.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { fonts, text, tracking, weight } from "@orbmeet/ui/tokens/typography.stylex";
import { glass, inkWash } from "@orbmeet/ui/tokens/wash.stylex";
import * as stylex from "@stylexjs/stylex";

export const preJoinStyles = stylex.create({
  /**
   * The doorway: one card on the room's own canvas. On a phone the card
   * dissolves into the page and the preview absorbs the slack, so the column
   * still fits exactly one viewport.
   */
  root: {
    position: "relative",
    display: "flex",
    minHeight: "100dvh",
    flexDirection: "column",
    alignItems: { default: "stretch", [bp.sm]: "center" },
    justifyContent: { default: "flex-start", [bp.sm]: "center" },
    overflowX: "hidden",
    backgroundColor: surface.canvas,
    fontFamily: "inherit",
    paddingTop: { default: `calc(${safeArea.top} + 0.75rem)`, [bp.sm]: space.s8 },
    paddingBottom: { default: `calc(${safeArea.bottom} + 0.75rem)`, [bp.sm]: space.s8 },
    paddingLeft: `calc(${safeArea.left} + 1rem)`,
    paddingRight: `calc(${safeArea.right} + 1rem)`,
  },
  /**
   * Where you are, before you are anywhere: the same mark and name the room's
   * top bar carries, at the same corner. It is also the way back out. On a
   * phone it is a short row above the column, and the preview gives up the
   * height, so the column still fits one viewport.
   */
  brand: {
    position: { default: "static", [bp.sm]: "absolute" },
    top: `calc(${safeArea.top} + ${space.s5})`,
    left: `calc(${safeArea.left} + ${space.s6})`,
    display: "flex",
    alignSelf: "flex-start",
    flexShrink: 0,
    minHeight: { default: 40, [bp.sm]: null },
    marginBottom: { default: space.s2, [bp.sm]: 0 },
    alignItems: "center",
    gap: space.s2,
    fontFamily: fonts.heading,
    fontSize: text.sm,
    fontWeight: weight.bold,
    letterSpacing: tracking.tight,
    color: ink.strong,
    textDecorationLine: "none",
  },

  /**
   * Studio greenroom layout: camera stage + compact hardware strip on the left,
   * clean join card on the right. On a phone it collapses into a single
   * viewport-fitting column where the preview absorbs remaining height.
   */
  card: {
    display: "flex",
    minHeight: 0,
    width: "100%",
    maxWidth: { default: null, [bp.sm]: "66rem" },
    flexGrow: { default: 1, [bp.sm]: 0 },
    flexDirection: { default: "column", [bp.sm]: "row" },
    alignItems: { default: "stretch", [bp.sm]: "center" },
    gap: { default: space.s4, [bp.sm]: space.s6 },
  },

  /** Left studio stage: preview tile stacked cleanly above the hardware strip. */
  previewCol: {
    display: "flex",
    flexDirection: "column",
    gap: space.s3,
    minWidth: 0,
    minHeight: 0,
    flexGrow: { default: 1, [bp.sm]: 0 },
    flexShrink: 0,
    flexBasis: { default: null, [bp.sm]: "57%" },
  },

  /**
   * You, as the room will see you — built like a room tile, so the preview
   * and the tile you appear in a second later are the same object: dark
   * under a live camera, the crisp cool-neutral avatar ground when off.
   */
  preview: {
    position: "relative",
    minHeight: 240,
    flexGrow: { default: 1, [bp.sm]: 0 },
    overflow: "hidden",
    isolation: "isolate",
    borderRadius: radii.card,
    backgroundColor: neutral.n900,
    aspectRatio: { default: null, [bp.sm]: "16 / 10" },
    boxShadow: { default: "none", [bp.sm]: `0 1px 2px ${inkWash.x04}, 0 18px 40px -24px ${inkWash.x12}` },
  },
  /** The tile's edge, drawn over its contents so video cannot cover it. */
  previewEdge: {
    position: "absolute",
    inset: 0,
    pointerEvents: "none",
    borderRadius: "inherit",
    boxShadow: `inset 0 0 0 1px ${inkWash.x08}`,
  },
  /** The room's name plate: a small dark glass chip that reads over any feed. */
  previewName: {
    position: "absolute",
    top: space.s3,
    left: space.s3,
    maxWidth: "calc(100% - 1.5rem)",
    height: 26,
    display: "inline-flex",
    alignItems: "center",
    borderRadius: radii.field,
    backgroundColor: `color-mix(in oklab, ${neutral.n950} 52%, transparent)`,
    paddingInline: space.s2,
    fontSize: text.xs,
    fontWeight: weight.medium,
    color: ink.onDark,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${ink.onDark} 10%, transparent)`,
    backdropFilter: "blur(12px)",
  },
  /**
   * The video and the camera-off portrait are pinned to the preview's edges:
   * on a phone the preview's height comes from flex, so a child measuring
   * `height: 100%` against it would fall back to its own intrinsic size.
   */
  previewFill: { position: "absolute", inset: 0 },
  cameraOff: {
    display: "flex",
    height: "100%",
    width: "100%",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s3,
    paddingBottom: space.s12,
    // The room's camera-off tile: white falling off to the faintest grey.
    backgroundColor: surface.raised,
    backgroundImage: `radial-gradient(120% 90% at 50% 0%, ${surface.raised} 40%, ${neutral.n50})`,
  },
  cameraOffAvatar: { width: 88, height: 88, fontSize: text.xl2, boxShadow: `0 0 0 4px ${surface.raised}, 0 0 0 5px ${neutral.n150}` },
  cameraOffLabel: { margin: 0, fontSize: text.sm, fontWeight: weight.medium, color: neutral.n500 },

  bgError: {
    position: "absolute",
    insetInline: space.s3,
    top: space.s12,
    borderRadius: radii.control,
    backgroundColor: glass.opaque,
    paddingInline: space.s3,
    paddingBlock: space.s2,
    fontSize: text.xs,
    fontWeight: weight.medium,
    color: danger.d700,
    boxShadow: `0 1px 2px color-mix(in oklab, ${ink.strong} 5%, transparent)`,
  },

  /**
   * Mic, camera and effects as one object over the preview, so they read as
   * acting on it: a dark glass capsule, the one ground that holds up over a
   * live camera and the light camera-off tile alike.
   */
  avBand: {
    position: "absolute",
    insetInline: 0,
    bottom: space.s4,
    display: "flex",
    justifyContent: "center",
    pointerEvents: "none",
  },
  avCapsule: {
    display: "flex",
    alignItems: "center",
    gap: space.s1,
    borderRadius: radii.card,
    padding: space.s1,
    backgroundColor: `color-mix(in oklab, ${neutral.n950} 55%, transparent)`,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${ink.onDark} 10%, transparent), 0 8px 24px -8px ${inkWash.x12}`,
    backdropFilter: "blur(16px) saturate(1.2)",
    pointerEvents: "auto",
  },
  bgSlot: { position: "relative" },
  bgPopover: {
    position: "absolute",
    bottom: "100%",
    left: "50%",
    zIndex: 50,
    marginBottom: space.s2,
    transform: "translateX(-50%)",
  },
  bgPopoverCard: {
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: surface.raised,
    boxShadow: `0 20px 25px -5px ${inkWash.x10}, 0 8px 10px -6px ${inkWash.x10}`,
  },

  // Right join card: crisp white studio panel on tablet/desktop, seamless column on phone.
  aside: {
    display: "flex",
    minWidth: 0,
    flexGrow: { default: 0, [bp.sm]: 1 },
    flexDirection: "column",
    borderRadius: { default: 0, [bp.sm]: radii.card },
    borderWidth: { default: 0, [bp.sm]: 1 },
    borderStyle: "solid",
    borderColor: neutral.n150,
    backgroundColor: { default: "transparent", [bp.sm]: surface.raised },
    padding: { default: 0, [bp.sm]: space.s6 },
    boxShadow: { default: "none", [bp.sm]: `0 1px 2px ${inkWash.x04}, 0 18px 40px -24px ${inkWash.x10}` },
  },
  eyebrow: { margin: 0, fontSize: text.xs, fontWeight: weight.semibold, color: accent.a700 },
  heading: {
    margin: 0,
    marginTop: space.s1,
    fontFamily: fonts.heading,
    fontSize: { default: "1.625rem", [bp.sm]: "2rem" },
    lineHeight: 1.08,
    fontWeight: weight.semibold,
    letterSpacing: "-0.04em",
    color: ink.strong,
  },
  meta: {
    margin: 0,
    marginTop: space.s3,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: space.s2,
    rowGap: space.s1_5,
    fontSize: text.xs,
    color: ink.muted,
  },
  /** The code, set as the room sets its clock: a mono readout in a hairline chip. */
  code: {
    display: "inline-flex",
    height: 24,
    alignItems: "center",
    borderRadius: radii.field,
    paddingInline: space.s2,
    fontFamily: fonts.mono,
    fontVariantNumeric: "tabular-nums",
    fontSize: text.xs2,
    letterSpacing: tracking.wide,
    color: neutral.n700,
    backgroundColor: surface.sunken,
    boxShadow: `inset 0 0 0 1px ${neutral.n150}`,
  },
  /** Whether the room is live: crisp status pill. */
  status: {
    display: "inline-flex",
    height: 24,
    alignItems: "center",
    gap: space.s1_5,
    borderRadius: radii.pill,
    backgroundColor: surface.sunken,
    paddingInline: space.s2_5,
    fontSize: text.xs2,
    fontWeight: weight.semibold,
    color: neutral.n700,
    boxShadow: `inset 0 0 0 1px ${neutral.n150}`,
  },
  statusPillLive: {
    backgroundColor: live.l50,
    color: live.l800,
    boxShadow: `inset 0 0 0 1px ${live.l200}`,
  },
  statusPillClosed: {
    backgroundColor: warning.w50,
    color: warning.w800,
    boxShadow: `inset 0 0 0 1px ${warning.w200}`,
  },
  statusDot: { height: 6, width: 6, flexShrink: 0, borderRadius: radii.pill, backgroundColor: neutral.n400 },
  statusLive: { backgroundColor: live.l500 },
  statusClosed: { backgroundColor: warning.w500 },
  dot: { height: 3, width: 3, borderRadius: radii.pill, backgroundColor: neutral.n300 },

  /** Desktop/tablet hardware strip under the camera preview: Mic · Camera · Speaker. */
  hardwareWrap: {
    display: { default: "none", [bp.sm]: "flex" },
    flexDirection: "column",
    gap: space.s2,
  },
  hardwareGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
    gap: space.s2,
  },
  hardwareChip: {
    display: "flex",
    minWidth: 0,
    height: 40,
    alignItems: "center",
    gap: space.s2,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: { default: neutral.n150, [env.hoverable]: { default: neutral.n150, ":hover": neutral.n200 } },
    backgroundColor: { default: surface.raised, [env.hoverable]: { default: surface.raised, ":hover": neutral.n50 } },
    paddingInline: space.s2_5,
    fontFamily: "inherit",
    fontSize: text.xs,
    fontWeight: weight.medium,
    color: neutral.n800,
    textAlign: "start",
    cursor: "pointer",
  },
  hardwareChipDisabled: {
    opacity: 0.65,
    cursor: "default",
  },
  hardwareChipIcon: { flexShrink: 0, color: neutral.n500 },
  hardwareChipIconOff: { color: danger.d500 },
  hardwareChipLabel: { minWidth: 0, flexGrow: 1 },
  hardwareChevron: { flexShrink: 0, color: neutral.n400 },
  speakerChipWrap: {
    display: "flex",
    minWidth: 0,
    height: 40,
    alignItems: "center",
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n150,
    backgroundColor: surface.raised,
    overflow: "hidden",
  },
  speakerChipTrigger: {
    display: "flex",
    minWidth: 0,
    flexGrow: 1,
    height: "100%",
    alignItems: "center",
    gap: space.s1_5,
    borderWidth: 0,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n50 } },
    paddingInlineStart: space.s2_5,
    paddingInlineEnd: space.s1_5,
    fontFamily: "inherit",
    fontSize: text.xs,
    fontWeight: weight.medium,
    color: neutral.n800,
    textAlign: "start",
    cursor: "pointer",
  },
  speakerStatic: {
    display: "flex",
    minWidth: 0,
    flexGrow: 1,
    alignItems: "center",
    gap: space.s1_5,
    paddingInlineStart: space.s2_5,
    paddingInlineEnd: space.s1_5,
    fontSize: text.xs,
    fontWeight: weight.medium,
    color: neutral.n600,
  },
  speakerTestBtn: {
    display: "inline-flex",
    height: "100%",
    flexShrink: 0,
    alignItems: "center",
    borderWidth: 0,
    borderLeftWidth: 1,
    borderLeftStyle: "solid",
    borderLeftColor: neutral.n150,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n50 } },
    paddingInline: space.s2_5,
    fontFamily: "inherit",
    fontSize: text.xs2,
    fontWeight: weight.semibold,
    color: accent.a700,
    cursor: { default: "pointer", ":disabled": "wait" },
    opacity: { default: 1, ":disabled": 0.6 },
  },
  hardwareMenu: { minWidth: "15rem", maxWidth: "20rem", maxHeight: "16rem", overflowY: "auto" },
  hardwareMenuItem: { display: "flex", width: "100%", alignItems: "center", justifyContent: "space-between", gap: space.s2 },
  hardwareCheck: { flexShrink: 0, color: accent.a600 },
  hardwareMeterCard: {
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n150,
    backgroundColor: surface.raised,
    paddingInline: space.s3,
    paddingTop: space.s0_5,
    paddingBottom: space.s2,
  },
  desktopCaptionRow: {
    display: { default: "none", [bp.sm]: "block" },
    marginTop: space.s4,
  },

  /** What happened last time, so walking back in is a return, not a restart. */

  fieldLabel: {
    display: "block",
    marginTop: space.s5,
    marginBottom: space.s1_5,
    fontSize: text.xs,
    fontWeight: weight.semibold,
    color: neutral.n700,
  },
  nameInput: {
    height: 46,
    width: "100%",
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    backgroundColor: surface.raised,
    paddingInline: space.s3,
    fontFamily: "inherit",
    fontSize: text.base,
    color: neutral.n900,
    outlineStyle: "none",
    "::placeholder": { color: neutral.n400 },
  },
  nameInputOk: {
    borderColor: { default: neutral.n200, ":focus-visible": accent.a500 },
    boxShadow: { default: null, ":focus-visible": `0 0 0 2px color-mix(in oklab, ${accent.a500} 20%, transparent)` },
  },
  nameInputError: {
    borderColor: { default: danger.d400, ":focus-visible": danger.d400 },
    boxShadow: { default: null, ":focus-visible": `0 0 0 2px color-mix(in oklab, ${danger.d400} 20%, transparent)` },
  },
  nameError: { marginTop: space.s1_5, marginBottom: 0, fontSize: text.xs, color: danger.d600 },

  /**
   * The devices, as one sentence you can open. The pickers are real but rarely
   * changed, so they wait behind the summary instead of standing between you
   * and the door.
   */
  devices: {
    marginTop: space.s4,
    display: "flex",
    width: "100%",
    alignItems: "center",
    gap: space.s2_5,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: { default: neutral.n150, [env.hoverable]: { default: neutral.n150, ":hover": neutral.n200 } },
    backgroundColor: { default: neutral.n50, [env.hoverable]: { default: neutral.n50, ":hover": surface.raised } },
    paddingInline: space.s3,
    paddingBlock: space.s2_5,
    textAlign: "start",
    fontFamily: "inherit",
    cursor: "pointer",
  },
  devicesSheet: { display: { default: "flex", [bp.sm]: "none" } },
  devicesText: { minWidth: 0, flexGrow: 1, fontSize: text.xs, lineHeight: 1.5, color: neutral.n600 },
  devicesAction: { flexShrink: 0, fontSize: text.xs, fontWeight: weight.semibold, color: accent.a700 },
  devicesIcon: { flexShrink: 0, color: neutral.n400 },
  notice: { marginTop: space.s3 },

  /** Amber, not red: waiting is expected, not broken. */
  waiting: {
    marginTop: space.s5,
    display: "flex",
    alignItems: "center",
    gap: space.s3,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: warning.w200,
    backgroundColor: warning.w50,
    paddingInline: space.s4,
    paddingBlock: space.s3,
  },
  waitingTitle: { margin: 0, fontSize: text.sm, fontWeight: weight.medium, color: warning.w900 },
  waitingCopy: { margin: 0, fontSize: text.xs, color: warning.w700 },
  waitingBody: { minWidth: 0 },
  waitingSpinner: { borderColor: warning.w300, borderTopColor: warning.w600 },

  joinButton: { marginTop: space.s5, height: 48, width: "100%" },
  joinLabel: { display: "flex", alignItems: "center", gap: space.s2 },
  joinConsequence: {
    marginTop: space.s2,
    marginBottom: 0,
    fontSize: text.xs,
    lineHeight: 1.5,
    textAlign: "center",
    color: warning.w800,
  },
  /** The privacy disclosure, at the moment of the decision it is about. */
  /**
   * Where your voice goes, said at the moment you decide to join — as a card
   * with Orb's mark, not fine print, because it is the one thing here you
   * might want to say no to.
   */
  fine: {
    display: "flex",
    alignItems: "flex-start",
    gap: space.s2_5,
    marginTop: space.s3,
    paddingInline: space.s3_5,
    paddingBlock: space.s3,
    borderRadius: 12,
    backgroundColor: accent.a50,
  },
  fineBody: { display: "flex", flexDirection: "column", gap: 2, minWidth: 0 },
  fineTitle: { margin: 0, fontSize: text.xs, fontWeight: weight.semibold, color: ink.strong },
  fineText: { margin: 0, fontSize: text.xs, lineHeight: 1.45, color: ink.muted },

  sheetBody: {
    height: "100%",
    overflowY: "auto",
    overscrollBehavior: "contain",
    paddingInline: space.s4,
    paddingBottom: space.s4,
  },

  /**
   * A 44pt AV toggle inside the capsule. Off is a red *tint*, as it is in the
   * room's top bar: filled red belongs to leaving, and "my mic is off" should
   * look the same on the way in as it does once you are there.
   */
  previewToggle: {
    display: "flex",
    height: 44,
    width: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.control,
    transform: { default: null, ":active:not(:disabled)": "scale(0.94)" },
    transitionProperty: "transform, background-color, color",
    transitionDuration: { default: duration.fast, [env.reducedMotion]: "0s" },
  },
  previewOn: {
    color: ink.onDark,
    backgroundColor: {
      default: "transparent",
      [env.hoverable]: { default: "transparent", ":hover": `color-mix(in oklab, ${ink.onDark} 14%, transparent)` },
    },
  },
  // Unmistakable crimson squircle when muted/off — matching the live top rail.
  previewOff: {
    color: ink.onDark,
    backgroundColor: {
      default: danger.d600,
      [env.hoverable]: {
        default: danger.d600,
        ":hover": danger.d700,
      },
    },
  },
  previewAccentOn: { backgroundColor: `color-mix(in oklab, ${accent.a500} 55%, transparent)`, color: ink.onDark },
  previewAccentOff: {
    color: `color-mix(in oklab, ${ink.onDark} 80%, transparent)`,
    backgroundColor: {
      default: "transparent",
      [env.hoverable]: { default: "transparent", ":hover": `color-mix(in oklab, ${ink.onDark} 14%, transparent)` },
    },
  },
  previewToggleDisabled: { cursor: "not-allowed", opacity: 0.5 },
  /** The rule between your devices and the effect applied to them. */
  avRule: { height: 22, width: 1, marginInline: 2, backgroundColor: `color-mix(in oklab, ${ink.onDark} 18%, transparent)` },
});


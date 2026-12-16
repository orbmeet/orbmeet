import { accent, border, danger, ink, neutral, surface, warning } from "@orbmeet/ui/tokens/colors.stylex";
import { zIndex } from "@orbmeet/ui/tokens/layers.stylex";
import { env, safeArea } from "@orbmeet/ui/tokens/media.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { shadows } from "@orbmeet/ui/tokens/shadows.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { MATHATIC_CATEGORIES, type MathaticCategory, type MathaticLocale } from "./contract";

const CATEGORY_STORAGE_KEY = "orbmeet.mathatic.category";
const LOCALE_STORAGE_KEY = "orbmeet.mathatic.locale";
const NARROW = "@media (max-width: 780px)" as const;

export function readStoredCategory(fallback: MathaticCategory): MathaticCategory {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(CATEGORY_STORAGE_KEY) : null;
    if (raw && (MATHATIC_CATEGORIES as readonly string[]).includes(raw)) {
      return raw as MathaticCategory;
    }
  } catch {
    // Ignore storage access errors.
  }
  return fallback;
}

export function writeStoredCategory(category: MathaticCategory): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CATEGORY_STORAGE_KEY, category);
    }
  } catch {
    // Ignore storage access errors.
  }
}

export function readStoredLocale(fallback: MathaticLocale): MathaticLocale {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(LOCALE_STORAGE_KEY) : null;
    if (raw === "en" || raw === "bn") return raw;
  } catch {
    // Ignore storage access errors.
  }
  return fallback;
}

export function writeStoredLocale(locale: MathaticLocale): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    }
  } catch {
    // Ignore storage access errors.
  }
}

export const pickerStyles = stylex.create({
  backdrop: {
    position: "fixed",
    inset: 0,
    minHeight: "100dvh",
    backgroundColor: "rgba(15, 23, 42, 0.48)",
    zIndex: zIndex.modal,
  },
  viewport: {
    position: "fixed",
    inset: 0,
    zIndex: zIndex.modal,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    paddingTop: `max(${space.s3}, ${safeArea.top})`,
    paddingBottom: `max(${space.s3}, ${safeArea.bottom})`,
    paddingLeft: `max(${space.s3}, ${safeArea.left})`,
    paddingRight: `max(${space.s3}, ${safeArea.right})`,
    boxSizing: "border-box",
  },
  dialog: {
    position: "relative",
    width: "min(62rem, 100%)",
    height: "min(44rem, 100%)",
    maxHeight: "100%",
    display: "flex",
    flexDirection: "column",
    borderRadius: radii.card,
    backgroundColor: surface.raised,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    boxShadow: shadows.elevated,
    overflow: "hidden",
    color: ink.strong,
  },
  header: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2_5,
    paddingBlock: space.s3,
    paddingInline: space.s4,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: border.subtle,
    flexWrap: "wrap",
  },
  titleGroup: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    flexShrink: 0,
  },
  titleIcon: {
    color: accent.a600,
    flexShrink: 0,
  },
  title: {
    margin: 0,
    fontSize: text.base,
    lineHeight: leading.base,
    fontWeight: weight.semibold,
    color: ink.strong,
    whiteSpace: "nowrap",
  },
  headerActions: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    flexWrap: "wrap",
    marginLeft: "auto",
  },
  segmented: {
    display: "inline-flex",
    alignItems: "center",
    flexShrink: 0,
    padding: 2,
    borderRadius: radii.control,
    backgroundColor: surface.sunken,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    gap: 2,
  },
  segBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1,
    height: 30,
    paddingInline: space.s2_5,
    borderRadius: radii.field,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: ink.muted,
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    whiteSpace: "nowrap",
    cursor: "pointer",
  },
  segBtnActive: {
    backgroundColor: surface.raised,
    color: ink.strong,
    boxShadow: shadows.hairline,
    fontWeight: weight.semibold,
  },
  iconBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    width: 32,
    height: 32,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    backgroundColor: surface.raised,
    color: ink.body,
    cursor: "pointer",
  },
  filterBar: {
    flexShrink: 0,
    display: "flex",
    flexDirection: "column",
    gap: space.s2,
    paddingBlock: space.s2_5,
    paddingInline: space.s4,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: border.subtle,
    backgroundColor: surface.sunken,
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.s2,
    flexWrap: "wrap",
  },
  pushRight: {
    marginLeft: "auto",
  },
  chipGroup: {
    display: "flex",
    alignItems: "center",
    gap: space.s1_5,
    flexWrap: "wrap",
  },
  sittingStrip: {
    display: "flex",
    alignItems: "center",
    gap: space.s1_5,
    flexWrap: "nowrap",
    overflowX: "auto",
    maxWidth: "100%",
    paddingBottom: 2,
  },
  chip: {
    display: "inline-flex",
    alignItems: "center",
    flexShrink: 0,
    gap: 4,
    height: 28,
    paddingInline: space.s2_5,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    color: ink.body,
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.medium,
    whiteSpace: "nowrap",
    cursor: "pointer",
  },
  chipActive: {
    backgroundColor: accent.a600,
    borderColor: accent.a600,
    color: ink.onAccent,
  },
  chipMuted: {
    opacity: 0.55,
  },
  input: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "220px",
    minWidth: 180,
    height: 34,
    paddingInline: space.s3,
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    color: ink.strong,
    // 16px on touch prevents iPadOS/iOS Safari from auto-zooming on focus and
    // pushing the right side of the header (EN/বাংলা + Close) off screen.
    fontSize: { default: text.sm, [env.touch]: text.base },
    lineHeight: leading.sm,
  },
  select: {
    height: 32,
    paddingInline: space.s2,
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    color: ink.strong,
    fontSize: { default: text.xs, [env.touch]: text.base },
    lineHeight: leading.xs,
  },
  toggleLabel: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s1,
    fontSize: text.xs,
    lineHeight: leading.xs,
    color: ink.body,
    cursor: "pointer",
    userSelect: "none",
  },
  body: {
    flex: "1",
    minHeight: 0,
    overflow: "hidden",
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1.05fr) minmax(0, 0.95fr)",
      [NARROW]: "minmax(0, 1fr)",
    },
    gridTemplateRows: {
      default: "minmax(0, 1fr)",
      [NARROW]: "minmax(0, 1fr) minmax(0, 1fr)",
    },
  },
  bodySingle: {
    gridTemplateColumns: "minmax(0, 1fr)",
    gridTemplateRows: "minmax(0, 1fr)",
  },
  listPane: {
    minHeight: 0,
    overflow: "hidden",
    display: "flex",
    flexDirection: "column",
    borderRightWidth: { default: 1, [NARROW]: 0 },
    borderRightStyle: "solid",
    borderRightColor: border.subtle,
  },
  listHeader: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    paddingBlock: space.s2,
    paddingInline: space.s4,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: border.subtle,
    fontSize: text.xs,
    lineHeight: leading.xs,
    color: ink.muted,
  },
  listScroll: {
    flex: "1",
    minHeight: 0,
    overflowY: "auto",
    paddingBlock: space.s2_5,
    paddingInline: space.s3,
    display: "flex",
    flexDirection: "column",
    gap: space.s2,
  },
  problemRow: {
    display: "flex",
    flexDirection: "column",
    gap: space.s1_5,
    paddingBlock: space.s2_5,
    paddingInline: space.s3,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    backgroundColor: surface.raised,
    textAlign: "left",
    cursor: "pointer",
    width: "100%",
  },
  problemRowSelected: {
    borderColor: accent.a500,
    backgroundColor: accent.a50,
  },
  problemRowTop: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
  },
  problemNum: {
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  badges: {
    display: "flex",
    alignItems: "center",
    gap: space.s1,
    flexWrap: "wrap",
  },
  badge: {
    display: "inline-flex",
    alignItems: "center",
    gap: 3,
    paddingBlock: 2,
    paddingInline: space.s1_5,
    borderRadius: radii.pill,
    backgroundColor: surface.sunken,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    fontSize: "0.6875rem",
    lineHeight: "0.9rem",
    fontWeight: weight.medium,
    color: ink.muted,
  },
  badgePlaced: {
    backgroundColor: accent.a100,
    borderColor: accent.a200,
    color: accent.a700,
  },
  badgeWarn: {
    color: warning.w700,
  },
  quickAddBtn: {
    display: "inline-flex",
    alignItems: "center",
    gap: 3,
    height: 24,
    paddingInline: space.s2,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    color: ink.strong,
    fontSize: "0.6875rem",
    fontWeight: weight.semibold,
    cursor: "pointer",
    flexShrink: 0,
  },
  previewPane: {
    minHeight: 0,
    overflow: "hidden",
    display: "flex",
    flexDirection: "column",
    backgroundColor: surface.raised,
    borderTopWidth: { default: 0, [NARROW]: 1 },
    borderTopStyle: "solid",
    borderTopColor: border.subtle,
  },
  previewScroll: {
    flex: "1",
    minHeight: 0,
    overflowY: "auto",
    paddingBlock: space.s4,
    paddingInline: space.s4,
    display: "flex",
    flexDirection: "column",
    gap: space.s3,
  },
  previewTitle: {
    margin: 0,
    fontSize: text.sm,
    lineHeight: leading.sm,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  previewNote: {
    paddingBlock: space.s2,
    paddingInline: space.s3,
    borderRadius: radii.field,
    backgroundColor: surface.sunken,
    fontSize: text.xs,
    lineHeight: leading.sm,
    color: ink.muted,
    fontStyle: "italic",
  },
  previewFooter: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    paddingBlock: space.s3,
    paddingInline: space.s4,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: border.subtle,
    backgroundColor: surface.sunken,
    flexWrap: "wrap",
  },
  btn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s1_5,
    height: 34,
    paddingInline: space.s3,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.base,
    backgroundColor: surface.raised,
    color: ink.strong,
    fontSize: text.xs,
    lineHeight: leading.xs,
    fontWeight: weight.semibold,
    cursor: "pointer",
  },
  primaryBtn: {
    backgroundColor: accent.a600,
    borderColor: accent.a600,
    color: ink.onAccent,
  },
  btnDisabled: {
    opacity: 0.5,
    cursor: "not-allowed",
  },
  emptyState: {
    paddingBlock: space.s8,
    paddingInline: space.s4,
    textAlign: "center",
    fontSize: text.sm,
    lineHeight: leading.base,
    color: ink.muted,
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: space.s2,
  },
  errorBanner: {
    paddingBlock: space.s2,
    paddingInline: space.s3,
    borderRadius: radii.field,
    backgroundColor: danger.d50,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: danger.d200,
    color: danger.d700,
    fontSize: text.xs,
    lineHeight: leading.sm,
  },
  pagination: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s2,
    paddingBlock: space.s2,
    paddingInline: space.s3,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: border.subtle,
    fontSize: text.xs,
    color: ink.muted,
  },
  extLink: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    fontSize: text.xs,
    color: ink.muted,
    textDecoration: "none",
  },
  fallbackHint: {
    fontSize: text.xs,
    color: neutral.n600,
    backgroundColor: surface.sunken,
    paddingBlock: space.s1,
    paddingInline: space.s2,
    borderRadius: radii.field,
  },
});

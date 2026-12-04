import { blur } from "@orbmeet/ui/styles/surfaces";
import { neutral } from "@orbmeet/ui/tokens/colors.stylex";
import { zIndex } from "@orbmeet/ui/tokens/layers.stylex";
import { safeArea } from "@orbmeet/ui/tokens/media.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text } from "@orbmeet/ui/tokens/typography.stylex";
import { glass, scrim } from "@orbmeet/ui/tokens/wash.stylex";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useState } from "react";
import { isMeetingDocumentPath } from "@/modules/meetings/contract/paths";

const styles = stylex.create({
  banner: {
    position: "fixed",
    insetInline: 0,
    marginInline: "auto",
    width: "fit-content",
    maxWidth: "calc(100vw - 1.5rem)",
    display: "flex",
    alignItems: "center",
    gap: space.s3,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: neutral.n200,
    backgroundColor: glass.opaque,
    paddingInline: space.s4,
    paddingBlock: space.s3,
    fontSize: text.sm,
    lineHeight: leading.sm,
    color: neutral.n700,
    boxShadow: `0 20px 25px -5px ${scrim.edge}, 0 8px 10px -6px ${scrim.edge}`,
  },
  alert: {
    top: `calc(${safeArea.top} + 0.75rem)`,
    zIndex: zIndex.toast,
  },
});

const FRESH_PAGE_WINDOW_MS = 30_000;

export function NetworkStatus() {
  // Always start online so SSR and initial client hydration match; sync the
  // real browser state in the mount effect.
  const [online, setOnline] = useState(true);

  useEffect(() => {
    setOnline(navigator.onLine !== false);
    const handleOnline = () => setOnline(true);
    const handleOffline = () => setOnline(false);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  // Reload stale tabs after a deploy when a lazy chunk 404s, without ever
  // yanking a live meeting or looping on a freshly loaded page.
  useEffect(() => {
    const handlePreloadError = (event: Event) => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (isMeetingDocumentPath(window.location.pathname)) return;
      if (performance.now() < FRESH_PAGE_WINDOW_MS) return;
      event.preventDefault();
      window.location.reload();
    };
    window.addEventListener("vite:preloadError", handlePreloadError);
    return () => window.removeEventListener("vite:preloadError", handlePreloadError);
  }, []);

  if (!online) {
    return (
      <aside
        role="status"
        aria-live="polite"
        {...stylex.props(styles.banner, styles.alert, blur.md)}
      >
        <span>You’re offline. Live meetings need an internet connection.</span>
      </aside>
    );
  }

  return null;
}

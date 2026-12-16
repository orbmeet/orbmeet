import { type as typeStyles } from "@orbmeet/ui/styles/atoms";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import * as stylex from "@stylexjs/stylex";
import type * as React from "react";

const styles = stylex.create({
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s3,
    marginBottom: space.s6,
    flexWrap: "wrap",
  },
  title: { margin: 0 },
});

/**
 * One settings panel's heading and body. The rail beside it already carries
 * the section's icon; repeating it here as a tile was a second copy of the
 * same signpost.
 */
export function SettingsSection({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section id={title.toLowerCase().replace(/\s+/g, "-")}>
      <div {...stylex.props(styles.header)}>
        <h2 {...stylex.props(typeStyles.sectionTitle, styles.title)}>{title}</h2>
        {action}
      </div>
      <div>{children}</div>
    </section>
  );
}

import { Fragment, useEffect, useMemo, useState } from "react";
import { renderMathToHtml } from "@orbmeet/whiteboard-client/react";
import { border, ink, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { fonts, leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { isAbortError, type MathaticClient } from "./client";
import {
  parseMathaticHtml,
  type MathaticBlock,
  type MathaticInlineSegment,
} from "./content";
import type { MathaticFigure } from "./contract";

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    gap: space.s2,
    fontSize: text.sm,
    lineHeight: leading.base,
    color: ink.strong,
    overflowWrap: "break-word",
  },
  compact: {
    display: "-webkit-box",
    WebkitLineClamp: 2,
    WebkitBoxOrient: "vertical",
    overflow: "hidden",
    fontSize: text.xs,
    lineHeight: leading.sm,
    color: neutral.n700,
    overflowWrap: "break-word",
  },
  paragraph: {
    margin: 0,
  },
  heading: {
    margin: 0,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  listItem: {
    margin: 0,
    paddingLeft: space.s3,
  },
  quote: {
    margin: 0,
    borderLeftWidth: 2,
    borderLeftStyle: "solid",
    borderLeftColor: neutral.n300,
    paddingLeft: space.s3,
    color: neutral.n600,
    fontStyle: "italic",
  },
  bold: { fontWeight: weight.semibold },
  italic: { fontStyle: "italic" },
  code: {
    fontFamily: fonts.mono,
    fontSize: "0.88em",
    paddingInline: space.s1,
    borderRadius: radii.field,
    backgroundColor: neutral.n100,
  },
  mathInline: {
    display: "inline-block",
    verticalAlign: "baseline",
  },
  mathDisplay: {
    display: "block",
    overflowX: "auto",
    marginBlock: space.s1,
    textAlign: "center",
  },
  figureRow: {
    display: "flex",
    flexWrap: "wrap",
    gap: space.s2,
    marginTop: space.s2,
  },
  figureFrame: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: space.s2,
    borderRadius: radii.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: border.subtle,
    backgroundColor: surface.raised,
    maxWidth: "100%",
  },
  figureImg: {
    maxWidth: "100%",
    maxHeight: 200,
    objectFit: "contain",
    display: "block",
  },
});

function MathSpan({
  latex,
  displayMode,
  compact,
}: {
  latex: string;
  displayMode: boolean;
  compact: boolean;
}) {
  const effectiveDisplay = displayMode && !compact;
  const rendered = useMemo(
    () => renderMathToHtml(latex, { display: effectiveDisplay, syntax: "latex" }),
    [latex, effectiveDisplay],
  );

  if (!rendered.html) {
    return <span>{displayMode ? `$$${latex}$$` : `$${latex}$`}</span>;
  }

  return (
    <span
      {...stylex.props(effectiveDisplay ? styles.mathDisplay : styles.mathInline)}
      // Safe: `renderMathToHtml` runs KaTeX with `trust: false` and `output: "html"`.
      dangerouslySetInnerHTML={{ __html: rendered.html }}
    />
  );
}

function InlineSegments({
  segments,
  compact,
}: {
  segments: readonly MathaticInlineSegment[];
  compact: boolean;
}) {
  return (
    <>
      {segments.map((seg, index) => {
        if (seg.type === "break") {
          return compact ? <Fragment key={index}> </Fragment> : <br key={index} />;
        }
        if (seg.type === "math") {
          return (
            <MathSpan
              key={index}
              latex={seg.latex}
              displayMode={seg.displayMode}
              compact={compact}
            />
          );
        }
        const marks = seg.marks ?? [];
        if (marks.length === 0) {
          return <Fragment key={index}>{seg.text}</Fragment>;
        }
        return (
          <span
            key={index}
            {...stylex.props(
              marks.includes("bold") && styles.bold,
              marks.includes("italic") && styles.italic,
              marks.includes("code") && styles.code,
            )}
          >
            {seg.text}
          </span>
        );
      })}
    </>
  );
}

function BlockView({ block }: { block: MathaticBlock }) {
  const blockStyle =
    block.kind === "heading"
      ? styles.heading
      : block.kind === "list-item"
        ? styles.listItem
        : block.kind === "quote"
          ? styles.quote
          : styles.paragraph;
  return (
    <p {...stylex.props(blockStyle)}>
      {block.prefix}
      <InlineSegments segments={block.segments} compact={false} />
    </p>
  );
}

/**
 * Renders Mathatic's KaTeX HTML safely inside React by parsing it into blocks
 * and rendering equations through Orb Meet's trust-checked KaTeX renderer.
 */
export function MathaticHtmlPreview({
  html,
  compact = false,
}: {
  html: string;
  compact?: boolean;
}) {
  const blocks = useMemo(() => parseMathaticHtml(html), [html]);

  if (blocks.length === 0) return null;

  if (compact) {
    return (
      <div {...stylex.props(styles.compact)}>
        {blocks.map((block, index) => (
          <Fragment key={index}>
            {index > 0 ? " " : null}
            {block.prefix}
            <InlineSegments segments={block.segments} compact />
          </Fragment>
        ))}
      </div>
    );
  }

  return (
    <div {...stylex.props(styles.root)}>
      {blocks.map((block, index) => (
        <BlockView key={index} block={block} />
      ))}
    </div>
  );
}

function MathaticFigureThumb({
  figure,
  client,
}: {
  figure: MathaticFigure;
  client: MathaticClient;
}) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    let createdUrl: string | null = null;
    void client
      .fetchFigureBlob(figure.src, ac.signal)
      .then(({ blob }) => {
        if (ac.signal.aborted) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
      })
      .catch((error: unknown) => {
        if (!isAbortError(error)) setObjectUrl(null);
      });

    return () => {
      ac.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [client, figure.src]);

  if (!objectUrl) return null;

  return (
    <div {...stylex.props(styles.figureFrame)}>
      <img src={objectUrl} alt={figure.alt || "Problem diagram"} {...stylex.props(styles.figureImg)} />
    </div>
  );
}

export function MathaticFiguresStrip({
  figures,
  client,
}: {
  figures: readonly MathaticFigure[];
  client: MathaticClient;
}) {
  if (figures.length === 0) return null;
  return (
    <div {...stylex.props(styles.figureRow)}>
      {figures.map((fig) => (
        <MathaticFigureThumb key={fig.src} figure={fig} client={client} />
      ))}
    </div>
  );
}

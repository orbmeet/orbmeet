import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BoardElement, PageRecord } from "@orbmeet/whiteboard-core/document";
import type { BoardPlugin } from "@orbmeet/whiteboard-client/react";
import * as stylex from "@stylexjs/stylex";
import { BookOpen } from "lucide-react";
import { createMathaticClient } from "./client";
import { MathaticEmptyPageBar } from "./empty-page-bar";
import { readMathaticPageMeta } from "./meta";
import { MathaticPagePill } from "./page-pill";
import { MathaticPickerDialog, type MathaticInitialPaper } from "./picker-dialog";
import type { MathaticUploadImageFn } from "./place";

const styles = stylex.create({
  watermark: {
    position: "absolute",
    top: 10,
    right: 14,
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: "0.04em",
    color: "rgba(30, 58, 138, 0.38)",
    textTransform: "uppercase",
  },
});

export interface UseMathaticPluginOptions {
  getToken: () => string;
  enabled: boolean;
  uploadImage?: MathaticUploadImageFn;
}

/**
 * Decoupled Mathatic BDMO Olympiad problem archive plugin for the whiteboard.
 * Provides paper-first browsing (Year → Sitting → Category → Problems), Search,
 * Random, KaTeX rendering, diagram upload, Answer/Solution page pill, and
 * next-problem empty-page suggestions.
 */
export function useMathaticPlugin({
  getToken,
  enabled,
  uploadImage,
}: UseMathaticPluginOptions): BoardPlugin | null {
  const [open, setOpen] = useState(false);
  const [initialPaper, setInitialPaper] = useState<MathaticInitialPaper | null>(null);

  const [client] = useState(() => createMathaticClient(getToken));
  useEffect(() => {
    client.setGetToken(getToken);
  }, [client, getToken]);

  const uploadImageRef = useRef(uploadImage);
  useEffect(() => {
    uploadImageRef.current = uploadImage;
  }, [uploadImage]);

  const stableUploadImage = useCallback<MathaticUploadImageFn>(
    (blob, fileName) => {
      if (!uploadImageRef.current) {
        return Promise.reject(new Error("Image upload unavailable"));
      }
      return uploadImageRef.current(blob, fileName);
    },
    [],
  );

  const openPicker = useCallback((paper: MathaticInitialPaper | null = null) => {
    setInitialPaper(paper);
    setOpen(true);
  }, []);

  return useMemo<BoardPlugin | null>(() => {
    if (!enabled) return null;
    const uploader = uploadImage ? stableUploadImage : undefined;
    return {
      id: "mathatic",
      insertActions: [
        {
          id: "mathatic-picker",
          label: "BDMO problem (Mathatic)",
          description: "Browse BDMO papers, search, or roll a random problem",
          icon: <BookOpen size={15} />,
          onSelect: () => openPicker(null),
        },
      ],
      topBarSlot: (controller) => (
        <MathaticPagePill
          controller={controller}
          client={client}
          uploadImage={uploader}
          onOpenPaper={(paper) => openPicker(paper)}
        />
      ),
      emptyPageSlot: (page, controller) => (
        <MathaticEmptyPageBar
          page={page}
          controller={controller}
          client={client}
          uploadImage={uploader}
          onOpenPaper={(paper) => openPicker(paper)}
        />
      ),
      pageDecorations: [
        {
          id: "mathatic-watermark",
          render: (_page: PageRecord, elements: readonly BoardElement[]) =>
            readMathaticPageMeta(elements) ? <span {...stylex.props(styles.watermark)}>Mathatic</span> : null,
        },
      ],
      overlaySlot: (controller) => (
        <MathaticPickerDialog
          open={open}
          onClose={() => setOpen(false)}
          client={client}
          controller={controller}
          uploadImage={uploader}
          initialPaper={initialPaper}
        />
      ),
    };
  }, [enabled, open, initialPaper, client, openPicker, uploadImage, stableUploadImage]);
}

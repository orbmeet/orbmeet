import { getRouteApi } from "@tanstack/react-router";
import * as React from "react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArrowLeft, Check, Copy, History, MoreHorizontal, Pencil, PenTool, X } from "lucide-react";
import { resolveWhiteboardChrome, SyncedWhiteboard, type SyncedWhiteboardHandle } from "@orbmeet/whiteboard-client/react";
import { buildWhiteboardConnectUrl } from "@orbmeet/whiteboard-core/protocol";
import {
  addStandaloneWhiteboardPage,
  getStandaloneWhiteboardAccess,
} from "@/modules/whiteboards/server/standalone.functions";
import { standaloneWhiteboardAccessQueryOptions } from "@/modules/whiteboards/client/whiteboards.queries";
import { archiveWhiteboard, duplicateWhiteboard, renameWhiteboard } from "@/modules/whiteboards/server/api.functions";
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from "@orbmeet/ui/react";
import { WhiteboardHistoryPanel } from "@/modules/whiteboards/client/components/whiteboard-history-panel";
import { Spinner } from "@orbmeet/ui/react";
import { getErrorMessage } from "@/lib/error-inspection";
import { queryKeys } from "@/lib/query-keys";
import { Button } from "@orbmeet/ui/react";
import { Dialog, DialogBody, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@orbmeet/ui/react";
import { useWhiteboardDocumentAssets } from "@/modules/whiteboards/client/components/use-whiteboard-document-assets";
import { WhiteboardUploadProgress } from "@/modules/whiteboards/client/components/whiteboard-upload-progress";
import { createMathInkPlugin } from "@/modules/whiteboards/plugins/mathink";
import { useResponsive } from "@/lib/hooks/use-responsive";
import { dialogLayout } from "@orbmeet/ui/react";
import { focus, layout, motion, pressable, row } from "@orbmeet/ui/styles/atoms";
import { accent, danger, ink, neutral, surface } from "@orbmeet/ui/tokens/colors.stylex";
import { radii } from "@orbmeet/ui/tokens/radii.stylex";
import { space } from "@orbmeet/ui/tokens/space.stylex";
import { leading, text, weight } from "@orbmeet/ui/tokens/typography.stylex";
import * as stylex from "@stylexjs/stylex";
import { bp, env, safeArea } from "@orbmeet/ui/tokens/media.stylex";

const routeApi = getRouteApi("/_authed/whiteboards/$whiteboardId");

const styles = stylex.create({
  /**
   * The editor owns the whole viewport: the shell drops its gutters, phone
   * header and dock on this route, so the board gets every row the device has.
   * Safe-area padding keeps the header clear of the notch and the board clear
   * of the home indicator.
   */
  page: {
    // The board's chrome was drawn around light paper; it stays light until
    // the board has a dark design of its own.
    colorScheme: "light",
    display: "flex",
    height: "100dvh",
    flexDirection: "column",
    backgroundColor: surface.raised,
    paddingTop: safeArea.top,
    paddingBottom: safeArea.bottom,
  },
  header: {
    display: "flex",
    height: { default: 52, [bp.sm]: 56 },
    flexShrink: 0,
    alignItems: "center",
    gap: { default: space.s2, [bp.sm]: space.s3 },
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: neutral.n200,
    paddingInline: { default: space.s2, [bp.sm]: space.s4 },
  },
  /** Decoration the phone header cannot afford. */
  wideOnly: { display: { default: "none", [bp.sm]: "flex" } },
  wideOnlyInline: { display: { default: "none", [bp.sm]: "inline" } },
  iconButton: {
    borderRadius: radii.field,
    padding: space.s2,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
    color: { default: neutral.n500, [env.hoverable]: { default: neutral.n500, ":hover": ink.strong } },
  },
  documentGlyph: {
    display: "flex",
    width: 32,
    height: 32,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.field,
    backgroundColor: accent.a50,
    color: accent.a700,
  },
  titleBlock: { minWidth: 0, flexShrink: 1 },
  titleForm: { gap: space.s2 },
  titleInput: {
    height: 32,
    width: 256,
    maxWidth: "45vw",
    borderRadius: radii.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: { default: neutral.n300, ":focus-visible": accent.a400 },
    paddingInline: space.s2,
    fontFamily: "inherit",
    // 16px under a finger: iOS zooms the page into a smaller focused field (see styles.css).
    fontSize: { default: text.sm, [env.touch]: text.base },
    lineHeight: leading.sm,
    fontWeight: weight.semibold,
    outlineStyle: "none",
    boxShadow: { default: "none", ":focus-visible": `0 0 0 2px color-mix(in oklab, ${accent.a500} 20%, transparent)` },
  },
  saveTitle: {
    borderRadius: radii.field,
    padding: space.s1,
    color: accent.a700,
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": accent.a50 } },
  },
  titleButton: { maxWidth: { default: "100%", [bp.sm]: "min(40rem, 50vw)" }, minWidth: 0, gap: space.s2, padding: 0, borderWidth: 0, backgroundColor: "transparent", fontFamily: "inherit" },
  title: {
    margin: 0,
    fontSize: text.sm,
    lineHeight: leading.sm,
    fontWeight: weight.semibold,
    color: ink.strong,
  },
  titleEditGlyph: {
    flexShrink: 0,
    color: neutral.n400,
    opacity: { default: 0, [env.hoverable]: { default: 0, [stylex.when.ancestor(":hover")]: 1 } },
  },
  context: { margin: 0, fontSize: text.xs, lineHeight: leading.xs, color: ink.muted },
  headerActions: { marginLeft: "auto", flexShrink: 0, gap: { default: space.s1, [bp.sm]: space.s2 } },
  duplicateError: { fontSize: text.xs, lineHeight: leading.xs, color: danger.d700 },
  historyButton: {
    gap: space.s1_5,
    borderRadius: radii.field,
    paddingInline: space.s2_5,
    paddingBlock: space.s1_5,
    fontSize: text.sm,
    lineHeight: leading.sm,
    fontWeight: weight.medium,
  },
  historyIdle: {
    color: { default: neutral.n600, [env.hoverable]: { default: neutral.n600, ":hover": ink.strong } },
    backgroundColor: { default: "transparent", [env.hoverable]: { default: "transparent", ":hover": neutral.n100 } },
  },
  historyActive: { backgroundColor: accent.a50, color: accent.a800 },
  body: { position: "relative", display: "flex", minHeight: 0, flexGrow: 1, flexShrink: 1, flexBasis: "0%" },
  main: { minWidth: 0, flexGrow: 1, flexShrink: 1, flexBasis: "0%" },
  centered: { display: "flex", height: "100%", alignItems: "center", justifyContent: "center" },
  accessError: { paddingInline: space.s6, fontSize: text.sm, lineHeight: leading.sm, color: danger.d700 },
  canvas: { position: "relative", width: "100%", height: "100%" },
  archiveError: { marginTop: space.s3, marginBottom: 0, fontSize: text.sm, color: danger.d700 },
});

export function WhiteboardDocumentPage() {
  const document = routeApi.useLoaderData();
  const navigate = useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [title, setTitle] = React.useState(document.title);
  const [editingTitle, setEditingTitle] = React.useState(false);
  const [showHistory, setShowHistory] = React.useState(false);
  const [archiveOpen, setArchiveOpen] = React.useState(false);
  // A phone gets the compact board — thumb-sized tools, no page list beside
  // the page — as it does in a meeting. This page is a full editor in either
  // orientation, so never the meeting's upright annotate-only board.
  const { isPhone } = useResponsive();
  const chrome = React.useMemo(() => resolveWhiteboardChrome({ isPhone, isPhonePortrait: false }), [isPhone]);

  const renameMutation = useMutation({
    mutationFn: (nextTitle: string) => renameWhiteboard({ data: { whiteboardId: document.id, title: nextTitle } }),
    onSuccess: async (result) => {
      setTitle(result.title);
      setEditingTitle(false);
      queryClient.setQueryData(
        queryKeys.whiteboards.detail(document.id),
        (current: typeof document | undefined) => current
          ? { ...current, title: result.title }
          : current,
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.whiteboards.list(),
          refetchType: "none",
        }),
        ...(document.spaceId
          ? [queryClient.invalidateQueries({
              queryKey: queryKeys.spaces.whiteboards(document.spaceId),
              refetchType: "none",
            })]
          : []),
      ]);
      await router.invalidate();
    },
  });

  const { reset: resetRename } = renameMutation;
  const cancelTitleEdit = React.useCallback(() => {
    setTitle(document.title);
    setEditingTitle(false);
    resetRename();
  }, [document.title, resetRename]);

  // Duplicate lives here, on the document, rather than in the in-meeting
  // picker: it is a decision about a document, not about what a class is
  // looking at right now.
  const duplicateMutation = useMutation({
    mutationFn: () => duplicateWhiteboard({ data: { whiteboardId: document.id } }),
    onSuccess: async (result) => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.whiteboards.list(),
          refetchType: "none",
        }),
        ...(document.spaceId
          ? [queryClient.invalidateQueries({
              queryKey: queryKeys.spaces.whiteboards(document.spaceId),
              refetchType: "none",
            })]
          : []),
      ]);
      await navigate({
        to: "/whiteboards/$whiteboardId",
        params: { whiteboardId: result.whiteboardId },
      });
    },
  });

  const archiveMutation = useMutation({
    mutationFn: () => archiveWhiteboard({ data: { whiteboardId: document.id } }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.whiteboards.list(),
          refetchType: "none",
        }),
        ...(document.spaceId
          ? [queryClient.invalidateQueries({
              queryKey: queryKeys.spaces.whiteboards(document.spaceId),
              refetchType: "none",
            })]
          : []),
      ]);
      await navigate({ to: "/library", search: { type: "boards" } });
      await Promise.all([
        queryClient.cancelQueries({
          queryKey: queryKeys.whiteboards.detail(document.id),
          exact: true,
        }),
        queryClient.cancelQueries({
          queryKey: queryKeys.whiteboards.standaloneAccess(document.id),
          exact: true,
        }),
        queryClient.cancelQueries({
          queryKey: queryKeys.whiteboards.snapshots(document.id),
        }),
      ]);
      queryClient.removeQueries({
        queryKey: queryKeys.whiteboards.detail(document.id),
        exact: true,
      });
      queryClient.removeQueries({
        queryKey: queryKeys.whiteboards.standaloneAccess(document.id),
        exact: true,
      });
      queryClient.removeQueries({ queryKey: queryKeys.whiteboards.snapshots(document.id) });
    },
  });

  // A solo editing session: no Meeting, no connection, no surface to present
  // to. Authorization is Space membership alone. The route loader prefetches
  // this same query beside the document; on a cold load the entry is already
  // dehydrated into the client cache, so this rarely re-rolls the server fn.
  const access = useQuery(standaloneWhiteboardAccessQueryOptions(document.id));
  const boardRef = React.useRef<SyncedWhiteboardHandle | null>(null);
  const pdfInputRef = React.useRef<HTMLInputElement | null>(null);
  const { uploadImage, importPdf, uploads } = useWhiteboardDocumentAssets({
    whiteboardId: document.id,
  });
  const standaloneToken = access.data?.token ?? "";
  const plugins = React.useMemo(() => [createMathInkPlugin(() => standaloneToken)], [standaloneToken]);
  const handleAddPage = React.useCallback(async (afterPageNumber?: number) => {
    const res = await addStandaloneWhiteboardPage({
      data: {
        whiteboardId: document.id,
        afterPageNumber,
      },
    });
    return res.page ? { pageId: res.page.pageId } : null;
  }, [document.id]);

  // Keep one stable per-tab `solo_<uuid>` connectionId across token refreshes
  // on this board so reconnects cleanly supersede stale sockets and preserve
  // assistant tool routing without colliding with other tabs or collaborators.
  const standaloneConnectionRef = React.useRef<{ documentId: string; connectionId: string } | null>(null);
  React.useEffect(() => {
    const connectionId = access.data?.connectionId;
    if (!connectionId) return;
    if (standaloneConnectionRef.current?.documentId !== document.id) {
      standaloneConnectionRef.current = {
        documentId: document.id,
        connectionId,
      };
    }
  }, [access.data?.connectionId, document.id]);

  // The first access request gets the page onto the canvas. Every WebSocket
  // attempt after that mints fresh standalone authority, so a long-lived editor
  // can reconnect after the one-hour JWT expires. Updating the query entry also
  // keeps asset and side-channel authorization aligned with the socket token.
  const getStandaloneWebSocketUri = React.useCallback(async () => {
    const cachedConnectionId = queryClient.getQueryData<{ connectionId?: string }>(
      queryKeys.whiteboards.standaloneAccess(document.id),
    )?.connectionId;
    const existingConnectionId = standaloneConnectionRef.current?.documentId === document.id
      ? standaloneConnectionRef.current.connectionId
      : cachedConnectionId;
    const refreshed = await getStandaloneWhiteboardAccess({
      data: {
        whiteboardId: document.id,
        ...(existingConnectionId ? { connectionId: existingConnectionId } : {}),
      },
    });
    standaloneConnectionRef.current = {
      documentId: document.id,
      connectionId: refreshed.connectionId,
    };
    queryClient.setQueryData(
      queryKeys.whiteboards.standaloneAccess(document.id),
      refreshed,
    );
    return buildWhiteboardConnectUrl(refreshed.whiteboardUrl, refreshed.token);
  }, [document.id, queryClient]);

  return (
    <div {...stylex.props(styles.page)}>
      <header {...stylex.props(styles.header)}>
        <button
          type="button"
          {...stylex.props(pressable.base, motion.tint, focus.ring, styles.iconButton)}
          onClick={() => window.history.back()}
          aria-label="Back"
        >
          <ArrowLeft size={18} />
        </button>
        <span {...stylex.props(styles.documentGlyph, styles.wideOnly)}>
          <PenTool size={15} />
        </span>
        <div {...stylex.props(styles.titleBlock)}>
          {editingTitle ? (
            <form
              {...stylex.props(row.x2, styles.titleForm)}
              onSubmit={(event) => {
                event.preventDefault();
                const trimmed = title.trim();
                if (trimmed && !renameMutation.isPending) {
                  renameMutation.mutate(trimmed);
                }
              }}
            >
              <input
                autoFocus
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    cancelTitleEdit();
                  }
                }}
                maxLength={200}
                disabled={renameMutation.isPending}
                {...stylex.props(styles.titleInput)}
              />
              <button
                type="submit"
                aria-label="Save title"
                disabled={renameMutation.isPending || !title.trim()}
                {...stylex.props(pressable.base, motion.tint, focus.ring, styles.saveTitle)}
              >
                <Check size={15} />
              </button>
              <button
                type="button"
                aria-label="Cancel rename"
                disabled={renameMutation.isPending}
                onClick={cancelTitleEdit}
                {...stylex.props(pressable.base, motion.tint, focus.ring, styles.iconButton)}
              >
                <X size={15} />
              </button>
            </form>
          ) : (
            <button
              {...stylex.props(pressable.base, focus.ring, row.x2, stylex.defaultMarker(), styles.titleButton)}
              onClick={() => {
                renameMutation.reset();
                setEditingTitle(true);
              }}
            >
              <h1 {...stylex.props(layout.truncate, styles.title)}>{title}</h1>
              <Pencil size={12} {...stylex.props(motion.tint, styles.titleEditGlyph)} />
            </button>
          )}
          {renameMutation.error ? (
            <p {...stylex.props(styles.duplicateError)} role="alert">
              {getErrorMessage(renameMutation.error)}
            </p>
          ) : document.contextName ? (
            <p {...stylex.props(styles.context)}>{document.contextName}</p>
          ) : (
            <p {...stylex.props(styles.context)}>Personal Whiteboard</p>
          )}
        </div>
        <div {...stylex.props(row.x2, styles.headerActions)}>
          {duplicateMutation.error && (
            <span {...stylex.props(styles.duplicateError)} role="alert">
              {getErrorMessage(duplicateMutation.error)}
            </span>
          )}
          <button
            type="button"
            onClick={() => setShowHistory((open) => !open)}
            aria-pressed={showHistory}
            aria-label="History"
            {...stylex.props(
              pressable.base,
              motion.tint,
              focus.ring,
              row.x1,
              styles.historyButton,
              showHistory ? styles.historyActive : styles.historyIdle,
            )}
          >
            <History size={15} />
            <span {...stylex.props(styles.wideOnlyInline)}>History</span>
          </button>
          <MenuRoot>
            <MenuTrigger
              aria-label="Whiteboard actions"
              {...stylex.props(pressable.base, motion.tint, focus.ring, styles.iconButton)}
            >
              <MoreHorizontal size={18} />
            </MenuTrigger>
            <MenuContent>
              <MenuItem
                disabled={duplicateMutation.isPending}
                onClick={() => duplicateMutation.mutate()}
              >
                <Copy size={15} />
                Duplicate
              </MenuItem>
              {document.canManageLifecycle ? (
                <MenuItem onClick={() => setArchiveOpen(true)}>
                  <Archive size={15} />
                  Archive
                </MenuItem>
              ) : null}
            </MenuContent>
          </MenuRoot>
        </div>
      </header>
      <div {...stylex.props(styles.body)}>
        {/* A div: the authed shell's <main> already holds this page, and a
            landmark inside a landmark of the same kind confuses screen readers. */}
        <div {...stylex.props(styles.main)}>
          {!access.data ? (
            access.error ? (
              <div {...stylex.props(styles.centered, styles.accessError)}>
                {getErrorMessage(access.error)}
              </div>
            ) : (
              <div {...stylex.props(styles.centered)}>
                <Spinner size="lg" brand />
              </div>
            )
          ) : (
            <div {...stylex.props(styles.canvas)}>
              <SyncedWhiteboard
                ref={boardRef}
                whiteboardId={document.id}
                whiteboardUrl={access.data.whiteboardUrl}
                token={access.data.token}
                getWebSocketUri={getStandaloneWebSocketUri}
                plugins={plugins}
                onAddPage={handleAddPage}
                onTriggerPdfImport={() => pdfInputRef.current?.click()}
                uploadImage={uploadImage}
                surfaceOverlay={<WhiteboardUploadProgress uploads={uploads} />}
                chrome={chrome}
              />
              <input
                ref={pdfInputRef}
                type="file"
                accept="application/pdf"
                style={{ display: "none" }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file || !access.data?.token) return;
                  const handle = boardRef.current;
                  const doc = handle?.getDocument();
                  const activeId = handle?.controller.ui.activePageId;
                  const activeIdx = doc ? doc.pages.findIndex((p) => p.id === activeId) : -1;
                  void importPdf(file, access.data.token, activeIdx >= 0 ? activeIdx + 1 : undefined)
                    .then((res) => {
                      const firstId = res.insertedPageIds[0];
                      if (firstId) handle?.controller.navigateToPage(firstId);
                      handle?.controller.showToast(`Imported ${res.insertedPageIds.length} PDF page${res.insertedPageIds.length === 1 ? "" : "s"}`, "success");
                    })
                    .catch((err: unknown) => {
                      handle?.controller.showToast(
                        err instanceof Error ? err.message : "PDF import failed",
                        "error",
                      );
                    });
                }}
              />
            </div>
          )}
        </div>
        {showHistory ? (
          <WhiteboardHistoryPanel
            whiteboardId={document.id}
            onClose={() => setShowHistory(false)}
          />
        ) : null}
      </div>
      <Dialog open={archiveOpen} onOpenChange={setArchiveOpen}>
        <DialogContent size="sm">
          <DialogBody sx={dialogLayout.padded}>
            <DialogTitle>Archive this Whiteboard?</DialogTitle>
            <DialogDescription>
              It will leave active lists. Its Meeting snapshots remain available, and you can restore it later.
            </DialogDescription>
            {archiveMutation.error ? (
              <p {...stylex.props(styles.archiveError)}>{getErrorMessage(archiveMutation.error)}</p>
            ) : null}
            <div {...stylex.props(dialogLayout.actions)}>
              <DialogClose render={<Button variant="secondary" size="sm" />}>Cancel</DialogClose>
              <Button size="sm" loading={archiveMutation.isPending} onClick={() => archiveMutation.mutate()}>Archive</Button>
            </div>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  );
}

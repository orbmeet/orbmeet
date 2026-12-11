import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import {
  resolveWhiteboardChrome,
  SyncedWhiteboard,
  type BoardPlugin,
  type SyncedWhiteboardHandle,
  type WhiteboardConnectAttempt,
  type WhiteboardFollowState,
} from "@orbmeet/whiteboard-client/react";
import type { AssistantAudienceRequest, AssistantEntry, AssistantRun } from "@orbmeet/whiteboard-core/assistant";
import { privateAudience, WHITEBOARD_ORB_PATH } from "@orbmeet/whiteboard-core/assistant";
import { elementPlainText, pageElements } from "@orbmeet/whiteboard-core/document";
import { decodeUnverifiedWhiteboardJwtPayload } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import * as stylex from "@stylexjs/stylex";
import { useResponsive } from "@/lib/hooks/use-responsive";
import type { MeetingAssistant } from "@/modules/meetings/client/orb";
import { useWhiteboardDocumentAssets } from "@/modules/whiteboards/client/components/use-whiteboard-document-assets";
import { WhiteboardUploadProgress } from "@/modules/whiteboards/client/components/whiteboard-upload-progress";
import { useMathaticPlugin } from "@/modules/whiteboards/plugins/mathatic";
import { createMathInkPlugin } from "@/modules/whiteboards/plugins/mathink";
import {
  addWhiteboardPage,
  recordWhiteboardPageEdit,
  recordWhiteboardPagePresented,
} from "@/modules/whiteboards/server/meeting-actions.functions";
import { createPageEditBatcher } from "./page-edit-batcher";

const styles = stylex.create({
  fill: { position: "relative", width: "100%", height: "100%" },
});

const EDITED_PAGE_SETTLE_MS = 500;

export interface PendingEditorAccessRequest {
  principalKey: string;
  userId: string;
  userName: string;
}

export interface AssistantHost {
  onChange: (assistant: MeetingAssistant | null) => void;
}

export interface MeetingWhiteboardHandle {
  clearPendingRequest: (principalKey: string) => void;
  presentCurrentPage: () => void;
}

interface MeetingWhiteboardProps {
  ref?: Ref<MeetingWhiteboardHandle>;
  whiteboardUrl: string;
  token: string;
  getWebSocketUri?: (attempt: WhiteboardConnectAttempt) => Promise<string>;
  meetingId: string;
  whiteboardId: string;
  connectionId: string;
  onStatusChange?: (status: "loading" | "ready" | "fatal") => void;
  onConnectionStatusChange?: (status: "online" | "offline") => void;
  onContentStateChange?: (hasContent: boolean) => void;
  aiEnabled?: boolean;
  assistantHost?: AssistantHost;
  onPendingEditorRequestsChange?: (requests: PendingEditorAccessRequest[]) => void;
  onFollowStateChange?: (state: WhiteboardFollowState | null) => void;
  isAuthenticated: boolean;
}

export function MeetingWhiteboard({
  ref,
  whiteboardUrl,
  token,
  getWebSocketUri,
  meetingId,
  whiteboardId,
  connectionId,
  onStatusChange,
  onConnectionStatusChange,
  onContentStateChange,
  aiEnabled = true,
  assistantHost,
  onPendingEditorRequestsChange,
  onFollowStateChange,
}: MeetingWhiteboardProps) {
  const responsive = useResponsive();
  const chrome = useMemo(
    () =>
      resolveWhiteboardChrome({
        isPhone: responsive.isPhone,
        isPhonePortrait: responsive.isPhone && !responsive.isLandscape,
      }),
    [responsive.isLandscape, responsive.isPhone],
  );

  const boardRef = useRef<SyncedWhiteboardHandle | null>(null);
  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const getToken = useCallback(() => token, [token]);

  const [entries, setEntries] = useState<AssistantEntry[]>([]);
  const [runs, setRuns] = useState<AssistantRun[]>([]);
  const [live, setLive] = useState(false);

  const { uploadImage, importPdf, uploads } = useWhiteboardDocumentAssets({
    whiteboardId,
    meeting: { meetingId, connectionId },
  });

  const editBatcher = useMemo(
    () =>
      createPageEditBatcher(
        (pageIds) => {
          for (const pageId of pageIds) {
            void recordWhiteboardPageEdit({
              data: { meetingId, whiteboardId, connectionId, pageId },
            }).catch(() => undefined);
          }
        },
        EDITED_PAGE_SETTLE_MS,
      ),
    [meetingId, whiteboardId, connectionId],
  );

  // Build Orb AI MeetingAssistant bridge backed by Worker `/api/whiteboard/orb`
  const identity = useMemo(() => {
    const claims = decodeUnverifiedWhiteboardJwtPayload(token);
    return {
      userId: typeof claims?.sub === "string" ? claims.sub : "anon",
      userName: typeof claims?.name === "string" ? claims.name : "You",
      canEdit: Boolean((claims?.capabilities as { canEditWhiteboard?: boolean } | undefined)?.canEditWhiteboard),
    };
  }, [token]);

  const askOrb = useCallback(
    async (
      text: string,
      options?: { audience?: AssistantAudienceRequest; said?: string },
    ): Promise<string | null> => {
      const handle = boardRef.current;
      if (!handle) return "Whiteboard is not ready yet.";
      const pageId = handle.controller.ui.activePageId;
      const canDraw = handle.controller.canMutate;
      const runId = `run_${crypto.randomUUID().slice(0, 10)}`;
      const audience =
        options?.audience?.kind === "private"
          ? privateAudience(
              options.audience.members ?? [
                identity.userId,
                ...(options.audience.withUserId ? [options.audience.withUserId] : []),
              ],
            )
          : ({ kind: "room" } as const);

      const promptEntry: AssistantEntry = {
        id: `p_${runId}`,
        kind: "prompt",
        at: Date.now(),
        author: identity.userName,
        authorId: identity.userId,
        text,
        audience,
      };
      const run: AssistantRun = {
        id: runId,
        requesterUserId: identity.userId,
        requesterName: identity.userName,
        audience,
        status: "thinking",
        startedAt: Date.now(),
      };
      setEntries((prev) => [...prev, promptEntry]);
      setRuns((prev) => [...prev, run]);

      try {
        const screenshot = await handle.capturePagePng(pageId).catch(() => null);
        const doc = handle.getDocument();
        const activePage = doc.pages.find((p) => p.id === pageId);
        const selectedSet = handle.controller.ui.selectedIds;
        const els = pageElements(doc, pageId);
        const topZIndex = els.at(-1)?.zIndex;
        const pageContext = els
          .slice(0, 60)
          .map((el) => {
            const label = elementPlainText(el).replace(/\s+/g, " ").slice(0, 160);
            const tag = selectedSet.has(el.id) ? "[SELECTED] " : "";
            const kind = el.type === "shape" ? `shape:${el.kind}` : el.type;
            return `${tag}${kind} (${Math.round(el.x)},${Math.round(el.y)},${Math.round(el.w)}x${Math.round(el.h)})${label ? `: ${label}` : ""}`;
          })
          .join("\n")
          .slice(0, 14_000);

        const res = await fetch(WHITEBOARD_ORB_PATH, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${getToken()}`,
          },
          body: JSON.stringify({
            whiteboardId,
            text,
            pageId,
            selectedIds: [...selectedSet],
            ...(pageContext ? { pageContext } : {}),
            ...(topZIndex ? { topZIndex } : {}),
            ...(activePage ? { pageWidth: activePage.width, pageHeight: activePage.height } : {}),
            audience: options?.audience,
            said: options?.said,
            ...(screenshot ? { pageScreenshotDataUrl: screenshot } : {}),
            canDraw,
          }),
        });
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(errBody.error ?? `Orb failed (${res.status})`);
        }
        const data = await res.json<{
          reply: string;
          pageId: string;
          createdIds: string[];
        }>();
        const nextEntries: AssistantEntry[] = [];
        if (data.createdIds.length > 0) {
          nextEntries.push({
            id: `t_${runId}`,
            kind: "tool",
            at: Date.now(),
            label: `Added ${data.createdIds.length} item${data.createdIds.length === 1 ? "" : "s"} to board`,
            status: "done",
            pageId: data.pageId,
            created: data.createdIds,
            audience,
          });
        }
        nextEntries.push({
          id: `r_${runId}`,
          kind: "reply",
          at: Date.now(),
          text: data.reply,
          done: true,
          audience,
        });
        setEntries((prev) => [...prev, ...nextEntries]);
        return null;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Orb request failed";
        setEntries((prev) => [
          ...prev,
          { id: `e_${runId}`, kind: "notice", at: Date.now(), text: message, audience },
        ]);
        return message;
      } finally {
        setRuns((prev) => prev.filter((r) => r.id !== runId));
      }
    },
    [getToken, identity.userId, identity.userName, whiteboardId],
  );

  // Publish Orb MeetingAssistant interface to Meeting Timeline host
  const assistantValue = useMemo<MeetingAssistant>(
    () => ({
      available: aiEnabled,
      live,
      canDraw: live && identity.canEdit,
      entries,
      runs,
      prompt: askOrb,
      cancel: (runId) => setRuns((prev) => prev.filter((r) => r.id !== runId)),
      mayCancel: (run) => run.requesterUserId === identity.userId,
      showShapes: (pageId, ids) => boardRef.current?.focusElements(pageId, ids),
      removeShapes: (ids) => {
        const ok = boardRef.current?.controller.dispatchOp({
          op: "element.delete",
          elementIds: [...ids],
        });
        return ok ? null : "Could not remove items from board";
      },
    }),
    [aiEnabled, live, identity.canEdit, entries, runs, askOrb, identity.userId],
  );

  // Sync assistant bridge to host whenever it updates
  useEffect(() => {
    assistantHost?.onChange(assistantValue);
  }, [assistantHost, assistantValue]);

  useEffect(() => () => {
    assistantHost?.onChange(null);
  }, [assistantHost]);

  const mathaticPlugin = useMathaticPlugin(getToken, true);
  const mathInkPlugin = useMemo(() => createMathInkPlugin(getToken), [getToken]);
  const plugins = useMemo<BoardPlugin[]>(
    () => [mathInkPlugin, ...(mathaticPlugin ? [mathaticPlugin] : [])],
    [mathInkPlugin, mathaticPlugin],
  );

  useImperativeHandle(
    ref,
    () => ({
      clearPendingRequest: (principalKey: string) => {
        boardRef.current?.clearPendingEditRequest(principalKey);
      },
      presentCurrentPage: () => {
        const handle = boardRef.current;
        if (!handle) return;
        handle.presentCurrentPage();
        const pageId = handle.controller.ui.activePageId;
        void recordWhiteboardPagePresented({
          data: { meetingId, whiteboardId, connectionId, pageId },
        }).catch(() => undefined);
      },
    }),
    [meetingId, whiteboardId, connectionId],
  );

  const handleAddPage = useCallback(
    async (afterPageNumber?: number) => {
      const res = await addWhiteboardPage({
        data: { meetingId, whiteboardId, connectionId, afterPageNumber },
      });
      return res.page ? { pageId: res.page.pageId } : null;
    },
    [meetingId, whiteboardId, connectionId],
  );

  const handleConnectionStatus = useCallback(
    (status: "online" | "offline") => {
      setLive(status === "online");
      onConnectionStatusChange?.(status);
    },
    [onConnectionStatusChange],
  );

  return (
    <div {...stylex.props(styles.fill)}>
      <SyncedWhiteboard
        ref={boardRef}
        whiteboardId={whiteboardId}
        whiteboardUrl={whiteboardUrl}
        token={token}
        getWebSocketUri={getWebSocketUri}
        presents
        chrome={chrome}
        plugins={plugins}
        uploadImage={uploadImage}
        onAddPage={handleAddPage}
        onTriggerPdfImport={() => pdfInputRef.current?.click()}
        onPendingEditRequestsChange={onPendingEditorRequestsChange}
        onAskOrb={
          aiEnabled
            ? () => {
                void askOrb("Explain or help with what I selected on the board.");
              }
            : undefined
        }
        onStatusChange={onStatusChange}
        onConnectionStatusChange={handleConnectionStatus}
        onContentStateChange={onContentStateChange}
        onLocalPageEdited={(pageIds) => {
          editBatcher.schedule(pageIds);
        }}
        onPagePresented={(pageId) => {
          void recordWhiteboardPagePresented({
            data: { meetingId, whiteboardId, connectionId, pageId },
          }).catch(() => undefined);
        }}
        onFollowStateChange={onFollowStateChange}
        surfaceOverlay={<WhiteboardUploadProgress uploads={uploads} />}
      />
      <input
        ref={pdfInputRef}
        type="file"
        accept="application/pdf"
        style={{ display: "none" }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          const handle = boardRef.current;
          const doc = handle?.getDocument();
          const activeId = handle?.controller.ui.activePageId;
          const activeIdx = doc ? doc.pages.findIndex((p) => p.id === activeId) : -1;
          void importPdf(file, getToken(), activeIdx >= 0 ? activeIdx + 1 : undefined)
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
  );
}

import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import {
  resolveWhiteboardChrome,
  SyncedWhiteboard,
  type BoardPlugin,
  type SyncedWhiteboardHandle,
  type WhiteboardConnectAttempt,
  type WhiteboardFollowState,
} from "@orbmeet/whiteboard-client/react";
import type { Room } from "livekit-client";
import { decodeUnverifiedWhiteboardJwtPayload } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import * as stylex from "@stylexjs/stylex";
import { useResponsive } from "@/lib/hooks/use-responsive";
import type { MeetingAssistant } from "@/modules/meetings/client/orb";
import { useWhiteboardDocumentAssets } from "@/modules/whiteboards/client/components/use-whiteboard-document-assets";
import { WhiteboardUploadProgress } from "@/modules/whiteboards/client/components/whiteboard-upload-progress";
import { useMathaticPlugin } from "@/modules/whiteboards/plugins/mathatic";
import { createMathInkPlugin } from "@/modules/whiteboards/plugins/mathink";
import { addWhiteboardPage } from "@/modules/whiteboards/server/meeting-actions.functions";
import { useMeetingOrb } from "./use-meeting-orb";

const styles = stylex.create({
  fill: { position: "relative", width: "100%", height: "100%" },
});

export interface AssistantHost {
  initialEntries?: MeetingAssistant["entries"];
  onChange: (assistant: MeetingAssistant | null) => void;
}

export interface MeetingWhiteboardHandle {
  presentCurrentPage: () => boolean;
  setFollowing: (following: boolean) => void;
}

interface MeetingWhiteboardProps {
  ref?: Ref<MeetingWhiteboardHandle>;
  whiteboardUrl: string;
  token: string;
  getWebSocketUri?: (attempt: WhiteboardConnectAttempt) => Promise<string>;
  meetingId: string;
  whiteboardId: string;
  connectionId: string;
  room?: Room | null;
  onStatusChange?: (status: "loading" | "ready" | "fatal") => void;
  onConnectionStatusChange?: (status: "online" | "offline") => void;
  onContentStateChange?: (hasContent: boolean) => void;
  aiEnabled?: boolean;
  assistantHost?: AssistantHost;
  editRequest?: { pending: boolean; onToggle: (active: boolean) => void };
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
  room = null,
  onStatusChange,
  onConnectionStatusChange,
  onContentStateChange,
  aiEnabled = true,
  assistantHost,
  editRequest,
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

  const [live, setLive] = useState(false);

  const identity = useMemo(() => {
    const claims = decodeUnverifiedWhiteboardJwtPayload(token);
    return {
      userId: typeof claims?.sub === "string" ? claims.sub : "anon",
      userName: typeof claims?.name === "string" ? claims.name : "You",
      canEdit: Boolean((claims?.capabilities as { canEditWhiteboard?: boolean } | undefined)?.canEditWhiteboard),
    };
  }, [token]);
  const [canMutate, setCanMutate] = useState(identity.canEdit);

  const { uploadImage, importPdf, uploads } = useWhiteboardDocumentAssets({
    whiteboardId,
    meeting: { meetingId, connectionId },
  });

  const assistantValue = useMeetingOrb({
    boardRef,
    whiteboardId,
    getToken,
    fallbackUserId: identity.userId,
    fallbackUserName: identity.userName,
    room,
    aiEnabled,
    live,
    canMutate,
    initialEntries: assistantHost?.initialEntries,
  });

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
      presentCurrentPage: () => {
        const handle = boardRef.current;
        if (!handle) return false;
        return handle.presentCurrentPage();
      },
      setFollowing: (following: boolean) => {
        boardRef.current?.controller.patchUi({ following });
      },
    }),
    [],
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
        editRequest={editRequest}
        onAskOrb={
          aiEnabled
            ? () => {
                void assistantValue
                  .prompt("Explain or help with what I selected on the board.")
                  .then((err) => {
                    if (err) boardRef.current?.controller.showToast(err, "error");
                  });
              }
            : undefined
        }
        onStatusChange={onStatusChange}
        onConnectionStatusChange={handleConnectionStatus}
        onContentStateChange={onContentStateChange}
        onFollowStateChange={onFollowStateChange}
        onCanMutateChange={setCanMutate}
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

import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import {
  createEmptyBoardDocument,
  createPageRecord,
  type BoardDocument,
  type BoardElement,
  type PageId,
  type PageRecord,
} from "@orbmeet/whiteboard-core/document";
import { SNAPSHOT_METADATA } from "@orbmeet/whiteboard-core/document-keys";
import { generateKeyBetween } from "@orbmeet/whiteboard-core/fractional-index";
import type { AtomicBoardOp, BoardOp, OpActor, OpRejectReason } from "@orbmeet/whiteboard-core/ops";
import {
  computeBoardContentHash,
  extractBoardAssetKeys,
  validateBoardDocument,
} from "@orbmeet/whiteboard-core/snapshot";
import {
  syncCommandFailure,
  type SnapshotMeta,
  type SyncCommandFailure,
  type SyncCommandName,
  type SyncCommandRequest,
  type SyncCommandResult,
  type TouchedMeetingPage,
} from "@orbmeet/whiteboard-core/sync-commands";
import { buildWhiteboardAssetApiPath } from "@orbmeet/whiteboard-core/whiteboard-asset-key";
import type { WhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import type { ServerWireMessage } from "@orbmeet/whiteboard-core/wire";
import type { WhiteboardSessionAttachment } from "./room-helpers";
import type { CommandReceipt, WhiteboardRoomStore } from "./room-store.server";

const UTF8_ENCODER = new TextEncoder();

export interface WhiteboardRoomCommandHost {
  readonly env: Pick<Env, "DB" | "R2_BUCKET">;
  readonly sessions: Map<WebSocket, WhiteboardSessionAttachment>;
  getDocument(): BoardDocument;
  getSeq(): number;
  getNavControllerUserId(): string | null;
  hasActiveSockets(): boolean;
  ensureLoaded(expectedRoomId?: WhiteboardRoomId): Promise<WhiteboardRoomStore>;
  ensureSessionsLoaded(expectedRoomId?: WhiteboardRoomId): Promise<WhiteboardRoomStore>;
  prepareCommand(roomId: WhiteboardRoomId, whiteboardId?: string): Promise<SyncCommandFailure | null>;
  requireStore(): WhiteboardRoomStore;
  fetchRoomDocument(roomId: WhiteboardRoomId): Promise<BoardDocument>;
  setRestoring(value: boolean): void;
  setNavController(userId: string | null): void;
  persistSession(ws: WebSocket, session: WhiteboardSessionAttachment): void;
  sendMessage(ws: WebSocket, message: ServerWireMessage): void;
  broadcastRoomState(): void;
  revalidateAuthority(): Promise<void>;
  scheduleAuthorityAlarmIfNeeded(): Promise<void>;
  commit(
    op: BoardOp,
    actor: OpActor,
    origin: { command?: CommandReceipt; meetingId?: string },
  ): { ok: true; seq: number; changedPageIds: PageId[] } | { ok: false; reason: OpRejectReason; message: string };
  replaceIfCurrent(expectedSeq: number, nextDoc: BoardDocument, command?: CommandReceipt): boolean;
  purgeRoom(whiteboardRoomId: WhiteboardRoomId): Promise<void>;
}

async function writeSnapshotObject(
  bucket: Env["R2_BUCKET"],
  key: string,
  document: BoardDocument,
  seq: number,
): Promise<SnapshotMeta> {
  const json = JSON.stringify(document);
  const bytes = UTF8_ENCODER.encode(json);
  const hash = await computeBoardContentHash(document);
  const assetKeys = extractBoardAssetKeys(document);
  await bucket.put(key, bytes, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: {
      [SNAPSHOT_METADATA.hash]: hash,
      [SNAPSHOT_METADATA.documentClock]: String(seq),
    },
  });
  return { key, hash, documentClock: seq, size: bytes.byteLength, assetKeys };
}

export async function executeWhiteboardRoomCommand<C extends SyncCommandName>(
  host: WhiteboardRoomCommandHost,
  name: C,
  req: SyncCommandRequest<C>,
): Promise<SyncCommandResult<SyncCommandName>> {
  switch (name) {
    case "open":
      return cmdOpen(host, req as SyncCommandRequest<"open">);
    case "updatePermissions":
      return cmdUpdatePermissions(host, req as SyncCommandRequest<"updatePermissions">);
    case "capture":
      return cmdCapture(host, req as SyncCommandRequest<"capture">);
    case "restore":
      return cmdRestore(host, req as SyncCommandRequest<"restore">);
    case "seed":
      return cmdSeed(host, req as SyncCommandRequest<"seed">);
    case "purge":
      return cmdPurge(host, req as SyncCommandRequest<"purge">);
    case "refreshAuthority":
      return cmdRefreshAuthority(host, req);
    case "pageAdd":
      return cmdPageAdd(host, req as SyncCommandRequest<"pageAdd">);
    case "insertPdfPages":
      return cmdInsertPdfPages(host, req as SyncCommandRequest<"insertPdfPages">);
    case "applyOps":
      return cmdApplyOps(host, req as SyncCommandRequest<"applyOps">);
    case "navigationControllerSet":
      return cmdNavControllerSet(host, req as SyncCommandRequest<"navigationControllerSet">);
    case "navigationControllerRelease":
      return cmdNavControllerRelease(host, req as SyncCommandRequest<"navigationControllerRelease">);
  }
}

async function cmdOpen(
  host: WhiteboardRoomCommandHost,
  req: SyncCommandRequest<"open">,
): Promise<SyncCommandResult<"open">> {
  const err = await host.prepareCommand(req.whiteboardRoomId, req.whiteboardId);
  if (err) return err;
  const store = host.requireStore();
  const cached = store.getCommandResult<SyncCommandResult<"open">>(req.commandId);
  if (cached) return cached;
  if (req.startBefore !== undefined && Date.now() > req.startBefore) {
    return syncCommandFailure("expired", "Command expired before start");
  }
  const status = host.getSeq() === 0 && host.getDocument().pages.length === 1 ? "initialized" : "already_initialized";
  if (req.meetingId) {
    const initialPageId = host.getDocument().nav.pageId ?? host.getDocument().pages[0]?.id;
    if (initialPageId) {
      store.recordMeetingPage(req.meetingId, initialPageId, "presented");
    }
  }
  const result: SyncCommandResult<"open"> = { ok: true, status };
  store.saveCommandResult(req.commandId, result);
  return result;
}

async function cmdUpdatePermissions(
  host: WhiteboardRoomCommandHost,
  req: SyncCommandRequest<"updatePermissions">,
): Promise<SyncCommandResult<"updatePermissions">> {
  if (!host.hasActiveSockets()) {
    return { ok: true, status: "not_resident", updatedSessions: 0 };
  }
  await host.ensureSessionsLoaded(req.whiteboardRoomId);
  let updated = 0;
  for (const [ws, session] of host.sessions) {
    if (session.service !== "meeting") continue;
    if (session.meetingId !== req.meetingId) continue;
    if (session.principalKey !== req.principalKey) continue;
    session.capabilities = { ...req.capabilities };
    session.writesSuspended = false;
    session.authorityEpoch += 1;
    host.persistSession(ws, session);
    updated += 1;
    if (session.welcomed) {
      host.sendMessage(ws, { type: "permissions", capabilities: session.capabilities });
    }
  }
  if (updated > 0) host.broadcastRoomState();
  return { ok: true, status: "updated", updatedSessions: updated };
}

async function cmdCapture(
  host: WhiteboardRoomCommandHost,
  req: SyncCommandRequest<"capture">,
): Promise<SyncCommandResult<"capture">> {
  const err = await host.prepareCommand(req.whiteboardRoomId, req.whiteboardId);
  if (err) return err;
  const store = host.requireStore();
  const cached = store.getCommandResult<SyncCommandResult<"capture">>(req.commandId);
  if (cached) return cached;

  const touchedPagesReceiptKey = `${req.commandId}:pages`;
  const existingObj = await host.env.R2_BUCKET.get(req.toKey);
  if (existingObj) {
    const bodyBytes = new Uint8Array(await existingObj.arrayBuffer());
    const validated = validateBoardDocument(new TextDecoder().decode(bodyBytes));
    if (validated.ok) {
      const hash = await computeBoardContentHash(validated.document);
      const recoveredPages = req.meetingId
        ? (store.getCommandResult<TouchedMeetingPage[]>(touchedPagesReceiptKey)
            ?? store.readMeetingPages(req.meetingId))
        : undefined;
      const result: SyncCommandResult<"capture"> = {
        ok: true,
        copy: {
          key: req.toKey,
          hash,
          documentClock: Number(existingObj.customMetadata?.[SNAPSHOT_METADATA.documentClock] ?? host.getSeq()),
          size: bodyBytes.byteLength,
          assetKeys: extractBoardAssetKeys(validated.document),
        },
        ...(recoveredPages !== undefined ? { touchedPages: recoveredPages } : {}),
      };
      store.saveCommandResult(req.commandId, result);
      return result;
    }
  }

  if (req.startBefore !== undefined && Date.now() > req.startBefore) {
    return syncCommandFailure("expired", "Capture expired before start");
  }

  const touchedPages = req.meetingId ? store.readMeetingPages(req.meetingId) : undefined;
  if (touchedPages !== undefined) {
    store.saveCommandResult(touchedPagesReceiptKey, touchedPages);
  }
  const copy = await writeSnapshotObject(host.env.R2_BUCKET, req.toKey, host.getDocument(), host.getSeq());
  const result: SyncCommandResult<"capture"> = {
    ok: true,
    copy,
    ...(touchedPages !== undefined ? { touchedPages } : {}),
  };
  store.saveCommandResult(req.commandId, result);
  return result;
}

async function cmdRestore(
  host: WhiteboardRoomCommandHost,
  req: SyncCommandRequest<"restore">,
): Promise<SyncCommandResult<"restore">> {
  const err = await host.prepareCommand(req.whiteboardRoomId, req.whiteboardId);
  if (err) return err;
  const store = host.requireStore();
  const cached = store.getCommandResult<SyncCommandResult<"restore">>(req.commandId);
  if (cached) return cached;
  if (req.startBefore !== undefined && Date.now() > req.startBefore) {
    return syncCommandFailure("expired", "Restore expired before start");
  }

  const sourceObj = await host.env.R2_BUCKET.get(req.sourceKey);
  if (!sourceObj) return syncCommandFailure("not_found", "Restore snapshot not found");
  const validated = validateBoardDocument(await sourceObj.text());
  if (!validated.ok) return syncCommandFailure("invalid", validated.message);

  const target = validated.document;
  const targetHash = await computeBoardContentHash(target);
  const checkSeq = host.getSeq();
  const same = await computeBoardContentHash(host.getDocument()) === targetHash;
  if (same && host.getSeq() === checkSeq) {
    const result = { ok: true, restorePoint: null } as const;
    store.saveCommandResult(req.commandId, result);
    return result;
  }

  // Fence client ops while persisting the immutable pre-restore backup to R2
  // FIRST, then atomically replace DO SQLite and record the command receipt
  // in one transactionSync. If R2 fails or the DO evicts mid-flight, SQLite
  // still holds the original document and nothing is lost.
  host.setRestoring(true);
  try {
    const prevSeq = host.getSeq();
    const prevDocument = host.getDocument();
    const restorePoint = await writeSnapshotObject(host.env.R2_BUCKET, req.restorePointKey, prevDocument, prevSeq);
    const result = { ok: true, restorePoint } as const;
    if (!host.replaceIfCurrent(prevSeq, target, { commandId: req.commandId, result })) {
      return syncCommandFailure("conflict", "Board changed during restore");
    }
    return result;
  } finally {
    host.setRestoring(false);
  }
}

async function cmdSeed(
  host: WhiteboardRoomCommandHost,
  req: SyncCommandRequest<"seed">,
): Promise<SyncCommandResult<"seed">> {
  const err = await host.prepareCommand(req.whiteboardRoomId, req.whiteboardId);
  if (err) return err;
  const store = host.requireStore();
  const cached = store.getCommandResult<SyncCommandResult<"seed">>(req.commandId);
  if (cached) return cached;
  if (req.startBefore !== undefined && Date.now() > req.startBefore) {
    return syncCommandFailure("expired", "Seed expired before start");
  }
  if (host.getSeq() > 0) {
    return syncCommandFailure("conflict", "Target room already initialized");
  }

  let sourceDoc = createEmptyBoardDocument();
  if ("key" in req.source) {
    const obj = await host.env.R2_BUCKET.get(req.source.key);
    if (!obj) return syncCommandFailure("not_found", "Seed snapshot not found");
    const validated = validateBoardDocument(await obj.text());
    if (!validated.ok) return syncCommandFailure("invalid", validated.message);
    sourceDoc = validated.document;
  } else if (req.source.whiteboardRoomId === req.whiteboardRoomId) {
    sourceDoc = structuredClone(host.getDocument());
  } else {
    sourceDoc = await host.fetchRoomDocument(req.source.whiteboardRoomId);
  }

  const result = { ok: true, assetKeys: extractBoardAssetKeys(sourceDoc) } as const;
  if (!host.replaceIfCurrent(0, sourceDoc, { commandId: req.commandId, result })) {
    return syncCommandFailure("conflict", "Target room changed during seed");
  }
  return result;
}

async function cmdPurge(
  host: WhiteboardRoomCommandHost,
  req: SyncCommandRequest<"purge">,
): Promise<SyncCommandResult<"purge">> {
  await host.purgeRoom(req.whiteboardRoomId);
  return { ok: true, status: "purged" };
}

async function cmdRefreshAuthority(
  host: WhiteboardRoomCommandHost,
  req: SyncCommandRequest<"refreshAuthority">,
): Promise<SyncCommandResult<"refreshAuthority">> {
  if (!host.hasActiveSockets()) {
    return { ok: true, status: "not_resident" };
  }
  await host.ensureSessionsLoaded(req.whiteboardRoomId);
  const shouldSuspend = req.suspendWrites ?? Boolean(req.principalKey);
  if (shouldSuspend && (req.meetingId || req.principalKey)) {
    for (const [ws, session] of host.sessions) {
      const matchesMeeting = req.meetingId === undefined
        || ((session.service === "meeting" || session.service === "recorder") && session.meetingId === req.meetingId);
      const matchesPrincipal = req.principalKey === undefined
        || session.principalKey === req.principalKey;
      if (matchesMeeting && matchesPrincipal) {
        session.writesSuspended = true;
        session.authorityEpoch += 1;
        host.persistSession(ws, session);
      }
    }
  }
  await host.revalidateAuthority();
  await host.scheduleAuthorityAlarmIfNeeded();
  return { ok: true, status: "scheduled" };
}

async function cmdPageAdd(
  host: WhiteboardRoomCommandHost,
  req: SyncCommandRequest<"pageAdd">,
): Promise<SyncCommandResult<"pageAdd">> {
  const err = await host.prepareCommand(req.whiteboardRoomId);
  if (err) return err;
  const currentPages = host.getDocument().pages;
  if (currentPages.length >= WHITEBOARD_CONFIG.MAX_PAGES) {
    return syncCommandFailure("too_large", `Maximum of ${WHITEBOARD_CONFIG.MAX_PAGES} pages reached`);
  }
  const insertIndex = req.afterPageNumber !== undefined
    ? Math.max(0, Math.min(Math.floor(req.afterPageNumber), currentPages.length))
    : currentPages.length;
  const pageNumber = insertIndex + 1;
  const pageId = `page_${crypto.randomUUID().slice(0, 12)}`;
  const templateBg = currentPages[Math.max(0, insertIndex - 1)]?.background ?? "white";
  const page: PageRecord = createPageRecord({
    id: pageId,
    name: `Page ${pageNumber}`,
    background: templateBg,
  });

  const ops: AtomicBoardOp[] = [{ op: "page.insert", page, index: insertIndex }];
  if (host.getNavControllerUserId() === req.userId || host.getDocument().nav.presenterId === req.userId) {
    ops.push({ op: "nav.set", pageId });
  }

  const applied = host.commit(
    ops.length === 1 ? ops[0] : { op: "batch", ops },
    { userId: req.userId, userName: "", trustAuthorship: true },
    { meetingId: req.meetingId },
  );
  if (!applied.ok) {
    return syncCommandFailure(applied.reason === "room_too_large" ? "too_large" : "conflict", applied.message);
  }
  return { ok: true, status: "page_added", page: { pageId, pageNumber } };
}

async function cmdInsertPdfPages(
  host: WhiteboardRoomCommandHost,
  req: SyncCommandRequest<"insertPdfPages">,
): Promise<SyncCommandResult<"insertPdfPages">> {
  const err = await host.prepareCommand(req.whiteboardRoomId, req.whiteboardId);
  if (err) return err;
  const store = host.requireStore();
  const cached = store.getCommandResult<SyncCommandResult<"insertPdfPages">>(req.commandId);
  if (cached) return cached;
  if (req.startBefore !== undefined && Date.now() > req.startBefore) {
    return syncCommandFailure("expired", "PDF page insert expired");
  }
  const currentPages = host.getDocument().pages;
  if (currentPages.length + req.pages.length > WHITEBOARD_CONFIG.MAX_PAGES) {
    return syncCommandFailure("too_large", `Cannot exceed ${WHITEBOARD_CONFIG.MAX_PAGES} pages`);
  }

  let insertIndex = req.afterPageNumber !== undefined
    ? Math.max(0, Math.min(Math.floor(req.afterPageNumber), currentPages.length))
    : currentPages.length;
  const firstPageNumber = insertIndex + 1;
  const insertedPageIds: string[] = [];
  const ops: AtomicBoardOp[] = [];

  for (const spec of req.pages) {
    const pageId = `page_${crypto.randomUUID().slice(0, 12)}`;
    const assetId = `asset_${crypto.randomUUID().slice(0, 12)}`;
    const elementId = `img_${crypto.randomUUID().slice(0, 12)}`;
    insertedPageIds.push(pageId);

    const aspect = spec.height / spec.width;
    const pageW = WHITEBOARD_CONFIG.PAGE_WIDTH;
    const pageH = Math.max(
      WHITEBOARD_CONFIG.MIN_PAGE_DIMENSION,
      Math.min(WHITEBOARD_CONFIG.MAX_PAGE_DIMENSION, Math.round(pageW * aspect)),
    );

    const page = createPageRecord({
      id: pageId,
      name: `Page ${insertIndex + 1}`,
      width: pageW,
      height: pageH,
      background: "white",
      ...(spec.fileId
        ? {
            source: {
              fileId: spec.fileId,
              pageNumber: spec.pageNumber,
              ...(spec.importId ? { importId: spec.importId } : {}),
            },
          }
        : {}),
    });

    const img: BoardElement = {
      id: elementId,
      type: "image",
      pageId,
      zIndex: generateKeyBetween(null, null),
      x: 0,
      y: 0,
      w: pageW,
      h: pageH,
      rotation: 0,
      locked: true,
      assetId,
      opacity: 1,
      isPageBackground: true,
    };

    ops.push(
      { op: "page.insert", page, index: insertIndex },
      {
        op: "asset.upsert",
        asset: {
          id: assetId,
          src: buildWhiteboardAssetApiPath(spec.assetKey),
          mimeType: "image/png",
          width: spec.width,
          height: spec.height,
        },
      },
      { op: "element.upsert", element: img },
    );
    insertIndex += 1;
  }

  const result = { ok: true, insertedPageIds, firstPageNumber } as const;
  // Importing a PDF adds source pages; do not pass `meetingId` so unshown
  // imported pages (e.g. upcoming slides or answer keys) aren't marked as
  // edited and leaked into participant handouts before being presented.
  const applied = host.commit(
    { op: "batch", ops },
    { userId: "system:pdf", userName: "PDF Import", trustAuthorship: true },
    { command: { commandId: req.commandId, result } },
  );
  if (!applied.ok) {
    return syncCommandFailure(applied.reason === "room_too_large" ? "too_large" : "conflict", applied.message);
  }
  return result;
}

async function cmdApplyOps(
  host: WhiteboardRoomCommandHost,
  req: SyncCommandRequest<"applyOps">,
): Promise<SyncCommandResult<"applyOps">> {
  const err = await host.prepareCommand(req.whiteboardRoomId, req.whiteboardId);
  if (err) return err;
  if (req.ops.length === 0) {
    return { ok: true, seq: host.getSeq(), changedPageIds: [] };
  }
  const atomicOps: AtomicBoardOp[] = [];
  for (const op of req.ops) {
    if (op.op === "batch") atomicOps.push(...op.ops);
    else atomicOps.push(op);
    if (atomicOps.length > WHITEBOARD_CONFIG.MAX_BATCH_OPS) {
      return syncCommandFailure(
        "too_large",
        `Cannot apply more than ${WHITEBOARD_CONFIG.MAX_BATCH_OPS} atomic operations in one command`,
      );
    }
  }
  const combined = atomicOps.length === 1 ? atomicOps[0] : ({ op: "batch", ops: atomicOps } as const);
  const applied = host.commit(
    combined,
    { userId: req.actorId, userName: req.actorName, trustAuthorship: false },
    { meetingId: req.meetingId },
  );
  if (!applied.ok) {
    return syncCommandFailure(applied.reason === "room_too_large" ? "too_large" : "invalid", applied.message);
  }
  return { ok: true, seq: applied.seq, changedPageIds: applied.changedPageIds };
}

async function cmdNavControllerSet(
  host: WhiteboardRoomCommandHost,
  req: SyncCommandRequest<"navigationControllerSet">,
): Promise<SyncCommandResult<"navigationControllerSet">> {
  await host.ensureLoaded(req.whiteboardRoomId);
  if (host.getNavControllerUserId() !== req.targetUserId) {
    host.setNavController(req.targetUserId);
    host.broadcastRoomState();
  }
  return {
    ok: true,
    status: "navigation_controller_set",
    navigationControllerUserId: req.targetUserId,
  };
}

async function cmdNavControllerRelease(
  host: WhiteboardRoomCommandHost,
  req: SyncCommandRequest<"navigationControllerRelease">,
): Promise<SyncCommandResult<"navigationControllerRelease">> {
  await host.ensureLoaded(req.whiteboardRoomId);
  if (host.getNavControllerUserId() !== null) {
    host.setNavController(null);
    host.broadcastRoomState();
  }
  return { ok: true, status: "navigation_controller_released" };
}

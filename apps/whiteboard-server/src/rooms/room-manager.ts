import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { WHITEBOARD_CONFIG } from "@orbmeet/whiteboard-core/config";
import {
  createEmptyBoardDocument,
  createPageRecord,
  type BoardElement,
  type PageRecord,
} from "@orbmeet/whiteboard-core/document";
import { SNAPSHOT_METADATA } from "@orbmeet/whiteboard-core/document-keys";
import { generateKeyBetween } from "@orbmeet/whiteboard-core/fractional-index";
import type { AtomicBoardOp } from "@orbmeet/whiteboard-core/ops";
import {
  computeBoardContentHash,
  extractBoardAssetKeys,
  validateBoardDocument,
} from "@orbmeet/whiteboard-core/snapshot";
import {
  syncCommandFailure,
  type SnapshotMeta,
  type SyncCommandName,
  type SyncCommandRequest,
  type SyncCommandResult,
} from "@orbmeet/whiteboard-core/sync-commands";
import { buildWhiteboardAssetApiPath } from "@orbmeet/whiteboard-core/whiteboard-asset-key";
import type { WhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import { WHITEBOARD_CLOSE_REASONS } from "@orbmeet/whiteboard-core/wire";
import type { AuthorityValidator } from "../http/authority-client.ts";
import { logError, logWarn } from "../lib/log.ts";
import type { ObjectStore } from "../persistence/r2.ts";
import {
  hydrateRoomFromR2,
  purgeRoomFromR2,
  removeLocalRoomFiles,
  RoomStore,
} from "../persistence/room-store.ts";
import { Room } from "./room.ts";

const MAX_ROOMS = 500;
const FLUSH_INTERVAL_MS = 5_000;
const AUTHORITY_INTERVAL_MS = 15_000;
const FLUSH_CONCURRENCY = 4;
const UTF8_ENCODER = new TextEncoder();

export class RoomManager {
  private readonly dataDir: string;
  private readonly objects: ObjectStore;
  private readonly authority: AuthorityValidator;
  private readonly assertOwned: () => void;
  private onAfterSend: (() => void) | undefined;

  private readonly rooms = new Map<WhiteboardRoomId, Room>();
  /** Single serialized per-room actor queue covering prepare, commands, flushes, idle close, and purge. */
  private readonly roomQueues = new Map<WhiteboardRoomId, Promise<void>>();

  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private authorityTimer: ReturnType<typeof setInterval> | null = null;
  private shuttingDown = false;

  constructor(options: {
    dataDir: string;
    objects: ObjectStore;
    authority: AuthorityValidator;
    assertOwned: () => void;
    onAfterSend?: () => void;
  }) {
    this.dataDir = options.dataDir;
    this.objects = options.objects;
    this.authority = options.authority;
    this.assertOwned = options.assertOwned;
    this.onAfterSend = options.onAfterSend;
    mkdirSync(this.dataDir, { recursive: true });
  }

  setOnAfterSend(fn: (() => void) | undefined): void {
    this.onAfterSend = fn;
  }

  start(): void {
    this.flushTimer = setInterval(() => {
      void this.flushDirtyRooms();
    }, FLUSH_INTERVAL_MS);
    this.authorityTimer = setInterval(() => {
      void this.revalidateAllRooms();
    }, AUTHORITY_INTERVAL_MS);
  }

  getRoomIfExists(roomId: WhiteboardRoomId): Room | null {
    return this.rooms.get(roomId) ?? null;
  }

  getAllRooms(): IterableIterator<Room> {
    return this.rooms.values();
  }

  /**
   * Run `fn` exclusively inside `roomId`'s serialized actor queue.
   * The stored tail promise always settles cleanly so a rejected operation
   * (e.g. transient R2 failure) can never trigger an unhandledRejection crash.
   */
  private runSerialized<T>(roomId: WhiteboardRoomId, fn: () => Promise<T>): Promise<T> {
    const prev = this.roomQueues.get(roomId) ?? Promise.resolve();
    const result = prev.then(fn);
    const tail = result
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.roomQueues.get(roomId) === tail) {
          this.roomQueues.delete(roomId);
        }
      });
    this.roomQueues.set(roomId, tail);
    return result;
  }

  /**
   * Ensure `roomId` is open and hydrated to at least `generation`.
   * Returns `"conflict"` if this node already holds a strictly newer generation.
   */
  async prepare(roomId: WhiteboardRoomId, generation?: number): Promise<Room | "conflict"> {
    const existing = this.rooms.get(roomId);
    if (!this.roomQueues.has(roomId) && existing && !existing.isClosed && !existing.isDrained) {
      if (generation === undefined || existing.generation === generation) {
        return existing;
      }
      if (existing.generation > generation) {
        return "conflict";
      }
    }
    return this.runSerialized(roomId, () => this.prepareInternal(roomId, generation));
  }

  private async prepareInternal(roomId: WhiteboardRoomId, generation?: number): Promise<Room | "conflict"> {
    const existing = this.rooms.get(roomId);
    if (existing && !existing.isClosed) {
      if (generation !== undefined && existing.generation > generation) {
        return "conflict";
      }
      if (generation === undefined || (existing.generation === generation && !existing.isDrained)) {
        return existing;
      }
      // Generation advanced: drain first so no client ops can land during final R2 flush!
      existing.drain();
      await this.runFlushNow(existing, { forceCheckpoint: true });
      existing.close(WHITEBOARD_CLOSE_REASONS.NOT_AUTHENTICATED);
      this.rooms.delete(roomId);
    }

    this.evictIfFull();

    // Open local store and check its generation against requested generation
    let store = new RoomStore(this.dataDir, roomId, this.assertOwned);
    try {
      const localMeta = store.readMeta();

      if (generation !== undefined && localMeta.generation > generation) {
        store.close();
        return "conflict";
      }

      const needsHydrate =
        (generation !== undefined && localMeta.generation < generation)
        || (localMeta.generation === 0 && store.loadState().seq === 0);

      if (needsHydrate) {
        const hydrated = await hydrateRoomFromR2(
          this.objects,
          roomId,
          generation ?? Number.MAX_SAFE_INTEGER,
        );
        if (hydrated) {
          store.close();
          removeLocalRoomFiles(this.dataDir, roomId);
          store = new RoomStore(this.dataDir, roomId, this.assertOwned);
          if (hydrated.whiteboardId) store.setWhiteboardId(hydrated.whiteboardId);
          store.setNavController(hydrated.navControllerUserId);
          store.replaceDocument(hydrated.seq, hydrated.document, {
            receipts: hydrated.receipts,
            command: hydrated.replacement,
            restoreReceipts: hydrated.restoreReceipts,
          });
          store.setGeneration(generation ?? hydrated.generation);
        } else if (generation !== undefined) {
          store.setGeneration(generation);
        }
      }

      const room = new Room(
        roomId,
        store,
        this.authority,
        (id) => {
          void this.closeIdleRoom(id);
        },
        () => this.onAfterSend?.(),
      );
      this.rooms.set(roomId, room);
      return room;
    } catch (error) {
      store.close();
      throw error;
    }
  }

  /**
   * Serialize every R2 flush for a room through its actor queue so periodic flushes,
   * idle closes, drains, restores, seeds, purges, and shutdown never overlap.
   */
  private flushRoom(room: Room, options: { forceCheckpoint?: boolean } = {}): Promise<void> {
    return this.runSerialized(room.roomId, () => this.runFlushNow(room, options));
  }

  private async runFlushNow(room: Room, options: { forceCheckpoint?: boolean } = {}): Promise<void> {
    if (room.isClosed || room.store.isClosed) return;
    if (!room.dirtyForR2 && !options.forceCheckpoint) return;
    const snapshotSeq = room.seq;
    const snapshotDoc = room.document;
    const { flushedSeq } = await room.store.flushToR2(this.objects, {
      forceCheckpoint: options.forceCheckpoint,
      liveState: { seq: snapshotSeq, document: snapshotDoc },
    });
    room.markFlushed(flushedSeq);
  }

  private evictIfFull(): void {
    if (this.rooms.size < MAX_ROOMS) return;
    for (const [id, room] of this.rooms) {
      if (room.isIdle()) {
        void this.closeIdleRoom(id);
        return;
      }
    }
  }

  private async closeIdleRoom(roomId: WhiteboardRoomId): Promise<void> {
    await this.runSerialized(roomId, async () => {
      const room = this.rooms.get(roomId);
      if (!room || !room.isIdle() || room.isClosed) return;
      try {
        while (room.dirtyForR2 && room.isIdle() && !room.isClosed) {
          await this.runFlushNow(room, { forceCheckpoint: true });
        }
      } catch (error) {
        logWarn(`[room-manager] failed flushing idle room ${roomId}`, error);
        return; // Keep room resident rather than risking unsaved tail edits
      }
      if (room.isIdle() && !room.isClosed && !room.dirtyForR2) {
        room.close();
        this.rooms.delete(roomId);
      }
    });
  }

  async executeCommand<C extends SyncCommandName>(
    name: C,
    req: SyncCommandRequest<C>,
  ): Promise<SyncCommandResult<C>> {
    if (this.shuttingDown && name !== "drain" && name !== "purge") {
      return syncCommandFailure("unavailable", "Server is shutting down");
    }

    switch (name) {
      case "open":
        return (await this.cmdOpen(req as SyncCommandRequest<"open">));
      case "drain":
        return (await this.cmdDrain(req as SyncCommandRequest<"drain">));
      case "updatePermissions":
        return this.cmdUpdatePermissions(req as SyncCommandRequest<"updatePermissions">);
      case "capture":
        return (await this.cmdCapture(req as SyncCommandRequest<"capture">));
      case "restore":
        return (await this.cmdRestore(req as SyncCommandRequest<"restore">));
      case "seed":
        return (await this.cmdSeed(req as SyncCommandRequest<"seed">));
      case "purge":
        return (await this.cmdPurge(req as SyncCommandRequest<"purge">));
      case "refreshAuthority":
        return this.cmdRefreshAuthority(req);
      case "pageAdd":
        return (await this.cmdPageAdd(req as SyncCommandRequest<"pageAdd">));
      case "insertPdfPages":
        return (await this.cmdInsertPdfPages(req as SyncCommandRequest<"insertPdfPages">));
      case "applyOps":
        return (await this.cmdApplyOps(req as SyncCommandRequest<"applyOps">));
      case "navigationControllerSet":
        return this.cmdNavControllerSet(req as SyncCommandRequest<"navigationControllerSet">);
      case "navigationControllerRelease":
        return this.cmdNavControllerRelease(req as SyncCommandRequest<"navigationControllerRelease">);
    }
  }

  private async withPreparedRoom<T>(
    roomId: WhiteboardRoomId,
    generation: number | undefined,
    whiteboardId: string | undefined,
    fn: (room: Room) => Promise<SyncCommandResult<SyncCommandName>>,
  ): Promise<T> {
    return this.runSerialized(roomId, async () => {
      const prepared = await this.prepareInternal(roomId, generation);
      if (prepared === "conflict") {
        return syncCommandFailure("conflict", "Room generation is stale") as T;
      }
      if (whiteboardId && !prepared.ensureWhiteboardId(whiteboardId)) {
        return syncCommandFailure("conflict", "Room is bound to a different whiteboard") as T;
      }
      prepared.beginOperation();
      try {
        return (await fn(prepared)) as T;
      } finally {
        prepared.endOperation();
      }
    });
  }

  private async cmdOpen(req: SyncCommandRequest<"open">): Promise<SyncCommandResult<"open">> {
    return this.withPreparedRoom(req.whiteboardRoomId, req.generation, req.whiteboardId, async (room) => {
      const cached = room.store.getCommandResult<SyncCommandResult<"open">>(req.commandId);
      if (cached) return cached;
      if (req.startBefore !== undefined && Date.now() > req.startBefore) {
        return syncCommandFailure("expired", "Command expired before start");
      }
      const status = room.seq === 0 && room.document.pages.length === 1 ? "initialized" : "already_initialized";
      const result: SyncCommandResult<"open"> = { ok: true, status };
      room.store.saveCommandResult(req.commandId, result);
      return result;
    });
  }

  private async cmdDrain(req: SyncCommandRequest<"drain">): Promise<SyncCommandResult<"drain">> {
    return this.runSerialized(req.whiteboardRoomId, async () => {
      const room = this.rooms.get(req.whiteboardRoomId);
      if (!room || room.isClosed) {
        return { ok: true, status: "not_resident", seq: 0 };
      }
      if (req.generation !== undefined && room.generation > req.generation) {
        return syncCommandFailure("conflict", "Room generation is newer than drain target");
      }
      room.drain();
      await this.runFlushNow(room, { forceCheckpoint: true });
      const seq = room.seq;
      room.close(WHITEBOARD_CLOSE_REASONS.DRAINING);
      this.rooms.delete(req.whiteboardRoomId);
      return { ok: true, status: "drained", seq };
    });
  }

  private cmdUpdatePermissions(
    req: SyncCommandRequest<"updatePermissions">,
  ): SyncCommandResult<"updatePermissions"> {
    const room = this.rooms.get(req.whiteboardRoomId);
    if (!room || room.isClosed) {
      return { ok: true, status: "not_resident", updatedSessions: 0 };
    }
    if (req.generation !== undefined && room.generation !== req.generation) {
      return syncCommandFailure("conflict", "Room generation mismatch");
    }
    const updatedSessions = room.updatePermissions(req.principalKey, req.capabilities, req.service);
    return { ok: true, status: "updated", updatedSessions };
  }

  private async writeSnapshotObject(
    key: string,
    document: Room["document"],
    seq: number,
    options: { overwrite?: boolean } = {},
  ): Promise<SnapshotMeta> {
    const json = JSON.stringify(document);
    const bytes = UTF8_ENCODER.encode(json);
    const hash = await computeBoardContentHash(document);
    const assetKeys = extractBoardAssetKeys(document);
    await this.objects.put(
      key,
      bytes,
      {
        [SNAPSHOT_METADATA.hash]: hash,
        [SNAPSHOT_METADATA.documentClock]: String(seq),
      },
      options.overwrite ? undefined : null,
    );
    return { key, hash, documentClock: seq, size: bytes.byteLength, assetKeys };
  }

  private async cmdCapture(req: SyncCommandRequest<"capture">): Promise<SyncCommandResult<"capture">> {
    return this.withPreparedRoom(req.whiteboardRoomId, req.generation, req.whiteboardId, async (room) => {
      const cached = room.store.getCommandResult<SyncCommandResult<"capture">>(req.commandId);
      if (cached) return cached;

      // If destination object already exists from an earlier attempt, return its metadata idempotently
      const existingObj = await this.objects.get(req.toKey);
      if (existingObj) {
        const validated = validateBoardDocument(existingObj.body);
        if (validated.ok) {
          const hash = await computeBoardContentHash(validated.document);
          const result: SyncCommandResult<"capture"> = {
            ok: true,
            copy: {
              key: req.toKey,
              hash,
              documentClock: Number(existingObj.metadata[SNAPSHOT_METADATA.documentClock] ?? room.seq),
              size: existingObj.body.byteLength,
              assetKeys: extractBoardAssetKeys(validated.document),
            },
          };
          room.store.saveCommandResult(req.commandId, result);
          return result;
        }
      }

      if (req.startBefore !== undefined && Date.now() > req.startBefore) {
        return syncCommandFailure("expired", "Capture expired before start");
      }

      const copy = await this.writeSnapshotObject(req.toKey, room.document, room.seq);
      const result: SyncCommandResult<"capture"> = { ok: true, copy };
      room.store.saveCommandResult(req.commandId, result);
      return result;
    });
  }

  private async cmdRestore(req: SyncCommandRequest<"restore">): Promise<SyncCommandResult<"restore">> {
    return this.withPreparedRoom(req.whiteboardRoomId, req.generation, req.whiteboardId, async (room) => {
      const cached = room.store.getCommandResult<SyncCommandResult<"restore">>(req.commandId);
      if (cached) {
        // A failed checkpoint leaves the board dirty, except when only the
        // receipt changed. In that case there is no operation to flush.
        await this.runFlushNow(room, { forceCheckpoint: cached.ok && cached.restorePoint === null });
        return cached;
      }
      if (req.startBefore !== undefined && Date.now() > req.startBefore) {
        return syncCommandFailure("expired", "Restore expired before start");
      }

      const sourceObj = await this.objects.get(req.sourceKey);
      if (!sourceObj) return syncCommandFailure("not_found", "Restore snapshot not found");
      const validated = validateBoardDocument(sourceObj.body);
      if (!validated.ok) return syncCommandFailure("invalid", validated.message);

      const target = validated.document;
      const targetHash = await computeBoardContentHash(target);
      // Connected writers remain free to edit during R2 I/O. Only a backup of the
      // exact revision being replaced may become the undo point.
      for (let attempt = 0; attempt < 3; attempt++) {
        const seq = room.seq;
        const document = room.document;
        const same = await computeBoardContentHash(document) === targetHash;
        if (room.seq !== seq) continue;
        if (same) {
          const result = { ok: true, restorePoint: null } as const;
          room.store.saveCommandResult(req.commandId, result);
          await this.runFlushNow(room, { forceCheckpoint: true });
          return result;
        }
        const restorePoint = await this.writeSnapshotObject(req.restorePointKey, document, seq, { overwrite: true });
        const result = { ok: true, restorePoint } as const;
        if (!room.replaceIfCurrent(seq, target, { commandId: req.commandId, result })) continue;
        await this.runFlushNow(room, { forceCheckpoint: true });
        return result;
      }
      return syncCommandFailure("busy", "The board changed during restore. Please retry when editing pauses.");
    });
  }

  private async cmdSeed(req: SyncCommandRequest<"seed">): Promise<SyncCommandResult<"seed">> {
    return this.withPreparedRoom(req.whiteboardRoomId, req.generation, req.whiteboardId, async (room) => {
      const cached = room.store.getCommandResult<SyncCommandResult<"seed">>(req.commandId);
      if (cached) {
        await this.runFlushNow(room);
        return cached;
      }
      if (req.startBefore !== undefined && Date.now() > req.startBefore) {
        return syncCommandFailure("expired", "Seed expired before start");
      }
      if (room.seq > 0) {
        return syncCommandFailure("conflict", "Target room already initialized");
      }

      let sourceDoc = createEmptyBoardDocument();
      if ("key" in req.source) {
        const obj = await this.objects.get(req.source.key);
        if (!obj) return syncCommandFailure("not_found", "Seed snapshot not found");
        const validated = validateBoardDocument(obj.body);
        if (!validated.ok) return syncCommandFailure("invalid", validated.message);
        sourceDoc = validated.document;
      } else if (req.source.whiteboardRoomId === req.whiteboardRoomId) {
        sourceDoc = structuredClone(room.document);
      } else {
        const srcRoom = await this.prepare(req.source.whiteboardRoomId, req.source.generation);
        if (srcRoom === "conflict") return syncCommandFailure("conflict", "Source room generation conflict");
        sourceDoc = structuredClone(srcRoom.document);
      }

      const result = { ok: true, assetKeys: extractBoardAssetKeys(sourceDoc) } as const;
      if (!room.replaceIfCurrent(0, sourceDoc, { commandId: req.commandId, result })) {
        return syncCommandFailure("conflict", "Target room changed during seed");
      }
      await this.runFlushNow(room, { forceCheckpoint: true });
      return result;
    });
  }

  private async cmdPurge(req: SyncCommandRequest<"purge">): Promise<SyncCommandResult<"purge">> {
    return this.runSerialized(req.whiteboardRoomId, async () => {
      const room = this.rooms.get(req.whiteboardRoomId);
      if (room) {
        room.close(WHITEBOARD_CLOSE_REASONS.NOT_FOUND);
        this.rooms.delete(req.whiteboardRoomId);
      }
      removeLocalRoomFiles(this.dataDir, req.whiteboardRoomId);
      await purgeRoomFromR2(this.objects, req.whiteboardRoomId);
      return { ok: true, status: "purged" };
    });
  }

  private cmdRefreshAuthority(req: SyncCommandRequest<"refreshAuthority">): SyncCommandResult<"refreshAuthority"> {
    const room = this.rooms.get(req.whiteboardRoomId);
    if (!room || room.isClosed) {
      return { ok: true, status: "not_resident" };
    }
    if (req.principalKey) {
      room.suspendPrincipalWrites(req.principalKey);
    }
    void room.revalidateAuthority();
    return { ok: true, status: "scheduled" };
  }

  private async cmdPageAdd(req: SyncCommandRequest<"pageAdd">): Promise<SyncCommandResult<"pageAdd">> {
    return this.withPreparedRoom(req.whiteboardRoomId, req.generation, undefined, async (room) => {
      const currentPages = room.document.pages;
      if (currentPages.length >= WHITEBOARD_CONFIG.MAX_PAGES) {
        return syncCommandFailure("too_large", `Maximum of ${WHITEBOARD_CONFIG.MAX_PAGES} pages reached`);
      }
      const insertIndex = req.afterPageNumber !== undefined
        ? Math.max(0, Math.min(Math.floor(req.afterPageNumber), currentPages.length))
        : currentPages.length;
      const pageNumber = insertIndex + 1;
      const pageId = `page_${randomUUID().slice(0, 12)}`;
      const templateBg = currentPages[Math.max(0, insertIndex - 1)]?.background ?? "white";
      const page: PageRecord = createPageRecord({
        id: pageId,
        name: `Page ${pageNumber}`,
        background: templateBg,
      });

      const ops: AtomicBoardOp[] = [{ op: "page.insert", page, index: insertIndex }];
      if (room.navControllerUserId === req.userId || room.document.nav.presenterId === req.userId) {
        ops.push({ op: "nav.set", pageId });
      }

      const applied = room.applyServerOp(
        ops.length === 1 ? ops[0] : { op: "batch", ops },
        { userId: req.userId, userName: "", trustAuthorship: true },
      );
      if (!applied.ok) {
        return syncCommandFailure(applied.reason === "room_too_large" ? "too_large" : "conflict", applied.message);
      }
      return { ok: true, status: "page_added", page: { pageId, pageNumber } };
    });
  }

  private async cmdInsertPdfPages(
    req: SyncCommandRequest<"insertPdfPages">,
  ): Promise<SyncCommandResult<"insertPdfPages">> {
    return this.withPreparedRoom(req.whiteboardRoomId, req.generation, req.whiteboardId, async (room) => {
      const cached = room.store.getCommandResult<SyncCommandResult<"insertPdfPages">>(req.commandId);
      if (cached) return cached;
      if (req.startBefore !== undefined && Date.now() > req.startBefore) {
        return syncCommandFailure("expired", "PDF page insert expired");
      }
      const currentPages = room.document.pages;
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
        const pageId = `page_${randomUUID().slice(0, 12)}`;
        const assetId = `asset_${randomUUID().slice(0, 12)}`;
        const elementId = `img_${randomUUID().slice(0, 12)}`;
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
      const applied = room.applyServerOp(
        { op: "batch", ops },
        { userId: "system:pdf", userName: "PDF Import", trustAuthorship: true },
        { commandId: req.commandId, result },
      );
      if (!applied.ok) {
        return syncCommandFailure(applied.reason === "room_too_large" ? "too_large" : "conflict", applied.message);
      }
      return result;
    });
  }

  private async cmdApplyOps(req: SyncCommandRequest<"applyOps">): Promise<SyncCommandResult<"applyOps">> {
    return this.withPreparedRoom(req.whiteboardRoomId, req.generation, req.whiteboardId, async (room) => {
      if (req.ops.length === 0) {
        return { ok: true, seq: room.seq, changedPageIds: [] };
      }
      // Flatten into one transactional batch so Orb / server writes are all-or-nothing
      const atomicOps: AtomicBoardOp[] = [];
      for (const op of req.ops) {
        if (op.op === "batch") atomicOps.push(...op.ops);
        else atomicOps.push(op);
      }
      const combined = atomicOps.length === 1 ? atomicOps[0] : ({ op: "batch", ops: atomicOps } as const);
      const applied = room.applyServerOp(combined, {
        userId: req.actorId,
        userName: req.actorName,
        trustAuthorship: false,
      });
      if (!applied.ok) {
        return syncCommandFailure(applied.reason === "room_too_large" ? "too_large" : "invalid", applied.message);
      }
      return { ok: true, seq: applied.seq, changedPageIds: applied.changedPageIds };
    });
  }

  private cmdNavControllerSet(
    req: SyncCommandRequest<"navigationControllerSet">,
  ): SyncCommandResult<"navigationControllerSet"> {
    const room = this.rooms.get(req.whiteboardRoomId);
    if (!room || room.isClosed) {
      return syncCommandFailure("unavailable", "Room is not resident");
    }
    room.setNavController(req.targetUserId);
    return {
      ok: true,
      status: "navigation_controller_set",
      navigationControllerUserId: req.targetUserId,
    };
  }

  private cmdNavControllerRelease(
    req: SyncCommandRequest<"navigationControllerRelease">,
  ): SyncCommandResult<"navigationControllerRelease"> {
    const room = this.rooms.get(req.whiteboardRoomId);
    if (!room || room.isClosed) {
      return syncCommandFailure("unavailable", "Room is not resident");
    }
    room.setNavController(null);
    return { ok: true, status: "navigation_controller_released" };
  }

  /** Flush all dirty rooms incrementally to R2 in bounded concurrency batches. */
  async flushDirtyRooms(options: { forceCheckpoint?: boolean } = {}): Promise<void> {
    const dirty: Room[] = [];
    for (const room of this.rooms.values()) {
      if (!room.isClosed && (room.dirtyForR2 || options.forceCheckpoint)) {
        dirty.push(room);
      }
    }
    if (dirty.length === 0) return;

    let idx = 0;
    const worker = async () => {
      while (idx < dirty.length) {
        const room = dirty[idx++];
        try {
          await this.flushRoom(room, options);
        } catch (error) {
          logError(`[room-manager] failed R2 flush for ${room.roomId}`, error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(FLUSH_CONCURRENCY, dirty.length) }, worker));
  }

  private async revalidateAllRooms(): Promise<void> {
    const rooms = [...this.rooms.values()];
    for (const room of rooms) {
      if (room.sessionCount > 0 && !room.isClosed) {
        await room.revalidateAuthority().catch((err) => {
          logWarn(`[room-manager] authority check failed for ${room.roomId}`, err);
        });
      }
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.authorityTimer) {
      clearInterval(this.authorityTimer);
      this.authorityTimer = null;
    }
    for (const room of this.rooms.values()) {
      room.drain();
    }
    // Wait for any in-flight serialized room work, then force-checkpoint every room cleanly
    await Promise.allSettled(this.roomQueues.values());
    await this.flushDirtyRooms({ forceCheckpoint: true });
    for (const room of this.rooms.values()) {
      room.close(WHITEBOARD_CLOSE_REASONS.DRAINING);
    }
    this.rooms.clear();
  }
}

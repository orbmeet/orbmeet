// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmptyBoardDocument, type ShapeElement } from "@orbmeet/whiteboard-core/document";
import type { BoardOp } from "@orbmeet/whiteboard-core/ops";
import { OfflineQueueJournal } from "./offline-queue-journal.ts";
import { BoardStore } from "./store.ts";
import { WhiteboardSyncClient } from "./sync-client.ts";
import { SyncedWhiteboard, type SyncedWhiteboardHandle } from "../react/synced-whiteboard.tsx";

function makeRect(pageId: string, id: string, x = 10): ShapeElement {
  return {
    id,
    type: "shape",
    kind: "rect",
    pageId,
    zIndex: "a0",
    x,
    y: 20,
    w: 100,
    h: 60,
    rotation: 0,
    locked: false,
    strokeColor: "#111827",
    fillColor: "#ffffff",
    strokeWidth: 2,
    dash: "solid",
    opacity: 1,
  };
}

/** Minimal synchronous-backed async IndexedDB fake supporting indexes, delays, and fault injection. */
function createFakeIndexedDB(options: {
  failWrites?: boolean;
  readDelay?: () => Promise<void>;
} = {}) {
  const rows = new Map<string, Record<string, unknown>>();
  let failWrites = Boolean(options.failWrites);
  let writeCount = 0;

  const factory = {
    open(): IDBOpenDBRequest {
      const req = {} as IDBOpenDBRequest;
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => ({
          indexNames: { contains: () => true },
          createIndex: () => {},
        }),
        transaction(_name: string, _mode: IDBTransactionMode) {
          const tx = {
            oncomplete: null as (() => void) | null,
            onerror: null as (() => void) | null,
            onabort: null as (() => void) | null,
            objectStore() {
              return {
                put(value: Record<string, unknown>) {
                  writeCount += 1;
                  if (failWrites) {
                    queueMicrotask(() => tx.onerror?.());
                  } else {
                    rows.set(String(value.key), structuredClone(value));
                    queueMicrotask(() => tx.oncomplete?.());
                  }
                  return {};
                },
                delete(key: string) {
                  writeCount += 1;
                  if (failWrites) {
                    queueMicrotask(() => tx.onerror?.());
                  } else {
                    rows.delete(String(key));
                    queueMicrotask(() => tx.oncomplete?.());
                  }
                  return {};
                },
                index() {
                  return {
                    getAll(range: unknown) {
                      const getReq = {
                        result: [] as unknown[],
                        onsuccess: null as (() => void) | null,
                        onerror: null as (() => void) | null,
                      };
                      const run = () => {
                        const target = Array.isArray(range)
                          ? range
                          : ((range as { lower?: unknown } | null)?.lower as unknown[] | undefined);
                        const [boardKey, userId] = target ?? [];
                        getReq.result = [...rows.values()]
                          .filter((r) => r.boardKey === boardKey && r.userId === userId)
                          .map((r) => structuredClone(r));
                        getReq.onsuccess?.();
                      };
                      if (options.readDelay) {
                        void options.readDelay().then(run);
                      } else {
                        queueMicrotask(run);
                      }
                      return getReq;
                    },
                  };
                },
              };
            },
          };
          return tx;
        },
        close() {},
      };
      queueMicrotask(() => {
        Object.defineProperty(req, "result", { value: db, configurable: true });
        req.onsuccess?.(new Event("success"));
      });
      return req;
    },
  } as unknown as IDBFactory;

  return {
    factory,
    rows,
    getWriteCount: () => writeCount,
    setFailWrites: (next: boolean) => { failWrites = next; },
  };
}

function makeFakeJwt(sub: string, name = "Alice", canManageWhiteboard = true): string {
  const payload = btoa(JSON.stringify({
    sub,
    name,
    capabilities: { canEditWhiteboard: true, canControlSurface: canManageWhiteboard, canManageWhiteboard },
  })).replace(/=/g, "");
  return `h.${payload}.s`;
}

describe("OfflineQueueJournal & sync lifecycle", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("isolates records by (boardKey, userId, tabSessionId), preserves sibling tabs, and reports write failures honestly", async () => {
    const fakeIdb = createFakeIndexedDB();
    const doc = createEmptyBoardDocument("page_1");
    const opA: BoardOp = { op: "element.upsert", element: makeRect("page_1", "r_a") };

    const tab1 = new OfflineQueueJournal({
      boardKey: "wb_1",
      userId: "alice",
      tabSessionId: "tab_1",
      indexedDB: fakeIdb.factory,
    });
    const tab2 = new OfflineQueueJournal({
      boardKey: "wb_1",
      userId: "alice",
      tabSessionId: "tab_2",
      indexedDB: fakeIdb.factory,
    });
    const bobTab = new OfflineQueueJournal({
      boardKey: "wb_1",
      userId: "bob",
      tabSessionId: "tab_bob",
      indexedDB: fakeIdb.factory,
    });

    // Tab 1 saves an offline op
    const saved = await tab1.save(3, {
      pending: [{ clientOpId: "op_1", op: opA }],
      deferred: [],
      pendingHistoryLinks: [],
    });
    expect(saved).toBe(true);

    // Tab 2 (idle, empty queue) saving empty deletes ONLY tab_2's own key, NOT tab_1!
    expect(await tab2.save(3, { pending: [], deferred: [], pendingHistoryLinks: [] })).toBe(true);
    const aliceRecords = await tab2.loadForBoardUser();
    expect(aliceRecords).toHaveLength(1);
    expect(aliceRecords[0].pending[0].clientOpId).toBe("op_1");
    expect(aliceRecords[0].documentEpoch).toBe(3);

    // Different user on same board/browser NEVER sees Alice's ops
    expect(await bobTab.loadForBoardUser()).toEqual([]);

    // Storage error returns `false` (never silently claims success)
    fakeIdb.setFailWrites(true);
    expect(await tab1.save(3, {
      pending: [{ clientOpId: "op_2", op: opA }],
      deferred: [],
      pendingHistoryLinks: [],
    })).toBe(false);

    // Missing indexedDB returns `false`
    const noIdb = new OfflineQueueJournal({
      boardKey: "wb_1",
      userId: "alice",
      tabSessionId: "tab_3",
      indexedDB: null,
    });
    expect(await noIdb.save(0, { pending: [{ clientOpId: "op_3", op: opA }], deferred: [], pendingHistoryLinks: [] })).toBe(false);
    void doc;
  });

  it("persists and restores deferred undo/redo across reload for both pending and already-committed edits", () => {
    const initial = createEmptyBoardDocument("page_1");
    const sent1: Array<{ id: string; op: BoardOp }> = [];
    const store1 = new BoardStore({
      initialDocument: initial,
      actorProvider: () => ({ userId: "alice", userName: "Alice" }),
      onLocalOp: (id, op) => sent1.push({ id, op }),
    });
    store1.hydrate(0, initial);

    // Offline edit + offline undo (pushed to `deferred` because edit is still pending)
    expect(store1.dispatch({ op: "element.upsert", element: makeRect("page_1", "r1") })).toBe(true);
    const createOpId = sent1[0].id;
    expect(store1.undo()).toBe(true);
    expect(store1.document.elements.r1).toBeUndefined();
    expect(store1.pendingCount).toBe(2); // 1 pending + 1 deferred!
    expect(store1.unsyncedCount).toBe(2);

    const snapshot = store1.exportOfflineQueue();
    expect(snapshot.pending).toHaveLength(1);
    expect(snapshot.deferred).toHaveLength(1);
    expect(snapshot.pendingHistoryLinks).toHaveLength(1);

    // Case A: Reload before server has seen `createOpId`
    const sent2: Array<{ id: string; op: BoardOp }> = [];
    const store2 = new BoardStore({
      initialDocument: initial,
      actorProvider: () => ({ userId: "alice", userName: "Alice" }),
      onLocalOp: (id, op) => sent2.push({ id, op }),
    });
    store2.hydrate(0, initial);
    const toResendA = store2.restoreOfflineQueue(snapshot, []);
    expect(toResendA.map((p) => p.clientOpId)).toEqual([createOpId]);
    // Optimistic preview reflects the deferred undo immediately
    expect(store2.document.elements.r1).toBeUndefined();
    expect(store2.unsyncedCount).toBe(2);

    // Server commits `createOpId` -> deferred undo flushes and dispatches `element.delete`!
    expect(store2.applyRemoteOp(1, "alice", toResendA[0].op, createOpId)).toBe(true);
    expect(sent2).toHaveLength(1);
    expect(sent2[0].op).toEqual({ op: "element.delete", elementIds: ["r1"] });
    expect(store2.applyRemoteOp(2, "alice", sent2[0].op, sent2[0].id)).toBe(true);
    expect(store2.document.elements.r1).toBeUndefined();
    expect(store2.unsyncedCount).toBe(0);

    // Case B: Reload AFTER server already committed `createOpId` (`committedClientOpIds` includes it)
    const serverDocWithRect = structuredClone(initial);
    serverDocWithRect.elements.r1 = { ...makeRect("page_1", "r1"), createdBy: { id: "alice", name: "Alice" } };
    const store3 = new BoardStore({
      initialDocument: initial,
      actorProvider: () => ({ userId: "alice", userName: "Alice" }),
      onLocalOp: () => {},
    });
    store3.hydrate(1, serverDocWithRect);
    const toResendB = store3.restoreOfflineQueue(snapshot, [createOpId]);
    // Deferred undo flushes immediately into `pending` (no silent drop!)
    expect(toResendB).toHaveLength(1);
    expect(toResendB[0].op).toEqual({ op: "element.delete", elementIds: ["r1"] });
    expect(store3.document.elements.r1).toBeUndefined();
  });

  it("holds welcome + trailing ops behind slow IDB load, skips mount-time wipe, discards stale epochs, ignores remote-op writes, and shows honest warning on IDB failure", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

    let releaseIdbRead!: () => void;
    const idbReadGate = new Promise<void>((resolve) => {
      releaseIdbRead = resolve;
    });
    const fakeIdb = createFakeIndexedDB({ readDelay: () => idbReadGate });
    vi.stubGlobal("indexedDB", fakeIdb.factory);
    vi.stubGlobal("IDBKeyRange", { only: (v: unknown) => ({ lower: v }) });

    // Pre-seed IDB with:
    // 1. One matching epoch=2 op (`op_saved`) from an earlier tab
    // 2. One stale epoch=1 op (`op_stale_epoch`) that must be discarded
    // 3. One op from Bob (`op_bob`) that Alice must never see
    const seedAliceValid = new OfflineQueueJournal({
      boardKey: "wb_sync",
      userId: "alice",
      tabSessionId: "prev_tab",
      indexedDB: fakeIdb.factory,
    });
    await seedAliceValid.save(2, {
      pending: [{ clientOpId: "op_saved", op: { op: "element.upsert", element: makeRect("page_1", "r_saved", 55) } }],
      deferred: [],
      pendingHistoryLinks: [],
    });
    const seedAliceStale = new OfflineQueueJournal({
      boardKey: "wb_sync",
      userId: "alice",
      tabSessionId: "old_epoch_tab",
      indexedDB: fakeIdb.factory,
    });
    await seedAliceStale.save(1, {
      pending: [{ clientOpId: "op_stale_epoch", op: { op: "element.upsert", element: makeRect("page_1", "r_stale", 11) } }],
      deferred: [],
      pendingHistoryLinks: [],
    });
    const seedBob = new OfflineQueueJournal({
      boardKey: "wb_sync",
      userId: "bob",
      tabSessionId: "bob_tab",
      indexedDB: fakeIdb.factory,
    });
    await seedBob.save(2, {
      pending: [{ clientOpId: "op_bob", op: { op: "element.upsert", element: makeRect("page_1", "r_bob", 77) } }],
      deferred: [],
      pendingHistoryLinks: [],
    });

    const writesBeforeMount = fakeIdb.getWriteCount();

    const sockets: Array<{
      sent: string[];
      readyState: number;
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason: string }) => void;
      close: () => void;
      send: (data: string) => void;
    }> = [];
    class FakeWS {
      static readonly OPEN = 1;
      static readonly CONNECTING = 0;
      readyState = 1;
      bufferedAmount = 0;
      sent: string[] = [];
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason: string }) => void;
      send(data: string) { this.sent.push(data); }
      close() { this.readyState = 3; }
      constructor() { sockets.push(this); }
    }
    vi.stubGlobal("WebSocket", FakeWS);

    container = document.createElement("div");
    document.body.appendChild(container);
    const ref = createRef<SyncedWhiteboardHandle>();
    root = createRoot(container);
    act(() => {
      root!.render(
        <SyncedWhiteboard
          ref={ref}
          whiteboardId="wb_sync"
          whiteboardUrl="https://app.test"
          token={makeFakeJwt("alice", "Alice", true)}
        />,
      );
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // NO mount-time empty-queue write occurred while IDB is still loading!
    expect(fakeIdb.getWriteCount()).toBe(writesBeforeMount);
    expect(sockets).toHaveLength(1);

    // Server sends welcome (epoch=2, seq=1) AND a trailing remote op (seq=2) BEFORE IDB resolves!
    sockets[0].onopen?.();
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: "welcome",
        seq: 1,
        documentEpoch: 2,
        document: createEmptyBoardDocument("page_1"),
        committedClientOpIds: [],
        capabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
        roomState: { roomSizeBytes: 0, roomSizeLimitBytes: 20_000_000, roomSizeExceeded: false },
      }),
    });
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: "op",
        seq: 2,
        actorId: "carol",
        op: { op: "element.upsert", element: makeRect("page_1", "r_remote", 200) },
      }),
    });

    // While IDB hasn't resolved yet, store is still unhydrated (welcome was held cleanly)
    expect(ref.current!.controller.store.hydrated).toBe(false);

    // Release slow IDB read!
    await act(async () => {
      releaseIdbRead();
      await new Promise((r) => setTimeout(r, 20));
    });

    const doc = ref.current!.getDocument();
    // Alice's epoch=2 op was restored, stale epoch=1 op discarded, Bob's op ignored, and trailing seq=2 remote op applied in order!
    expect(doc.elements.r_saved).toBeDefined();
    expect(doc.elements.r_stale).toBeUndefined();
    expect(doc.elements.r_bob).toBeUndefined();
    expect(doc.elements.r_remote).toBeDefined();
    expect(ref.current!.controller.store.seq).toBe(2);

    // Stale epoch key was cleaned up from IDB, while Bob's key remains untouched
    expect(fakeIdb.rows.has(seedAliceStale.ownKey)).toBe(false);
    expect(fakeIdb.rows.has(seedBob.ownKey)).toBe(true);

    // Remote ops MUST NOT trigger IDB persistence writes (queueRevision didn't change!)
    const writesAfterRecovery = fakeIdb.getWriteCount();
    await act(async () => {
      sockets[0].onmessage?.({
        data: JSON.stringify({
          type: "op",
          seq: 3,
          actorId: "carol",
          op: { op: "element.upsert", element: makeRect("page_1", "r_remote_2", 250) },
        }),
      });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(fakeIdb.getWriteCount()).toBe(writesAfterRecovery);

    // Now simulate IDB failure while offline -> offline pill honestly warns user!
    fakeIdb.setFailWrites(true);
    await act(async () => {
      sockets[0].readyState = 3;
      sockets[0].onclose?.({ code: 1006, reason: "" });
      ref.current!.controller.insertElements([makeRect("page_1", "r_offline_fail", 300)]);
      await new Promise((r) => setTimeout(r, 20));
    });

    const indicator = container.querySelector('[data-wb-sync-indicator="offline"]');
    expect(indicator?.textContent).toContain("local save unavailable; keep tab open");
  });

  it("retries rate_limited NACKs with exponential backoff in FIFO order and only calls onNack after exhausting retries", async () => {
    vi.useFakeTimers();
    const sockets: Array<{
      sent: string[];
      readyState: number;
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason: string }) => void;
      close: () => void;
      send: (data: string) => void;
    }> = [];
    class FakeWS {
      static readonly OPEN = 1;
      static readonly CONNECTING = 0;
      readyState = 1;
      bufferedAmount = 0;
      sent: string[] = [];
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason: string }) => void;
      send(data: string) { this.sent.push(data); }
      close() { this.readyState = 3; }
      constructor() { sockets.push(this); }
    }
    vi.stubGlobal("WebSocket", FakeWS);

    const store = new BoardStore({
      initialDocument: createEmptyBoardDocument("page_1"),
      actorProvider: () => ({ userId: "alice", userName: "Alice" }),
    });
    const nacks: Array<{ id: string; reason: string }> = [];
    const client = new WhiteboardSyncClient(
      async () => "wss://sync.test/api/whiteboard/connect#token=t",
      {
        onStatusChange: () => {},
        onWelcome: (w) => {
          if (w.document) store.hydrate(w.seq, w.document);
        },
        onOp: (seq, actorId, op, clientOpId) => {
          store.applyRemoteOp(seq, actorId, op, clientOpId);
        },
        onNack: (id, reason) => {
          nacks.push({ id, reason });
          store.handleNack(id);
        },
        onEphemeral: () => {},
        onPermissions: () => {},
        onRoomState: () => {},
        getLastSeq: () => store.seq,
        getPendingOps: () => store.getPendingOps(),
      },
    );
    store.setLocalOpSink((id, op, guard) => client.sendOp(id, op, guard));

    client.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].onopen?.();
    sockets[0].onmessage?.({
      data: JSON.stringify({
        type: "welcome",
        seq: 0,
        documentEpoch: 1,
        document: createEmptyBoardDocument("page_1"),
        capabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
        roomState: { roomSizeBytes: 0, roomSizeLimitBytes: 20_000_000, roomSizeExceeded: false },
      }),
    });

    // Dispatch two ops -> both sent
    store.dispatch({ op: "element.upsert", element: makeRect("page_1", "r1", 10) });
    store.dispatch({ op: "element.upsert", element: makeRect("page_1", "r2", 20) });
    const [op1, op2] = store.getPendingOps();
    expect(sockets[0].sent).toHaveLength(3); // hello + op1 + op2

    // Server rate-limits BOTH ops in the burst
    sockets[0].onmessage?.({
      data: JSON.stringify({ type: "nack", clientOpId: op1.clientOpId, reason: "rate_limited", message: "Too many edits per second" }),
    });
    sockets[0].onmessage?.({
      data: JSON.stringify({ type: "nack", clientOpId: op2.clientOpId, reason: "rate_limited", message: "Too many edits per second" }),
    });

    // Neither op is dropped from store and onNack is NOT called!
    expect(nacks).toHaveLength(0);
    expect(store.pendingCount).toBe(2);

    // While paused in backoff, dispatching op3 holds it in store without jumping ahead of op1/op2
    store.dispatch({ op: "element.upsert", element: makeRect("page_1", "r3", 30) });
    const op3 = store.getPendingOps()[2];
    expect(sockets[0].sent).toHaveLength(3);

    // Advance past first backoff window (~500ms * [0.75..1.25] <= 625ms)
    await vi.advanceTimersByTimeAsync(700);
    const resent = sockets[0].sent.slice(3).map((raw) => JSON.parse(raw) as { clientOpId: string });
    expect(resent.map((m) => m.clientOpId)).toEqual([op1.clientOpId, op2.clientOpId, op3.clientOpId]);

    // Server acks op1 -> retry counter resets
    sockets[0].onmessage?.({
      data: JSON.stringify({ type: "op", seq: 1, actorId: "alice", clientOpId: op1.clientOpId, op: op1.op }),
    });
    expect(store.pendingCount).toBe(2);

    // Now simulate persistent rate limiting across 4 retries + final exhaustion on the 5th NACK
    for (const waitMs of [700, 1400, 2700, 5200]) {
      sockets[0].onmessage?.({
        data: JSON.stringify({ type: "nack", clientOpId: op2.clientOpId, reason: "rate_limited", message: "Too many edits per second" }),
      });
      expect(nacks).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(waitMs);
    }
    sockets[0].onmessage?.({
      data: JSON.stringify({ type: "nack", clientOpId: op2.clientOpId, reason: "rate_limited", message: "Too many edits per second" }),
    });
    expect(nacks).toEqual([{ id: op2.clientOpId, reason: "rate_limited" }]);

    client.dispose();
  });

  it("suppresses the online Syncing pill during normal fast edits, shows it on a 2s stall, and shows it immediately when draining an offline backlog", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const fakeIdb = createFakeIndexedDB();
    vi.stubGlobal("indexedDB", fakeIdb.factory);
    vi.stubGlobal("IDBKeyRange", { only: (v: unknown) => ({ lower: v }) });

    const sockets: Array<{
      sent: string[];
      readyState: number;
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason: string }) => void;
      close: () => void;
      send: (data: string) => void;
    }> = [];
    class FakeWS {
      static readonly OPEN = 1;
      static readonly CONNECTING = 0;
      readyState = 1;
      bufferedAmount = 0;
      sent: string[] = [];
      onopen?: () => void;
      onmessage?: (ev: { data: string }) => void;
      onclose?: (ev: { code: number; reason: string }) => void;
      send(data: string) { this.sent.push(data); }
      close() { this.readyState = 3; }
      constructor() { sockets.push(this); }
    }
    vi.stubGlobal("WebSocket", FakeWS);

    container = document.createElement("div");
    document.body.appendChild(container);
    const ref = createRef<SyncedWhiteboardHandle>();
    root = createRoot(container);
    act(() => {
      root!.render(
        <SyncedWhiteboard
          ref={ref}
          whiteboardId="wb_sync_pill"
          whiteboardUrl="https://app.test"
          token={makeFakeJwt("alice", "Alice", true)}
        />,
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(sockets).toHaveLength(1);

    await act(async () => {
      sockets[0].onopen?.();
      sockets[0].onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          seq: 0,
          documentEpoch: 1,
          document: createEmptyBoardDocument("page_1"),
          committedClientOpIds: [],
          capabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
          roomState: { roomSizeBytes: 0, roomSizeLimitBytes: 20_000_000, roomSizeExceeded: false },
        }),
      });
      await vi.advanceTimersByTimeAsync(10);
    });

    // 1. Normal online edit: Syncing pill MUST NOT flash immediately.
    await act(async () => {
      ref.current!.controller.insertElements([makeRect("page_1", "r_fast", 10)]);
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(container.querySelector('[data-wb-sync-indicator="syncing"]')).toBeNull();

    // Server ACKs within 500ms -> pill never appeared.
    const fastPending = ref.current!.controller.store.getPendingOps()[0];
    await act(async () => {
      sockets[0].onmessage?.({
        data: JSON.stringify({
          type: "op",
          seq: 1,
          actorId: "alice",
          clientOpId: fastPending.clientOpId,
          op: fastPending.op,
        }),
      });
    });
    expect(container.querySelector('[data-wb-sync-indicator="syncing"]')).toBeNull();

    // 1b. Sustained rapid writing (> 2.5s total with overlapping pending ops that keep ACKing):
    // headPendingOpId advances on every ACK, so the 2s stall timer resets and pill stays quiet.
    let nextSeq = 2;
    await act(async () => {
      ref.current!.controller.insertElements([makeRect("page_1", "r_burst_0", 12)]);
    });
    for (let i = 1; i <= 6; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(450);
        ref.current!.controller.insertElements([makeRect("page_1", `r_burst_${i}`, 12 + i * 4)]);
        const head = ref.current!.controller.store.getPendingOps()[0];
        sockets[0].onmessage?.({
          data: JSON.stringify({
            type: "op",
            seq: nextSeq++,
            actorId: "alice",
            clientOpId: head.clientOpId,
            op: head.op,
          }),
        });
      });
      expect(container.querySelector('[data-wb-sync-indicator="syncing"]')).toBeNull();
    }
    const lastBurst = ref.current!.controller.store.getPendingOps()[0];
    await act(async () => {
      sockets[0].onmessage?.({
        data: JSON.stringify({
          type: "op",
          seq: nextSeq++,
          actorId: "alice",
          clientOpId: lastBurst.clientOpId,
          op: lastBurst.op,
        }),
      });
    });

    // 2. Stalled online edit (> 2000ms without ACK): Syncing pill appears, then clears on ACK.
    await act(async () => {
      ref.current!.controller.insertElements([makeRect("page_1", "r_slow", 40)]);
      await vi.advanceTimersByTimeAsync(2_100);
    });
    const stalledIndicator = container.querySelector('[data-wb-sync-indicator="syncing"]');
    expect(stalledIndicator?.textContent).toContain("Syncing 1 change");

    const slowPending = ref.current!.controller.store.getPendingOps()[0];
    await act(async () => {
      sockets[0].onmessage?.({
        data: JSON.stringify({
          type: "op",
          seq: nextSeq++,
          actorId: "alice",
          clientOpId: slowPending.clientOpId,
          op: slowPending.op,
        }),
      });
    });
    expect(container.querySelector('[data-wb-sync-indicator="syncing"]')).toBeNull();

    // 3. Offline edit -> reconnect: Syncing pill appears immediately while draining backlog.
    await act(async () => {
      sockets[0].readyState = 3;
      sockets[0].onclose?.({ code: 1006, reason: "" });
      ref.current!.controller.insertElements([makeRect("page_1", "r_offline", 80)]);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(container.querySelector('[data-wb-sync-indicator="offline"]')).not.toBeNull();

    // Trigger reconnect and welcome while r_offline is still unacknowledged
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    const reconnectedSocket = sockets[sockets.length - 1];
    const confirmedDoc = createEmptyBoardDocument("page_1");
    confirmedDoc.elements.r_fast = makeRect("page_1", "r_fast", 10);
    confirmedDoc.elements.r_slow = makeRect("page_1", "r_slow", 40);
    await act(async () => {
      reconnectedSocket.onopen?.();
      reconnectedSocket.onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          seq: nextSeq - 1,
          documentEpoch: 1,
          document: confirmedDoc,
          committedClientOpIds: [],
          capabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
          roomState: { roomSizeBytes: 0, roomSizeLimitBytes: 20_000_000, roomSizeExceeded: false },
        }),
      });
    });
    expect(container.querySelector('[data-wb-sync-indicator="syncing"]')?.textContent).toContain("Syncing 1 change");

    const offlinePending = ref.current!.controller.store.getPendingOps()[0];
    await act(async () => {
      reconnectedSocket.onmessage?.({
        data: JSON.stringify({
          type: "op",
          seq: nextSeq++,
          actorId: "alice",
          clientOpId: offlinePending.clientOpId,
          op: offlinePending.op,
        }),
      });
    });
    expect(container.querySelector('[data-wb-sync-indicator="syncing"]')).toBeNull();
  });
});

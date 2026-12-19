import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { createEmptyBoardDocument, type BoardDocument } from "@orbmeet/whiteboard-core/document";
import { generateKeyBetween } from "@orbmeet/whiteboard-core/fractional-index";
import {
  whiteboardRoomCheckpointKey,
  whiteboardRoomCopiesPrefix,
  whiteboardRoomOpSegmentKey,
} from "@orbmeet/whiteboard-core/document-keys";
import { toWhiteboardRoomId, type WhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import type { WhiteboardJWTClaims } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import type { ServerWireMessage } from "@orbmeet/whiteboard-core/wire";
import * as authorityServer from "./authority.server";
import {
  WHITEBOARD_AUTHORITY_INTERVAL_MS,
  WhiteboardRoomHost,
  type WhiteboardRoomRuntime,
} from "./room.server";
import {
  MAX_STATE_CHUNK_CHARS,
  purgeLegacyRoomFromR2,
  type WhiteboardSqlStorage,
} from "./room-store.server";

const CF_DO_SQLITE_MAX_VALUE_BYTES = 2 * 1024 * 1024;
const UTF8_ENCODER = new TextEncoder();

/** In-memory SQLite adapter matching Cloudflare DO `ctx.storage.sql` semantics (including 2 MiB value cap). */
function createInMemorySqlStorage(): {
  sql: WhiteboardSqlStorage;
  reset: () => void;
} {
  let db = new DatabaseSync(":memory:");
  const sql: WhiteboardSqlStorage = {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
      for (const value of bindings) {
        if (typeof value === "string" && UTF8_ENCODER.encode(value).byteLength > CF_DO_SQLITE_MAX_VALUE_BYTES) {
          throw new Error("SQLITE_TOOBIG: string exceeds 2 MiB Cloudflare DO SQLite limit");
        }
      }
      const trimmed = query.trim();
      if (bindings.length === 0 && (trimmed.includes(";") || /^(CREATE|DROP|DELETE|PRAGMA)/i.test(trimmed))) {
        db.exec(query);
        const empty: T[] = [];
        return {
          [Symbol.iterator]: () => empty[Symbol.iterator](),
          toArray: () => empty,
        };
      }
      const stmt = db.prepare(query);
      const isRead = /^\s*(SELECT|PRAGMA|WITH)/i.test(trimmed);
      const rows = (isRead ? stmt.all(...(bindings as never[])) : (stmt.run(...(bindings as never[])), [])) as T[];
      return {
        [Symbol.iterator]: () => rows[Symbol.iterator](),
        toArray: () => rows,
      };
    },
    transactionSync<T>(closure: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = closure();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return {
    sql,
    reset: () => {
      db.close();
      db = new DatabaseSync(":memory:");
    },
  };
}

class FakeServerSocket {
  readyState = 1;
  readonly sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  private attachment: unknown = null;

  accept(): void {}
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closed = { code, reason };
  }
  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment(): unknown {
    return this.attachment ? structuredClone(this.attachment) : null;
  }
  messages(): ServerWireMessage[] {
    return this.sent.map((raw) => JSON.parse(raw) as ServerWireMessage);
  }
}

function createFakeR2Bucket(initial: Record<string, Uint8Array | string> = {}) {
  const objects = new Map<string, { bytes: Uint8Array; customMetadata?: Record<string, string> }>();
  const deleteBatchSizes: number[] = [];
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  for (const [key, value] of Object.entries(initial)) {
    objects.set(key, { bytes: typeof value === "string" ? enc.encode(value) : value });
  }
  const bucket = {
    async get(key: string) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        customMetadata: entry.customMetadata,
        arrayBuffer: async () => entry.bytes.slice().buffer,
        text: async () => dec.decode(entry.bytes),
      };
    },
    async put(key: string, value: Uint8Array | ArrayBuffer | string, options?: R2PutOptions) {
      const bytes = typeof value === "string"
        ? enc.encode(value)
        : value instanceof Uint8Array
          ? value.slice()
          : new Uint8Array(value.slice(0));
      objects.set(key, { bytes, customMetadata: options?.customMetadata });
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      if (list.length > 1_000) {
        throw new Error(`R2 delete accepts at most 1,000 keys per call (got ${list.length})`);
      }
      deleteBatchSizes.push(list.length);
      for (const key of list) objects.delete(key);
    },
    async list(options?: R2ListOptions) {
      const prefix = options?.prefix ?? "";
      const matched = [...objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((key) => ({ key }));
      return { objects: matched, truncated: false };
    },
  } as unknown as R2Bucket;
  return { objects, deleteBatchSizes, bucket };
}

function createHarness(options: {
  initialR2?: Record<string, Uint8Array | string>;
  otherRooms?: Map<WhiteboardRoomId, BoardDocument>;
} = {}) {
  const { sql, reset } = createInMemorySqlStorage();
  const r2 = createFakeR2Bucket(options.initialR2);
  let storedRoomId: WhiteboardRoomId | null = null;
  let alarmAt: number | null = null;
  let setAlarmCalls = 0;
  const sockets: FakeServerSocket[] = [];

  const runtime: WhiteboardRoomRuntime = {
    sql,
    acceptWebSocket(ws) {
      sockets.push(ws as unknown as FakeServerSocket);
    },
    getWebSockets() {
      return sockets.filter((s) => s.readyState === 1) as unknown as WebSocket[];
    },
    async getAlarm() {
      return alarmAt;
    },
    async setAlarm(at) {
      alarmAt = at;
      setAlarmCalls += 1;
    },
    async deleteAlarm() {
      alarmAt = null;
    },
    async deleteAll() {
      storedRoomId = null;
      reset();
    },
    async getRoomId() {
      return storedRoomId;
    },
    async setRoomId(roomId) {
      storedRoomId = roomId;
    },
    async fetchRoomDocument(roomId) {
      return options.otherRooms?.get(roomId) ?? createEmptyBoardDocument();
    },
  };

  const makeHost = () => new WhiteboardRoomHost({ DB: {} as D1Database, R2_BUCKET: r2.bucket }, runtime);
  return {
    makeHost,
    sql,
    r2,
    sockets,
    getAlarm: () => alarmAt,
    getSetAlarmCalls: () => setAlarmCalls,
    async attachFakeClient(host: WhiteboardRoomHost, claims: WhiteboardJWTClaims): Promise<FakeServerSocket> {
      const server = new FakeServerSocket();
      const prevPair = (globalThis as Record<string, unknown>).WebSocketPair;
      const prevResponse = globalThis.Response;
      class FakeResponse {
        status: number;
        webSocket: unknown;
        constructor(_body: unknown, init?: { status?: number; webSocket?: unknown }) {
          this.status = init?.status ?? 200;
          this.webSocket = init?.webSocket;
        }
      }
      (globalThis as Record<string, unknown>).WebSocketPair = function () {
        return { 0: new FakeServerSocket(), 1: server };
      };
      (globalThis as Record<string, unknown>).Response = FakeResponse;
      try {
        await host.handleWebSocketUpgrade(claims, true);
      } finally {
        (globalThis as Record<string, unknown>).WebSocketPair = prevPair;
        (globalThis as Record<string, unknown>).Response = prevResponse;
      }
      return server;
    },
  };
}

function makeClaims(
  overrides: Partial<Extract<WhiteboardJWTClaims, { service: "meeting" }>> = {},
): WhiteboardJWTClaims {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: "user_1",
    name: "Alice",
    role: "participant",
    capabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    sid: toWhiteboardRoomId("wb_1"),
    connectionId: "conn_1",
    grantPrincipal: { type: "user", id: "user_1" },
    service: "meeting",
    meetingId: "mtg_1",
    documentId: "wb_1",
    iss: "orbmeet",
    aud: "whiteboard",
    iat: now,
    exp: now + 3600,
    ...overrides,
  };
}

describe("WhiteboardRoomHost (SQLite DO)", () => {
  it("hydrates legacy pre-DO beta boards once from R2 checkpoint + op segments", async () => {
    const roomId = toWhiteboardRoomId("wb_legacy");
    const doc = createEmptyBoardDocument();
    doc.pages[0].name = "Beta Page 1";
    const checkpointKey = whiteboardRoomCheckpointKey(roomId, 2);
    const segKey = whiteboardRoomOpSegmentKey(roomId, 2, 2, 2);
    const checkpointGz = new Uint8Array(
      gzipSync(JSON.stringify({ seq: 1, whiteboardId: "wb_legacy", navControllerUserId: null, document: doc })),
    );
    const segGz = new Uint8Array(
      gzipSync(
        JSON.stringify({
          seq: 2,
          actorId: "user_1",
          op: { op: "page.update", pageId: doc.pages[0].id, patch: { name: "Replayed Page 1" } },
        }),
      ),
    );

    const harness = createHarness({ initialR2: { [checkpointKey]: checkpointGz, [segKey]: segGz } });
    const host = harness.makeHost();
    const loaded = await host.getDocument(roomId);
    expect(loaded.pages[0].name).toBe("Replayed Page 1");

    // Survives hibernation: a brand-new host over the same SQLite reads directly without R2
    await harness.r2.bucket.delete([checkpointKey, segKey]);
    const woke = harness.makeHost();
    expect((await woke.getDocument(roomId)).pages[0].name).toBe("Replayed Page 1");
  });

  it("persists ops across hibernation, captures to R2, restores, seeds, and purges cleanly", async () => {
    const roomId = toWhiteboardRoomId("wb_1");
    const harness = createHarness();
    const host = harness.makeHost();

    const opened = await host.executeCommand("open", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_1",
      commandId: "cmd_open_1234",
    });
    expect(opened).toEqual({ ok: true, status: "initialized" });

    // Add a page via RPC
    const added = await host.executeCommand("pageAdd", {
      whiteboardRoomId: roomId,
      commandId: "cmd_page_add_1",
      userId: "user_1",
    });
    expect(added.ok).toBe(true);
    expect((await host.getDocument(roomId)).pages).toHaveLength(2);

    // Capture snapshot directly to R2
    const captureKey = "whiteboards/wb_1/revisions/rev_1.json";
    const captured = await host.executeCommand("capture", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_1",
      commandId: "cmd_cap_1234",
      toKey: captureKey,
    });
    expect(captured.ok).toBe(true);
    expect(harness.r2.objects.has(captureKey)).toBe(true);

    // Add another page, then restore rev_1
    await host.executeCommand("pageAdd", { whiteboardRoomId: roomId, commandId: "cmd_page_add_2", userId: "user_1" });
    expect((await host.getDocument(roomId)).pages).toHaveLength(3);

    const restored = await host.executeCommand("restore", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_1",
      commandId: "cmd_res_1234",
      sourceKey: captureKey,
      restorePointKey: "whiteboards/wb_1/revisions/undo_1.json",
    });
    expect(restored.ok && restored.restorePoint !== null).toBe(true);
    expect((await host.getDocument(roomId)).pages).toHaveLength(2);

    // Seed a copy DO directly from this room via DO-to-DO document fetch
    const copyRoomId = toWhiteboardRoomId("wb_copy");
    const copyHarness = createHarness({
      otherRooms: new Map([[roomId, await host.getDocument(roomId)]]),
    });
    const copyHost = copyHarness.makeHost();
    const seeded = await copyHost.executeCommand("seed", {
      whiteboardRoomId: copyRoomId,
      whiteboardId: "wb_copy",
      commandId: "cmd_seed_1234",
      source: { whiteboardRoomId: roomId, whiteboardId: "wb_1" },
    });
    expect(seeded.ok).toBe(true);
    expect((await copyHost.getDocument(copyRoomId)).pages).toHaveLength(2);

    // Purge wipes SQLite state and legacy R2 copies
    const purged = await host.executeCommand("purge", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_1",
    });
    expect(purged).toEqual({ ok: true, status: "purged" });
    expect((await host.getDocument(roomId)).pages).toHaveLength(1);
  });

  it("handles WebSocket hibernation rehydration, delta catch-up, and in-place permission updates", async () => {
    const roomId = toWhiteboardRoomId("wb_ws");
    const harness = createHarness();
    const host = harness.makeHost();

    const editorWs = await harness.attachFakeClient(host, makeClaims({ sid: roomId, documentId: "wb_ws" }));
    const viewerWs = await harness.attachFakeClient(
      host,
      makeClaims({
        sub: "user_2",
        name: "Bob",
        sid: roomId,
        documentId: "wb_ws",
        connectionId: "conn_2",
        grantPrincipal: { type: "user", id: "user_2" },
        capabilities: { canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false },
      }),
    );
    expect(harness.getAlarm()).not.toBeNull();

    await host.webSocketMessage(editorWs as unknown as WebSocket, JSON.stringify({ type: "hello" }));
    await host.webSocketMessage(viewerWs as unknown as WebSocket, JSON.stringify({ type: "hello" }));
    expect(editorWs.messages().some((m) => m.type === "welcome")).toBe(true);

    // Simulate hibernation: construct a fresh host over the same SQLite + WebSockets
    const wokenHost = harness.makeHost();

    // Viewer cannot edit until granted
    await wokenHost.webSocketMessage(
      viewerWs as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "op_denied",
        op: { op: "page.update", pageId: "page_1", patch: { name: "Blocked" } },
      }),
    );
    expect(viewerWs.messages().some((m) => m.type === "nack" && m.clientOpId === "op_denied")).toBe(true);

    // Grant edit in-place via unified refreshAuthority (no updatePermissions, zero reconnect)
    const authoritySpy = vi.spyOn(authorityServer, "validateRoomAuthorityClaims").mockImplementationOnce(
      async (_db, _syncRoomId, claims) =>
        claims.map((claim) =>
          claim.grantPrincipalKey === "user:user_2"
            ? {
                verdict: "update_capabilities" as const,
                capabilities: { canEditWhiteboard: true, canControlSurface: false, canManageWhiteboard: false },
              }
            : { verdict: "active" as const },
        ),
    );
    const updated = await wokenHost.executeCommand("refreshAuthority", {
      whiteboardRoomId: roomId,
      meetingId: "mtg_1",
      suspendWrites: false,
    });
    authoritySpy.mockRestore();
    expect(updated).toEqual({ ok: true, status: "scheduled" });
    expect(viewerWs.closed).toBeNull();
    expect(viewerWs.messages().some((m) => m.type === "permissions" && m.capabilities.canEditWhiteboard)).toBe(true);

    // Disconnect both sockets clears the periodic authority alarm
    await wokenHost.webSocketClose(editorWs as unknown as WebSocket);
    await wokenHost.webSocketClose(viewerWs as unknown as WebSocket);
    expect(harness.getAlarm()).toBeNull();
  });

  it("stores >9 MiB whiteboards across chunked SQLite rows and preserves surrogate pairs on boundaries", async () => {
    const roomId = toWhiteboardRoomId("wb_large");
    const doc = createEmptyBoardDocument();
    const pageId = doc.pages[0].id;
    // Build a valid ~9.5 MiB board (above Cloudflare's 2 MiB / 8 MiB single-row limits)
    // with surrogate-pair emoji embedded throughout so chunk boundaries are exercised.
    const payload = `${"a".repeat(9_950)}🚀🎨🧪${"b".repeat(40)}`;
    let prevZ: string | null = null;
    for (let i = 0; i < 950; i += 1) {
      const id = `txt_${i}`;
      prevZ = generateKeyBetween(prevZ, null);
      doc.elements[id] = {
        id,
        type: "text",
        pageId,
        zIndex: prevZ,
        x: i,
        y: 0,
        w: 200,
        h: 40,
        rotation: 0,
        locked: false,
        content: {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: payload }] }],
        },
        fontSize: 16,
        color: "#000000",
        align: "left",
        autoHeight: true,
      };
    }
    const serializedBytes = UTF8_ENCODER.encode(JSON.stringify(doc)).byteLength;
    expect(serializedBytes).toBeGreaterThan(9 * 1024 * 1024);

    const checkpointKey = whiteboardRoomCheckpointKey(roomId, 1);
    const checkpointGz = new Uint8Array(
      gzipSync(JSON.stringify({ seq: 5, whiteboardId: "wb_large", navControllerUserId: null, document: doc })),
    );
    const harness = createHarness({ initialR2: { [checkpointKey]: checkpointGz } });

    const host = harness.makeHost();
    const hydrated = await host.getDocument(roomId);
    expect(Object.keys(hydrated.elements)).toHaveLength(950);
    expect((hydrated.elements.txt_0 as { content: { content: Array<{ content: Array<{ text: string }> }> } }).content.content[0].content[0].text).toBe(payload);

    // Every stored chunk must stay within the chunk ceiling and inline column must stay empty.
    const chunks = harness.sql.exec<{ chunk_index: number; chunk: string }>(
      "SELECT chunk_index, chunk FROM room_state_chunks ORDER BY chunk_index ASC",
    ).toArray();
    expect(chunks.length).toBeGreaterThan(30);
    for (const row of chunks) {
      expect(row.chunk.length).toBeLessThanOrEqual(MAX_STATE_CHUNK_CHARS);
    }

    // Reopen from cold hibernation without R2 and verify exact fidelity.
    await harness.r2.bucket.delete(checkpointKey);
    const woken = harness.makeHost();
    const reopened = await woken.getDocument(roomId);
    expect(Object.keys(reopened.elements)).toHaveLength(950);
    expect((reopened.elements.txt_949 as { content: { content: Array<{ content: Array<{ text: string }> }> } }).content.content[0].content[0].text).toBe(payload);
  });

  it("preserves the earliest authority alarm deadline under connect/disconnect churn", async () => {
    const roomId = toWhiteboardRoomId("wb_churn");
    const harness = createHarness();
    const host = harness.makeHost();
    const nowSpy = vi.spyOn(Date, "now");
    try {
      nowSpy.mockReturnValue(1_000_000);
      const expectedAlarm = 1_000_000 + WHITEBOARD_AUTHORITY_INTERVAL_MS;
      const firstWs = await harness.attachFakeClient(host, makeClaims({ sid: roomId, documentId: "wb_churn" }));
      expect(harness.getAlarm()).toBe(expectedAlarm);
      expect(harness.getSetAlarmCalls()).toBe(1);

      // Another participant joins 10s later: must NOT postpone the earliest deadline.
      nowSpy.mockReturnValue(1_010_000);
      const secondWs = await harness.attachFakeClient(
        host,
        makeClaims({
          sub: "user_2",
          name: "Bob",
          sid: roomId,
          documentId: "wb_churn",
          connectionId: "conn_2",
          grantPrincipal: { type: "user", id: "user_2" },
        }),
      );
      expect(harness.getAlarm()).toBe(expectedAlarm);
      expect(harness.getSetAlarmCalls()).toBe(1);

      // Participant leaves 14s in while room stays non-empty: must STILL keep earliest deadline.
      nowSpy.mockReturnValue(1_014_000);
      await host.webSocketClose(secondWs as unknown as WebSocket);
      expect(harness.getAlarm()).toBe(expectedAlarm);
      expect(harness.getSetAlarmCalls()).toBe(1);

      // Last participant leaves: alarm is cleared.
      await host.webSocketClose(firstWs as unknown as WebSocket);
      expect(harness.getAlarm()).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("batches legacy R2 cleanup in chunks of at most 1,000 keys", async () => {
    const roomId = toWhiteboardRoomId("wb_many_r2");
    const prefix = whiteboardRoomCopiesPrefix(roomId);
    const initialR2: Record<string, string> = {};
    for (let i = 0; i < 1_250; i += 1) {
      initialR2[`${prefix}g000001/ops_${String(i).padStart(6, "0")}.jsonl.gz`] = "x";
    }
    const r2 = createFakeR2Bucket(initialR2);

    await purgeLegacyRoomFromR2(r2.bucket, roomId);
    expect(r2.objects.size).toBe(0);
    expect(r2.deleteBatchSizes).toEqual([1_000, 250]);
  });

  it("nacks oversized op frames without disconnecting and closes oversized non-op frames with MESSAGE_TOO_LARGE", async () => {
    const roomId = toWhiteboardRoomId("wb_oversized");
    const harness = createHarness();
    const host = harness.makeHost();
    const ws = await harness.attachFakeClient(host, makeClaims({ sid: roomId, documentId: "wb_oversized" }));
    await host.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "hello" }));

    // Oversized "op" frame (> 1 MiB) gets a nack so the client drops it from pending instead of looping
    const bigOpPayload = JSON.stringify({
      type: "op",
      clientOpId: "op_too_big_1",
      op: { op: "page.update", pageId: "page_1", patch: { name: "x".repeat(1_100_000) } },
    });
    await host.webSocketMessage(ws as unknown as WebSocket, bigOpPayload);
    expect(ws.closed).toBeNull();
    expect(ws.messages()).toContainEqual(
      expect.objectContaining({
        type: "nack",
        clientOpId: "op_too_big_1",
        reason: "limit_exceeded",
      }),
    );

    // Oversized non-op frame closes with terminal MESSAGE_TOO_LARGE, not UNKNOWN_ERROR
    const bigNonOp = JSON.stringify({ type: "ping", pad: "y".repeat(1_100_000) });
    await host.webSocketMessage(ws as unknown as WebSocket, bigNonOp);
    expect(ws.closed).toEqual({ code: 4099, reason: "MESSAGE_TOO_LARGE" });
  });

  it("bumps documentEpoch with reset:true on restore and preserves original createdBy on delete-undo", async () => {
    const roomId = toWhiteboardRoomId("wb_epoch_author");
    const harness = createHarness();
    const host = harness.makeHost();

    const aliceWs = await harness.attachFakeClient(
      host,
      makeClaims({ sid: roomId, documentId: "wb_epoch_author", sub: "u_alice", name: "Alice", connectionId: "c_a" }),
    );
    const bobWs = await harness.attachFakeClient(
      host,
      makeClaims({
        sid: roomId,
        documentId: "wb_epoch_author",
        sub: "u_bob",
        name: "Bob",
        connectionId: "c_b",
        grantPrincipal: { type: "user", id: "u_bob" },
      }),
    );

    await host.webSocketMessage(aliceWs as unknown as WebSocket, JSON.stringify({ type: "hello" }));
    await host.webSocketMessage(bobWs as unknown as WebSocket, JSON.stringify({ type: "hello" }));
    const initialWelcome = aliceWs.messages().find((m) => m.type === "welcome");
    expect(initialWelcome?.type === "welcome" && initialWelcome.documentEpoch).toBe(0);

    // Alice creates an element
    const shapeEl = {
      id: "shp_authored",
      type: "shape",
      kind: "rect",
      pageId: "page_1",
      zIndex: "a0",
      x: 10,
      y: 10,
      w: 80,
      h: 50,
      rotation: 0,
      locked: false,
      strokeColor: "#000000",
      fillColor: "",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
    };
    await host.webSocketMessage(
      aliceWs as unknown as WebSocket,
      JSON.stringify({ type: "op", clientOpId: "c_create", op: { op: "element.upsert", element: shapeEl } }),
    );
    expect((await host.getDocument(roomId)).elements.shp_authored?.createdBy).toEqual({ id: "u_alice", name: "Alice" });

    // Capture a snapshot before Bob deletes + undoes
    const snapKey = "whiteboards/wb_epoch_author/revisions/rev_1.json";
    await host.executeCommand("capture", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_epoch_author",
      commandId: "cmd_cap_epoch",
      toKey: snapKey,
    });

    // Bob deletes Alice's shape, then Bob undoes (upserting with Alice's createdBy)
    await host.webSocketMessage(
      bobWs as unknown as WebSocket,
      JSON.stringify({ type: "op", clientOpId: "c_del", op: { op: "element.delete", elementIds: ["shp_authored"] } }),
    );
    await host.webSocketMessage(
      bobWs as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "c_undo",
        op: { op: "element.upsert", element: { ...shapeEl, createdBy: { id: "u_alice", name: "Alice" } } },
      }),
    );
    expect((await host.getDocument(roomId)).elements.shp_authored?.createdBy).toEqual({ id: "u_alice", name: "Alice" });

    // Diverge from snapKey so restore performs a real document replacement
    await host.webSocketMessage(
      aliceWs as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "c_move",
        op: { op: "element.patch", elementId: "shp_authored", patch: { x: 250 } },
      }),
    );

    // Restore bumps documentEpoch and sends welcome with reset:true to connected clients
    const prevWelcomeCount = aliceWs.messages().filter((m) => m.type === "welcome").length;
    await host.executeCommand("restore", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_epoch_author",
      commandId: "cmd_res_epoch",
      sourceKey: snapKey,
      restorePointKey: "whiteboards/wb_epoch_author/revisions/undo_epoch.json",
    });
    const welcomesAfter = aliceWs.messages().filter((m) => m.type === "welcome");
    expect(welcomesAfter.length).toBe(prevWelcomeCount + 1);
    const restoreWelcome = welcomesAfter[welcomesAfter.length - 1];
    expect(restoreWelcome).toMatchObject({ type: "welcome", reset: true, documentEpoch: 1 });

    // Reconnecting with stale documentEpoch=0 receives full hydration with reset:true
    const staleWs = await harness.attachFakeClient(
      host,
      makeClaims({ sid: roomId, documentId: "wb_epoch_author", sub: "u_carol", name: "Carol", connectionId: "c_c", grantPrincipal: { type: "user", id: "u_carol" } }),
    );
    await host.webSocketMessage(
      staleWs as unknown as WebSocket,
      JSON.stringify({ type: "hello", lastSeq: 1, documentEpoch: 0 }),
    );
    const staleWelcome = staleWs.messages().find((m) => m.type === "welcome");
    expect(staleWelcome).toMatchObject({ type: "welcome", reset: true, documentEpoch: 1 });
    expect(staleWelcome?.type === "welcome" && staleWelcome.document).toBeDefined();
  });

  it("deduplicates committed clientOpIds beyond 2,000 ops, rejects stale-epoch ops, preserves deleted authors across hibernation, and restores under live drawing", async () => {
    const roomId = toWhiteboardRoomId("wb_resilience");
    const harness = createHarness();
    const host = harness.makeHost();
    const aliceWs = await harness.attachFakeClient(
      host,
      makeClaims({ sid: roomId, documentId: "wb_resilience", sub: "u_alice", name: "Alice", connectionId: "c_a" }),
    );
    const bobWs = await harness.attachFakeClient(
      host,
      makeClaims({
        sid: roomId,
        documentId: "wb_resilience",
        sub: "u_bob",
        name: "Bob",
        connectionId: "c_b",
        grantPrincipal: { type: "user", id: "u_bob" },
      }),
    );
    await host.webSocketMessage(aliceWs as unknown as WebSocket, JSON.stringify({ type: "hello" }));
    await host.webSocketMessage(bobWs as unknown as WebSocket, JSON.stringify({ type: "hello" }));

    // 1. Alice commits op_original at seq 1, then >2,000 ops prune room_ops
    await host.webSocketMessage(
      aliceWs as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "op_original",
        documentEpoch: 0,
        op: { op: "page.update", pageId: "page_1", patch: { name: "Original" } },
      }),
    );
    for (let i = 0; i < 2_050; i += 1) {
      await host.executeCommand("applyOps", {
        whiteboardRoomId: roomId,
        whiteboardId: "wb_resilience",
        actorId: "u_bob",
        actorName: "Bob",
        ops: [{ op: "page.update", pageId: "page_1", patch: { name: `Newer ${i}` } }],
      });
    }
    expect((await host.getDocument(roomId)).pages[0].name).toBe("Newer 2049");

    // Wake fresh host after hibernation and resend Alice's old clientOpId -> MUST dedupe cleanly!
    const woken = harness.makeHost();
    await woken.webSocketMessage(
      aliceWs as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "op_original",
        documentEpoch: 0,
        op: { op: "page.update", pageId: "page_1", patch: { name: "Original" } },
      }),
    );
    expect((await woken.getDocument(roomId)).pages[0].name).toBe("Newer 2049");

    // 2. Deleted authorship survives DO hibernation/restart
    const shapeEl = {
      id: "shp_persist",
      type: "shape" as const,
      kind: "rect" as const,
      pageId: "page_1",
      zIndex: "a0",
      x: 10,
      y: 10,
      w: 80,
      h: 50,
      rotation: 0,
      locked: false,
      strokeColor: "#000000",
      fillColor: "",
      strokeWidth: 2,
      dash: "solid" as const,
      opacity: 1,
    };
    await woken.webSocketMessage(
      aliceWs as unknown as WebSocket,
      JSON.stringify({ type: "op", clientOpId: "c_create_p", documentEpoch: 0, op: { op: "element.upsert", element: shapeEl } }),
    );
    await woken.webSocketMessage(
      bobWs as unknown as WebSocket,
      JSON.stringify({ type: "op", clientOpId: "c_del_p", documentEpoch: 0, op: { op: "element.delete", elementIds: ["shp_persist"] } }),
    );
    const wokenAgain = harness.makeHost();
    await wokenAgain.webSocketMessage(
      bobWs as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "c_undo_p",
        documentEpoch: 0,
        op: { op: "element.upsert", element: { ...shapeEl, createdBy: { id: "u_alice", name: "Alice" } } },
      }),
    );
    expect((await wokenAgain.getDocument(roomId)).elements.shp_persist?.createdBy).toEqual({ id: "u_alice", name: "Alice" });

    // 3. Restore succeeds even while strokes commit during the R2 upload, and stale-epoch ops are rejected
    const snapKey = "whiteboards/wb_resilience/revisions/rev_base.json";
    await wokenAgain.executeCommand("capture", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_resilience",
      commandId: "cmd_cap_resil",
      toKey: snapKey,
    });
    await wokenAgain.webSocketMessage(
      aliceWs as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "c_before_restore",
        documentEpoch: 0,
        op: { op: "page.update", pageId: "page_1", patch: { name: "Diverged" } },
      }),
    );

    const origPut = harness.r2.bucket.put.bind(harness.r2.bucket);
    let injectedDuringUpload = false;
    harness.r2.bucket.put = (async (...args: Parameters<R2Bucket["put"]>) => {
      if (!injectedDuringUpload) {
        injectedDuringUpload = true;
        // Simulate a live stroke arriving concurrently during R2 upload
        await wokenAgain.webSocketMessage(
          bobWs as unknown as WebSocket,
          JSON.stringify({
            type: "op",
            clientOpId: "c_during_restore_upload",
            documentEpoch: 0,
            op: { op: "page.update", pageId: "page_1", patch: { name: "Stale During Upload" } },
          }),
        );
      }
      return origPut(...args);
    }) as R2Bucket["put"];

    const restored = await wokenAgain.executeCommand("restore", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_resilience",
      commandId: "cmd_res_resil",
      sourceKey: snapKey,
      restorePointKey: "whiteboards/wb_resilience/revisions/undo_resil.json",
    });
    expect(restored.ok).toBe(true);
    expect((await wokenAgain.getDocument(roomId)).pages[0].name).toBe("Newer 2049");

    // Delayed pre-restore op carrying documentEpoch: 0 MUST be rejected with conflict
    await wokenAgain.webSocketMessage(
      aliceWs as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "c_delayed_epoch0",
        documentEpoch: 0,
        op: { op: "page.update", pageId: "page_1", patch: { name: "Corrupted By Old Epoch" } },
      }),
    );
    expect(aliceWs.messages().some((m) => m.type === "nack" && m.clientOpId === "c_delayed_epoch0" && m.reason === "conflict")).toBe(true);
    expect((await wokenAgain.getDocument(roomId)).pages[0].name).toBe("Newer 2049");

    // 4. executeCommand validates payloads and rejects malformed elements
    const badCmd = await wokenAgain.executeCommand("applyOps", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_resilience",
      actorId: "u_alice",
      actorName: "Alice",
      ops: [{ op: "element.upsert", element: { id: "bad", type: "unknown_type" } as never }],
    });
    expect(badCmd.ok).toBe(false);
  });

  it("preserves the live document when R2 fails while saving the pre-restore backup", async () => {
    const roomId = toWhiteboardRoomId("wb_restore_safe");
    const harness = createHarness();
    const host = harness.makeHost();
    await host.executeCommand("open", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_restore_safe",
      commandId: "cmd_open_rs",
    });
    const snapKey = "whiteboards/wb_restore_safe/revisions/snap_1.json";
    await host.executeCommand("capture", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_restore_safe",
      commandId: "cmd_cap_rs",
      toKey: snapKey,
    });
    await host.executeCommand("pageAdd", { whiteboardRoomId: roomId, commandId: "cmd_page_add_rs", userId: "u_1" });
    expect((await host.getDocument(roomId)).pages).toHaveLength(2);

    // Simulate R2 outage during restorePoint write
    const origPut = harness.r2.bucket.put.bind(harness.r2.bucket);
    harness.r2.bucket.put = (async () => {
      throw new Error("R2 transient failure");
    }) as R2Bucket["put"];

    await expect(
      host.executeCommand("restore", {
        whiteboardRoomId: roomId,
        whiteboardId: "wb_restore_safe",
        commandId: "cmd_res_rs",
        sourceKey: snapKey,
        restorePointKey: "whiteboards/wb_restore_safe/revisions/undo_rs.json",
      }),
    ).rejects.toThrow("R2 transient failure");

    // Live SQLite state MUST remain intact (2 pages) so retry preserves the backup
    expect((await host.getDocument(roomId)).pages).toHaveLength(2);

    // Retry after R2 recovers succeeds and writes the backup cleanly
    harness.r2.bucket.put = origPut;
    const retry = await host.executeCommand("restore", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_restore_safe",
      commandId: "cmd_res_rs",
      sourceKey: snapKey,
      restorePointKey: "whiteboards/wb_restore_safe/revisions/undo_rs.json",
    });
    expect(retry.ok && retry.restorePoint !== null).toBe(true);
    expect((await host.getDocument(roomId)).pages).toHaveLength(1);
    expect(harness.r2.objects.has("whiteboards/wb_restore_safe/revisions/undo_rs.json")).toBe(true);
  });

  it("isolates cross-meeting permission updates/revocations, tracks touchedPages server-side, and enforces collaborativeGuard", async () => {
    const roomId = toWhiteboardRoomId("wb_shared_space");
    const harness = createHarness();
    const host = harness.makeHost();

    // Meeting A and Meeting B share the same Space board
    const wsA = await harness.attachFakeClient(
      host,
      makeClaims({
        sid: roomId,
        documentId: "wb_shared_space",
        meetingId: "mtg_A",
        sub: "u_alice",
        name: "Alice",
        connectionId: "conn_a",
        grantPrincipal: { type: "user", id: "u_alice" },
        capabilities: { canEditWhiteboard: true, canControlSurface: false, canManageWhiteboard: false },
      }),
    );
    const wsB = await harness.attachFakeClient(
      host,
      makeClaims({
        sid: roomId,
        documentId: "wb_shared_space",
        meetingId: "mtg_B",
        sub: "u_alice",
        name: "Alice",
        connectionId: "conn_b",
        grantPrincipal: { type: "user", id: "u_alice" },
        capabilities: { canEditWhiteboard: true, canControlSurface: false, canManageWhiteboard: false },
      }),
    );
    await host.webSocketMessage(wsA as unknown as WebSocket, JSON.stringify({ type: "hello" }));
    await host.webSocketMessage(wsB as unknown as WebSocket, JSON.stringify({ type: "hello" }));

    // Meeting B revoking Alice's edit permission via refreshAuthority must downgrade Meeting B in-place
    // and NOT downgrade Meeting A's session
    const authoritySpy = vi.spyOn(authorityServer, "validateRoomAuthorityClaims").mockImplementationOnce(
      async (_db, _syncRoomId, claims) =>
        claims.map((claim) =>
          claim.meetingId === "mtg_B" && claim.grantPrincipalKey === "user:u_alice"
            ? {
                verdict: "update_capabilities" as const,
                capabilities: { canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false },
              }
            : { verdict: "active" as const },
        ),
    );
    const permRes = await host.executeCommand("refreshAuthority", {
      whiteboardRoomId: roomId,
      meetingId: "mtg_B",
      principalKey: "user:u_alice",
      suspendWrites: true,
    });
    authoritySpy.mockRestore();
    expect(permRes).toEqual({ ok: true, status: "scheduled" });
    expect(wsB.closed).toBeNull();
    expect(wsB.messages().some((m) => m.type === "permissions" && !m.capabilities.canEditWhiteboard)).toBe(true);
    expect(wsA.messages().some((m) => m.type === "permissions")).toBe(false);

    // Meeting A edits page_1; capture returns touchedPages for mtg_A
    await host.webSocketMessage(
      wsA as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "op_tbl",
        op: {
          op: "element.upsert",
          element: {
            id: "tbl_g",
            type: "table",
            pageId: "page_1",
            zIndex: "a0",
            x: 0,
            y: 0,
            w: 200,
            h: 80,
            rotation: 0,
            locked: false,
            headerRow: false,
            color: "#000000",
            cells: [["v0"]],
          },
        },
      }),
    );
    const cap = await host.executeCommand("capture", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_shared_space",
      commandId: "cmd_cap_shared",
      toKey: "whiteboards/wb_shared_space/revisions/shared_1.json",
      meetingId: "mtg_A",
    });
    expect(cap.ok).toBe(true);
    if (!cap.ok) throw new Error("expected capture ok");
    expect(cap.touchedPages).toEqual([
      expect.objectContaining({
        pageId: "page_1",
        firstPresentedAt: expect.any(Number),
        firstEditedAt: expect.any(Number),
      }),
    ]);

    // collaborativeGuard NACKs stale undo when cell value diverged from expectedOp
    await host.webSocketMessage(
      wsA as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "op_guard_nack",
        op: { op: "table.cell", elementId: "tbl_g", row: 0, column: 0, value: "stale_undo" },
        collaborativeGuard: {
          expectedOp: { op: "table.cell", elementId: "tbl_g", row: 0, column: 0, value: "expected_something_else" },
        },
      }),
    );
    expect(wsA.messages()).toContainEqual(
      expect.objectContaining({ type: "nack", clientOpId: "op_guard_nack", reason: "conflict" }),
    );

    // Read-only session (wsB after permission downgrade) cannot emit laser ephemeral events
    const prevA = wsA.messages().length;
    await host.webSocketMessage(
      wsB as unknown as WebSocket,
      JSON.stringify({
        type: "ephemeral",
        event: { kind: "laser", pageId: "page_1", points: [[1, 1], [5, 5]], active: true },
      }),
    );
    expect(wsA.messages().slice(prevA)).toHaveLength(0);

    // Full-snapshot reconnect includes committedClientOpIds for the connecting actor
    const wsAReconnect = await harness.attachFakeClient(
      host,
      makeClaims({
        sid: roomId,
        documentId: "wb_shared_space",
        meetingId: "mtg_A",
        sub: "u_alice",
        name: "Alice",
        connectionId: "conn_a_2",
        grantPrincipal: { type: "user", id: "u_alice" },
      }),
    );
    await host.webSocketMessage(wsAReconnect as unknown as WebSocket, JSON.stringify({ type: "hello" }));
    const welcome = wsAReconnect.messages().find((m) => m.type === "welcome");
    expect(welcome?.type === "welcome" && welcome.committedClientOpIds).toContain("op_tbl");
  });

  it("does not mark unshown imported PDF pages as edited, records implicit page-delete nav, preserves touchedPages on capture retry, and does not suspend meeting writes on non-narrowed refreshAuthority", async () => {
    const roomId = toWhiteboardRoomId("wb_regressions");
    const harness = createHarness();
    const host = harness.makeHost();
    const ws = await harness.attachFakeClient(
      host,
      makeClaims({
        sid: roomId,
        documentId: "wb_regressions",
        meetingId: "mtg_reg",
        sub: "u_host",
        name: "Host",
        connectionId: "conn_h",
        grantPrincipal: { type: "user", id: "u_host" },
        capabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
      }),
    );
    await host.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "hello" }));

    // 1. Importing a 2-page PDF must NOT mark imported pages as edited in room_meeting_pages
    const imported = await host.executeCommand("insertPdfPages", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_regressions",
      commandId: "cmd_pdf_reg",
      meetingId: "mtg_reg",
      pages: [
        { assetKey: "whiteboards/wb_regressions/assets/p1.png", width: 800, height: 1000, pageNumber: 1 },
        { assetKey: "whiteboards/wb_regressions/assets/p2.png", width: 800, height: 1000, pageNumber: 2 },
      ],
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) throw new Error("expected insertPdfPages ok");

    // 2. Deleting the currently presented page_1 implicitly advances nav to the first imported page
    await host.webSocketMessage(
      ws as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "op_del_p1",
        op: { op: "page.delete", pageId: "page_1" },
      }),
    );

    const snapKey = "whiteboards/wb_regressions/revisions/cap_retry.json";
    const cap1 = await host.executeCommand("capture", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_regressions",
      commandId: "cmd_cap_reg",
      toKey: snapKey,
      meetingId: "mtg_reg",
    });
    expect(cap1.ok).toBe(true);
    if (!cap1.ok) throw new Error("expected capture ok");
    const touchedIds = (cap1.touchedPages ?? []).map((p) => p.pageId);
    // Implicitly navigated first PDF page IS recorded; unshown second PDF page is NOT!
    expect(touchedIds).toContain(imported.insertedPageIds[0]);
    expect(touchedIds).not.toContain(imported.insertedPageIds[1]);

    // 3. Simulate DO reset after R2 write before command receipt was saved: retry still recovers touchedPages
    const retryCap = await host.executeCommand("capture", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_regressions",
      commandId: "cmd_cap_reg_retry",
      toKey: snapKey,
      meetingId: "mtg_reg",
    });
    expect(retryCap.ok).toBe(true);
    if (!retryCap.ok) throw new Error("expected retry capture ok");
    expect((retryCap.touchedPages ?? []).map((p) => p.pageId)).toContain(imported.insertedPageIds[0]);
    expect((retryCap.touchedPages ?? []).map((p) => p.pageId)).not.toContain(imported.insertedPageIds[1]);

    // 4. Non-narrowed refreshAuthority (promotion) must NOT suspend writes even if D1 fails
    const refreshRes = await host.executeCommand("refreshAuthority", {
      whiteboardRoomId: roomId,
      meetingId: "mtg_reg",
      suspendWrites: false,
    });
    expect(refreshRes.ok).toBe(true);
    await host.webSocketMessage(
      ws as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "op_after_promo",
        op: { op: "page.update", pageId: imported.insertedPageIds[0], patch: { name: "Still Editable" } },
      }),
    );
    expect(ws.messages().some((m) => m.type === "nack" && m.clientOpId === "op_after_promo")).toBe(false);
    expect((await host.getDocument(roomId)).pages[0]?.name).toBe("Still Editable");
  });

  it("makes cmdPageAdd retry-idempotent, emits rate_limited NACKs, scopes join/leave room.state to managers, indexes room_op_receipts, and avoids double table-resize undo compensation", async () => {
    const roomId = toWhiteboardRoomId("wb_phase3_srv");
    const harness = createHarness();
    const host = harness.makeHost();

    // 1. Retry-safe cmdPageAdd: repeating the same commandId creates only ONE page and returns the exact same result
    const add1 = await host.executeCommand("pageAdd", {
      whiteboardRoomId: roomId,
      commandId: "cmd_page_idem_1",
      userId: "host_1",
    });
    const add2 = await host.executeCommand("pageAdd", {
      whiteboardRoomId: roomId,
      commandId: "cmd_page_idem_1",
      userId: "host_1",
    });
    expect(add1).toEqual(add2);
    expect(add1.ok).toBe(true);
    expect((await host.getDocument(roomId)).pages).toHaveLength(2);

    // 2. Join/leave broadcasts room.state ONLY to managers (non-managers skip O(N^2) churn)
    const connectClient = async (overrides: Parameters<typeof makeClaims>[0]) => {
      const ws = await harness.attachFakeClient(host, makeClaims({
        sid: roomId,
        documentId: "wb_phase3_srv",
        ...overrides,
      }));
      await host.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "hello" }));
      return ws;
    };
    const managerWs = await connectClient({
      sub: "host_1",
      name: "Host",
      connectionId: "conn_host",
      grantPrincipal: { type: "user", id: "host_1" },
      capabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
    });
    const viewerWs = await connectClient({
      sub: "viewer_1",
      name: "Viewer",
      connectionId: "conn_viewer",
      grantPrincipal: { type: "user", id: "viewer_1" },
      capabilities: { canEditWhiteboard: true, canControlSurface: false, canManageWhiteboard: false },
    });
    const viewerRoomStatesBefore = viewerWs.messages().filter((m) => m.type === "room.state").length;
    const managerRoomStatesBefore = managerWs.messages().filter((m) => m.type === "room.state").length;

    const peer2Ws = await connectClient({
      sub: "viewer_2",
      name: "Viewer 2",
      connectionId: "conn_viewer_2",
      grantPrincipal: { type: "user", id: "viewer_2" },
      capabilities: { canEditWhiteboard: true, canControlSurface: false, canManageWhiteboard: false },
    });
    // Manager got updated connectedUsers; viewer did NOT get a room.state broadcast!
    expect(managerWs.messages().filter((m) => m.type === "room.state").length).toBeGreaterThan(managerRoomStatesBefore);
    expect(viewerWs.messages().filter((m) => m.type === "room.state").length).toBe(viewerRoomStatesBefore);

    await host.webSocketClose(peer2Ws as unknown as WebSocket, 1000, "bye");
    expect(viewerWs.messages().filter((m) => m.type === "room.state").length).toBe(viewerRoomStatesBefore);

    // 3. Server-side table resize undo with exact `extentDelta` guard never double-compensates
    const pageId = (await host.getDocument(roomId)).pages[0].id;
    await host.webSocketMessage(
      managerWs as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "op_tbl_create",
        op: {
          op: "element.upsert",
          element: {
            id: "tbl_p3",
            type: "table",
            pageId,
            zIndex: "a0",
            x: 10,
            y: 10,
            w: 200,
            h: 120,
            rotation: 0,
            locked: false,
            cells: [["a", "b"], ["c", "d"]],
            headerRow: true,
            color: "#111827",
          },
        },
      }),
    );
    await host.webSocketMessage(
      managerWs as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "op_tbl_append",
        op: {
          op: "table.resize",
          elementId: "tbl_p3",
          axis: "row",
          action: "append",
          index: 2,
          values: ["", ""],
          extent: 156,
        },
      }),
    );
    // Collaborator resizes table to h=200
    await host.webSocketMessage(
      viewerWs as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "op_bob_resize",
        op: { op: "element.patch", elementId: "tbl_p3", patch: { h: 200 } },
      }),
    );
    // Manager sends client-adjusted undo (extent=164) with exact extentDelta=36 in guard
    await host.webSocketMessage(
      managerWs as unknown as WebSocket,
      JSON.stringify({
        type: "op",
        clientOpId: "op_tbl_undo",
        op: {
          op: "table.resize",
          elementId: "tbl_p3",
          axis: "row",
          action: "remove",
          index: 2,
          values: ["", ""],
          extent: 164,
        },
        collaborativeGuard: {
          expectedOp: {
            op: "table.resize",
            elementId: "tbl_p3",
            axis: "row",
            action: "append",
            index: 2,
            values: ["", ""],
            extent: 156,
            extentDelta: 36,
          },
        },
      }),
    );
    expect((await host.getDocument(roomId)).elements.tbl_p3?.h).toBe(164);

    // 4. SQLite `room_op_receipts_actor_seq` index exists
    const indexes = harness.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'room_op_receipts'")
      .toArray()
      .map((r) => r.name);
    expect(indexes).toContain("room_op_receipts_actor_seq");

    // 5. Rate-limit NACK emits retryable `reason: "rate_limited"`
    let sawRateLimited = false;
    for (let i = 0; i < 150; i += 1) {
      await host.webSocketMessage(
        viewerWs as unknown as WebSocket,
        JSON.stringify({
          type: "op",
          clientOpId: `op_flood_${i}`,
          op: { op: "element.patch", elementId: "tbl_p3", patch: { x: 10 + (i % 5) } },
        }),
      );
      const last = viewerWs.messages().at(-1);
      if (last?.type === "nack" && last.reason === "rate_limited") {
        sawRateLimited = true;
        break;
      }
    }
    expect(sawRateLimited).toBe(true);
  });
});

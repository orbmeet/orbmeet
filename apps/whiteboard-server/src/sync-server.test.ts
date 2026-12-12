import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SIGNATURE_HEADER, signRequest } from "@orbmeet/primitives";
import { createPageRecord, type ShapeElement } from "@orbmeet/whiteboard-core/document";
import { whiteboardRoomCheckpointKey } from "@orbmeet/whiteboard-core/document-keys";
import { plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import { WHITEBOARD_WS_SUBPROTOCOL } from "@orbmeet/whiteboard-core/protocol";
import { createWhiteboardJWT, type WhiteboardJWTClaims } from "@orbmeet/whiteboard-core/whiteboard-jwt";
import { toWhiteboardRoomId } from "@orbmeet/whiteboard-core/whiteboard-room-id";
import type { ServerWireMessage } from "@orbmeet/whiteboard-core/wire";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { WhiteboardSyncApp } from "./app/sync-app.ts";
import type { WhiteboardServerConfig } from "./http/config.ts";
import { parseTrustedProxyList } from "./http/net-security.ts";
import {
  TEST_CALLBACK_KEYRING,
  TEST_COMMAND_KEYRING,
  TEST_JWT_KEYRING,
} from "./http/test-keyrings.ts";
import { createMemoryObjectStore, type ObjectStore } from "./persistence/r2.ts";
import { hydrateRoomFromR2, RoomStore } from "./persistence/room-store.ts";
import { RoomManager } from "./rooms/room-manager.ts";
import { Room } from "./rooms/room.ts";

function makeConfig(dataDir: string): WhiteboardServerConfig {
  return {
    port: 0,
    dataDir,
    appUrl: "http://127.0.0.1:3000",
    commandKeyring: TEST_COMMAND_KEYRING,
    callbackKeyring: TEST_CALLBACK_KEYRING,
    jwtKeyring: TEST_JWT_KEYRING,
    r2Config: { accessKeyId: "", secretAccessKey: "", accountId: "", bucketName: "" },
    developmentObjectStoreDir: null,
    allowedOrigins: ["http://127.0.0.1:3000"],
    allowInsecureAllOrigins: false,
    trustedProxyIps: parseTrustedProxyList(""),
    ipRateLimit: 100,
    ipRateWindowMs: 60_000,
    ipRateMaxKeys: 1_000,
  };
}

function connectWs(port: number, token: string): Promise<{ ws: WebSocket; nextMsg: () => Promise<ServerWireMessage> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`, [token, WHITEBOARD_WS_SUBPROTOCOL], {
      headers: { Origin: "http://127.0.0.1:3000" },
    });
    const queue: ServerWireMessage[] = [];
    const waiters: Array<(msg: ServerWireMessage) => void> = [];

    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as ServerWireMessage;
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else queue.push(msg);
    });
    ws.once("open", () => {
      resolve({
        ws,
        nextMsg: () =>
          queue.length > 0
            ? Promise.resolve(queue.shift()!)
            : new Promise((res) => waiters.push(res)),
      });
    });
    ws.once("error", reject);
  });
}

async function sendSignedCommand(port: number, name: string, body: Record<string, unknown>) {
  const path = `/commands/${name}`;
  const raw = JSON.stringify(body);
  const sig = await signRequest({
    method: "POST",
    target: path,
    body: new TextEncoder().encode(raw),
    keyring: TEST_COMMAND_KEYRING,
  });
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", [SIGNATURE_HEADER]: sig },
    body: raw,
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe("WhiteboardSyncApp end-to-end", () => {
  const tempDirs: string[] = [];
  const apps: WhiteboardSyncApp[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.shutdown();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("syncs ephemeral ink, durable ops, in-place permission upgrades, and lossless R2 handoff", async () => {
    const dir1 = mkdtempSync(join(tmpdir(), "wb-node1-"));
    const dir2 = mkdtempSync(join(tmpdir(), "wb-node2-"));
    tempDirs.push(dir1, dir2);

    const objects = createMemoryObjectStore();
    const authority = {
      async verdicts(_roomId: unknown, claims: unknown[]) {
        return claims.map(() => "active" as const);
      },
    };

    const app1 = new WhiteboardSyncApp(makeConfig(dir1), { objects, authority, exitProcess: () => {} });
    apps.push(app1);
    await app1.start();
    const port1 = await app1.listen(0, "127.0.0.1");

    const roomId = toWhiteboardRoomId("board_e2e_1");
    const hostToken = await createWhiteboardJWT(TEST_JWT_KEYRING, {
      sub: "host_1",
      name: "Host",
      role: "participant",
      capabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
      sid: roomId,
      connectionId: "conn_host",
      grantPrincipal: { type: "user", id: "host_1" },
      documentId: "wb_1",
      generation: 1,
    });
    const viewerToken = await createWhiteboardJWT(TEST_JWT_KEYRING, {
      sub: "viewer_1",
      name: "Viewer",
      role: "guest",
      capabilities: { canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false },
      sid: roomId,
      connectionId: "conn_viewer",
      grantPrincipal: { type: "guest_admission", id: "adm_1" },
      documentId: "wb_1",
      generation: 1,
    });

    const host = await connectWs(port1, hostToken);
    const viewer = await connectWs(port1, viewerToken);

    host.ws.send(JSON.stringify({ type: "hello" }));
    viewer.ws.send(JSON.stringify({ type: "hello" }));

    const hostWelcome = await host.nextMsg();
    expect(hostWelcome.type).toBe("welcome");
    const viewerWelcome = await viewer.nextMsg();
    expect(viewerWelcome.type).toBe("welcome");

    // Wait for initial room.state broadcast triggered by hello
    const drainState = async (client: { nextMsg: () => Promise<ServerWireMessage> }, wantType: string) => {
      for (let i = 0; i < 6; i += 1) {
        const m = await client.nextMsg();
        if (m.type === wantType) return m;
      }
      throw new Error(`Did not receive ${wantType}`);
    };

    // 1. Ephemeral stroke streaming from host -> viewer
    host.ws.send(JSON.stringify({
      type: "ephemeral",
      event: {
        kind: "stroke.start",
        strokeId: "live_1",
        pageId: "page_1",
        tool: "pen",
        color: "#111827",
        size: 3,
        opacity: 1,
        point: [10, 20, 0.5],
      },
    }));
    const liveStroke = await drainState(viewer, "ephemeral");
    expect(liveStroke.type).toBe("ephemeral");

    // 2. Readonly viewer gets clean `nack` without disconnect
    viewer.ws.send(JSON.stringify({
      type: "op",
      clientOpId: "op_denied",
      op: {
        op: "element.upsert",
        element: {
          id: "t_viewer",
          type: "text",
          pageId: "page_1",
          zIndex: "a0",
          x: 20,
          y: 20,
          w: 200,
          h: 40,
          rotation: 0,
          locked: false,
          content: plainTextToRichText("Hello $x^2$"),
          color: "#000000",
          fontSize: 18,
          align: "left",
          autoHeight: true,
        },
      },
    }));
    const nack = await drainState(viewer, "nack");
    expect(nack.type === "nack" && nack.reason).toBe("forbidden");

    // 3. In-place permission upgrade over SAME open WebSocket!
    const permRes = await sendSignedCommand(port1, "updatePermissions", {
      whiteboardRoomId: roomId,
      generation: 1,
      principalKey: "guest_admission:adm_1",
      capabilities: { canEditWhiteboard: true, canControlSurface: false, canManageWhiteboard: false },
    });
    expect(permRes.status).toBe(200);
    expect(permRes.json.updatedSessions).toBe(1);

    const permMsg = await drainState(viewer, "permissions");
    expect(permMsg.type === "permissions" && permMsg.capabilities.canEditWhiteboard).toBe(true);

    // 4. Now viewer's op succeeds immediately on the SAME socket!
    viewer.ws.send(JSON.stringify({
      type: "op",
      clientOpId: "op_allowed",
      op: {
        op: "element.upsert",
        element: {
          id: "t_viewer",
          type: "text",
          pageId: "page_1",
          zIndex: "a0",
          x: 20,
          y: 20,
          w: 200,
          h: 40,
          rotation: 0,
          locked: false,
          content: plainTextToRichText("Solved $1/2$"),
          color: "#000000",
          fontSize: 18,
          align: "left",
          autoHeight: true,
        },
      },
    }));
    const committed = await drainState(viewer, "op");
    expect(committed.type === "op" && committed.clientOpId).toBe("op_allowed");
    const hostSaw = await drainState(host, "op");
    expect(hostSaw.type === "op" && hostSaw.seq).toBe(1);

    // 5. Controlled drain on node 1 + cold hydration on node 2 (zero data loss!)
    const drainRes = await sendSignedCommand(port1, "drain", {
      whiteboardRoomId: roomId,
      whiteboardId: "wb_1",
      generation: 1,
    });
    expect(drainRes.status).toBe(200);
    expect(drainRes.json.status).toBe("drained");

    const app2 = new WhiteboardSyncApp(makeConfig(dir2), { objects, authority, exitProcess: () => {} });
    apps.push(app2);
    await app2.start();
    const port2 = await app2.listen(0, "127.0.0.1");

    const hostTokenGen2 = await createWhiteboardJWT(TEST_JWT_KEYRING, {
      sub: "host_1",
      name: "Host",
      role: "participant",
      capabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
      sid: roomId,
      connectionId: "conn_host_2",
      grantPrincipal: { type: "user", id: "host_1" },
      documentId: "wb_1",
      generation: 2,
    });
    const host2 = await connectWs(port2, hostTokenGen2);
    host2.ws.send(JSON.stringify({ type: "hello" }));
    const welcome2 = await host2.nextMsg();
    expect(welcome2).toMatchObject({
      type: "welcome",
      seq: 1,
      document: expect.objectContaining({
        elements: expect.objectContaining({
          t_viewer: expect.objectContaining({ type: "text" }),
        }),
      }),
    });

    host.ws.close();
    viewer.ws.close();
    host2.ws.close();
  });

  it("recovers uncheckpointed WAL ops on RoomStore restart and routes edit.request only to managers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-wal-"));
    tempDirs.push(dir);
    const roomId = toWhiteboardRoomId("board_wal_1");

    // 1. Commit ops without triggering a full room_state checkpoint (interval = 100)
    const store1 = new RoomStore(dir, roomId, () => {});
    const initial = store1.loadState();
    expect(initial.seq).toBe(0);
    const op = {
      op: "element.upsert" as const,
      element: {
        id: "t_wal",
        type: "text" as const,
        pageId: "page_1",
        zIndex: "a0",
        x: 30,
        y: 40,
        w: 200,
        h: 48,
        rotation: 0,
        locked: false,
        content: plainTextToRichText("Crash safe"),
        color: "#111827",
        fontSize: 18,
        align: "left" as const,
        autoHeight: true,
      },
    };
    const committed = store1.commitOp({ seq: 1, actorId: "u1", op }, {
      ...initial.document,
      elements: { t_wal: op.element },
    });
    expect(committed).toBeNull();
    store1.close(); // Abrupt close without calling checkpointState!

    // 2. Cold reopen replays WAL tail op cleanly
    const store2 = new RoomStore(dir, roomId, () => {});
    const recovered = store2.loadState();
    expect(recovered.seq).toBe(1);
    expect(recovered.document.elements.t_wal?.type).toBe("text");
    store2.close();

    // 3. Verify manager-only edit.request forwarding with principalKey
    const appDir = mkdtempSync(join(tmpdir(), "wb-editreq-"));
    tempDirs.push(appDir);
    const app = new WhiteboardSyncApp(makeConfig(appDir), {
      objects: createMemoryObjectStore(),
      authority: { async verdicts(_r, claims) { return claims.map(() => "active" as const); } },
      exitProcess: () => {},
    });
    apps.push(app);
    await app.start();
    const port = await app.listen(0, "127.0.0.1");

    const reqRoom = toWhiteboardRoomId("board_req_1");
    const hostToken = await createWhiteboardJWT(TEST_JWT_KEYRING, {
      sub: "host_1",
      name: "Host",
      role: "participant",
      capabilities: { canEditWhiteboard: true, canControlSurface: true, canManageWhiteboard: true },
      sid: reqRoom,
      connectionId: "conn_h",
      grantPrincipal: { type: "user", id: "host_1" },
      documentId: "wb_req",
      generation: 1,
    });
    const viewerToken = await createWhiteboardJWT(TEST_JWT_KEYRING, {
      sub: "viewer_1",
      name: "Bob",
      role: "guest",
      capabilities: { canEditWhiteboard: false, canControlSurface: false, canManageWhiteboard: false },
      sid: reqRoom,
      connectionId: "conn_v",
      grantPrincipal: { type: "guest_admission", id: "adm_bob" },
      documentId: "wb_req",
      generation: 1,
    });

    const host = await connectWs(port, hostToken);
    const viewer = await connectWs(port, viewerToken);
    host.ws.send(JSON.stringify({ type: "hello" }));
    viewer.ws.send(JSON.stringify({ type: "hello" }));
    await host.nextMsg();
    await viewer.nextMsg();

    viewer.ws.send(JSON.stringify({ type: "ephemeral", event: { kind: "edit.request", active: true } }));
    let gotReq: ServerWireMessage | null = null;
    for (let i = 0; i < 6; i += 1) {
      const m = await host.nextMsg();
      if (m.type === "ephemeral" && m.event.kind === "edit.request") {
        gotReq = m;
        break;
      }
    }
    expect(gotReq).toMatchObject({
      type: "ephemeral",
      userId: "viewer_1",
      userName: "Bob",
      principalKey: "guest_admission:adm_bob",
      event: { kind: "edit.request", active: true },
    });

    host.ws.close();
    viewer.ws.close();
  });

  it("enforces nack on invalid frames, batch nav auth, server authorship, clientOpId idempotency, flush races, eviction cleanup, and strict R2 hydration", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-invariants-"));
    tempDirs.push(dir);
    const roomId = toWhiteboardRoomId("invariants_room");

    const baseShape: ShapeElement = {
      id: "s1",
      type: "shape",
      kind: "rect",
      pageId: "page_1",
      zIndex: "a0",
      x: 0,
      y: 0,
      w: 40,
      h: 40,
      rotation: 0,
      locked: false,
      strokeColor: "#000",
      fillColor: "",
      strokeWidth: 2,
      dash: "solid",
      opacity: 1,
    };

    const store = new RoomStore(dir, roomId, () => {});
    const room = new Room(
      roomId,
      store,
      { verdicts: async () => [] },
      () => {},
    );

    const makeMockClient = (sub: string, name: string, connId: string, canControlSurface: boolean) => {
      const msgs: ServerWireMessage[] = [];
      const session = room.connect(
        {
          readyState: 1,
          bufferedAmount: 0,
          send: (data: string) => msgs.push(JSON.parse(data) as ServerWireMessage),
          close() {},
          terminate() {},
        },
        {
          sub,
          name,
          role: "participant",
          connectionId: connId,
          sid: roomId,
          generation: 1,
          grantPrincipal: { type: "user", id: sub },
          capabilities: {
            canEditWhiteboard: true,
            canControlSurface,
            canManageWhiteboard: canControlSurface,
          },
        } as WhiteboardJWTClaims,
      )!;
      room.handleMessage(session.sessionId, JSON.stringify({ type: "hello" }));
      return { session, msgs };
    };

    const host = makeMockClient("host_1", "Host", "c_host", true);
    const editor = makeMockClient("alice", "Alice", "c_alice", false);

    // 1. Invalid op frame sends nack carrying extracted clientOpId
    editor.msgs.length = 0;
    room.handleMessage(
      editor.session.sessionId,
      JSON.stringify({
        type: "op",
        clientOpId: "op_bad_id",
        op: { op: "element.delete", elementIds: ["__proto__"] },
      }),
    );
    expect(editor.msgs.some((m) => m.type === "nack" && m.clientOpId === "op_bad_id" && m.reason === "invalid")).toBe(true);

    // 2. nav.set wrapped inside batch is rejected when another user controls navigation
    room.applyServerOp({ op: "page.insert", page: createPageRecord({ id: "page_2" }) }, { userId: "host_1", userName: "Host" });
    room.setNavController("host_1");
    editor.msgs.length = 0;
    room.handleMessage(
      editor.session.sessionId,
      JSON.stringify({
        type: "op",
        clientOpId: "op_sneaky_nav",
        op: { op: "batch", ops: [{ op: "nav.set", pageId: "page_2", presenterId: "alice" }] },
      }),
    );
    expect(room.document.nav.pageId).toBe("page_1");
    expect(editor.msgs.some((m) => m.type === "nack" && m.clientOpId === "op_sneaky_nav" && m.reason === "forbidden")).toBe(true);

    // 3. Server-stamped createdBy overrides forged authorship in memory, broadcast, AND persisted room_ops
    editor.msgs.length = 0;
    host.msgs.length = 0;
    room.handleMessage(
      editor.session.sessionId,
      JSON.stringify({
        type: "op",
        clientOpId: "op_authored",
        op: {
          op: "element.upsert",
          element: { ...baseShape, createdBy: { id: "spoofed", name: "Fake" } },
        },
      }),
    );
    expect(room.document.elements.s1?.createdBy).toEqual({ id: "alice", name: "Alice" });
    const hostOpMsg = host.msgs.find((m) => m.type === "op");
    expect(hostOpMsg?.type === "op" && hostOpMsg.op.op === "element.upsert" && hostOpMsg.op.element.createdBy?.name).toBe("Alice");
    expect(store.loadState().document.elements.s1?.createdBy).toEqual({ id: "alice", name: "Alice" });

    // 4. Resending same clientOpId is idempotent (does not increment seq)
    const seqBefore = room.seq;
    room.handleMessage(
      editor.session.sessionId,
      JSON.stringify({
        type: "op",
        clientOpId: "op_authored",
        op: { op: "element.upsert", element: baseShape },
      }),
    );
    expect(room.seq).toBe(seqBefore);

    // 5. hello with lastSeq ahead of server returns full document (not empty delta)
    expect(store.readOpsAfter(room.seq + 50, room.seq)).toBeNull();
    // Delta readOpsAfter includes clientOpId
    const deltaOps = store.readOpsAfter(0, room.seq);
    expect(deltaOps?.some((o) => o.clientOpId === "op_authored")).toBe(true);

    // 6. Evicting host broadcasts peer.left, releases nav control, and transitions room to idle
    host.msgs.length = 0;
    editor.msgs.length = 0;
    room.disconnect(host.session.sessionId);
    expect(room.navControllerUserId).toBeNull();
    expect(editor.msgs.some((m) => m.type === "peer.left" && m.sessionId === host.session.sessionId)).toBe(true);
    const beforeNav = room.seq;
    room.handleMessage(editor.session.sessionId, JSON.stringify({
      type: "op", clientOpId: "nav_1", op: { op: "nav.set", pageId: "page_2", roam: true },
    }));
    expect(room.seq).toBe(beforeNav);
    expect(editor.msgs.at(-1)).toMatchObject({ type: "nack", clientOpId: "nav_1", reason: "forbidden" });
    room.disconnect(editor.session.sessionId);
    expect(room.isIdle()).toBe(true);
    room.close();

    // 7. Edit committed during R2 upload keeps room dirty and is flushed on next pass
    const flushDir = mkdtempSync(join(tmpdir(), "wb-flush-race-"));
    tempDirs.push(flushDir);
    const backing = createMemoryObjectStore();
    let releasePut!: () => void;
    let enteredPut!: () => void;
    const putGate = new Promise<void>((r) => { releasePut = r; });
    const putStarted = new Promise<void>((r) => { enteredPut = r; });
    let holdFirstPut = true;
    const slowObjects: ObjectStore = {
      ...backing,
      async put(...args) {
        if (holdFirstPut) {
          holdFirstPut = false;
          enteredPut();
          await putGate;
        }
        return backing.put(...args);
      },
    };
    const manager = new RoomManager({
      dataDir: flushDir,
      objects: slowObjects,
      authority: { verdicts: async () => [] },
      assertOwned() {},
    });
    const rId2 = toWhiteboardRoomId("flush_race_room");
    const r2Room = await manager.prepare(rId2, 1);
    if (r2Room === "conflict") throw new Error("unexpected conflict");
    r2Room.applyServerOp({ op: "element.upsert", element: baseShape }, { userId: "alice", userName: "Alice" });
    const firstFlush = manager.flushDirtyRooms();
    await putStarted;
    r2Room.applyServerOp({ op: "element.patch", elementId: "s1", patch: { x: 77 } }, { userId: "alice", userName: "Alice" });
    releasePut();
    await firstFlush;
    expect(r2Room.dirtyForR2).toBe(true);
    await manager.flushDirtyRooms();
    const hydrated = await hydrateRoomFromR2(backing, rId2, 1);
    expect(hydrated?.document.elements.s1?.x).toBe(77);
    await manager.shutdown();

    // 8. hydrateRoomFromR2 fails loudly if checkpoint is corrupt (never silently resets to empty board)
    const corruptBacking = createMemoryObjectStore();
    const corruptRoomId = toWhiteboardRoomId("corrupt_room");
    await corruptBacking.put(
      whiteboardRoomCheckpointKey(corruptRoomId, 1),
      new TextEncoder().encode("{not valid gzip or json"),
      {},
    );
    await expect(hydrateRoomFromR2(corruptBacking, corruptRoomId, 1)).rejects.toThrow();
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SIGNATURE_HEADER, signRequest } from "@orbmeet/primitives";
import { plainTextToRichText } from "@orbmeet/whiteboard-core/math";
import { WHITEBOARD_WS_SUBPROTOCOL } from "@orbmeet/whiteboard-core/protocol";
import { createWhiteboardJWT } from "@orbmeet/whiteboard-core/whiteboard-jwt";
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
import { createMemoryObjectStore } from "./persistence/r2.ts";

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
});

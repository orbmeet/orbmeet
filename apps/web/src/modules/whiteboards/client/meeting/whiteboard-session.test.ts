import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionState, RoomEvent } from "livekit-client";
import type { MeetingSurfaceState } from "@/modules/meetings/contract/live-state";
import type { MeetingSurfaceAccess } from "@/modules/meetings/contract/types";
import { MINT_TIMEOUT_MS, REMINT_WHILE_OFFLINE_MS } from "./whiteboard-credentials";
import { OPEN_TIMEOUT_MS, WhiteboardSession, type WhiteboardSessionApi } from "./whiteboard-session";

const CONNECTION = "connection-1";
const URL_BASE = "https://whiteboard.example";

/** A token as the server mints it: an hour from `serverNowMs`, on the server's clock. */
function token(documentId: string, serverNowMs = Date.now()): string {
  const iat = Math.floor(serverNowMs / 1000);
  const payload = {
    iat,
    exp: iat + 3600,
    connectionId: CONNECTION,
    documentId,
    capabilities: { canEditWhiteboard: true, canManageWhiteboard: false },
  };
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}

function surfaceState(overrides: Partial<MeetingSurfaceState> = {}): MeetingSurfaceState {
  return { open: true, whiteboardId: "wb_1", revision: 1, openRevision: 1, ...overrides };
}

function fakeRoom(state = ConnectionState.Connected) {
  const handlers = new Map<string, Set<() => void>>();
  const room = {
    state,
    on: (event: string, handler: () => void) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
      return room;
    },
    off: (event: string, handler: () => void) => {
      handlers.get(event)?.delete(handler);
      return room;
    },
    emit(event: string) {
      for (const handler of handlers.get(event) ?? []) handler();
    },
  };
  return room;
}

/** The server: the room's surface, and access minted for whatever it presents. */
function fakeServer(initial: MeetingSurfaceState = surfaceState({ open: false, whiteboardId: null, revision: 0, openRevision: 0 })) {
  let surface = initial;
  const server = {
    surface: () => surface,
    setSurface(next: MeetingSurfaceState) {
      surface = next;
    },
    failMints: 0,
    mintAccess: vi.fn(async () => {
      if (server.failMints > 0) {
        server.failMints -= 1;
        throw new Error("mint failed");
      }
      const documentId = surface.whiteboardId ?? "wb_1";
      return { token: token(documentId), whiteboardUrl: URL_BASE, documentId, documentTitle: "Board" };
    }),
    writeSurface: vi.fn(async (open: boolean) => {
      const revision = surface.revision + 1;
      surface = {
        open,
        whiteboardId: surface.whiteboardId ?? "wb_1",
        revision,
        openRevision: open && !surface.open ? revision : surface.openRevision,
      };
      return surface;
    }),
  };
  return server;
}

function joinSurface(overrides: Partial<Extract<MeetingSurfaceAccess, { availability: "available" }>> = {}): MeetingSurfaceAccess {
  return {
    availability: "available",
    surfaceOpen: false,
    documentId: null,
    documentTitle: null,
    ...overrides,
  };
}

async function createSession(options: {
  api: WhiteboardSessionApi;
  surface?: MeetingSurfaceAccess;
  canModerate?: boolean;
  openOnStart?: boolean;
  room?: ReturnType<typeof fakeRoom>;
}) {
  const session = new WhiteboardSession({
    connectionId: CONNECTION,
    surface: options.surface ?? joinSurface(),
    canModerate: options.canModerate ?? true,
    openOnStart: options.openOnStart,
    api: options.api,
    logError: () => {},
  });
  session.setRoom((options.room ?? fakeRoom()) as never);
  session.activate();
  await vi.advanceTimersByTimeAsync(0);
  return session;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("WhiteboardSession", () => {
  it("starts from the join: a board open at join is shown and mints its token asynchronously", async () => {
    const server = fakeServer(surfaceState());
    const session = await createSession({
      api: server,
      surface: joinSurface({ surfaceOpen: true, documentId: "wb_1" }),
    });
    expect(session.getSnapshot()).toMatchObject({
      sharedSurfaceOpen: true,
      locallyVisible: true,
      view: "loading",
      accessReady: true,
      documentId: "wb_1",
    });
    expect(server.mintAccess).toHaveBeenCalledTimes(1);
    session.deactivate();
  });

  it("opens for everyone: the room answers, access follows its board, then the canvas", async () => {
    const server = fakeServer();
    const session = await createSession({ api: server });

    const opening = session.openShared();
    expect(session.getSnapshot()).toMatchObject({ locallyVisible: true, view: "loading" });
    await opening;
    await vi.advanceTimersByTimeAsync(0);

    expect(server.writeSurface).toHaveBeenCalledWith(true);
    expect(session.getSnapshot()).toMatchObject({ sharedSurfaceOpen: true, accessReady: true, documentId: "wb_1" });
    session.canvasStatusChanged("ready");
    expect(session.getSnapshot().view).toBe("ready");
    session.deactivate();
  });

  it("waits for LiveKit before minting", async () => {
    const server = fakeServer(surfaceState());
    const room = fakeRoom(ConnectionState.Connecting);
    const session = await createSession({ api: server, room });
    session.setSurface(surfaceState());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(server.mintAccess).not.toHaveBeenCalled();
    // Waiting for LiveKit is not a failure.
    expect(session.getSnapshot().view).toBe("loading");

    room.state = ConnectionState.Connected;
    room.emit(RoomEvent.Connected);
    await vi.advanceTimersByTimeAsync(0);
    expect(server.mintAccess).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().accessReady).toBe(true);
    session.deactivate();
  });

  it("uses the access an open hands back instead of minting", async () => {
    const server = fakeServer(surfaceState({ open: false, whiteboardId: null }));
    server.writeSurface.mockImplementationOnce(async () => {
      const opened = surfaceState();
      server.setSurface(opened);
      return {
        ...opened,
        access: { token: token(opened.whiteboardId!), whiteboardUrl: URL_BASE, documentId: opened.whiteboardId!, documentTitle: "Board" },
      };
    });
    const session = await createSession({ api: server });
    await session.showBoard();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.mintAccess).not.toHaveBeenCalled();
    expect(session.getSnapshot().accessReady).toBe(true);
    session.deactivate();
  });

  it("mints as soon as room metadata confirms open even if writeSurface hangs", async () => {
    const server = fakeServer(surfaceState({ open: false, whiteboardId: null }));
    let answer!: (value: MeetingSurfaceState) => void;
    server.writeSurface.mockImplementationOnce(
      () => new Promise<MeetingSurfaceState>((resolve) => { answer = resolve; }),
    );
    const session = await createSession({ api: server });
    const opening = session.showBoard();
    // Room metadata confirms open while the untimed writeSurface RPC is still pending.
    const opened = surfaceState();
    server.setSurface(opened);
    session.setSurface(opened);
    await vi.advanceTimersByTimeAsync(0);

    expect(server.mintAccess).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot()).toMatchObject({
      sharedSurfaceOpen: true,
      accessReady: true,
      documentId: "wb_1",
    });

    answer(opened);
    await opening;
    session.deactivate();
  });

  it("mints when an open hands back access to a different board", async () => {
    const server = fakeServer(surfaceState({ open: false, whiteboardId: null }));
    server.writeSurface.mockImplementationOnce(async () => {
      const opened = surfaceState();
      server.setSurface(opened);
      return {
        ...opened,
        access: { token: token("wb_other"), whiteboardUrl: URL_BASE, documentId: "wb_other", documentTitle: "Other" },
      };
    });
    const session = await createSession({ api: server });
    await session.showBoard();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.mintAccess).toHaveBeenCalledTimes(1);
    session.deactivate();
  });

  it("keeps trying when access fails after an open, instead of hanging on a spinner", async () => {
    const server = fakeServer();
    server.failMints = Number.POSITIVE_INFINITY;
    const session = await createSession({ api: server });
    await session.openShared();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.getSnapshot()).toMatchObject({ sharedSurfaceOpen: true, accessReady: false });

    // Past the access deadline with failures, the board says it failed...
    await vi.advanceTimersByTimeAsync(8_000);
    expect(session.getSnapshot().view).toBe("fatal");
    // ...and still recovers once minting works again.
    server.failMints = 0;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(server.mintAccess.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(session.getSnapshot()).toMatchObject({ accessReady: true, view: "loading" });
    session.deactivate();
  });

  it("follows a board switch, retrying a mint that fails", async () => {
    const server = fakeServer(surfaceState());
    const session = await createSession({
      api: server,
      canModerate: false,
      surface: joinSurface({ surfaceOpen: true, documentId: "wb_1" }),
    });
    session.setSurface(surfaceState());
    session.canvasStatusChanged("ready");

    server.setSurface(surfaceState({ whiteboardId: "wb_2", revision: 2 }));
    server.failMints = 1;
    session.setSurface(server.surface());
    await vi.advanceTimersByTimeAsync(0);
    // The old board's credential no longer serves the surface.
    expect(session.getSnapshot()).toMatchObject({ whiteboardId: "wb_2", accessReady: false });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.getSnapshot()).toMatchObject({ accessReady: true, documentId: "wb_2" });
    session.deactivate();
  });

  it("lets a participant hide a shared board, keeps it hidden across a switch, and reveals a reopening", async () => {
    const server = fakeServer(surfaceState());
    const session = await createSession({ api: server, canModerate: false });
    session.setSurface(surfaceState());
    await session.hideOrClose();
    expect(server.writeSurface).not.toHaveBeenCalled();
    expect(session.getSnapshot()).toMatchObject({ sharedSurfaceOpen: true, locallyVisible: false });

    session.setSurface(surfaceState({ whiteboardId: "wb_2", revision: 2, openRevision: 1 }));
    expect(session.getSnapshot().locallyVisible).toBe(false);

    session.setSurface(surfaceState({ open: false, whiteboardId: "wb_2", revision: 3, openRevision: 1 }));
    session.setSurface(surfaceState({ whiteboardId: "wb_2", revision: 4, openRevision: 4 }));
    expect(session.getSnapshot().locallyVisible).toBe(true);
    session.deactivate();
  });

  it("lets a moderator whose board failed locally still close it for everyone", async () => {
    const server = fakeServer(surfaceState());
    const session = await createSession({ api: server });
    session.setSurface(surfaceState());
    session.canvasStatusChanged("fatal");
    session.dismiss();
    expect(session.getSnapshot()).toMatchObject({ sharedSurfaceOpen: true, locallyVisible: false });

    await session.hideOrClose();
    expect(server.writeSurface).toHaveBeenCalledWith(false);
    expect(session.getSnapshot().sharedSurfaceOpen).toBe(false);
    session.deactivate();
  });

  it("reports a failed close to the caller", async () => {
    const server = fakeServer(surfaceState());
    server.writeSurface.mockRejectedValueOnce(new Error("room unavailable"));
    const session = await createSession({ api: server });
    session.setSurface(surfaceState());
    await expect(session.hideOrClose()).rejects.toThrow("room unavailable");
    expect(session.getSnapshot().sharedSurfaceOpen).toBe(true);
    session.deactivate();
  });

  it("ignores room reports older than what it already knows", async () => {
    const server = fakeServer();
    const session = await createSession({ api: server });
    await session.openShared();
    session.setSurface(surfaceState({ open: false, revision: 0 }));
    expect(session.getSnapshot().sharedSurfaceOpen).toBe(true);
    session.deactivate();
  });

  it("opens on start once the room reports a surface nobody has touched", async () => {
    const server = fakeServer();
    const session = await createSession({ api: server, openOnStart: true });
    // The join's view is unconfirmed (revision -1): not a reason to open.
    expect(server.writeSurface).not.toHaveBeenCalled();

    session.setSurface(server.surface());
    await vi.advanceTimersByTimeAsync(0);
    expect(server.writeSurface).toHaveBeenCalledTimes(1);
    expect(server.writeSurface).toHaveBeenCalledWith(true);
    expect(session.getSnapshot()).toMatchObject({ sharedSurfaceOpen: true, locallyVisible: true });

    // Later reports never open it again, even a closed one.
    session.setSurface(surfaceState({ open: false, revision: 5, openRevision: 1 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(server.writeSurface).toHaveBeenCalledTimes(1);
    session.deactivate();
  });

  it("leaves a board someone already closed closed, and leaves the choice to moderators", async () => {
    const closed = fakeServer(surfaceState({ open: false, revision: 2, openRevision: 1 }));
    const afterClose = await createSession({ api: closed, openOnStart: true });
    afterClose.setSurface(closed.surface());
    await vi.advanceTimersByTimeAsync(0);
    expect(closed.writeSurface).not.toHaveBeenCalled();
    afterClose.deactivate();

    const untouched = fakeServer();
    const attendee = await createSession({ api: untouched, openOnStart: true, canModerate: false });
    attendee.setSurface(untouched.surface());
    await vi.advanceTimersByTimeAsync(0);
    expect(untouched.writeSurface).not.toHaveBeenCalled();
    attendee.deactivate();
  });

  it("waits for LiveKit before opening on start", async () => {
    const server = fakeServer();
    const room = fakeRoom(ConnectionState.Connecting);
    const session = await createSession({ api: server, openOnStart: true, room });
    session.setSurface(server.surface());
    await vi.advanceTimersByTimeAsync(0);
    expect(server.writeSurface).not.toHaveBeenCalled();

    room.state = ConnectionState.Connected;
    room.emit(RoomEvent.Connected);
    await vi.advanceTimersByTimeAsync(0);
    expect(server.writeSurface).toHaveBeenCalledWith(true);
    session.deactivate();
  });

  it("switches between Board and Talk without closing the board for the room", async () => {
    const server = fakeServer(surfaceState());
    const session = await createSession({ api: server });
    session.setSurface(surfaceState());

    session.showTalk();
    expect(session.getSnapshot()).toMatchObject({ sharedSurfaceOpen: true, locallyVisible: false });
    await session.showBoard();
    expect(session.getSnapshot()).toMatchObject({ sharedSurfaceOpen: true, locallyVisible: true });
    expect(server.writeSurface).not.toHaveBeenCalled();
    session.deactivate();
  });

  it("opens a closed board for everyone when a moderator picks the Board view", async () => {
    const server = fakeServer();
    const session = await createSession({ api: server });
    await session.showBoard();
    expect(server.writeSurface).toHaveBeenCalledWith(true);
    expect(session.getSnapshot()).toMatchObject({ sharedSurfaceOpen: true, locallyVisible: true });
    session.deactivate();
  });

  it("reuses its token across failing reconnects, minting once per drop and at most once per window", async () => {
    const server = fakeServer(surfaceState());
    const session = await createSession({
      api: server,
      surface: joinSurface({ surfaceOpen: true, documentId: "wb_1" }),
    });
    session.setSurface(surfaceState());
    server.mintAccess.mockClear();

    await session.webSocketUri();
    expect(server.mintAccess).not.toHaveBeenCalled();
    session.canvasConnectionChanged("online");
    // A healthy socket closing may mean its capabilities changed: mint once.
    session.canvasConnectionChanged("offline");
    await session.webSocketUri();
    expect(server.mintAccess).toHaveBeenCalledTimes(1);

    // Attempts that keep failing reuse that token...
    for (let attempt = 0; attempt < 5; attempt += 1) await session.webSocketUri();
    expect(server.mintAccess).toHaveBeenCalledTimes(1);
    // ...until the window passes.
    await vi.advanceTimersByTimeAsync(REMINT_WHILE_OFFLINE_MS);
    await session.webSocketUri();
    expect(server.mintAccess).toHaveBeenCalledTimes(2);
    session.deactivate();
  });

  // A rejoin after an edit grant: the join token never came online, so neither
  // the drop rule nor the window above fired, and the stale token was resent
  // for 30 seconds while the server refused every attempt.
  it("mints instead of resending a token the sync server rejected as stale", async () => {
    const server = fakeServer(surfaceState());
    const session = await createSession({
      api: server,
      surface: joinSurface({ surfaceOpen: true, documentId: "wb_1" }),
    });
    session.setSurface(surfaceState());
    server.mintAccess.mockClear();

    await session.webSocketUri({ tokenRejected: false });
    expect(server.mintAccess).not.toHaveBeenCalled();

    await session.webSocketUri({ tokenRejected: true });
    expect(server.mintAccess).toHaveBeenCalledTimes(1);
    session.deactivate();
  });

  it("keeps a mounted canvas alive and never flips fatal when its JWT expires during a Worker outage or laptop sleep", async () => {
    const server = fakeServer(surfaceState());
    const session = await createSession({
      api: server,
      surface: joinSurface({ surfaceOpen: true, documentId: "wb_1" }),
    });
    session.setSurface(surfaceState());
    session.canvasStatusChanged("ready");
    session.canvasConnectionChanged("online");
    expect(session.getSnapshot()).toMatchObject({
      accessReady: true,
      view: "ready",
      documentId: "wb_1",
    });

    // Worker outage: every proactive refresh fails while the laptop sleeps past the 1-hour JWT expiry.
    server.failMints = Number.POSITIVE_INFINITY;
    await vi.advanceTimersByTimeAsync(65 * 60_000);

    // Canvas stays mounted (documentId/token/wsUrl preserved) and view stays "ready", never "fatal".
    expect(session.getSnapshot()).toMatchObject({
      accessReady: true,
      view: "ready",
      documentId: "wb_1",
    });
    expect(session.getSnapshot().token).toBeTruthy();
    expect(session.getSnapshot().wsUrl).toBe(URL_BASE);
    expect(server.mintAccess.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Once the Worker recovers, background refresh succeeds and replaces the expired token.
    const previousToken = session.getSnapshot().token;
    server.failMints = 0;
    await vi.advanceTimersByTimeAsync(35_000);
    expect(session.getSnapshot().token).toBeTruthy();
    expect(session.getSnapshot().token).not.toBe(previousToken);
    expect(session.getSnapshot().view).toBe("ready");
    session.deactivate();
  });

  it("refuses webSocketUri when the board switched away from the mounted canvas documentId", async () => {
    const server = fakeServer(surfaceState({ whiteboardId: "wb_2", revision: 2 }));
    const session = await createSession({
      api: server,
      surface: joinSurface({ surfaceOpen: true, documentId: "wb_1" }),
    });
    session.setSurface(surfaceState({ whiteboardId: "wb_1", revision: 1 }));

    // Server already moved to wb_2 before room metadata caught up on this client.
    await expect(
      session.webSocketUri({ tokenRejected: true }, "wb_1"),
    ).rejects.toThrow("Whiteboard token document mismatch");
    session.deactivate();
  });

  it("keeps the board mounted in the background across Talk and back, then unmounts when closed (C2)", async () => {
    const server = fakeServer(surfaceState());
    const session = await createSession({
      api: server,
      surface: joinSurface({ surfaceOpen: true, documentId: "wb_1" }),
    });
    session.setSurface(surfaceState());
    server.mintAccess.mockClear();
    session.canvasStatusChanged("ready");
    expect(session.getSnapshot()).toMatchObject({
      locallyVisible: true,
      canMount: true,
      view: "ready",
      documentId: "wb_1",
    });

    // Switching to Talk hides the board locally without unmounting it or resetting canvas readiness.
    session.showTalk();
    expect(session.getSnapshot()).toMatchObject({
      sharedSurfaceOpen: true,
      locallyVisible: false,
      canMount: true,
      view: "idle",
      documentId: "wb_1",
    });

    // Proactive refresh continues while mounted in the background.
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(server.mintAccess).toHaveBeenCalledTimes(1);

    // Switching back to Board resumes immediately as "ready" with no loading spinner or remount.
    await session.showBoard();
    expect(session.getSnapshot()).toMatchObject({
      locallyVisible: true,
      canMount: true,
      view: "ready",
      documentId: "wb_1",
    });

    // Closing the shared surface unmounts the canvas cleanly.
    await session.hideOrClose();
    expect(session.getSnapshot()).toMatchObject({
      sharedSurfaceOpen: false,
      locallyVisible: false,
      canMount: false,
    });
    session.deactivate();
  });

  it("times out a stalled openShared() on first open and reopen instead of spinning forever (C6)", async () => {
    // 1) First open (surface.whiteboardId === null): stalled writeSurface(true) hits OPEN_TIMEOUT_MS.
    const server1 = fakeServer(surfaceState({ open: false, whiteboardId: null, revision: 0, openRevision: 0 }));
    server1.writeSurface.mockImplementationOnce(() => new Promise(() => {}));
    const session1 = await createSession({ api: server1 });
    void session1.openShared();
    expect(session1.getSnapshot()).toMatchObject({ locallyVisible: true, view: "loading", canMount: false });

    await vi.advanceTimersByTimeAsync(OPEN_TIMEOUT_MS);
    expect(session1.getSnapshot()).toMatchObject({ locallyVisible: true, view: "fatal", canMount: false });

    // Dismissing clears the failed open so the user can retry cleanly.
    session1.dismiss();
    expect(session1.getSnapshot()).toMatchObject({ locallyVisible: false, view: "idle" });
    await session1.showBoard();
    await vi.advanceTimersByTimeAsync(0);
    expect(session1.getSnapshot()).toMatchObject({ sharedSurfaceOpen: true, accessReady: true, canMount: true });
    session1.deactivate();

    // 2) Reopen (surface.whiteboardId !== null, mintFailures === 0): stalled writeSurface(true) also times out.
    const server2 = fakeServer(surfaceState({ open: false, whiteboardId: "wb_1", revision: 2, openRevision: 1 }));
    server2.writeSurface.mockImplementationOnce(() => new Promise(() => {}));
    const session2 = await createSession({ api: server2 });
    session2.setSurface(server2.surface());
    void session2.openShared();
    expect(session2.getSnapshot()).toMatchObject({ locallyVisible: true, view: "loading" });

    await vi.advanceTimersByTimeAsync(OPEN_TIMEOUT_MS);
    expect(session2.getSnapshot()).toMatchObject({ locallyVisible: true, view: "fatal" });

    // Late room metadata confirming open still recovers automatically.
    const reopened = surfaceState({ open: true, whiteboardId: "wb_1", revision: 3, openRevision: 3 });
    server2.setSurface(reopened);
    session2.setSurface(reopened);
    await vi.advanceTimersByTimeAsync(0);
    expect(session2.getSnapshot()).toMatchObject({ sharedSurfaceOpen: true, accessReady: true, view: "loading" });
    session2.deactivate();
  });

  it("resets canvas state on rapid A -> B -> A switches so a remounting or expired canvas A never claims ready (N3-9)", async () => {
    const server = fakeServer(surfaceState({ whiteboardId: "wb_A", revision: 1 }));
    const session = await createSession({
      api: server,
      canModerate: false,
      surface: joinSurface({ surfaceOpen: true, documentId: "wb_A" }),
    });
    session.setSurface(surfaceState({ whiteboardId: "wb_A", revision: 1 }));
    session.canvasStatusChanged("ready");
    expect(session.getSnapshot()).toMatchObject({ view: "ready", documentId: "wb_A" });

    // Hold B's mint so it doesn't finish before switching back to A.
    let resolveMint!: (value: Awaited<ReturnType<WhiteboardSessionApi["mintAccess"]>>) => void;
    server.mintAccess.mockImplementationOnce(
      () => new Promise((resolve) => { resolveMint = resolve; }),
    );
    // Rapid switch A -> B -> A while B's mint is still in flight.
    session.setSurface(surfaceState({ whiteboardId: "wb_B", revision: 2 }));
    expect(session.getSnapshot()).toMatchObject({ accessReady: false, canMount: false });

    session.setSurface(surfaceState({ whiteboardId: "wb_A", revision: 3 }));
    // Canvas A was unmounted on the switch to B, so it must start in "loading", never falsely "ready".
    expect(session.getSnapshot()).toMatchObject({
      accessReady: true,
      canMount: true,
      documentId: "wb_A",
      view: "loading",
    });

    resolveMint({ token: token("wb_B"), whiteboardUrl: URL_BASE, documentId: "wb_B", documentTitle: "B" });
    await vi.advanceTimersByTimeAsync(0);
    session.deactivate();
  });

  it("does not reuse an expired token for A via stale canvasDocumentId after A -> B -> A (N3-9)", async () => {
    const server = fakeServer(surfaceState({ whiteboardId: "wb_A", revision: 1 }));
    const session = await createSession({
      api: server,
      canModerate: false,
      surface: joinSurface({ surfaceOpen: true, documentId: "wb_A" }),
    });
    session.setSurface(surfaceState({ whiteboardId: "wb_A", revision: 1 }));
    session.canvasStatusChanged("ready");
    server.failMints = Number.POSITIVE_INFINITY;

    // Let A's token expire while A is mounted (proactive refresh fails).
    await vi.advanceTimersByTimeAsync(65 * 60_000);
    expect(session.getSnapshot()).toMatchObject({ accessReady: true, view: "ready", documentId: "wb_A" });

    // Switch to B (unmounts A and clears canvasDocumentId), then immediately back to A.
    server.setSurface(surfaceState({ whiteboardId: "wb_A", revision: 3 }));
    session.setSurface(surfaceState({ whiteboardId: "wb_B", revision: 2 }));
    session.setSurface(surfaceState({ whiteboardId: "wb_A", revision: 3 }));

    // Expired token must NOT satisfy accessReady after A unmounted.
    expect(session.getSnapshot()).toMatchObject({ accessReady: false, canMount: false });
    session.deactivate();
  });
});

describe("WhiteboardSession on a browser clock set to the wrong hour", () => {
  it("opens the board and mints once, whichever way the clock is off", async () => {
    for (const skewMs of [2 * 3_600_000, -2 * 3_600_000]) {
      const serverNow = Date.UTC(2026, 10, 11, 15);
      vi.setSystemTime(serverNow + skewMs);
      const mintAccess = vi.fn(async () => ({
        token: token("wb_1", serverNow),
        whiteboardUrl: URL_BASE,
        documentId: "wb_1",
        documentTitle: "Board",
      }));
      const session = await createSession({ api: { mintAccess, writeSurface: vi.fn() } });
      session.setSurface(surfaceState());
      await vi.advanceTimersByTimeAsync(10_000);

      expect(session.getSnapshot()).toMatchObject({ accessReady: true, documentId: "wb_1" });
      expect(mintAccess).toHaveBeenCalledTimes(1);
      session.deactivate();
    }
  });
});

describe("WhiteboardSession timers", () => {
  it("does not spin once a deadline has passed", async () => {
    const server = fakeServer();
    server.failMints = Number.POSITIVE_INFINITY;
    const session = await createSession({ api: server });
    await session.openShared();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(session.getSnapshot().view).toBe("fatal");

    // Past the access deadline, the session wakes only for the next retry.
    const passes = vi.spyOn(session as unknown as { converge: () => void }, "converge");
    await vi.advanceTimersByTimeAsync(500);
    expect(passes.mock.calls.length).toBeLessThanOrEqual(1);
    session.deactivate();
  });

  describe("a mint that lands late or never", () => {
    function heldMints() {
      const answers: Array<(documentId: string) => void> = [];
      const api: WhiteboardSessionApi = {
        mintAccess: vi.fn(() => new Promise<Awaited<ReturnType<WhiteboardSessionApi["mintAccess"]>>>((resolve) => {
          answers.push((documentId) =>
            resolve({ token: token(documentId), whiteboardUrl: URL_BASE, documentId, documentTitle: "Board" }));
        })),
        writeSurface: vi.fn(),
      };
      return { api, answers };
    }

    it("mints again as soon as an answer lands for a board the meeting has left", async () => {
      const { api, answers } = heldMints();
      const session = await createSession({ api, canModerate: false });
      session.setSurface(surfaceState({ whiteboardId: "wb_1", revision: 1 }));
      await vi.advanceTimersByTimeAsync(1_000);
      session.setSurface(surfaceState({ whiteboardId: "wb_2", revision: 2 }));
      answers[0]("wb_1");
      await vi.advanceTimersByTimeAsync(0);
      expect(api.mintAccess).toHaveBeenCalledTimes(2);

      answers[1]("wb_2");
      await vi.advanceTimersByTimeAsync(0);
      expect(session.getSnapshot()).toMatchObject({ accessReady: true, documentId: "wb_2" });
      session.deactivate();
    });

    it("still mints again when that answer lands after the access deadline", async () => {
      const { api, answers } = heldMints();
      const session = await createSession({ api, canModerate: false });
      session.setSurface(surfaceState({ whiteboardId: "wb_1", revision: 1 }));
      await vi.advanceTimersByTimeAsync(9_000);
      session.setSurface(surfaceState({ whiteboardId: "wb_2", revision: 2 }));
      answers[0]("wb_1");
      await vi.advanceTimersByTimeAsync(0);
      expect(api.mintAccess).toHaveBeenCalledTimes(2);
      session.deactivate();
    });

    it("reports a mint that never answers as failed, and tries again", async () => {
      const { api } = heldMints();
      const session = await createSession({ api, canModerate: false });
      session.setSurface(surfaceState({ whiteboardId: "wb_1", revision: 1 }));
      await vi.advanceTimersByTimeAsync(MINT_TIMEOUT_MS + 1);
      expect(session.getSnapshot().view).toBe("fatal");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(api.mintAccess).toHaveBeenCalledTimes(2);
      session.deactivate();
    });
  });

  it("stays hidden when hideLocally runs while openShared is in flight, clears fatal on remote close, and resets mint backoff on board switch", async () => {
    let finishOpen!: (value: MeetingSurfaceState) => void;
    const server = fakeServer(surfaceState({ open: false, whiteboardId: "wb_1", revision: 1, openRevision: 1 }));
    server.writeSurface.mockImplementationOnce(
      () => new Promise<MeetingSurfaceState>((resolve) => { finishOpen = resolve; }),
    );
    const session = await createSession({ api: server });
    session.setSurface(surfaceState({ open: false, whiteboardId: "wb_1", revision: 1, openRevision: 1 }));

    // 1. User starts opening, then switches back to Talk before writeSurface resolves
    const opening = session.openShared();
    session.showTalk();
    finishOpen(surfaceState({ open: true, whiteboardId: "wb_1", revision: 2, openRevision: 2 }));
    await opening;
    await vi.advanceTimersByTimeAsync(0);
    expect(session.getSnapshot().locallyVisible).toBe(false);

    // 2. Remote close clears an open-stall fatal state immediately
    server.writeSurface.mockImplementationOnce(() => new Promise<MeetingSurfaceState>(() => {}));
    session.setSurface(surfaceState({ open: false, whiteboardId: "wb_1", revision: 3, openRevision: 2 }));
    void session.openShared();
    await vi.advanceTimersByTimeAsync(OPEN_TIMEOUT_MS + 1);
    expect(session.getSnapshot().view).toBe("fatal");
    session.setSurface(surfaceState({ open: false, whiteboardId: "wb_1", revision: 4, openRevision: 2 }));
    expect(session.getSnapshot().view).toBe("idle");

    // 3. Switching to wb_2 resets mint backoff from wb_1 failures and mints immediately
    server.failMints = 3;
    session.setSurface(surfaceState({ open: true, whiteboardId: "wb_1", revision: 5, openRevision: 5 }));
    await vi.advanceTimersByTimeAsync(0);
    const callsBeforeSwitch = server.mintAccess.mock.calls.length;
    server.failMints = 0;
    server.setSurface(surfaceState({ open: true, whiteboardId: "wb_2", revision: 6, openRevision: 5 }));
    session.setSurface(surfaceState({ open: true, whiteboardId: "wb_2", revision: 6, openRevision: 5 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(server.mintAccess.mock.calls.length).toBeGreaterThan(callsBeforeSwitch);
    expect(session.getSnapshot()).toMatchObject({ accessReady: true, documentId: "wb_2" });
    session.deactivate();
  });

  it("clears hiddenPendingOpen when an in-flight openShared fails so a later remote open is shown", async () => {
    let rejectOpen!: (error: unknown) => void;
    const server = fakeServer(surfaceState({ open: false, whiteboardId: "wb_1", revision: 1, openRevision: 1 }));
    server.writeSurface.mockImplementationOnce(
      () => new Promise<MeetingSurfaceState>((_resolve, reject) => { rejectOpen = reject; }),
    );
    const session = await createSession({ api: server });
    session.setSurface(surfaceState({ open: false, whiteboardId: "wb_1", revision: 1, openRevision: 1 }));

    const opening = session.openShared();
    session.showTalk();
    rejectOpen(new Error("network failed"));
    await expect(opening).rejects.toThrow("network failed");

    // Another moderator later opens a board: it must be shown rather than stuck hidden.
    session.setSurface(surfaceState({ open: true, whiteboardId: "wb_1", revision: 2, openRevision: 2 }));
    expect(session.getSnapshot().locallyVisible).toBe(true);
    session.deactivate();
  });
});

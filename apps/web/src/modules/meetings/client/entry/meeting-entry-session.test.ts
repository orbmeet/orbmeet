import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionError, DisconnectReason } from "livekit-client";
import type { JoinMeetingResult, JoinResult } from "@/modules/meetings/contract/types";
import type { PreJoinSubmission } from "@/modules/meetings/client/types";
import {
  AUTO_REJOIN_DELAYS_MS,
  MeetingEntrySession,
  type MeetingJoinRequest,
} from "./meeting-entry-session";

// ── Harness ──────────────────────────────────────────────────────────────────

let generation = 0;

function access(overrides: Partial<JoinResult> = {}): JoinResult {
  generation += 1;
  return {
    token: `token-${generation}`,
    serverUrl: "wss://node-a.test",
    roomName: "room",
    meetingId: "meeting-1",
    meetingStartedAtMs: 0,
    serverNowMs: 0,
    connectionId: `connection-${generation}`,
    admissionId: "admission-1",
    participantName: "Ada",
    ...overrides,
  } as JoinResult;
}

const joined = (result: JoinResult = access()): JoinMeetingResult => ({ state: "joined", result });
const blocked = (code: string, retryable: boolean): JoinMeetingResult => ({
  state: "blocked",
  code,
  message: code,
  retryable,
});
const waitingForApproval = (admissionId = "admission-w"): JoinMeetingResult => ({
  state: "waiting",
  reason: "approval",
  message: "Waiting",
  admissionId,
  meetingId: "meeting-1",
});

interface PendingJoin {
  request: MeetingJoinRequest;
  resolve: (response: JoinMeetingResult) => void;
  reject: (error: unknown) => void;
}

function createHarness(options: { unsupported?: string } = {}) {
  const requests: PendingJoin[] = [];
  const releaseAccess = vi.fn(async () => undefined);
  let storedAdmissionId: string | undefined;
  let storedConnectionId: string | undefined;
  const admissionIds = {
    load: vi.fn(() => storedAdmissionId),
    persist: vi.fn((id: string) => {
      storedAdmissionId = id;
    }),
    clear: vi.fn(() => {
      storedAdmissionId = undefined;
    }),
  };
  const connectionIds = {
    persist: vi.fn((id: string) => {
      storedConnectionId = id;
    }),
    clear: vi.fn(() => {
      storedConnectionId = undefined;
    }),
  };
  const diagnostic = vi.fn();
  let online = true;
  const session = new MeetingEntrySession({
    joinMeeting: (request) =>
      new Promise<JoinMeetingResult>((resolve, reject) => {
        requests.push({ request, resolve, reject });
      }),
    releaseAccess,
    admissionIds,
    connectionIds,
    defaultDisplayName: () => "Guest",
    unsupportedBrowserReason: () => options.unsupported ?? null,
    isOnline: () => online,
    random: () => 0.5,
    diagnostic,
  });

  /** Answer the oldest unanswered request, then let the session react. */
  const answer = async (response: JoinMeetingResult | Error) => {
    const pending = requests.shift();
    if (!pending) throw new Error("No join request is waiting for an answer");
    if (response instanceof Error) pending.reject(response);
    else pending.resolve(response);
    await vi.advanceTimersByTimeAsync(0);
  };

  const connect = () => {
    const link = session.getSnapshot().link;
    if (!link) throw new Error("No link to connect");
    session.linkConnected(link.id);
    return link;
  };

  return {
    session,
    requests,
    releaseAccess,
    admissionIds,
    connectionIds,
    getStoredConnectionId: () => storedConnectionId,
    diagnostic,
    setStoredAdmissionId: (id: string | undefined) => {
      storedAdmissionId = id;
    },
    setOnline: (value: boolean) => {
      online = value;
    },
    answer,
    connect,
    snapshot: () => session.getSnapshot(),
  };
}

const submission: PreJoinSubmission = {
  audioEnabled: true,
  videoEnabled: true,
  audioDeviceId: "mic-1",
  videoDeviceId: "cam-1",
  captionLanguage: "de-DE",
  displayName: "Ada",
  bgMode: "none",
  bgImagePath: null,
};

async function joinAndConnect(h: ReturnType<typeof createHarness>) {
  h.session.submitPreJoin(submission);
  await vi.advanceTimersByTimeAsync(0);
  await h.answer(joined());
  return h.connect();
}

beforeEach(() => {
  vi.useFakeTimers();
  generation = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

// ── Joining ──────────────────────────────────────────────────────────────────

describe("joining", () => {
  it("goes from the pre-join screen to a connected room", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    expect(h.snapshot().phase).toBe("joining");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests[0].request).toMatchObject({ displayName: "Ada", captionLanguage: "de-DE" });

    await h.answer(joined(access({ admissionId: "admission-9" })));
    expect(h.snapshot().phase).toBe("connecting");
    expect(h.snapshot().link).toMatchObject({ token: "token-1" });
    expect(h.admissionIds.persist).toHaveBeenCalledWith("admission-9");

    h.connect();
    expect(h.snapshot().phase).toBe("connected");
  });

  it("reads the server's clock when its answer arrives, whenever the meeting view mounts", async () => {
    const h = createHarness();
    vi.setSystemTime(1_000_000);
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    // The server's clock reads 30 s ahead of this browser's.
    await h.answer(joined(access({ meetingStartedAtMs: 1_000_000, serverNowMs: 1_030_000 })));
    // Connecting, a compatibility retry, a "Reload view": none of it is the offset's business.
    await vi.advanceTimersByTimeAsync(25_000);
    h.connect();
    expect(h.snapshot().clock).toEqual({
      meetingStartedAtMs: 1_000_000,
      serverClockOffsetMs: 30_000,
      receivedAtMs: 1_000_000,
    });
  });

  it("refuses to start in a browser that cannot place calls", () => {
    const h = createHarness({ unsupported: "Open this in Chrome." });
    h.session.submitPreJoin(submission);
    expect(h.snapshot()).toMatchObject({ phase: "failed", failure: { message: "Open this in Chrome." } });
    expect(h.requests).toHaveLength(0);
  });

  it("ignores a second submission while the first is in progress", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
  });

  it("shows a final refusal with its code", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(blocked("MEETING_FULL", false));
    expect(h.snapshot()).toMatchObject({
      phase: "failed",
      failure: { code: "MEETING_FULL", message: "Meeting is full." },
    });
  });

  it("retries a passing refusal, then reports it once the schedule is spent", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    for (const delay of [1_000, 3_000, 7_000]) {
      await h.answer(blocked("MEDIA_UNAVAILABLE", true));
      expect(h.snapshot().phase).toBe("joining");
      await vi.advanceTimersByTimeAsync(delay);
    }
    await h.answer(blocked("MEDIA_UNAVAILABLE", true));
    expect(h.snapshot()).toMatchObject({ phase: "failed", failure: { code: "MEDIA_UNAVAILABLE" } });
  });

  it("retries a request that threw without reaching the endpoint", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(new Error("fetch failed"));
    expect(h.snapshot().phase).toBe("joining");
    await vi.advanceTimersByTimeAsync(1_000);
    await h.answer(joined());
    expect(h.snapshot().phase).toBe("connecting");
  });

  it("names every request of one first join with the same key, and none after", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    const key = h.requests[0].request.firstJoinKey;
    expect(key).toEqual(expect.any(String));
    // The answer is lost; the retry is the same first join.
    await h.answer(new Error("fetch failed"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.requests[0].request.firstJoinKey).toBe(key);
    await h.answer(joined());

    // Rejoining reconnects to the admission the server named.
    h.session.linkDisconnected(h.connect().id, DisconnectReason.SIGNAL_CLOSE);
    await vi.advanceTimersByTimeAsync(AUTO_REJOIN_DELAYS_MS[0]);
    expect(h.requests[0].request).toMatchObject({ reconnectAdmissionId: "admission-1", firstJoinKey: undefined });
  });

  it("starts a new first join once the admission it reconnected to is dropped", async () => {
    const h = createHarness();
    h.setStoredAdmissionId("stale");
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(blocked("FORBIDDEN", false));
    const first = h.requests[0].request.firstJoinKey;
    expect(first).toEqual(expect.any(String));
    await h.answer(waitingForApproval());
    await vi.advanceTimersByTimeAsync(5_000);
    await h.answer(blocked("MEETING_ADMISSION_DENIED", false));

    h.session.retry();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests[0].request.firstJoinKey).toEqual(expect.any(String));
    expect(h.requests[0].request.firstJoinKey).not.toBe(first);
  });

  it("drops a rejected stored admission id and asks again as a first-time joiner", async () => {
    const h = createHarness();
    h.setStoredAdmissionId("stale");
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests[0].request.reconnectAdmissionId).toBe("stale");
    await h.answer(blocked("FORBIDDEN", false));
    expect(h.admissionIds.clear).toHaveBeenCalled();
    expect(h.requests[0].request.reconnectAdmissionId).toBeUndefined();
    await h.answer(joined());
    expect(h.snapshot().phase).toBe("connecting");
  });

  it("ignores a stale timed-out FORBIDDEN after a newer retry already succeeded (S1-6)", async () => {
    const h = createHarness();
    h.setStoredAdmissionId("stale");
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    const attempt1 = h.requests.shift()!;

    // Attempt 1 times out at 25s, and Attempt 2 starts after 1s retry delay.
    await vi.advanceTimersByTimeAsync(25_000 + 1_000);
    expect(h.requests).toHaveLength(1);
    const attempt2 = h.requests.shift()!;

    // Attempt 2 succeeds with a fresh admission.
    attempt2.resolve(joined(access({ admissionId: "fresh-admission" })));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.snapshot().phase).toBe("connecting");
    h.admissionIds.clear.mockClear();

    // Late timed-out FORBIDDEN from Attempt 1 must NOT wipe fresh-admission or fire a third join.
    attempt1.resolve(blocked("FORBIDDEN", false));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.admissionIds.clear).not.toHaveBeenCalled();
    expect(h.requests).toHaveLength(0);
    expect(h.admissionIds.load()).toBe("fresh-admission");
  });

  it("does not mint duplicate firstJoinKeys across overlapping FORBIDDEN retries (S2-5)", async () => {
    const h = createHarness();
    h.setStoredAdmissionId("stale");
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    const attempt1 = h.requests.shift()!;

    // Attempt 1 times out and Attempt 2 also sends stale admission id.
    await vi.advanceTimersByTimeAsync(25_000 + 1_000);
    const attempt2 = h.requests.shift()!;
    expect(attempt2.request.reconnectAdmissionId).toBe("stale");

    // Attempt 1's late FORBIDDEN arrives first — ignored because Attempt 2 is latest.
    attempt1.resolve(blocked("FORBIDDEN", false));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(0);

    // Attempt 2's FORBIDDEN falls back once with a single firstJoinKey.
    attempt2.resolve(blocked("FORBIDDEN", false));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
    const fallback1 = h.requests.shift()!;
    expect(fallback1.request.firstJoinKey).toEqual(expect.any(String));

    // Even if storage somehow surfaces a stale admission again before the fallback wins,
    // the next FORBIDDEN fallback keeps the same firstJoinKey instead of duplicating lobby requests.
    h.setStoredAdmissionId("stale-again");
    fallback1.reject(new Error("network blip"));
    await vi.advanceTimersByTimeAsync(3_000);
    const attempt3 = h.requests.shift()!;
    attempt3.resolve(blocked("FORBIDDEN", false));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].request.firstJoinKey).toBe(fallback1.request.firstJoinKey);
  });

  it("falls back to in-memory admissionId for lobby polling and rejoin when sessionStorage is unavailable (N1-24)", async () => {
    const h = createHarness();
    // Simulate storage-restricted browser: persist is a no-op, load always returns undefined.
    h.admissionIds.load.mockImplementation(() => undefined);
    h.admissionIds.persist.mockImplementation(() => {});

    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(waitingForApproval("adm-in-memory"));
    expect(h.snapshot().lobby).toEqual({ reason: "approval", requestId: "adm-in-memory" });

    // Next lobby poll reuses the in-memory admissionId instead of creating a duplicate guest request.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.requests[0].request.reconnectAdmissionId).toBe("adm-in-memory");

    // Once admitted and connected, a transport disconnect also reuses the in-memory admissionId.
    await h.answer(joined(access({ admissionId: "adm-in-memory" })));
    const link = h.connect();
    h.session.linkDisconnected(link.id, DisconnectReason.SIGNAL_CLOSE);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests[0].request.reconnectAdmissionId).toBe("adm-in-memory");
  });

  it("releases an admitted answer that arrived without credentials", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(joined(access({ token: "" })));
    expect(h.snapshot().phase).toBe("failed");
    expect(h.releaseAccess).toHaveBeenCalledTimes(1);
  });
});

// ── Late and competing answers ───────────────────────────────────────────────

describe("late and competing answers", () => {
  it("adopts a timed-out request's late admission when nothing else has been admitted", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(h.snapshot().phase).toBe("joining");

    await h.answer(joined());
    expect(h.snapshot().phase).toBe("connecting");
    expect(h.releaseAccess).not.toHaveBeenCalled();
  });

  it("releases a late admission once a newer request has been adopted", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(25_000 + 1_000);
    expect(h.requests).toHaveLength(2);

    const [first, second] = h.requests.splice(0, 2);
    second.resolve(joined(access({ connectionId: "connection-new" })));
    await vi.advanceTimersByTimeAsync(0);
    const adopted = h.snapshot().link;

    first.resolve(joined(access({ connectionId: "connection-old" })));
    await vi.advanceTimersByTimeAsync(0);

    expect(h.snapshot().link).toBe(adopted);
    expect(h.releaseAccess).toHaveBeenCalledWith({ meetingId: "meeting-1", connectionId: "connection-old" });
  });

  it("releases an older request's admission even when it arrives first (review bug #2)", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(25_000 + 1_000);
    const [first, second] = h.requests.splice(0, 2);
    expect(first.request.clientAttemptId).not.toBe(second.request.clientAttemptId);

    first.resolve(joined(access({ connectionId: "connection-old", token: "old" })));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.snapshot().link).toBeNull();
    expect(h.releaseAccess).toHaveBeenCalledWith({ meetingId: "meeting-1", connectionId: "connection-old" });

    second.resolve(joined(access({ connectionId: "connection-new", token: "new" })));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.snapshot().link?.token).toBe("new");
    expect(h.releaseAccess).toHaveBeenCalledTimes(1);
  });

  it("releases an admission that lands after the page stopped showing the session", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    h.session.deactivate();
    await h.answer(joined());
    expect(h.releaseAccess).toHaveBeenCalledTimes(1);
  });

  it("carries on a join when the page is shown again before its answer lands", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    h.session.deactivate();
    h.session.activate();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(2);

    // The answer to the request from before is released, not adopted.
    await h.answer(joined(access({ connectionId: "connection-old" })));
    expect(h.releaseAccess).toHaveBeenCalledWith({ meetingId: "meeting-1", connectionId: "connection-old" });
    expect(h.snapshot().phase).toBe("joining");

    await h.answer(joined(access({ token: "new" })));
    expect(h.snapshot()).toMatchObject({ phase: "connecting", link: { token: "new" } });
  });

  it("keeps a wait between requests to its schedule, hidden or not", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(blocked("MEDIA_UNAVAILABLE", true));
    // The second request is due a second after the first failed.
    await vi.advanceTimersByTimeAsync(400);
    h.session.deactivate();
    await vi.advanceTimersByTimeAsync(300);
    h.session.activate();

    await vi.advanceTimersByTimeAsync(299);
    expect(h.requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.requests).toHaveLength(1);
    await h.answer(joined());
    expect(h.snapshot().phase).toBe("connecting");
  });

  it("sends a request that fell due while hidden as soon as it is shown again", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(blocked("MEDIA_UNAVAILABLE", true));
    h.session.deactivate();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.requests).toHaveLength(0);
    h.session.activate();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
    await h.answer(joined());
    expect(h.snapshot().phase).toBe("connecting");
  });

  it("does nothing while hidden, and resumes nothing for a page that was idle", async () => {
    const h = createHarness();
    h.session.deactivate();
    h.session.submitPreJoin(submission);
    h.session.activate();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.requests).toEqual([]);
    expect(h.snapshot().phase).toBe("prejoin");
  });

  it("ignores events from a connection the session has moved past", async () => {
    const h = createHarness();
    const oldLink = await joinAndConnect(h);
    h.session.linkDisconnected(oldLink.id, undefined);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(joined());

    h.session.linkDisconnected(oldLink.id, DisconnectReason.DUPLICATE_IDENTITY);
    expect(h.snapshot().phase).toBe("connecting");
  });
});

// ── The lobby ────────────────────────────────────────────────────────────────

describe("the lobby", () => {
  it("waits for approval and polls until admitted", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(waitingForApproval("admission-w"));
    expect(h.snapshot()).toMatchObject({
      phase: "prejoin",
      lobby: { reason: "approval", requestId: "admission-w" },
    });
    expect(h.admissionIds.persist).toHaveBeenCalledWith("admission-w");

    await vi.advanceTimersByTimeAsync(5_000);
    await h.answer(waitingForApproval("admission-w"));
    await vi.advanceTimersByTimeAsync(5_000);
    await h.answer(joined());
    expect(h.snapshot()).toMatchObject({ phase: "connecting", lobby: null });
    // The wait is reported once, not on every poll.
    expect(h.diagnostic.mock.calls.filter(([event]) => event === "admission_pending")).toHaveLength(1);
  });

  it("keeps polling once the page is shown again", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(waitingForApproval());
    h.session.deactivate();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.requests).toHaveLength(0);

    h.session.activate();
    await vi.advanceTimersByTimeAsync(5_000);
    await h.answer(joined());
    expect(h.snapshot()).toMatchObject({ phase: "connecting", lobby: null });
  });

  it("stays in the lobby through passing failures, polling more slowly", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(waitingForApproval());
    await vi.advanceTimersByTimeAsync(5_000);
    await h.answer(blocked("RATE_LIMITED", true));
    expect(h.snapshot().phase).toBe("prejoin");

    await vi.advanceTimersByTimeAsync(9_999);
    expect(h.requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.requests).toHaveLength(1);
  });

  it("leaves the lobby for a denial and forgets the admission", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(waitingForApproval());
    await vi.advanceTimersByTimeAsync(5_000);
    await h.answer(blocked("MEETING_ADMISSION_DENIED", false));
    expect(h.snapshot()).toMatchObject({ phase: "failed", failure: { code: "MEETING_ADMISSION_DENIED" } });
    expect(h.admissionIds.clear).toHaveBeenCalled();
  });

  it("joins with the choices made while waiting, including updated guest display name", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(waitingForApproval());
    h.session.updateLobbyChoices({
      ...submission,
      displayName: "Updated Guest Name",
      videoEnabled: false,
      captionLanguage: "fr-FR",
    });
    expect(h.session.captionLanguage).toBe("fr-FR");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.requests[0].request.captionLanguage).toBe("fr-FR");
    expect(h.requests[0].request.displayName).toBe("Updated Guest Name");
  });
});

// ── Recovery ─────────────────────────────────────────────────────────────────

describe("recovery after losing an established connection", () => {
  it("rejoins immediately after losing a connection", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, undefined);
    expect(h.snapshot()).toMatchObject({ phase: "recovering", link: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
  });

  it("names the connection it lost, and stops when the participant moved to another device", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    const lost = h.snapshot().access?.connectionId;
    h.session.linkDisconnected(link.id, undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests[0].request.replacesConnectionId).toBe(lost);
    // The server saw the phone's join take this connection over.
    await h.answer(blocked("MEETING_OPEN_ELSEWHERE", false));
    expect(h.snapshot()).toMatchObject({ phase: "failed", failure: { code: "MEETING_OPEN_ELSEWHERE" } });
  });

  it("names the rejoin's own connection when that one fails before connecting", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    const lost = h.snapshot().access?.connectionId;
    h.session.linkDisconnected(link.id, undefined);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(joined());
    const rejoin = h.snapshot().access?.connectionId;
    expect(rejoin).not.toBe(lost);
    // It reached the room, which ended `lost` as superseded by it, then broke.
    h.session.linkError(h.snapshot().link!.id, new Error("could not establish pc connection"));
    await vi.advanceTimersByTimeAsync(AUTO_REJOIN_DELAYS_MS[1]);
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].request.replacesConnectionId).toBe(rejoin);
  });

  it("keeps the conversation through the rejoin, and starts a new stay without it", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.conversation.add({
      type: "chat", id: "m1", participant: "user:rafi", userName: "Rafi", text: "the dial-in is 4417", sentAt: 1, fromSelf: false,
    });
    h.session.linkDisconnected(link.id, undefined);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(joined());
    h.connect();
    expect(h.session.conversation.getSnapshot().messages.map((message) => message.text)).toEqual(["the dial-in is 4417"]);

    h.session.beginLeave();
    h.session.retry();
    h.session.submitPreJoin(submission);
    expect(h.session.conversation.getSnapshot().messages).toEqual([]);
  });

  it("rejoins when LiveKit disconnected a frozen page itself, without blaming the node", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    // LiveKit's own `freeze` handler, or a page entering the back/forward
    // cache: the participant asked for nothing.
    h.session.linkDisconnected(link.id, DisconnectReason.CLIENT_INITIATED);
    expect(h.snapshot()).toMatchObject({ phase: "recovering", link: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
  });

  it("does not rejoin a meeting the participant is leaving", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.beginLeave();
    h.session.linkDisconnected(link.id, DisconnectReason.CLIENT_INITIATED);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.requests).toHaveLength(0);
    expect(h.snapshot().phase).toBe("leaving");
  });

  it("carries on recovering once the page is shown again", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, undefined);
    h.session.deactivate();
    h.session.activate();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
    await h.answer(joined());
    expect(h.snapshot().phase).toBe("connecting");
  });

  it("keeps retrying a passing refusal instead of failing on the first one", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, undefined);
    await vi.advanceTimersByTimeAsync(0);

    await h.answer(blocked("MEDIA_UNAVAILABLE", true));
    expect(h.snapshot().phase).toBe("recovering");
    await vi.advanceTimersByTimeAsync(AUTO_REJOIN_DELAYS_MS[1]);
    await h.answer(blocked("CONFLICT", true));
    expect(h.snapshot().phase).toBe("recovering");
    await vi.advanceTimersByTimeAsync(AUTO_REJOIN_DELAYS_MS[2]);
    await h.answer(joined());
    expect(h.snapshot().phase).toBe("connecting");
  });

  it("rejoins as soon as the page that lost the connection is shown again", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, undefined);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(blocked("MEDIA_UNAVAILABLE", true));
    await vi.advanceTimersByTimeAsync(AUTO_REJOIN_DELAYS_MS[1]);
    await h.answer(blocked("MEDIA_UNAVAILABLE", true));

    // Back from another tab with the next request seconds away: send it now.
    h.session.pageShown();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
    await h.answer(joined());
    expect(h.snapshot().phase).toBe("connecting");
  });

  it("does not hurry a first join or an answer already on its way", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(blocked("MEDIA_UNAVAILABLE", true));
    h.session.pageShown();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(0);

    const link = await (async () => {
      await vi.advanceTimersByTimeAsync(AUTO_REJOIN_DELAYS_MS[1]);
      await h.answer(joined());
      const connected = h.connect();
      h.session.linkConnected(connected.id);
      return connected;
    })();
    h.session.linkDisconnected(link.id, undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
    h.session.pageShown();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
  });

  it("spends no rejoin attempt while offline, and carries on when the network returns", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.setOnline(false);
    h.session.linkDisconnected(link.id, undefined);

    // Longer than the whole schedule: nothing is sent, nothing gives up.
    await vi.advanceTimersByTimeAsync(AUTO_REJOIN_DELAYS_MS.reduce<number>((sum, delay) => sum + delay, 0) * 2);
    expect(h.requests).toHaveLength(0);
    expect(h.snapshot().phase).toBe("recovering");

    h.setOnline(true);
    h.session.networkRestored();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
    await h.answer(joined());
    expect(h.snapshot().phase).toBe("connecting");
  });

  it("spends no removal recheck while offline, and asks when the network returns", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.setOnline(false);
    h.session.linkDisconnected(link.id, DisconnectReason.PARTICIPANT_REMOVED);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.requests).toHaveLength(0);
    expect(h.snapshot().phase).not.toBe("failed");

    h.setOnline(true);
    h.session.networkRestored();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
  });

  it("keeps a recovery's whole schedule through pauses while offline", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);

    // The network goes, and the view is paused and resumed while it is gone.
    h.setOnline(false);
    for (let pause = 0; pause < 10; pause++) {
      h.session.deactivate();
      h.session.activate();
    }
    h.requests.length = 0;
    h.setOnline(true);
    h.session.networkRestored();
    await vi.advanceTimersByTimeAsync(0);

    // Every rejoin of the schedule is still there to be spent.
    let sent = 0;
    while (h.requests.length > 0 && sent < 20) {
      sent += 1;
      await h.answer(blocked("MEDIA_UNAVAILABLE", true));
      await vi.advanceTimersByTimeAsync(Math.max(...AUTO_REJOIN_DELAYS_MS));
    }
    expect(sent).toBe(AUTO_REJOIN_DELAYS_MS.length);
  });

  it("gives up after the whole schedule and releases the unused access", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, undefined);
    for (const delay of AUTO_REJOIN_DELAYS_MS.slice(1)) {
      await vi.advanceTimersByTimeAsync(0);
      await h.answer(blocked("MEDIA_UNAVAILABLE", true));
      await vi.advanceTimersByTimeAsync(delay);
    }
    await h.answer(blocked("MEDIA_UNAVAILABLE", true));
    expect(h.snapshot()).toMatchObject({
      phase: "failed",
      failure: { message: "Disconnected from meeting. Please rejoin." },
    });
    expect(h.releaseAccess).toHaveBeenCalledTimes(1);
  });

  it("continues the same schedule when a rejoined connection fails to connect", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, undefined);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(joined());
    const retried = h.snapshot().link!;
    h.session.linkError(retried.id, new Error("pc failed"));
    expect(h.snapshot().phase).toBe("recovering");

    await vi.advanceTimersByTimeAsync(AUTO_REJOIN_DELAYS_MS[1] - 1);
    expect(h.requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.requests).toHaveLength(1);
  });

  it("starts a full schedule again after reconnecting", async () => {
    const h = createHarness();
    let link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, undefined);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(blocked("MEDIA_UNAVAILABLE", true));
    await vi.advanceTimersByTimeAsync(AUTO_REJOIN_DELAYS_MS[1]);
    await h.answer(joined());
    link = h.connect();

    h.session.linkDisconnected(link.id, undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
  });

  it("ends on the error screen for a duplicate identity", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, DisconnectReason.DUPLICATE_IDENTITY);
    expect(h.snapshot()).toMatchObject({
      phase: "failed",
      failure: { message: "This meeting is open in another tab or device." },
    });
    expect(h.releaseAccess).not.toHaveBeenCalled();
  });

  it("verifies via the join endpoint when the room is deleted, ending if ended and moving if relocated (O1-3)", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, DisconnectReason.ROOM_DELETED);
    expect(h.snapshot()).toMatchObject({ phase: "recovering", link: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests[0].request.resumeMeetingId).toBe("meeting-1");
    await h.answer(blocked("MEETING_ENDED", false));
    expect(h.snapshot()).toMatchObject({ phase: "ended", link: null });
    expect(h.snapshot().access?.meetingId).toBe("meeting-1");

    // When the abandoned room was deleted on an old media node after failover,
    // the join endpoint admits the participant onto the new media node instead.
    const h2 = createHarness();
    const link2 = await joinAndConnect(h2);
    h2.session.linkDisconnected(link2.id, DisconnectReason.ROOM_DELETED);
    await vi.advanceTimersByTimeAsync(0);
    await h2.answer(joined(access({ serverUrl: "wss://node-b.test" })));
    expect(h2.snapshot()).toMatchObject({
      phase: "connecting",
      link: { serverUrl: "wss://node-b.test" },
    });
  });

  it("recovers immediately when the signal server is unreachable", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(joined());
    const link = h.snapshot().link!;
    h.session.linkError(link.id, ConnectionError.serverUnreachable("no signal"));
    expect(h.snapshot()).toMatchObject({ phase: "recovering", link: null });
  });

  it("ignores a cancelled connect", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(joined());
    const link = h.snapshot().link!;
    h.session.linkError(link.id, ConnectionError.cancelled("unmounted"));
    expect(h.snapshot().link).toBe(link);
  });
});

describe("removal by the server", () => {
  it("asks the join endpoint why, and shows its answer", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, DisconnectReason.PARTICIPANT_REMOVED);
    expect(h.snapshot().phase).toBe("recovering");
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(blocked("PLAN_LIMIT_REACHED", false));
    expect(h.snapshot()).toMatchObject({ phase: "failed", failure: { code: "PLAN_LIMIT_REACHED" } });
  });

  it("names the connection it lost, and stops when another tab took it over", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    const lost = h.snapshot().access?.connectionId;
    h.session.linkDisconnected(link.id, DisconnectReason.PARTICIPANT_REMOVED);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests[0].request.replacesConnectionId).toBe(lost);
    await h.answer(blocked("MEETING_OPEN_ELSEWHERE", false));
    expect(h.snapshot()).toMatchObject({ phase: "failed", failure: { code: "MEETING_OPEN_ELSEWHERE" } });
  });

  it("names the meeting it was in, and takes its end as the end", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, DisconnectReason.PARTICIPANT_REMOVED);
    await vi.advanceTimersByTimeAsync(0);
    // The server must never answer with the link's next meeting.
    expect(h.requests[0].request.resumeMeetingId).toBe("meeting-1");
    await h.answer(blocked("MEETING_ENDED", false));
    expect(h.snapshot()).toMatchObject({ phase: "ended", access: { meetingId: "meeting-1" } });
  });

  it("takes an end heard while recovering a lost connection as the end", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, DisconnectReason.SIGNAL_CLOSE);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests[0].request.resumeMeetingId).toBe("meeting-1");
    await h.answer(blocked("MEETING_ENDED", false));
    expect(h.snapshot().phase).toBe("ended");
  });

  it("does not name a meeting on a first join", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests[0].request.resumeMeetingId).toBeUndefined();
  });

  it("rechecks each of two removals far apart in one meeting", async () => {
    const h = createHarness();
    let link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, DisconnectReason.PARTICIPANT_REMOVED);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(joined());
    link = h.connect();

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    h.session.linkDisconnected(link.id, DisconnectReason.PARTICIPANT_REMOVED);
    expect(h.snapshot().phase).toBe("recovering");
  });

  it("stops at a second removal right after a recheck", async () => {
    const h = createHarness();
    let link = await joinAndConnect(h);
    h.session.linkDisconnected(link.id, DisconnectReason.PARTICIPANT_REMOVED);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(joined());
    link = h.connect();

    h.session.linkDisconnected(link.id, DisconnectReason.PARTICIPANT_REMOVED);
    expect(h.snapshot()).toMatchObject({
      phase: "failed",
      failure: { message: "You were removed from the meeting." },
    });
  });
});

// ── Leaving and ending ───────────────────────────────────────────────────────

describe("leaving and ending", () => {
  it("expects the disconnect that follows a leave", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.beginLeave();
    h.session.linkDisconnected(link.id, DisconnectReason.PARTICIPANT_REMOVED);
    expect(h.snapshot().phase).toBe("leaving");
    expect(h.requests).toHaveLength(0);
  });

  it("lets a participant's own leave win over a meeting-ended notice", async () => {
    const h = createHarness();
    await joinAndConnect(h);
    h.session.beginLeave();
    h.session.meetingEnded();
    expect(h.snapshot().phase).toBe("leaving");
  });

  it("returns to the pre-join screen on retry", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(blocked("NOT_FOUND", false));
    h.session.retry();
    expect(h.snapshot()).toMatchObject({ phase: "prejoin", failure: null, access: null });
    h.session.submitPreJoin(submission);
    expect(h.snapshot().phase).toBe("joining");
  });
});

// ── The participant's choices ────────────────────────────────────────────────

describe("the participant's choices across connections", () => {
  it("carries caption language chosen in the meeting into the rejoin", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.setCaptionLanguage("es-ES");

    h.session.linkDisconnected(link.id, undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests[0].request.captionLanguage).toBe("es-ES");
    expect(h.session.captionLanguage).toBe("es-ES");
  });

  it("merges token updates into the access without replacing the connection", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.session.accessUpdated({ token: "refreshed" });
    expect(h.snapshot().access?.token).toBe("refreshed");
    expect(h.snapshot().link).toBe(link);
  });
});

// ── Page visibility & bfcache recovery ───────────────────────────────────────

describe("pageShown and bfcache recovery (N2-5, N2-6/C5)", () => {
  it("resumes a recovery held offline when pageShown() fires after the network quietly returned (N2-5)", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    h.setOnline(false);
    h.session.linkDisconnected(link.id, undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(0);
    expect(h.snapshot().phase).toBe("recovering");

    // Still offline: pageShown() stays held and does not spend an attempt.
    h.session.pageShown();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(0);

    // Network returned without emitting `online`: returning to the tab sends immediately.
    h.setOnline(true);
    h.session.pageShown();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
    await h.answer(joined());
    expect(h.snapshot().phase).toBe("connecting");
  });

  it("recovers cleanly on bfcache pageshow when pagehide disconnected a still-connecting room (N2-6/C5)", async () => {
    const h = createHarness();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(joined(access({ connectionId: "conn-1" })));
    const deadLink = h.snapshot().link!;
    expect(h.snapshot().phase).toBe("connecting");

    // `pagehide` (persisted=true) called room.disconnect() while connecting:
    // Cancelled + CLIENT_INITIATED (everConnected=false) are both ignored.
    h.session.linkError(deadLink.id, ConnectionError.cancelled("pagehide"));
    h.session.linkDisconnected(deadLink.id, DisconnectReason.CLIENT_INITIATED);
    expect(h.snapshot().phase).toBe("connecting");
    expect(h.snapshot().link).toBe(deadLink);

    // User returns from bfcache (`pageshow` with persisted=true): dead room is torn down and recovery runs.
    h.session.pageRestoredFromBfcache();
    expect(h.snapshot()).toMatchObject({ phase: "recovering", link: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0].request.replacesConnectionId).toBe("conn-1");

    await h.answer(joined(access({ connectionId: "conn-2" })));
    expect(h.snapshot().phase).toBe("connecting");
    expect(h.snapshot().link?.id).not.toBe(deadLink.id);
    h.connect();
    expect(h.snapshot().phase).toBe("connected");
  });

  it("recovers cleanly on bfcache pageshow when the session was connected or already recovering (N2-6/C5)", async () => {
    const h = createHarness();
    await joinAndConnect(h);
    expect(h.snapshot().phase).toBe("connected");

    // Even if `Disconnected` didn't transition before bfcache froze, pageshow restores recovery.
    h.session.pageRestoredFromBfcache();
    expect(h.snapshot()).toMatchObject({ phase: "recovering", link: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.requests).toHaveLength(1);
  });

  it("resets cleanly to prejoin on bfcache pageshow if the page was frozen in leaving phase", async () => {
    const h = createHarness();
    await joinAndConnect(h);
    h.session.beginLeave();
    expect(h.snapshot().phase).toBe("leaving");

    h.session.pageRestoredFromBfcache();
    expect(h.snapshot()).toMatchObject({ phase: "prejoin", link: null, access: null });
  });

  it("resets cleanly to prejoin on bfcache pageshow if the page was frozen in ended phase (no stuck spinner)", async () => {
    const h = createHarness();
    await joinAndConnect(h);
    h.session.meetingEnded();
    expect(h.snapshot().phase).toBe("ended");

    h.session.pageRestoredFromBfcache();
    expect(h.snapshot()).toMatchObject({ phase: "prejoin", link: null, access: null });
  });
});

describe("connectionId persistence, offline recovery exit, and server-anchored lobby expiry", () => {
  it("persists connectionId on adopt and clears it on leave, ended, and MEETING_OPEN_ELSEWHERE (r3 #11)", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    expect(h.getStoredConnectionId()).toBe("connection-1");

    // Takeover clears stored connectionId.
    h.session.linkDisconnected(link.id, DisconnectReason.PARTICIPANT_REMOVED);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer(blocked("MEETING_OPEN_ELSEWHERE", false));
    expect(h.getStoredConnectionId()).toBeUndefined();

    // Re-joining persists the new connectionId; beginLeave clears it.
    h.session.retry();
    await joinAndConnect(h);
    expect(h.getStoredConnectionId()).toBe("connection-2");
    h.session.beginLeave();
    expect(h.getStoredConnectionId()).toBeUndefined();

    // Ending also clears it.
    const h2 = createHarness();
    await joinAndConnect(h2);
    expect(h2.getStoredConnectionId()).toBe("connection-3");
    h2.session.meetingEnded();
    expect(h2.getStoredConnectionId()).toBeUndefined();
  });

  it("surfaces heldOffline on the snapshot while offline recovery pauses and exits cleanly via beginLeave (r3 #7)", async () => {
    const h = createHarness();
    const link = await joinAndConnect(h);
    expect(h.snapshot().heldOffline).toBe(false);

    h.setOnline(false);
    h.session.linkDisconnected(link.id, DisconnectReason.SIGNAL_CLOSE);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.snapshot()).toMatchObject({ phase: "recovering", heldOffline: true });
    expect(h.requests).toHaveLength(0);

    // Coming back online clears heldOffline and immediately sends the held request.
    h.setOnline(true);
    h.session.networkRestored();
    expect(h.snapshot()).toMatchObject({ phase: "recovering", heldOffline: false });
    expect(h.requests).toHaveLength(1);

    // Leaving while recovering cancels the episode and transitions cleanly to leaving.
    h.session.beginLeave();
    expect(h.snapshot()).toMatchObject({ phase: "leaving", heldOffline: false });
  });

  it("anchors lobby waitingExpiresAtMs to the server's expiresInMs across polls (r3 #14)", async () => {
    const h = createHarness();
    const baseNow = Date.now();
    h.session.submitPreJoin(submission);
    await vi.advanceTimersByTimeAsync(0);
    await h.answer({
      state: "waiting",
      reason: "approval",
      message: "Waiting",
      admissionId: "adm-ttl",
      meetingId: "meeting-1",
      expiresInMs: 120_000,
    });
    expect(h.snapshot().lobby).toEqual({
      reason: "approval",
      requestId: "adm-ttl",
      waitingExpiresAtMs: baseNow + 120_000,
    });
  });
});

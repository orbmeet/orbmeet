import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AGENT_HEALTH_URL, checkJournal, checkWorkerHealth, getTlsEndpoint } from "./healthcheck.js";
import { TranscriptJournal } from "./outbox/transcript-journal.js";
import {
  isUnhealthyTranscriptionConnection,
  readActiveTranscriptionConnectionStatuses,
  recordTranscriptionConnectionStatus,
  recordTranscriptionResultLoss,
  removeTranscriptionConnectionStatus,
  type TranscriptionConnectionStatus,
} from "./outbox/transcription-health.js";

describe("transcription health checks", () => {
  it("normalizes HTTPS and WSS endpoints", () => {
    expect(getTlsEndpoint("wss://livekit.example")).toEqual({
      host: "livekit.example",
      port: 443,
    });
    expect(getTlsEndpoint("https://api.example:8443/path")).toEqual({
      host: "api.example",
      port: 8443,
    });
  });

  it("rejects plaintext endpoints", () => {
    expect(() => getTlsEndpoint("http://api.example")).toThrow(
      "http: is not a TLS endpoint",
    );
  });

  it("probes the LiveKit agent root health endpoint and fails on 503", async () => {
    expect(new URL(AGENT_HEALTH_URL).pathname).toBe("/");

    let healthy = false;
    const requestedPaths: string[] = [];
    const server = createServer((req, res) => {
      requestedPaths.push(req.url ?? "");
      if (req.url === "/") {
        res.writeHead(healthy ? 200 : 503);
        res.end(healthy ? "OK" : "not connected to livekit");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ worker_type: "JT_PUBLISHER" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/`;
    try {
      await expect(checkWorkerHealth(url)).rejects.toThrow("503: not connected to livekit");
      healthy = true;
      await expect(checkWorkerHealth(url)).resolves.toBeUndefined();
      expect(requestedPaths).toEqual(["/", "/"]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  // The verdict itself; what a caller does with it is separate, and
  // deliberately not a readiness failure — see `isUnhealthyTranscriptionConnection`.
  it("reports failed or stuck active transcription connections as unhealthy", () => {
    const now = Date.parse("2026-06-30T17:00:00.000Z");
    const status = (phase: TranscriptionConnectionStatus["phase"], updatedAt: string) => ({
      id: "connection-1",
      phase,
      pid: 123,
      updatedAt,
    });

    expect(isUnhealthyTranscriptionConnection(
      status("connecting", "2026-06-30T16:59:50.000Z"),
      now,
    )).toBe(false);
    expect(isUnhealthyTranscriptionConnection(
      status("connecting", "2026-06-30T16:59:40.000Z"),
      now,
    )).toBe(false);
    expect(isUnhealthyTranscriptionConnection(
      status("connecting", "2026-06-30T16:59:00.000Z"),
      now,
    )).toBe(true);
    expect(isUnhealthyTranscriptionConnection(
      status("failed", "2026-06-30T16:59:59.000Z"),
      now,
    )).toBe(true);
    // A status stamped well ahead of the reader's clock cannot be a connect
    // still in progress, and `now - updatedAt` stays negative forever — so the
    // grace period could never expire a genuinely stuck one.
    expect(isUnhealthyTranscriptionConnection(
      status("connecting", "2026-06-30T17:05:00.000Z"),
      now,
    )).toBe(true);
    // Coarse-clock noise is not a rollback.
    expect(isUnhealthyTranscriptionConnection(
      status("connecting", "2026-06-30T17:00:01.000Z"),
      now,
    )).toBe(false);
    expect(isUnhealthyTranscriptionConnection(
      status("connected", "2026-06-30T16:00:00.000Z"),
      now,
    )).toBe(false);
  });

  it("keeps invalid telemetry operations from replacing job outcomes", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => recordTranscriptionConnectionStatus("invalid/id", "connecting"))
      .not.toThrow();
    expect(() => removeTranscriptionConnectionStatus("invalid/id"))
      .not.toThrow();
    expect(consoleError).toHaveBeenCalledTimes(2);
    consoleError.mockRestore();
  });
});

describe("transcription result loss counter", () => {
  // Real status directory is shared; a unique per-test id keeps this isolated.
  const id = `test-${randomUUID()}`;

  function statusById(): TranscriptionConnectionStatus | undefined {
    return readActiveTranscriptionConnectionStatuses().find((status) => status.id === id);
  }

  it("accrues on the connection's status and survives later phase rewrites", () => {
    recordTranscriptionConnectionStatus(id, "connected");
    try {
      recordTranscriptionResultLoss(id, "seg-a: result backlog reached 200");
      recordTranscriptionResultLoss(id, "seg-b: no capture timestamp");

      const status = statusById();
      expect(status?.droppedResults).toBe(2);
      expect(status?.lastDropReason).toContain("seg-b");
      expect(status?.phase).toBe("connected");

      // A Deepgram recovery rewrites the phase; the loss record must survive.
      recordTranscriptionConnectionStatus(id, "connecting");
      const afterReconnect = statusById();
      expect(afterReconnect?.phase).toBe("connecting");
      expect(afterReconnect?.droppedResults).toBe(2);
      expect(afterReconnect?.lastDropReason).toContain("seg-b");
    } finally {
      removeTranscriptionConnectionStatus(id);
    }
  });

  it("is a quiet no-op once the connection status is gone", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(() => recordTranscriptionResultLoss(`test-${randomUUID()}`, "late drop"))
        .not.toThrow();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe("read-only journal healthcheck", () => {
  it("reads an initialized journal and reports pending backlog without writing", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbmeet-healthcheck-"));
    const dbPath = join(dir, "journal.db");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const journal = new TranscriptJournal(dbPath);
      try {
        expect(checkJournal(dbPath)).toEqual({ pending: 0, oldestAt: null });
        expect(consoleError).not.toHaveBeenCalled();

        journal.append("meeting-1", "participant-1", {
          segmentId: "seg-1",
          text: "hello world",
          language: "en",
          startedAt: Date.now(),
        });
        const status = checkJournal(dbPath);
        expect(status.pending).toBe(1);
        expect(status.oldestAt).toEqual(expect.any(Number));
        expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("1 undelivered segment(s)"));
      } finally {
        journal.close();
      }
    } finally {
      consoleError.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails without creating a file when the journal is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbmeet-healthcheck-"));
    const missingPath = join(dir, "missing.db");
    try {
      expect(() => checkJournal(missingPath)).toThrow();
      expect(existsSync(missingPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when the sqlite file lacks the segments table", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbmeet-healthcheck-"));
    const dbPath = join(dir, "empty.db");
    try {
      const db = new DatabaseSync(dbPath);
      db.close();
      expect(() => checkJournal(dbPath)).toThrow(/no such table: segments/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

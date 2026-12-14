// A stand-in for the WhiteboardRoom Durable Object command channel. Never used
// outside tests.
import { createEmptyBoardDocument } from "@orbmeet/whiteboard-core/document";
import {
  computeBoardContentHash,
  computeBoardSnapshotHash,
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
import { whiteboardJwtKeyring } from "@/modules/whiteboards/server/jwt-keyring.server";
import { TEST_MEDIA_NODE, TEST_MEDIA_NODE_ENTRY } from "./nodes";

const TEST_WHITEBOARD_URL = "https://whiteboard.test";
const TEST_AUTH_SECRET = "test-auth-secret-at-least-32-chars-long!!";
const TEST_COMMAND_KEYS = JSON.stringify({ cmd1: "c".repeat(40) });
/** Signs and verifies whiteboard JWTs derived from TEST_AUTH_SECRET. */
export const TEST_JWT_KEYRING = await whiteboardJwtKeyring({ AUTH_SECRET: TEST_AUTH_SECRET });

/** TEST_MEDIA_NODE's entry in NODES, running `whiteboard-pdf` at TEST_WHITEBOARD_URL. */
const TEST_WHITEBOARD_NODE_ENTRY = {
  ...TEST_MEDIA_NODE_ENTRY,
  whiteboard: {
    url: TEST_WHITEBOARD_URL,
    command: JSON.parse(TEST_COMMAND_KEYS) as Record<string, string>,
  },
};

export interface ReceivedCommand {
  name: SyncCommandName;
  request: Record<string, unknown>;
}

type Handler<C extends SyncCommandName> = (
  request: SyncCommandRequest<C>,
) => SyncCommandResult<C> | Promise<SyncCommandResult<C>>;

type HandlerMap = { [C in SyncCommandName]?: Handler<C> };

let activeHandlers: HandlerMap = {};
let activeCommands: ReceivedCommand[] = [];

/** Fake `WHITEBOARD_ROOM` Durable Object namespace routed to `installFakeSyncServer` handlers. */
const TEST_WHITEBOARD_ROOM_NAMESPACE = {
  idFromName(name: string) {
    return { toString: () => name } as DurableObjectId;
  },
  get() {
    return {
      async executeCommand<C extends SyncCommandName>(
        name: C,
        request: SyncCommandRequest<C>,
      ): Promise<SyncCommandResult<C>> {
        activeCommands.push({ name, request: request as unknown as Record<string, unknown> });
        const handler = activeHandlers[name];
        if (!handler) {
          return { ok: false, reason: "not_found", message: `no handler for ${name}` };
        }
        return handler(request);
      },
    };
  },
} as unknown as Env["WHITEBOARD_ROOM"];

/**
 * The env fields that make whiteboards configured: `AUTH_SECRET`, the fake
 * `WHITEBOARD_ROOM` Durable Object namespace, and `NODES` with `whiteboard-pdf`.
 */
const ALLOW_ALL_RATE_LIMITER = {
  limit: async () => ({ success: true }),
} as unknown as RateLimit;

export const TEST_WHITEBOARD_ENV = {
  AUTH_SECRET: TEST_AUTH_SECRET,
  WHITEBOARD_ROOM: TEST_WHITEBOARD_ROOM_NAMESPACE,
  NODES: JSON.stringify({ [TEST_MEDIA_NODE.id]: TEST_WHITEBOARD_NODE_ENTRY }),
  ASSET_RATE_LIMITER: ALLOW_ALL_RATE_LIMITER,
  ORB_RATE_LIMITER: ALLOW_ALL_RATE_LIMITER,
} as const;

/** A stable 32-character hash for `seed`, the shape D1's CHECK constraints require. */
export function fakeSnapshotHash(seed: string): string {
  let hash = 0x811c9dc5;
  for (const char of seed) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0").repeat(4);
}

export function snapshotMeta(key: string, overrides: Partial<SnapshotMeta> = {}): SnapshotMeta {
  return {
    key,
    hash: fakeSnapshotHash(key),
    documentClock: 1,
    size: 100,
    assetKeys: [],
    ...overrides,
  };
}

/**
 * Install command handlers on `TEST_WHITEBOARD_ROOM_NAMESPACE`. A command
 * without a handler answers `not_found`.
 */
export function installFakeSyncServer(
  handlers: HandlerMap = {},
): { commands: ReceivedCommand[] } {
  const commands: ReceivedCommand[] = [];
  activeHandlers = handlers;
  activeCommands = commands;
  return { commands };
}

/**
 * Handlers that behave like `WhiteboardRoom` over `objects` (a test bucket's
 * key -> body map) and `rooms` (each board's live state, whiteboard id -> body;
 * an absent board is empty).
 */
export function emulatedSyncServer(
  objects: Map<string, string>,
  rooms: Map<string, string> = new Map(),
) {
  let documentClock = 100;
  const restoreResults = new Map<string, SyncCommandResult<"restore">>();
  const seeds = new Map<string, string>();
  const UTF8 = new TextEncoder();
  const parseDoc = (body: string) => {
    const res = validateBoardDocument(body);
    return res.ok ? res.document : null;
  };
  const meta = async (key: string, body: string): Promise<SnapshotMeta> => {
    const bytes = UTF8.encode(body);
    const doc = parseDoc(body);
    return {
      key,
      hash: doc ? await computeBoardContentHash(doc) : await computeBoardSnapshotHash(bytes),
      documentClock: ++documentClock,
      size: bytes.byteLength,
      assetKeys: doc ? extractBoardAssetKeys(doc) : [],
    };
  };
  const roomBody = (whiteboardId: string) => rooms.get(whiteboardId) ?? JSON.stringify(createEmptyBoardDocument());

  return {
    open: async () => ({ ok: true as const, status: "initialized" as const }),
    capture: async ({ whiteboardId, toKey, startBefore }) => {
      const copied = objects.get(toKey);
      if (copied !== undefined) return { ok: true, copy: await meta(toKey, copied) };
      if (startBefore !== undefined && Date.now() >= startBefore) {
        return syncCommandFailure("expired", "The command was not started in time");
      }
      const body = roomBody(whiteboardId);
      objects.set(toKey, body);
      return { ok: true, copy: await meta(toKey, body) };
    },
    seed: async ({ whiteboardId, commandId, source }) => {
      if (seeds.get(whiteboardId) === commandId) {
        const doc = parseDoc(roomBody(whiteboardId));
        return { ok: true, assetKeys: doc ? extractBoardAssetKeys(doc) : [] };
      }
      if (rooms.has(whiteboardId)) {
        return syncCommandFailure("conflict", "The destination whiteboard already has state");
      }
      const body = "key" in source ? objects.get(source.key) : roomBody(source.whiteboardId);
      if (body === undefined) return syncCommandFailure("not_found", "Source snapshot not found");
      const doc = parseDoc(body);
      if (!doc) return syncCommandFailure("conflict", "Source snapshot is unreadable");
      rooms.set(whiteboardId, body);
      seeds.set(whiteboardId, commandId);
      return { ok: true, assetKeys: extractBoardAssetKeys(doc) };
    },
    purge: async ({ whiteboardId }) => {
      rooms.delete(whiteboardId);
      return { ok: true, status: "purged" };
    },
    updatePermissions: async () => ({ ok: true, status: "updated", updatedSessions: 1 }),
    restore: async ({ commandId, startBefore, whiteboardId, sourceKey, restorePointKey }) => {
      const finished = restoreResults.get(commandId);
      if (finished) return finished;
      if (startBefore !== undefined && Date.now() >= startBefore) {
        return syncCommandFailure("expired", "The command was not started in time");
      }
      const target = objects.get(sourceKey);
      if (target === undefined) return syncCommandFailure("not_found", "Source snapshot not found");
      const targetDoc = parseDoc(target);
      if (!targetDoc) {
        return syncCommandFailure("conflict", "This revision's stored state could not be read");
      }
      const replaced = roomBody(whiteboardId);
      const replacedDoc = parseDoc(replaced) ?? createEmptyBoardDocument();
      const [replacedContent, targetContent] = await Promise.all([
        computeBoardContentHash(replacedDoc),
        computeBoardContentHash(targetDoc),
      ]);
      let restorePoint: SnapshotMeta | null = null;
      if (replacedContent !== targetContent) {
        objects.set(restorePointKey, replaced);
        restorePoint = await meta(restorePointKey, replaced);
      }
      rooms.set(whiteboardId, target);
      const result = { ok: true as const, restorePoint };
      restoreResults.set(commandId, result);
      return result;
    },
  } satisfies HandlerMap;
}

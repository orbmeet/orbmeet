import "@tanstack/react-start/server-only";

import { createDb, type Database } from "@orbmeet/db";
import { devices, sessions, verifications } from "@orbmeet/db/schema";
import { sql } from "drizzle-orm";
import { getRunChanges, withD1Retry } from "@/platform/database/db-utils";

const AUTH_CLEANUP_BATCH_LIMIT = 500;
const MAX_AUTH_CLEANUP_BATCHES = 20;

async function drainExpiredBatches(runBatch: () => Promise<unknown>): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < MAX_AUTH_CLEANUP_BATCHES; batch += 1) {
    const changes = getRunChanges(await withD1Retry(runBatch, { idempotent: true }));
    deleted += changes;
    if (changes < AUTH_CLEANUP_BATCH_LIMIT) break;
  }
  return deleted;
}

export interface AuthenticationCleanupResult {
  sessions: number;
  devices: number;
  verifications: number;
}

/**
 * Delete expired authentication material in bounded indexed batches (up to
 * 10,000 rows per table per run) so unauthenticated spikes (such as
 * `passkey_auth` challenges) cannot accumulate an unbounded backlog.
 */
export async function cleanupExpiredAuthenticationData(
  db: Database,
  now = new Date(),
): Promise<AuthenticationCleanupResult> {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const [deletedSessions, deletedDevices, deletedVerifications] = await Promise.all([
    drainExpiredBatches(() =>
      db.run(sql`
        delete from ${sessions}
        where ${sessions.id} in (
          select ${sessions.id} from ${sessions}
          where ${sessions.expiresAt} <= ${nowSeconds}
             or ${sessions.absoluteExpiresAt} <= ${nowSeconds}
          order by ${sessions.expiresAt}, ${sessions.id}
          limit ${AUTH_CLEANUP_BATCH_LIMIT}
        )
      `),
    ),
    drainExpiredBatches(() =>
      db.run(sql`
        delete from ${devices}
        where ${devices.id} in (
          select ${devices.id} from ${devices}
          where ${devices.expiresAt} <= ${nowSeconds}
          order by ${devices.expiresAt}, ${devices.id}
          limit ${AUTH_CLEANUP_BATCH_LIMIT}
        )
      `),
    ),
    drainExpiredBatches(() =>
      db.run(sql`
        delete from ${verifications}
        where ${verifications.id} in (
          select ${verifications.id} from ${verifications}
          where ${verifications.expiresAt} <= ${nowSeconds}
          order by ${verifications.expiresAt}, ${verifications.id}
          limit ${AUTH_CLEANUP_BATCH_LIMIT}
        )
      `),
    ),
  ]);

  return {
    sessions: deletedSessions,
    devices: deletedDevices,
    verifications: deletedVerifications,
  };
}

export async function runAuthenticationMaintenance(
  env: Env,
  now = new Date(),
): Promise<AuthenticationCleanupResult> {
  return cleanupExpiredAuthenticationData(createDb(env.DB), now);
}

import type { Database } from "@orbmeet/db";
import {
  meetings,
  meetingWhiteboards,
  spaceMembers,
  spaces,
  whiteboardAssets,
  whiteboardRevisionAssetReferences,
  whiteboardRevisions,
  whiteboards,
} from "@orbmeet/db/schema";
import { and, desc, eq, exists, gte, isNull, lt, or, sql } from "drizzle-orm";
import type { AuthFnContext } from "@/app/bootstrap/middleware";
import { assertSpaceCapability } from "@/modules/spaces/server/helpers";
import { d1UnicodeContains } from "@/platform/database/d1-unicode-like";
import type {
  ListMyWhiteboardsInput,
  ListWhiteboardsInput,
  MeetingWhiteboardChoicesInput,
  WhiteboardListCursorInput,
} from "./api.functions";
import { requireMeetingModerator } from "./api.server";

type WhiteboardListCursor = WhiteboardListCursorInput;

// The lists put the most recently changed board first. `updatedAt` only ever
// moves forward (every write stamps it now, or leaves it), so a board that
// changes while someone is paging jumps ahead of every cursor already handed
// out: it is never served twice, and the next first page shows it at the top.
// The cursor carries its own sort key, so the row it ended on may go away.

function whiteboardCursorClause(cursor: WhiteboardListCursor | undefined) {
  return cursor
    ? or(
        lt(whiteboards.updatedAt, new Date(cursor.updatedAt)),
        and(eq(whiteboards.updatedAt, new Date(cursor.updatedAt)), lt(whiteboards.id, cursor.id)),
      )
    : undefined;
}

function nextWhiteboardCursor(rows: Array<{ id: string; updatedAt: Date }>, limit: number) {
  if (rows.length <= limit) return null;
  const last = rows[limit - 1];
  return last ? { updatedAt: last.updatedAt.getTime(), id: last.id } : null;
}

/**
 * "Last used in Calculus · Jul 27" — the one piece of Meeting context a card
 * carries. It is provenance, not a gate: a board that has never been presented
 * simply has none, and opens exactly the same way.
 */
function qualifiedColumn(tableName: string, columnName: string) {
  return sql`${sql.identifier(tableName)}.${sql.identifier(columnName)}`;
}

// These columns live inside correlated raw-SQL subqueries. Keep their table
// qualifiers explicit: an unqualified `id` resolves to the inner table in
// SQLite instead of the outer Whiteboard row.
export const whiteboardUsageColumns = (() => {
  const listedWhiteboardId = qualifiedColumn("whiteboards", whiteboards.id.name);
  const usageWhiteboardId = qualifiedColumn(
    "meeting_whiteboards",
    meetingWhiteboards.whiteboardId.name,
  );
  const usageLastPresentedAt = qualifiedColumn(
    "meeting_whiteboards",
    meetingWhiteboards.lastPresentedAt.name,
  );
  const usageAttachedAt = qualifiedColumn(
    "meeting_whiteboards",
    meetingWhiteboards.attachedAt.name,
  );
  const usageMeetingId = qualifiedColumn("meeting_whiteboards", meetingWhiteboards.meetingId.name);
  const listedMeetingId = qualifiedColumn("meetings", meetings.id.name);
  const listedMeetingTitle = qualifiedColumn("meetings", meetings.title.name);

  return {
    // `sql<Date>` is type-only. MAX returns SQLite's raw epoch number, so reuse
    // the timestamp column decoder before the API serializes this value.
    lastUsedAt: sql<Date | null>`(
      select max(${usageLastPresentedAt}) from ${meetingWhiteboards}
      where ${usageWhiteboardId} = ${listedWhiteboardId}
    )`.mapWith(meetingWhiteboards.lastPresentedAt),
    lastUsedIn: sql<string | null>`(
      select ${listedMeetingTitle} from ${meetingWhiteboards}
      inner join ${meetings} on ${listedMeetingId} = ${usageMeetingId}
      where ${usageWhiteboardId} = ${listedWhiteboardId}
      order by ${usageLastPresentedAt} desc, ${usageAttachedAt} desc
      limit 1
    )`,
  };
})();

export async function selectSpaceWhiteboardsPage(
  db: Database,
  data: { spaceId: string; cursor?: WhiteboardListCursor; limit: number },
) {
  const rows = await db
    .select({
      id: whiteboards.id,
      title: whiteboards.title,
      status: whiteboards.status,
      createdAt: whiteboards.createdAt,
      updatedAt: whiteboards.updatedAt,
      lastUsedAt: whiteboardUsageColumns.lastUsedAt,
      lastUsedIn: whiteboardUsageColumns.lastUsedIn,
    })
    .from(whiteboards)
    .where(
      and(
        eq(whiteboards.spaceId, data.spaceId),
        eq(whiteboards.status, "active"),
        whiteboardCursorClause(data.cursor),
      ),
    )
    .orderBy(desc(whiteboards.updatedAt), desc(whiteboards.id))
    .limit(data.limit + 1);
  const page = rows.slice(0, data.limit);
  return {
    whiteboards: page.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    })),
    nextCursor: nextWhiteboardCursor(rows, data.limit),
  };
}

export async function listSpaceWhiteboardsImpl({
  data,
  context: { user, db },
}: {
  data: ListWhiteboardsInput;
  context: AuthFnContext;
}) {
  await assertSpaceCapability(db, data.spaceId, user.id, "canView");
  return selectSpaceWhiteboardsPage(db, data);
}

export async function listMyWhiteboardsImpl({
  data,
  context: { user, db },
}: {
  data: ListMyWhiteboardsInput;
  context: AuthFnContext;
}) {
  const memberBoard = db
    .select({ one: sql<number>`1` })
    .from(spaceMembers)
    .where(and(eq(spaceMembers.spaceId, whiteboards.spaceId), eq(spaceMembers.userId, user.id)));
  const columns = {
    id: whiteboards.id,
    title: whiteboards.title,
    spaceId: whiteboards.spaceId,
    spaceKind: spaces.kind,
    spaceName: spaces.name,
    status: whiteboards.status,
    createdByUserId: whiteboards.createdByUserId,
    archivedAt: whiteboards.archivedAt,
    canManageLifecycle: sql<boolean>`coalesce((
          ${whiteboards.createdByUserId} = ${user.id}
          or exists (
            select 1 from ${spaceMembers} lifecycle_manager
            where lifecycle_manager.space_id = ${whiteboards.spaceId}
              and lifecycle_manager.user_id = ${user.id}
              and lifecycle_manager.role = 'admin'
          )
        ), 0)`,
    hasMeetingUses: sql<boolean>`exists (
          select 1 from ${meetingWhiteboards} usage
          where usage.whiteboard_id = ${whiteboards.id}
        )`,
    hasDependentHistory: sql<boolean>`exists (
          select 1
          from ${whiteboardRevisionAssetReferences} dependent_pin
          inner join ${whiteboardRevisions} dependent_revision
            on dependent_revision.id = dependent_pin.revision_id
          inner join ${whiteboardAssets} source_asset
            on source_asset.r2_key = dependent_pin.r2_key
          where source_asset.whiteboard_id = ${whiteboards.id}
            and dependent_revision.whiteboard_id <> ${whiteboards.id}
        )`,
    updatedAt: whiteboards.updatedAt,
    lastUsedAt: whiteboardUsageColumns.lastUsedAt,
    lastUsedIn: whiteboardUsageColumns.lastUsedIn,
  } as const;
  const trimmedSearch = data.search?.trim() ?? "";
  const searchClause = trimmedSearch
    ? or(
        d1UnicodeContains(whiteboards.title, trimmedSearch),
        sql`exists (
          select 1 from ${meetingWhiteboards} matching_usage
          left join ${meetings} matching_meeting on matching_meeting.id = matching_usage.meeting_id
          where matching_usage.whiteboard_id = ${whiteboards.id}
            and ${d1UnicodeContains(
              sql`coalesce(matching_meeting.title, matching_usage.title_at_end, matching_usage.title_at_use)`,
              trimmedSearch,
            )}
        )`,
      )
    : undefined;
  const rows = await db
    .select(columns)
    .from(whiteboards)
    .innerJoin(spaces, eq(spaces.id, whiteboards.spaceId))
    .where(
      and(
        isNull(spaces.archivedAt),
        eq(whiteboards.status, data.status),
        data.scope === "personal"
          ? eq(spaces.kind, "personal")
          : data.scope === "spaces"
            ? eq(spaces.kind, "shared")
            : undefined,
        data.spaceId ? eq(whiteboards.spaceId, data.spaceId) : undefined,
        data.updatedAfter !== undefined ? gte(whiteboards.updatedAt, new Date(data.updatedAfter)) : undefined,
        searchClause,
        exists(memberBoard),
        whiteboardCursorClause(data.cursor),
      ),
    )
    .orderBy(desc(whiteboards.updatedAt), desc(whiteboards.id))
    .limit(data.limit + 1);
  const page = rows.slice(0, data.limit);
  const serialize = (row: (typeof rows)[number]) => ({
    id: row.id,
    title: row.title,
    spaceId: row.spaceKind === "shared" ? row.spaceId : null,
    spaceName: row.spaceKind === "shared" ? row.spaceName : null,
    contextKind: row.spaceKind === "personal" ? ("personal" as const) : ("space" as const),
    // A personal Space is not somewhere the user can navigate to, and the
    // English word "Personal" is presentation text masquerading as data.
    // Absence of a Space label is what says "mine".
    contextName: row.spaceKind === "personal" ? null : row.spaceName,
    status: row.status,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    canManageLifecycle: row.canManageLifecycle,
    canPermanentlyDelete: row.canManageLifecycle && !row.hasMeetingUses && !row.hasDependentHistory,
    hasMeetingUses: row.hasMeetingUses,
    hasDependentHistory: row.hasDependentHistory,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    lastUsedIn: row.lastUsedIn,
    updatedAt: row.updatedAt.toISOString(),
  });
  return {
    whiteboards: page.map(serialize),
    nextCursor: nextWhiteboardCursor(rows, data.limit),
  };
}


/**
 * The Whiteboards this presenter can put on the Meeting surface. Choices from
 * another Space remain discoverable, but presenting one materializes an
 * independent copy inside the Meeting's Space before it is attached.
 */
export async function selectPresentableWhiteboardsPage(
  db: Database,
  data: {
    userId: string;
    meetingSpaceId: string;
    cursor?: WhiteboardListCursor;
    limit: number;
    search?: string;
  },
) {
  const titleSearch = data.search?.trim() || null;
  const rows = await db
    .select({
      whiteboardId: whiteboards.id,
      spaceId: whiteboards.spaceId,
      title: whiteboards.title,
      contextKind: spaces.kind,
      contextName: spaces.name,
      updatedAt: whiteboards.updatedAt,
      lastUsedAt: whiteboardUsageColumns.lastUsedAt,
      lastUsedIn: whiteboardUsageColumns.lastUsedIn,
    })
    .from(whiteboards)
    .innerJoin(spaces, eq(spaces.id, whiteboards.spaceId))
    .innerJoin(
      spaceMembers,
      and(eq(spaceMembers.spaceId, whiteboards.spaceId), eq(spaceMembers.userId, data.userId)),
    )
    .where(
      and(
        eq(whiteboards.status, "active"),
        isNull(spaces.archivedAt),
        titleSearch ? d1UnicodeContains(whiteboards.title, titleSearch) : undefined,
        whiteboardCursorClause(data.cursor),
      ),
    )
    .orderBy(desc(whiteboards.updatedAt), desc(whiteboards.id))
    .limit(data.limit + 1);
  const page = rows.slice(0, data.limit);
  return {
    whiteboards: page.map((row) => ({
      ...row,
      isFromAnotherSpace: row.spaceId !== data.meetingSpaceId,
      contextKind: row.contextKind === "personal" ? ("personal" as const) : ("space" as const),
      contextName: row.contextKind === "personal" ? null : row.contextName,
      updatedAt: row.updatedAt.toISOString(),
      lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    })),
    nextCursor: nextWhiteboardCursor(
      rows.map((row) => ({ id: row.whiteboardId, updatedAt: row.updatedAt })),
      data.limit,
    ),
  };
}

export async function listPresentableWhiteboardsImpl({
  data,
  context: { user, db, env },
}: {
  data: MeetingWhiteboardChoicesInput;
  context: AuthFnContext;
}) {
  const meeting = await requireMeetingModerator(db, env, data.meetingId, user.id);
  return selectPresentableWhiteboardsPage(db, {
    userId: user.id,
    meetingSpaceId: meeting.spaceId,
    cursor: data.cursor,
    limit: data.limit,
    search: data.search,
  });
}

/** Whether attendees may save a copy of a past Meeting's captured Whiteboard. */

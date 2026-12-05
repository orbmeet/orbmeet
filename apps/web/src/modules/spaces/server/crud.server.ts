/**
 * Server implementations behind the RPC declarations in this directory.
 * Split from the sibling RPC file so the declaration file carries no
 * DB/Drizzle imports and stays safe to include in client route graphs.
 */

import type { Database } from "@orbmeet/db";
import { meetingLinks, spaceDefaultMeetingLinks, spaces, spaceInvites, spaceMembers, users } from "@orbmeet/db/schema";
import { eq, and, sql, isNull } from "drizzle-orm";
import type * as v from "valibot";
import { createSpaceSchema, updateSpaceSchema, getSpaceSchema } from "@/modules/spaces/contract/schemas";
import { generateId } from "@/lib/ids";
import { generateMeetingCode } from "@/modules/meetings/contract/code-generation";
import { Errors } from "@/lib/app-errors";
import { getPlanLimits } from "@/modules/billing/contract/plan-limits";
import { loadOrganizationPlan, organizationPlanSql } from "@/modules/billing/server/entitlements.server";
import { enforceRateLimit } from "@/platform/http/rate-limit.server";
import { getRunChanges, isUniqueConstraintError } from "@/platform/database/db-utils";
import { assertSpaceCapability, activeOwnedSharedSpaceCountSql, getSpaceWithAccessAndCounts, retainsSpaceManagerSql, selectSpacesForUser } from "./helpers";
import { assertOrganizationRole, retainsOrganizationAdminSql } from "@/modules/organizations/server/authority.server";
import { generateInviteCode } from "@/platform/crypto/tokens.server";
import type { AuthFnContext } from "@/app/bootstrap/middleware";
import type { GetSpaceBySlugInput } from "./crud.functions";
import { requireSpaceSlug } from "@/modules/spaces/contract/slug";

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "space"
  );
}

export async function insertSpaceWithInitialMembership(
  db: Database,
  params: {
    spaceId: string;
    slug: string;
    memberId: string;
    meetingLinkId: string;
    meetingLinkCode: string;
    inviteId: string;
    inviteToken: string;
    creatorUserId: string;
    name: string;
    description: string | null;
    now: Date;
    maxSpaces: number | null;
    organizationId?: string | null;
    timeZone?: string;
  },
): Promise<boolean> {
  const {
    spaceId,
    slug,
    memberId,
    meetingLinkId,
    meetingLinkCode,
    inviteId,
    inviteToken,
    creatorUserId,
    name,
    description,
    now,
    maxSpaces,
    organizationId = null,
    timeZone = "UTC",
  } = params;
  const ownerUserId = organizationId ? null : creatorUserId;

  // Gate the authoritative Space insert at write time. Personal-billed Spaces
  // re-read their active quota; Organization-billed Spaces re-read the creator's
  // current owner/admin authority. SQLite serializes the batch as one write
  // transaction, so neither a concurrent create nor a concurrent demotion can
  // slip between the predicate and insert. Every dependent insert is gated on
  // the parent existing, making a declined creation a clean all-row no-op.
  // The query-builder select form maps columns by name, so these inserts are
  // independent of physical column order.
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const one = sql`(select 1)`;
  const creationAllowed = organizationId
    ? and(
        retainsOrganizationAdminSql(organizationId, creatorUserId),
        sql`${organizationPlanSql(organizationId)} = 'organization'`,
      )
    : maxSpaces === null
      ? sql`exists (
          select 1 from ${users} creating_owner
          where creating_owner.id = ${creatorUserId}
            and creating_owner.deletion_started_at is null
        )`
      : sql`${activeOwnedSharedSpaceCountSql(creatorUserId)} < ${maxSpaces}
          and exists (
            select 1 from ${users} creating_owner
            where creating_owner.id = ${creatorUserId}
              and creating_owner.deletion_started_at is null
          )`;

  const [
    spaceInsertResult,
    memberInsertResult,
    meetingLinkInsertResult,
    defaultLinkInsertResult,
    inviteInsertResult,
  ] = await db.batch([
    db.insert(spaces).select(
      db
        .select({
          id: sql`${spaceId}`.as("id"),
          kind: sql`'shared'`.as("kind"),
          name: sql`${name}`.as("name"),
          description: sql`${description}`.as("description"),
          ownerUserId: sql`${ownerUserId}`.as("owner_user_id"),
          organizationId: sql`${organizationId}`.as("organization_id"),
          slug: sql`${slug}`.as("slug"),
          timeZone: sql`${timeZone}`.as("time_zone"),
          archivedAt: sql`null`.as("archived_at"),
          createdAt: sql`${nowSeconds}`.as("created_at"),
          updatedAt: sql`${nowSeconds}`.as("updated_at"),
        })
        .from(one)
        .where(creationAllowed),
    ),
    db.insert(spaceMembers).select(
      db
        .select({
          id: sql`${memberId}`.as("id"),
          spaceId: sql`${spaceId}`.as("space_id"),
          userId: sql`${creatorUserId}`.as("user_id"),
          // The creator manages the Space; a user-paid Space also names them owner.
          role: sql`'admin'`.as("role"),
          joinedAt: sql`${nowSeconds}`.as("joined_at"),
        })
        .from(one)
        .where(sql`exists (select 1 from spaces where id = ${spaceId})`),
    ),
    db.insert(meetingLinks).select(
      db
        .select({
          id: sql`${meetingLinkId}`.as("id"),
          code: sql`${meetingLinkCode}`.as("code"),
          reusePolicy: sql`'reusable'`.as("reuse_policy"),
          spaceId: sql`${spaceId}`.as("space_id"),
          spaceKind: sql`'shared'`.as("space_kind"),
          spentAt: sql`null`.as("spent_at"),
          title: sql`null`.as("title"),
          allowGuests: sql`0`.as("allow_guests"),
          joinPolicy: sql`'open'`.as("join_policy"),
          lastUsedAt: sql`null`.as("last_used_at"),
          expiresAt: sql`null`.as("expires_at"),
          archivedAt: sql`null`.as("archived_at"),
          createdAt: sql`${nowSeconds}`.as("created_at"),
          updatedAt: sql`${nowSeconds}`.as("updated_at"),
        })
        .from(one)
        .where(sql`exists (select 1 from spaces where id = ${spaceId})`),
    ),
    db.insert(spaceDefaultMeetingLinks).select(
      db
        .select({
          spaceId: sql`${spaceId}`.as("space_id"),
          spaceKind: sql`'shared'`.as("space_kind"),
          meetingLinkId: sql`${meetingLinkId}`.as("meeting_link_id"),
          linkReusePolicy: sql`'reusable'`.as("link_reuse_policy"),
        })
        .from(one)
        .where(sql`exists (select 1 from meeting_links where id = ${meetingLinkId})`),
    ),
    db.insert(spaceInvites).select(
      db
        .select({
          id: sql`${inviteId}`.as("id"),
          spaceId: sql`${spaceId}`.as("space_id"),
          token: sql`${inviteToken}`.as("token"),
          createdByUserId: sql`${creatorUserId}`.as("created_by_id"),
          createdAt: sql`${nowSeconds}`.as("created_at"),
        })
        .from(one)
        .where(sql`exists (select 1 from spaces where id = ${spaceId})`),
    ),
  ]);

  const spaceInserted = getRunChanges(spaceInsertResult) > 0;
  const memberInserted = getRunChanges(memberInsertResult) > 0;
  const meetingLinkInserted = getRunChanges(meetingLinkInsertResult) > 0;
  const defaultLinkInserted = getRunChanges(defaultLinkInsertResult) > 0;
  const inviteInserted = getRunChanges(inviteInsertResult) > 0;

  if (!spaceInserted) return false;
  if (!memberInserted || !meetingLinkInserted || !defaultLinkInserted || !inviteInserted) {
    throw Errors.VALIDATION("Failed to create space, please try again");
  }
  return true;
}

export async function updateSpaceProfile(
  db: Database,
  spaceId: string,
  actorUserId: string,
  data: {
    name?: string;
    description?: string | null;
    timeZone?: string;
    expected: { name: string; description: string | null; timeZone: string };
  },
  now = new Date(),
): Promise<boolean> {
  const updates: Pick<typeof spaces.$inferInsert, "updatedAt"> &
    Partial<Pick<typeof spaces.$inferInsert, "name" | "description" | "timeZone">> = {
    updatedAt: now,
  };
  if (data.name !== undefined) updates.name = data.name;
  if (data.description !== undefined) updates.description = data.description || null;
  if (data.timeZone !== undefined) updates.timeZone = data.timeZone;

  const result = await db
    .update(spaces)
    .set(updates)
    .where(
      and(
        eq(spaces.id, spaceId),
        retainsSpaceManagerSql(spaceId, actorUserId),
        data.name === undefined ? undefined : eq(spaces.name, data.expected.name),
        data.description === undefined
          ? undefined
          : data.expected.description === null
            ? isNull(spaces.description)
            : eq(spaces.description, data.expected.description),
        data.timeZone === undefined ? undefined : eq(spaces.timeZone, data.expected.timeZone),
      ),
    );
  return getRunChanges(result) > 0;
}

export async function createSpaceImpl({
  data,
  context: { user, env, db },
}: {
  data: v.InferOutput<typeof createSpaceSchema>;
  context: AuthFnContext;
}) {
  await enforceRateLimit(env, `space:create:${user.id}`);

  let organizationId: string | null = null;
  let maxSpaces: number | null;
  if (data.organizationId) {
    await assertOrganizationRole(db, data.organizationId, user.id, "admin");
    if ((await loadOrganizationPlan(db, data.organizationId)) !== "organization") {
      throw Errors.PLAN_LIMIT_REACHED("Organization billing is required to create funded Spaces");
    }
    organizationId = data.organizationId;
    maxSpaces = null;
  } else {
    const plan = user.plan ?? "free";
    maxSpaces = getPlanLimits(plan).maxSpaces;
  }

  const now = new Date();
  const spaceId = generateId("SPACE");
  const memberId = generateId("MEMBER");
  const inviteId = generateId("INVITE");
  const baseSlug = slugify(data.name);
  let created = false;
  let resolvedSlug = baseSlug;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // On slug collision, append a random 4-char suffix. The invite code is
    // regenerated per attempt too, so a UNIQUE collision on its column (a small
    // keyspace) is resolved by the same retry.
    const suffix = attempt === 0 ? "" : `-${Math.random().toString(36).slice(2, 6)}`;
    resolvedSlug = `${baseSlug.slice(0, 200 - suffix.length)}${suffix}`;
    try {
      created = await insertSpaceWithInitialMembership(db, {
        spaceId,
        slug: resolvedSlug,
        memberId,
        meetingLinkId: generateId("MEETING_LINK"),
        meetingLinkCode: generateMeetingCode(),
        inviteId,
        inviteToken: generateInviteCode(),
        creatorUserId: user.id,
        name: data.name,
        description: data.description ?? null,
        now,
        maxSpaces,
        organizationId,
        timeZone: data.timeZone,
      });
      break;
    } catch (err) {
      if (!isUniqueConstraintError(err) || attempt === 2) throw err;
    }
  }
  if (!created) {
    if (organizationId) {
      throw Errors.FORBIDDEN("Your Organization role changed before the Space was created.");
    }
    // The insert refuses for one of two reasons; say which.
    const account = await db.query.users.findFirst({ where: { id: user.id }, columns: { deletionStartedAt: true } });
    if (!account || account.deletionStartedAt !== null) {
      throw Errors.FORBIDDEN("This account is being deleted.");
    }
    if (maxSpaces === null) throw Errors.CONFLICT("The Space could not be created. Please try again.");
    throw Errors.PLAN_LIMIT_REACHED(`Maximum ${maxSpaces} space(s) on your plan`);
  }

  return { spaceId, slug: resolvedSlug };
}

export async function updateSpaceImpl({
  data,
  context: { user, env, db },
}: {
  data: v.InferOutput<typeof updateSpaceSchema>;
  context: AuthFnContext;
}) {
  // H4: rate-limit space updates
  await enforceRateLimit(env, `space:update:${user.id}`);

  await assertSpaceCapability(db, data.spaceId, user.id, "canManage");

  if (!(await updateSpaceProfile(db, data.spaceId, user.id, data))) {
    const current = await db.query.spaces.findFirst({
      where: { id: data.spaceId },
      columns: { name: true, description: true, timeZone: true },
    });
    const conflicted =
      current &&
      ((data.name !== undefined && current.name !== data.expected.name) ||
        (data.description !== undefined && current.description !== data.expected.description) ||
        (data.timeZone !== undefined && current.timeZone !== data.expected.timeZone));
    if (conflicted) {
      throw Errors.CONFLICT(
        "These Space details changed elsewhere. Review the latest values and try again.",
      );
    }
    throw Errors.FORBIDDEN("Your Space role changed before the update completed.");
  }

  return { success: true };
}


function formatSpaceDetail(
  result: NonNullable<Awaited<ReturnType<typeof getSpaceWithAccessAndCounts>>>,
  viewerId: string,
) {
  if (result.space.kind === "personal") throw Errors.NOT_FOUND("Space");
  return {
    space: { ...result.space, slug: requireSpaceSlug(result.space.slug) },
    directRole: result.access.directRole,
    organizationRole: result.access.organizationRole,
    capabilities: result.access.capabilities,
    memberCount: result.memberCount,
    activeMeetingCount: result.activeMeetingCount,
    viewerId,
    canTransferOwnership: result.access.capabilities.canTransferOwnership,
    canLeaveSpace: result.access.capabilities.canLeave,
  };
}

export async function getSpaceImpl({
  data,
  context: { user, env: _env, db },
}: {
  data: v.InferOutput<typeof getSpaceSchema>;
  context: AuthFnContext;
}) {
  const result = await getSpaceWithAccessAndCounts(db, { id: data.spaceId }, user.id);
  // Keep non-members and missing spaceIds indistinguishable (FORBIDDEN) so
  // this endpoint never acts as a space-existence oracle.
  if (!result?.access.capabilities.canView) throw Errors.FORBIDDEN();
  return formatSpaceDetail(result, user.id);
}

export async function getMySpacesImpl({ context: { user, db } }: { context: AuthFnContext }) {
  return { spaces: await selectSpacesForUser(db, user.id) };
}

/** Resolve a slug only when it belongs to a Space the viewer can read. */
export async function findViewableSpaceIdBySlug(
  db: Database,
  slug: string,
  viewerId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ id: spaces.id })
    .from(spaces)
    .innerJoin(
      spaceMembers,
      and(eq(spaceMembers.spaceId, spaces.id), eq(spaceMembers.userId, viewerId)),
    )
    .where(and(eq(spaces.slug, slug), isNull(spaces.archivedAt)))
    .limit(1);
  return row?.id ?? null;
}

// Returns the same detail payload as getSpace in a single D1 query.
export async function getSpaceBySlugImpl({
  data,
  context: { user, db },
}: {
  data: GetSpaceBySlugInput;
  context: AuthFnContext;
}) {
  const result = await getSpaceWithAccessAndCounts(db, { slug: data.slug }, user.id);
  if (!result?.access.capabilities.canView) throw Errors.NOT_FOUND("Space");
  return formatSpaceDetail(result, user.id);
}

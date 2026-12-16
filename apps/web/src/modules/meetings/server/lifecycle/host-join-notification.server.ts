import "@tanstack/react-start/server-only";

import type { Database } from "@orbmeet/db";
import { meetingLinks, meetings, spaceMembers, users } from "@orbmeet/db/schema";
import { mapWithConcurrency } from "@orbmeet/primitives";
import { and, eq, isNull, lte, ne, or, sql } from "drizzle-orm";
import { logError } from "@/lib/logger";
import { getRunChanges } from "@/platform/database/db-utils";
import { normalizeEmailAddress } from "@/platform/email/address";
import { AUTOMATED_EMAIL_HEADERS, deliverEmail, isEmailConfigured } from "@/platform/email/delivery";
import { escapeHtml } from "@/platform/email/html";
import { loadSuppressedEmails, recordEmailSuppression } from "@/platform/email/suppression.server";
import { findClaimableSchedule } from "./meeting-occurrence";

/** Minimum interval between host-waiting emails on the same meeting link. */
export const HOST_JOIN_NOTIFICATION_COOLDOWN_MS = 15 * 60 * 1000;

/** Cap fan-out for shared Spaces with many admins. */
const MAX_HOST_JOIN_RECIPIENTS = 20;
const DELIVERY_CONCURRENCY = 8;

export type HostJoinNotificationInput =
  | {
      kind: "personal_waiting";
      meetingLinkId: string;
      reusePolicy: "reusable" | "one_time";
      code: string;
      ownerUserId: string;
      title: string | null;
      joinPolicy: "open" | "approval_required" | "closed";
      joinerName: string;
      joinerIsGuest: boolean;
      /** Stable identifier for one waiting tab/session so lobby polls notify once per wait. */
      waitKey?: string | null;
    }
  | {
      kind: "shared_started";
      meetingId: string;
      meetingLinkId: string;
      code: string;
      spaceId: string;
      spaceName: string;
      ownerUserId: string | null;
      organizerUserId: string | null;
      starterUserId: string;
      title: string | null;
      joinerName: string;
    };

interface NotificationRecipient {
  userId: string;
  email: string;
  reason: "personal_host" | "space_admin" | "schedule_organizer";
}

export function buildHostJoinEmail(input: {
  reason: NotificationRecipient["reason"];
  code: string;
  appUrl: string;
  title: string | null;
  spaceName?: string | null;
  joinerName: string;
  joinerIsGuest: boolean;
}): { subject: string; html: string; text: string } {
  const baseUrl = input.appUrl.replace(/\/$/, "");
  const joinUrl = `${baseUrl}/${input.code}`;
  const settingsUrl = `${baseUrl}/settings#settings-meetings`;
  const joinerName = input.joinerName.trim() || (input.joinerIsGuest ? "A guest" : "Someone");
  const safeJoiner = escapeHtml(joinerName);
  const showGuestBadge =
    input.joinerIsGuest &&
    joinerName.toLowerCase() !== "guest" &&
    joinerName.toLowerCase() !== "a guest";
  const guestSuffix = showGuestBadge ? " (guest)" : "";
  const meetingTitle = input.title?.trim() || null;
  const safeTitle = meetingTitle ? escapeHtml(meetingTitle) : null;
  const safeJoinUrl = escapeHtml(joinUrl);
  const safeSettingsUrl = escapeHtml(settingsUrl);

  if (input.reason === "personal_host") {
    const subject = meetingTitle
      ? `${joinerName} is waiting in ${meetingTitle}`
      : `${joinerName} is waiting in your meeting`;
    const heading = "Someone is waiting in your meeting";
    const bodyHtml = safeTitle
      ? `<strong>${safeJoiner}</strong>${guestSuffix} is waiting for you to start <strong>${safeTitle}</strong>.`
      : `<strong>${safeJoiner}</strong>${guestSuffix} is waiting for you to start your meeting.`;
    const bodyText = meetingTitle
      ? `${joinerName}${guestSuffix} is waiting for you to start ${meetingTitle}.`
      : `${joinerName}${guestSuffix} is waiting for you to start your meeting.`;
    const footerHtml = `You received this because you host this meeting link. <a href="${safeSettingsUrl}" style="color:#666">Manage notification settings</a>.`;
    const footerText = `You received this because you host this meeting link. Manage notification settings: ${settingsUrl}`;

    return {
      subject,
      html: renderEmailHtml({ heading, bodyHtml, safeJoinUrl, footerHtml }),
      text: `${heading}\n\n${bodyText}\n\nJoin meeting: ${joinUrl}\n\n${footerText}`,
    };
  }

  const spaceName = input.spaceName?.trim() || "your Space";
  const safeSpaceName = escapeHtml(spaceName);
  const distinctTitle = meetingTitle && meetingTitle !== spaceName ? meetingTitle : null;
  const safeDistinctTitle = distinctTitle ? escapeHtml(distinctTitle) : null;
  const subject = distinctTitle
    ? `${joinerName} joined ${distinctTitle} in ${spaceName}`
    : `${joinerName} joined ${spaceName}`;
  const heading = `Meeting started in ${spaceName}`;
  const bodyHtml = safeDistinctTitle
    ? `<strong>${safeJoiner}</strong> joined <strong>${safeDistinctTitle}</strong> in <strong>${safeSpaceName}</strong> while you aren&rsquo;t in the room yet.`
    : `<strong>${safeJoiner}</strong> joined <strong>${safeSpaceName}</strong> while you aren&rsquo;t in the room yet.`;
  const bodyText = distinctTitle
    ? `${joinerName} joined ${distinctTitle} in ${spaceName} while you aren't in the room yet.`
    : `${joinerName} joined ${spaceName} while you aren't in the room yet.`;
  const footerCopy =
    input.reason === "schedule_organizer"
      ? "You received this because you organized this meeting."
      : `You received this because you host meetings in ${spaceName}.`;
  const footerHtml = `${escapeHtml(footerCopy)} <a href="${safeSettingsUrl}" style="color:#666">Manage notification settings</a>.`;
  const footerText = `${footerCopy} Manage notification settings: ${settingsUrl}`;

  return {
    subject,
    html: renderEmailHtml({ heading, bodyHtml, safeJoinUrl, footerHtml }),
    text: `${heading}\n\n${bodyText}\n\nJoin meeting: ${joinUrl}\n\n${footerText}`,
  };
}

function renderEmailHtml(input: {
  heading: string;
  bodyHtml: string;
  safeJoinUrl: string;
  footerHtml: string;
}): string {
  return `
      <div style="font-family:system-ui,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#171717">
        <h2 style="margin:0 0 8px">${escapeHtml(input.heading)}</h2>
        <p style="color:#555;line-height:1.5">${input.bodyHtml}</p>
        <p style="margin:24px 0"><a href="${input.safeJoinUrl}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:12px 18px;border-radius:10px;font-weight:600">Join meeting</a></p>
        <p style="color:#888;font-size:13px">${input.footerHtml}</p>
      </div>
    `;
}

async function resolveRecipients(
  db: Database,
  input: HostJoinNotificationInput,
): Promise<NotificationRecipient[]> {
  if (input.kind === "personal_waiting") {
    const [owner] = await db
      .select({
        id: users.id,
        email: users.email,
        notifyOnMeetingJoin: users.notifyOnMeetingJoin,
      })
      .from(users)
      .where(and(eq(users.id, input.ownerUserId), isNull(users.deletionStartedAt)))
      .limit(1);
    if (!owner || !owner.notifyOnMeetingJoin) return [];
    return [{ userId: owner.id, email: owner.email, reason: "personal_host" }];
  }

  // Scheduled meeting in a shared Space: notify the organizer unless they
  // started it themselves. If they opted out, respect that instead of falling
  // back to Space admins. Only fall back to Space admins if the organizer has
  // left the Space or deleted their account.
  if (input.organizerUserId) {
    if (input.organizerUserId === input.starterUserId) return [];
    const [organizer] = await db
      .select({
        id: users.id,
        email: users.email,
        notifyOnMeetingJoin: users.notifyOnMeetingJoin,
      })
      .from(spaceMembers)
      .innerJoin(users, eq(users.id, spaceMembers.userId))
      .where(
        and(
          eq(spaceMembers.spaceId, input.spaceId),
          eq(spaceMembers.userId, input.organizerUserId),
          isNull(users.deletionStartedAt),
        ),
      )
      .limit(1);
    if (organizer) {
      return organizer.notifyOnMeetingJoin
        ? [{ userId: organizer.id, email: organizer.email, reason: "schedule_organizer" }]
        : [];
    }
  }

  // Ad-hoc shared Space meeting (or scheduled meeting with a departed
  // organizer): notify active Space owner/admins when a regular member starts
  // it. If the starter is already an admin, no notification is owed.
  const admins = await db
    .select({
      id: users.id,
      email: users.email,
      notifyOnMeetingJoin: users.notifyOnMeetingJoin,
    })
    .from(spaceMembers)
    .innerJoin(users, eq(users.id, spaceMembers.userId))
    .where(
      and(
        eq(spaceMembers.spaceId, input.spaceId),
        eq(spaceMembers.role, "admin"),
        isNull(users.deletionStartedAt),
      ),
    );
  if (admins.some((admin) => admin.id === input.starterUserId)) return [];

  const eligible = admins
    .filter((admin) => admin.notifyOnMeetingJoin)
    .sort((a, b) => {
      if (input.ownerUserId) {
        if (a.id === input.ownerUserId) return -1;
        if (b.id === input.ownerUserId) return 1;
      }
      return a.id.localeCompare(b.id);
    })
    .slice(0, MAX_HOST_JOIN_RECIPIENTS);

  return eligible.map((admin) => ({
    userId: admin.id,
    email: admin.email,
    reason: "space_admin",
  }));
}

function normalizeWaitKey(waitKey: string | null | undefined): string | null {
  const trimmed = waitKey?.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 128);
}

interface NotificationClaim {
  release: () => Promise<void>;
}

async function claimHostNotification(
  db: Database,
  input: HostJoinNotificationInput,
  now: Date,
): Promise<NotificationClaim | null> {
  // Floor to whole seconds so the release fence matches Drizzle's integer-second storage.
  const claimedAt = new Date(Math.floor(now.getTime() / 1000) * 1000);

  if (input.kind === "shared_started") {
    const result = await db
      .update(meetings)
      .set({ hostNotifiedAt: claimedAt })
      .where(
        and(
          eq(meetings.id, input.meetingId),
          eq(meetings.status, "open"),
          isNull(meetings.hostNotifiedAt),
        ),
      );
    if (getRunChanges(result) === 0) return null;
    return {
      release: async () => {
        await db
          .update(meetings)
          .set({ hostNotifiedAt: null })
          .where(
            and(
              eq(meetings.id, input.meetingId),
              eq(meetings.hostNotifiedAt, claimedAt),
            ),
          );
      },
    };
  }

  const waitKey = normalizeWaitKey(input.waitKey);
  const cutoff = new Date(claimedAt.getTime() - HOST_JOIN_NOTIFICATION_COOLDOWN_MS);
  const conditions = [
    eq(meetingLinks.id, input.meetingLinkId),
    isNull(meetingLinks.archivedAt),
    or(isNull(meetingLinks.hostNotifiedAt), lte(meetingLinks.hostNotifiedAt, cutoff)),
    sql`not exists (
      select 1 from ${meetings}
      where ${meetings.meetingLinkId} = ${meetingLinks.id}
        and ${meetings.status} = 'open'
    )`,
  ];
  if (waitKey !== null) {
    conditions.push(
      or(
        isNull(meetingLinks.hostNotifiedWaitKey),
        ne(meetingLinks.hostNotifiedWaitKey, waitKey),
      ),
    );
  }
  const result = await db
    .update(meetingLinks)
    .set({
      hostNotifiedAt: claimedAt,
      hostNotifiedWaitKey: waitKey,
    })
    .where(and(...conditions));
  if (getRunChanges(result) === 0) return null;
  return {
    release: async () => {
      await db
        .update(meetingLinks)
        .set({ hostNotifiedAt: null, hostNotifiedWaitKey: null })
        .where(
          and(
            eq(meetingLinks.id, input.meetingLinkId),
            eq(meetingLinks.hostNotifiedAt, claimedAt),
          ),
        );
    },
  };
}

/**
 * Email the meeting's host(s) when someone arrives before them:
 * - Personal waiting: at most once per wait session and per link cooldown.
 * - Shared Space start: at most once per meeting occurrence (survives first-join
 *   retries and never cross-blocks distinct Space meetings).
 * Releases its claim if every send fails with a retryable error.
 * Returns the number of emails accepted.
 */
export async function notifyHostOfMeetingJoin(
  db: Database,
  env: Env,
  input: HostJoinNotificationInput,
  now = new Date(),
): Promise<number> {
  if (!isEmailConfigured(env.EMAIL) || !env.APP_URL?.trim()) return 0;

  let effectiveTitle = input.title;
  if (input.kind === "personal_waiting") {
    let effectiveJoinPolicy = input.joinPolicy;
    if (input.reusePolicy === "reusable") {
      const claimable = await findClaimableSchedule(
        db,
        { id: input.meetingLinkId, reusePolicy: input.reusePolicy },
        now,
      );
      if (claimable) {
        effectiveTitle = claimable.title?.trim() || effectiveTitle;
        effectiveJoinPolicy = claimable.joinPolicy;
      }
    }
    if (effectiveJoinPolicy === "closed") return 0;
  }

  const candidates = await resolveRecipients(db, input);
  if (candidates.length === 0) return 0;

  const suppressed = await loadSuppressedEmails(
    db,
    candidates.map((recipient) => recipient.email),
  );
  const recipients = candidates.filter(
    (recipient) => !suppressed.has(normalizeEmailAddress(recipient.email)),
  );
  if (recipients.length === 0) return 0;

  const claim = await claimHostNotification(db, input, now);
  if (!claim) return 0;

  let outcomes: Array<{ accepted: boolean; retryable: boolean }>;
  try {
    outcomes = await mapWithConcurrency(
      recipients,
      DELIVERY_CONCURRENCY,
      async (recipient) => {
        const message = buildHostJoinEmail({
          reason: recipient.reason,
          code: input.code,
          appUrl: env.APP_URL,
          title: effectiveTitle,
          spaceName: input.kind === "shared_started" ? input.spaceName : null,
          joinerName: input.joinerName,
          joinerIsGuest: input.kind === "personal_waiting" ? input.joinerIsGuest : false,
        });
        const delivery = await deliverEmail(env.EMAIL, {
          to: recipient.email,
          from: env.EMAIL_FROM_ADDRESS,
          headers: AUTOMATED_EMAIL_HEADERS,
          ...message,
        });
        if (delivery.accepted) return { accepted: true, retryable: false };
        if (delivery.suppression) {
          await recordEmailSuppression(db, {
            email: recipient.email,
            reason: delivery.suppression,
            providerCode: delivery.code,
            now,
          });
        }
        return { accepted: false, retryable: delivery.retryable };
      },
    );
  } catch (error) {
    await claim.release().catch(() => undefined);
    throw error;
  }

  const acceptedCount = outcomes.reduce((sum, item) => sum + (item.accepted ? 1 : 0), 0);
  if (acceptedCount === 0 && outcomes.some((item) => item.retryable)) {
    await claim.release().catch(() => undefined);
  }
  return acceptedCount;
}

/**
 * Fire a host-join notification without delaying the participant's join reply.
 */
export function scheduleHostJoinNotification(
  db: Database,
  env: Env,
  executionCtx: ExecutionContext | undefined,
  input: HostJoinNotificationInput,
): void {
  const work = notifyHostOfMeetingJoin(db, env, input).catch((error) => {
    logError("[meetings] Failed to send host-join notification", { meetingLinkId: input.meetingLinkId }, error);
    return 0;
  });
  if (executionCtx) executionCtx.waitUntil(work);
  else void work;
}

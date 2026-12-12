import "@tanstack/react-start/server-only";

import type { Database } from "@orbmeet/db";
import { organizationMembers, organizationSeatReservations } from "@orbmeet/db/schema";
import { count, eq, sql } from "drizzle-orm";
import { logError, logWarn } from "@/lib/logger";
import { withD1Retry } from "@/platform/database/db-utils";
import {
  getSubscription,
  polarClientFromEnv,
  seatChangeRefusal,
  updateSubscriptionSeats,
  type SeatChangeRefusal,
} from "./polar";
import type { PolarSubscription } from "./polar-schema";
import { findLiveSubscriptionId, syncSubscription, type SubscriptionStoreEnv } from "./subscription-store.server";

type SeatsEnv = SubscriptionStoreEnv & { POLAR_ACCESS_TOKEN?: string; POLAR_SERVER?: string };

/**
 * An Organization pays for one seat per member, never fewer than one. Billing
 * owns that count: checkout sells exactly the members there are, and this
 * file is the only place that changes it afterwards. Adding a member raises
 * seats (invoiced now), removing one lowers them from the next period, and
 * the daily reconciliation repairs any drift, including a change made in
 * Polar's portal. Callers run in the Organization's serial scope, so no two
 * seat changes interleave.
 */

/** Polar refused the change and will keep refusing until somebody acts. */
export class SeatChangeRefusedError extends Error {
  constructor(readonly refusal: SeatChangeRefusal) {
    super(`Polar refused the seat change: ${refusal}`);
    this.name = "SeatChangeRefusedError";
  }
}

/**
 * The Polar statuses whose subscription Polar lets change: its own "active"
 * statuses. It refuses a seat change on any other (`InactiveSubscription`),
 * past due, unpaid, paused and incomplete included.
 */
const SEAT_CHANGEABLE_POLAR_STATUSES: ReadonlySet<string> = new Set(["active", "trialing"]);

/**
 * The seat change that brings a subscription to `memberCount` members, or
 * null when none is needed or none can be made. A decrease waits for the next
 * period (`pending_update`); setting the current count again cancels one
 * already scheduled. A subscription ending at its period's end, or one Polar
 * will not change in its status, takes no changes.
 */
export function seatChangeFor(
  subscription: Pick<PolarSubscription, "status" | "seats" | "pending_update" | "cancel_at_period_end">,
  memberCount: number,
  { creditNow = false }: { creditNow?: boolean } = {},
): { seats: number; prorationBehavior: "invoice" | "next_period" } | null {
  const target = Math.max(1, memberCount);
  const current = subscription.seats;
  if (!current || subscription.cancel_at_period_end || !SEAT_CHANGEABLE_POLAR_STATUSES.has(subscription.status)) {
    return null;
  }
  const pending = subscription.pending_update?.seats ?? null;
  if (target > current) return { seats: target, prorationBehavior: "invoice" };
  if (target < current) {
    // Undoing a seat this request just bought is credited at once: the
    // Organization never had the member it was charged for.
    if (creditNow) return { seats: target, prorationBehavior: "invoice" };
    return pending === target ? null : { seats: target, prorationBehavior: "next_period" };
  }
  return pending !== null && pending !== current ? { seats: target, prorationBehavior: "invoice" } : null;
}

async function memberCountOf(db: Database, organizationId: string): Promise<number> {
  const [{ value = 0 } = {}] = await db
    .select({ value: count() })
    .from(organizationMembers)
    .where(eq(organizationMembers.organizationId, organizationId));
  return value;
}

/**
 * Whether `reserveOrganizationSeat` actually increased active seats above the
 * subscription's prior count. Only seats purchased in this request are rolled
 * back with `creditNow`; previously removed seats still wait for renewal.
 */
export interface SeatReservation {
  purchasedFromSeats: number | null;
}

async function persistSeatReservation(
  db: Database,
  organizationId: string,
  subscriptionId: string,
  purchasedFromSeats: number,
): Promise<void> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  await withD1Retry(
    () =>
      db.run(sql`
        insert into ${organizationSeatReservations}
          (organization_id, subscription_id, purchased_from_seats, created_at, updated_at)
        values (${organizationId}, ${subscriptionId}, ${purchasedFromSeats}, ${nowSeconds}, ${nowSeconds})
        on conflict (organization_id) do update set
          subscription_id = excluded.subscription_id,
          purchased_from_seats = case
            when ${organizationSeatReservations.subscriptionId} = excluded.subscription_id
            then min(${organizationSeatReservations.purchasedFromSeats}, excluded.purchased_from_seats)
            else excluded.purchased_from_seats
          end,
          updated_at = excluded.updated_at
      `),
    { idempotent: true },
  );
}

async function clearSeatReservation(db: Database, organizationId: string): Promise<void> {
  await withD1Retry(
    () =>
      db
        .delete(organizationSeatReservations)
        .where(eq(organizationSeatReservations.organizationId, organizationId)),
    { idempotent: true },
  );
}

async function loadPolarSubscription(
  db: Database,
  env: SeatsEnv,
  organizationId: string,
): Promise<{ client: NonNullable<ReturnType<typeof polarClientFromEnv>>; current: PolarSubscription } | null> {
  const liveId = await findLiveSubscriptionId(db, { kind: "organization", organizationId });
  // Never subscribed, or the subscription has ended: no seats to keep.
  if (!liveId) return null;
  const client = polarClientFromEnv(env);
  if (!client) throw new Error("Polar is not configured; cannot change Organization seats");

  // Decide on Polar's current state, pending changes included.
  const current = await getSubscription(client, liveId);
  if (!current) {
    logError("[billing] Polar has no such subscription; check POLAR_SERVER and the token", {
      organizationId,
      subscriptionId: liveId,
    });
    return null;
  }
  await syncSubscription(db, env, current);
  return { client, current };
}

async function applySeatChange(
  db: Database,
  env: SeatsEnv,
  client: NonNullable<ReturnType<typeof polarClientFromEnv>>,
  organizationId: string,
  current: PolarSubscription,
  memberCount: number,
  options: { creditNow?: boolean; persistPurchase?: boolean } = {},
): Promise<{ subscription: PolarSubscription; purchasedFromSeats: number | null; belowFloor: boolean }> {
  const change = seatChangeFor(current, memberCount, options);
  if (!change) {
    // Too few seats and no change possible: the subscription is ending, or
    // in a status Polar will not change it in.
    if ((current.seats ?? 0) < Math.max(1, memberCount)) throw new SeatChangeRefusedError("not_active");
    return { subscription: current, purchasedFromSeats: null, belowFloor: false };
  }
  const purchasedFromSeats =
    current.seats && change.seats > current.seats && change.prorationBehavior === "invoice"
      ? current.seats
      : null;

  let persistedNewReservation = false;
  if (options.persistPurchase && purchasedFromSeats !== null) {
    const existing = await db.query.organizationSeatReservations.findFirst({
      where: { organizationId },
      columns: { organizationId: true },
    });
    await persistSeatReservation(db, organizationId, current.id, purchasedFromSeats);
    persistedNewReservation = !existing;
  }

  try {
    const updated = await updateSubscriptionSeats(client, current.id, change.seats, change.prorationBehavior);
    await syncSubscription(db, env, updated);
    return { subscription: updated, purchasedFromSeats, belowFloor: false };
  } catch (error) {
    const refusal = seatChangeRefusal(error);
    if (refusal && persistedNewReservation) {
      await clearSeatReservation(db, organizationId).catch(() => undefined);
    }
    if (refusal === "below_floor") {
      // The product's minimum, or seats assigned in Polar's portal, hold the
      // count up. The Organization keeps paying for those seats; nothing here
      // can lower them, so it is not a failure.
      logWarn("[billing] Polar would not lower the Organization's seats", {
        organizationId,
        subscriptionId: current.id,
        seats: change.seats,
      });
      return { subscription: current, purchasedFromSeats: null, belowFloor: true };
    }
    if (refusal) throw new SeatChangeRefusedError(refusal);
    throw error;
  }
}

/**
 * Make room for one more member: seats for every current member and the one
 * about to join. Throws `SeatChangeRefusedError` when Polar declines, and the
 * member must not then be added.
 */
export async function reserveOrganizationSeat(
  db: Database,
  env: SeatsEnv,
  organizationId: string,
): Promise<SeatReservation> {
  const loaded = await loadPolarSubscription(db, env, organizationId);
  if (!loaded) return { purchasedFromSeats: null };
  const { purchasedFromSeats } = await applySeatChange(
    db,
    env,
    loaded.client,
    organizationId,
    loaded.current,
    (await memberCountOf(db, organizationId)) + 1,
    { persistPurchase: true },
  );
  return { purchasedFromSeats };
}

/**
 * Reconcile seats back to `memberCount`, immediately crediting any unconsumed
 * seat increase recorded by `reserveOrganizationSeat` and scheduling any
 * remaining reduction (from normal mid-cycle member removals) for `next_period`.
 */
async function reconcileOrganizationSeats(
  db: Database,
  env: SeatsEnv,
  organizationId: string,
  reservation?: SeatReservation,
): Promise<void> {
  const [members, stored, loaded] = await Promise.all([
    memberCountOf(db, organizationId),
    db.query.organizationSeatReservations.findFirst({
      where: { organizationId },
      columns: { subscriptionId: true, purchasedFromSeats: true },
    }),
    loadPolarSubscription(db, env, organizationId),
  ]);
  if (!loaded) {
    if (stored) await clearSeatReservation(db, organizationId);
    return;
  }
  let { current } = loaded;
  const storedBaseline = stored?.subscriptionId === current.id ? stored.purchasedFromSeats : null;
  const memoryBaseline = reservation?.purchasedFromSeats ?? null;
  const purchasedFromSeats =
    storedBaseline !== null && memoryBaseline !== null
      ? Math.min(storedBaseline, memoryBaseline)
      : storedBaseline ?? memoryBaseline;

  let floorReachedAt: number | null = null;
  if (purchasedFromSeats !== null) {
    const creditTarget = Math.max(members, purchasedFromSeats);
    if ((current.seats ?? 0) > creditTarget) {
      const credited = await applySeatChange(
        db,
        env,
        loaded.client,
        organizationId,
        current,
        creditTarget,
        { creditNow: true },
      );
      current = credited.subscription;
      if (credited.belowFloor) floorReachedAt = creditTarget;
    }
    // Keep the reservation while Polar could not apply the credit (e.g. past_due/paused)
    // so an immediate credit still runs once the subscription becomes active again.
    if (stored && ((current.seats ?? 0) <= creditTarget || floorReachedAt !== null)) {
      await clearSeatReservation(db, organizationId);
    }
  } else if (stored) {
    // The stored purchase belonged to an earlier subscription; drop it.
    await clearSeatReservation(db, organizationId);
  }

  // If Polar already refused to lower seats to `floorReachedAt >= members`,
  // asking for `members` would hit the same floor a second time.
  if (floorReachedAt !== null && members <= floorReachedAt) return;
  await applySeatChange(db, env, loaded.client, organizationId, current, members);
}

/**
 * Give back a seat `reserveOrganizationSeat` reserved for a member who was
 * then not added. If the reservation actually purchased a new seat, credit
 * only that increase now; otherwise restore the next-period seat target
 * without prematurely crediting seats from earlier mid-cycle removals.
 */
export async function releaseReservedOrganizationSeat(
  db: Database,
  env: SeatsEnv,
  organizationId: string,
  reservation?: SeatReservation,
): Promise<void> {
  await reconcileOrganizationSeats(db, env, organizationId, reservation);
}

/** Bring seats to the members the Organization has now. */
export async function syncOrganizationSeats(
  db: Database,
  env: SeatsEnv,
  organizationId: string,
): Promise<void> {
  await reconcileOrganizationSeats(db, env, organizationId);
}

import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { PAID_SUBSCRIPTION_TIERS, SUBSCRIPTION_STATUSES as SUBSCRIPTION_STATUS_VALUES } from "@orbmeet/domain-model";
import { billingEventTimestamp, oneOf, requiredTrimmedTextLength } from "./columns.ts";
import { users } from "./identity.ts";
import { organizations } from "./organizations.ts";

// ============================================================================
// BILLING
// ============================================================================

/**
 * The billing provider's subscriptions, as last read from it: the only source
 * of paid entitlements. A user's Pro plan, and an Organization's plan and
 * seats, are derived from these rows and stored nowhere else.
 *
 * Each row belongs to exactly one customer: a user, who can buy Pro, or an
 * Organization, which buys the seat-based Organization plan. `plan` is the plan
 * the subscription's product grants that customer, null for any product that
 * grants none (one the customer switched to in the provider's portal): a plan
 * is granted by status and product together, never by status alone.
 * `source_version` is the provider's own modification time in epoch
 * microseconds, its own precision, so a late or repeated read never
 * overwrites a newer one, however close together the two were made. One
 * writer: modules/billing/server/subscription-store.server.ts.
 */
export const billingSubscriptions = sqliteTable(
  "billing_subscriptions",
  {
    // The provider's subscription id.
    id: text("id").notNull().primaryKey(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").references(() => organizations.id, { onDelete: "cascade" }),
    status: text("status", { enum: SUBSCRIPTION_STATUS_VALUES }).notNull(),
    // Paid seats. Organization subscriptions only.
    seats: integer("seats"),
    cancelAtPeriodEnd: integer("cancel_at_period_end", { mode: "boolean" }).notNull(),
    currentPeriodEnd: billingEventTimestamp("current_period_end"),
    plan: text("plan", { enum: PAID_SUBSCRIPTION_TIERS }),
    sourceVersion: integer("source_version").notNull(),
  },
  (table) => [
    index("billing_subscriptions_user_idx").on(table.userId),
    index("billing_subscriptions_organization_idx").on(table.organizationId),
    index("billing_subscriptions_org_status_idx")
      .on(table.organizationId, table.status, table.plan)
      .where(sql`${table.organizationId} is not null`),
    index("billing_subscriptions_user_status_idx")
      .on(table.userId, table.status, table.plan)
      .where(sql`${table.userId} is not null`),
    check(
      "billing_subscriptions_one_customer_check",
      sql`(${table.userId} IS NULL) <> (${table.organizationId} IS NULL)`,
    ),
    check(
      "billing_subscriptions_seats_check",
      sql`(${table.organizationId} IS NULL AND ${table.seats} IS NULL) OR (${table.organizationId} IS NOT NULL AND ${table.seats} >= 1)`,
    ),
    check("billing_subscriptions_status_check", oneOf(table.status, SUBSCRIPTION_STATUS_VALUES)),
    check(
      "billing_subscriptions_plan_check",
      sql`${table.plan} IS NULL OR (${table.plan} = 'pro' AND ${table.userId} IS NOT NULL) OR (${table.plan} = 'organization' AND ${table.organizationId} IS NOT NULL)`,
    ),
  ],
);

/**
 * Records an in-flight or unconsumed seat purchase for an Organization invite.
 *
 * Invitations buy a paid seat before inserting `organization_members`. Keeping
 * the pre-purchase seat count durably in D1 ensures that if the membership
 * insert fails (or immediate rollback fails) and the caller does not retry,
 * later seat reconciliation credits those unconsumed seats immediately
 * (`invoice`) rather than deferring the reduction to `next_period`.
 */
export const organizationSeatReservations = sqliteTable(
  "organization_seat_reservations",
  {
    organizationId: text("organization_id")
      .notNull()
      .primaryKey()
      .references(() => organizations.id, { onDelete: "cascade" }),
    subscriptionId: text("subscription_id").notNull(),
    purchasedFromSeats: integer("purchased_from_seats").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
  },
  (table) => [
    check(
      "organization_seat_reservations_subscription_id_length_check",
      requiredTrimmedTextLength(table.subscriptionId, 255),
    ),
    check(
      "organization_seat_reservations_purchased_from_seats_check",
      sql`${table.purchasedFromSeats} >= 1`,
    ),
    check(
      "organization_seat_reservations_updated_after_created_check",
      sql`${table.updatedAt} >= ${table.createdAt}`,
    ),
  ],
);

export type OrganizationSeatReservation = typeof organizationSeatReservations.$inferSelect;

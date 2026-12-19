import { eq } from "drizzle-orm";
import { expirationReasonOf } from "@revenuedot/core";
import { schema, type DB } from "@revenuedot/db";
import { subRowToDomain } from "../repo/customers.js";
import { recordEvent } from "./events.js";

const { subscriptions, customers, customerAliases } = schema;

/**
 * Records EXPIRATION for an ended subscription. `deliver: false` (a replay of store history) keeps it out of webhooks and
 * integrations; `at` dates the event when the period ended (the row is written `now`).
 */
export async function recordExpiration(db: DB, s: typeof subscriptions.$inferSelect, now: Date, opts: { deliver?: boolean; at?: Date } = {}) {
  const [customer] = await db.select().from(customers).where(eq(customers.id, s.customerId));
  if (!customer) return;
  const aliases = await db.select({ a: customerAliases.appUserId }).from(customerAliases).where(eq(customerAliases.customerId, customer.id));
  const appUserId = aliases.find((a) => !a.a.startsWith("$RCAnonymousID:"))?.a ?? customer.originalAppUserId;
  const d = subRowToDomain(s);
  if (!s.refundedAt) {
    await recordEvent(db, {
      projectId: s.projectId, appId: s.appId, customer, appUserId,
      derived: { type: "EXPIRATION", expirationReason: expirationReasonOf(d) },
      subject: {
        store: d.store, productId: d.productIdentifier, productPlanId: d.productPlanIdentifier, periodType: d.periodType,
        purchasedAt: d.purchaseDate, expiresAt: d.expiresDate, transactionId: d.storeTransactionId ?? null,
        originalTransactionId: d.originalTransactionId ?? s.storeKey, isSandbox: d.isSandbox, isFamilyShare: d.ownershipType === "FAMILY_SHARED",
        countryCode: s.countryCode, price: d.price, priceUsd: s.priceUsd, presentedOfferingId: s.presentedOfferingId,
      },
      now, deliver: opts.deliver, at: opts.at,
    });
  }
}

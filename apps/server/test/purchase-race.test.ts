// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: the same purchase recorded by two requests at once (a web checkout's success page and Stripe's webhook, or
// two receipt posts). Both read "no subscription yet" before either inserts; the second insert used to fail with a
// duplicate key on subscriptions_store_key (a 500 to Stripe). Found by CI's test-postgres run of web-safety.test.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import { harness, type Harness } from "../../../packages/contract/src/harness.js";
import { getOrCreateCustomer } from "../src/repo/customers.js";
import { applyPurchases } from "../src/services/purchases.js";
import type { VerifiedPurchase } from "../src/stores/types.js";
import type { DB } from "@revenuedot/db";
import type { PgTable } from "drizzle-orm/pg-core";

const DAY = 86_400_000;
const NOW = Date.parse("2026-09-01T12:00:00Z");
let h: Harness;
beforeEach(async () => { h = await harness(); h.setNow(new Date(NOW)); });
afterEach(async () => { await h.close(); });

describe("one purchase applied by several requests at once", () => {
  it("records one subscription, one INITIAL_PURCHASE and one transaction, with no error", async () => {
    const user = "racer";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    const purchase = {
      kind: "subscription", store: "stripe", storeKey: "sub_race", productIdentifier: "pro_monthly", isSandbox: true,
      purchaseDate: new Date(NOW), originalPurchaseDate: new Date(NOW), expiresDate: new Date(NOW + 30 * DAY),
      periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: "in_race", originalTransactionId: "sub_race",
      unsubscribeDetectedAt: null, price: { amount: 9.99, currency: "USD" },
    } as unknown as VerifiedPurchase;
    const ctx = { projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false };
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => applyPurchases(h.db, customer, [purchase], ctx)));
    expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
    const subs = await h.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, "proj1"), eq(schema.subscriptions.storeKey, "sub_race")));
    expect(subs).toHaveLength(1);
    const events = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "INITIAL_PURCHASE")));
    expect(events).toHaveLength(1);
    const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_race")));
    expect(txns).toHaveLength(1);
  });

  it("a one-time purchase: one non-subscription row, one NON_RENEWING_PURCHASE and one transaction, with no error", async () => {
    // Stripe's checkout.session.completed webhook and the app's cs_ receipt for a lifetime purchase, at the same moment.
    const user = "racer_once";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    const purchase = {
      kind: "non_subscription", store: "stripe", productIdentifier: "pro_lifetime", storeTransactionId: "pi_race", isSandbox: true,
      isConsumable: false, purchaseDate: new Date(NOW), price: { amount: 49, currency: "USD" },
    } as unknown as VerifiedPurchase;
    const ctx = { projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false };
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => applyPurchases(h.db, customer, [purchase], ctx)));
    expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
    const rows = await h.db.select().from(schema.nonSubscriptions).where(and(eq(schema.nonSubscriptions.projectId, "proj1"), eq(schema.nonSubscriptions.storeTransactionId, "pi_race")));
    expect(rows).toHaveLength(1);
    const events = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "NON_RENEWING_PURCHASE")));
    expect(events).toHaveLength(1);
    const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "pi_race")));
    expect(txns).toHaveLength(1);
  });

  // Production reads through Cloudflare Hyperdrive, which caches SELECTs: a request can keep reading "no row" for a
  // key another request has just stored. The second write must then get the stored row from the write itself, once.
  describe("while reads of the purchase tables come from a stale cache", () => {
    const subscription = (key: string) => ({
      kind: "subscription", store: "stripe", storeKey: key, productIdentifier: "pro_monthly", isSandbox: true,
      purchaseDate: new Date(NOW), originalPurchaseDate: new Date(NOW), expiresDate: new Date(NOW + 30 * DAY),
      periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: `in_${key}`, originalTransactionId: key,
      unsubscribeDetectedAt: null, price: { amount: 9.99, currency: "USD" },
    }) as unknown as VerifiedPurchase;
    const oneTime = (id: string) => ({
      kind: "non_subscription", store: "stripe", productIdentifier: "pro_lifetime", storeTransactionId: id, isSandbox: true,
      isConsumable: false, purchaseDate: new Date(NOW), price: { amount: 49, currency: "USD" },
    }) as unknown as VerifiedPurchase;

    /** `db` whose SELECTs from `table` always find nothing (Hyperdrive's cached empty result), counting INSERTs into it. */
    function staleReads(db: DB, table: PgTable, maxInserts = 6) {
      const counts = { inserts: 0 };
      const empty: unknown = new Proxy(() => {}, {
        get: (_t, k) => (k === "then" ? (ok: (v: unknown[]) => unknown) => Promise.resolve([]).then(ok) : () => empty),
      });
      const stale = new Proxy(db, {
        get(target, k) {
          if (k === "select") return (...a: unknown[]) => {
            const builder = (target.select as (...x: unknown[]) => { from: (t: unknown) => unknown })(...a);
            return new Proxy(builder, { get: (b, m) => (m === "from" ? (t: unknown) => (t === table ? empty : b.from(t)) : Reflect.get(b, m)) });
          };
          if (k === "insert") return (t: PgTable) => {
            // A retry loop on the cached read would spin until the request times out; stop it here so the test fails instead.
            if (t === table && ++counts.inserts > maxInserts) throw new Error(`more than ${maxInserts} inserts into one purchase table: an unbounded retry`);
            return target.insert(t);
          };
          const v = Reflect.get(target, k);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      return { db: stale as DB, counts };
    }

    it("a subscription the webhook stored: the receipt applies over it with one insert attempt, no error and no second INITIAL_PURCHASE", async () => {
      const user = "stale_sub";
      const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
      const ctx = { projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false };
      await applyPurchases(h.db, customer, [subscription("sub_stale")], ctx); // Stripe's webhook, first
      const stale = staleReads(h.db, schema.subscriptions);
      const owner = await applyPurchases(stale.db, customer, [subscription("sub_stale")], { ...ctx, fromDevice: true }); // the app's receipt
      expect(stale.counts.inserts).toBe(1);
      expect(owner.id).toBe(customer.id);
      const subs = await h.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, "proj1"), eq(schema.subscriptions.storeKey, "sub_stale")));
      expect(subs).toHaveLength(1);
      expect(subs[0]!.customerId).toBe(customer.id);
      const events = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "INITIAL_PURCHASE")));
      expect(events).toHaveLength(1);
      const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_sub_stale")));
      expect(txns).toHaveLength(1);
    });

    it("four requests for one new subscription at once: one row, one INITIAL_PURCHASE, at most two insert attempts each", async () => {
      const user = "stale_sub_race";
      const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
      const ctx = { projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false };
      const runs = Array.from({ length: 4 }, () => staleReads(h.db, schema.subscriptions));
      const results = await Promise.allSettled(runs.map((r) => applyPurchases(r.db, customer, [subscription("sub_stale_race")], ctx)));
      expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
      for (const r of runs) expect(r.counts.inserts).toBe(1);
      const subs = await h.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, "proj1"), eq(schema.subscriptions.storeKey, "sub_stale_race")));
      expect(subs).toHaveLength(1);
      const events = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "INITIAL_PURCHASE")));
      expect(events).toHaveLength(1);
      const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_sub_stale_race")));
      expect(txns).toHaveLength(1);
    });

    it("a one-time purchase the webhook stored: one insert attempt, no error and no second NON_RENEWING_PURCHASE", async () => {
      const user = "stale_once";
      const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
      const ctx = { projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false };
      await applyPurchases(h.db, customer, [oneTime("pi_stale")], ctx);
      const stale = staleReads(h.db, schema.nonSubscriptions);
      const owner = await applyPurchases(stale.db, customer, [oneTime("pi_stale")], { ...ctx, fromDevice: true });
      expect(stale.counts.inserts).toBe(1);
      expect(owner.id).toBe(customer.id);
      const rows = await h.db.select().from(schema.nonSubscriptions).where(and(eq(schema.nonSubscriptions.projectId, "proj1"), eq(schema.nonSubscriptions.storeTransactionId, "pi_stale")));
      expect(rows).toHaveLength(1);
      const events = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "NON_RENEWING_PURCHASE")));
      expect(events).toHaveLength(1);
    });
  });
});

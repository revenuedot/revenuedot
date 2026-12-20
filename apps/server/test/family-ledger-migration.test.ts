// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: migration 0058 sets Family Sharing copies booked at the organizer's price to $0, and nothing else.
// Docs: https://revenuedot.app/docs
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { asc, sql } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import { harness, type Harness } from "../../../packages/contract/src/harness.js";
import { getOrCreateCustomer } from "../src/repo/customers.js";

let h: Harness;
beforeEach(async () => { h = await harness(); });
afterEach(async () => { await h.close(); });

const DAY = 86_400_000;
const T = Date.parse("2026-11-01T00:00:00Z");
const migration = async () => {
  const text = readFileSync(new URL("../../../packages/db/migrations/0058_family_ledger_zero.sql", import.meta.url), "utf8");
  await h.db.transaction(async (tx) => {
    for (const st of text.split("--> statement-breakpoint").map((x) => x.trim()).filter(Boolean)) await tx.execute(sql.raw(st));
  });
};

describe("migration 0058 sets family copies' ledger rows to $0", () => {
  it("zeroes a family copy's sales, refund and events; keeps the member's own later purchase, others' sales and delivered events", async () => {
    const { customer: member } = await getOrCreateCustomer(h.db, "proj1", "member", new Date(T));
    const { customer: buyer } = await getOrCreateCustomer(h.db, "proj1", "buyer", new Date(T));
    const sub = (id: string, customerId: string, key: string, ownershipType: string, from: number, to: number) => ({
      id, projectId: "proj1", customerId, appId: "app_ios", store: "app_store", storeKey: key, productIdentifier: "pro_monthly",
      purchaseDate: new Date(to - 30 * DAY), originalPurchaseDate: new Date(from), expiresDate: new Date(to), ownershipType, storeTransactionId: key,
    });
    // The member's family copy ran from T to T+60d (Apple revoked it then); later they bought the product themselves.
    // Another member's copy was crossgraded from pro_monthly to pro_annual (its row names the current product only), and a
    // third member, while their copy runs, also bought the product themselves and has a sale only an event names theirs.
    const { customer: cross } = await getOrCreateCustomer(h.db, "proj1", "cross", new Date(T));
    const { customer: both } = await getOrCreateCustomer(h.db, "proj1", "both", new Date(T));
    await h.db.insert(schema.subscriptions).values([
      { ...sub("sub_fam", member.id, "500", "FAMILY_SHARED", T, T + 90 * DAY), refundedAt: new Date(T + 60 * DAY) },
      sub("sub_own", member.id, "700", "PURCHASED", T + 70 * DAY, T + 100 * DAY),
      sub("sub_buyer", buyer.id, "800", "PURCHASED", T, T + 30 * DAY),
      { ...sub("sub_cross", cross.id, "600", "FAMILY_SHARED", T, T + 400 * DAY), productIdentifier: "pro_annual" },
      sub("sub_both_fam", both.id, "650", "FAMILY_SHARED", T, T + 120 * DAY),
      sub("sub_both_own", both.id, "660", "PURCHASED", T + 10 * DAY, T + 40 * DAY),
    ]);
    let n = 0;
    const tx = (customerId: string, id: string, kind: string, at: number, usd: number) => ({
      id: `txn_${++n}`, projectId: "proj1", customerId, appId: "app_ios", store: "app_store", storeTransactionId: id, productIdentifier: "pro_monthly",
      kind, isSandbox: false, purchasedAt: new Date(at), revenueUsd: usd, priceAmount: Math.abs(usd), priceCurrency: "USD", taxAmount: 0.5, createdAt: new Date(at),
    });
    await h.db.insert(schema.transactions).values([
      tx(member.id, "500", "purchase", T, 9.99), tx(member.id, "501", "renewal", T + 30 * DAY, 9.99), tx(member.id, "501", "refund", T + 60 * DAY, -9.99),
      tx(member.id, "700", "purchase", T + 70 * DAY, 9.99),
      tx(buyer.id, "800", "purchase", T, 9.99),
      tx(cross.id, "600", "purchase", T, 9.99),
      tx(both.id, "660", "purchase", T + 10 * DAY, 9.99), tx(both.id, "670", "renewal", T + 50 * DAY, 9.99),
    ]);
    // A family one-time purchase booked at its price.
    await h.db.insert(schema.nonSubscriptions).values({ id: "ns_fam", projectId: "proj1", customerId: member.id, appId: "app_ios", store: "app_store", productIdentifier: "lifetime",
      storeTransactionId: "900", purchaseDate: new Date(T), ownershipType: "FAMILY_SHARED", priceAmount: 49.99, priceCurrency: "USD", priceUsd: 49.99 });
    await h.db.insert(schema.transactions).values({ ...tx(member.id, "900", "one_time", T, 49.99), productIdentifier: "lifetime" });
    const ev = (id: string, type: string, txId: string, fam: boolean, price: number, customerId = member.id) => ({
      id, projectId: "proj1", customerId, type, environment: "production", appId: "app_ios", eventTimestampMs: T, createdAt: new Date(T),
      payload: { api_version: "1.0", event: { type, transaction_id: txId, is_family_share: fam, price, price_in_purchased_currency: price } },
    });
    await h.db.insert(schema.events).values([ev("evt_fam", "RENEWAL", "501", true, 9.99), ev("evt_sent", "RENEWAL", "500", true, 9.99), ev("evt_own", "INITIAL_PURCHASE", "700", false, 9.99),
      ev("evt_cross", "INITIAL_PURCHASE", "600", true, 9.99, cross.id), ev("evt_both", "RENEWAL", "670", false, 9.99, both.id)]);
    await h.db.insert(schema.webhooks).values({ id: "wh1", projectId: "proj1", name: "Hook", url: "https://hooks.example.com/rd", signingSecret: "whsec_x", environment: "both" });
    await h.db.insert(schema.webhookDeliveries).values({ id: "wd1", webhookId: "wh1", eventId: "evt_sent", projectId: "proj1" } as never);

    for (let i = 0; i < 2; i++) await migration(); // idempotent
    const rows = await h.db.select().from(schema.transactions).orderBy(asc(schema.transactions.id));
    expect(rows.map((r) => [r.storeTransactionId, r.kind, r.revenueUsd, r.priceAmount, r.taxAmount])).toEqual([
      ["500", "purchase", 0, 0, 0], ["501", "renewal", 0, 0, 0], ["501", "refund", 0, 0, 0],
      ["700", "purchase", 9.99, 9.99, 0.5], ["800", "purchase", 9.99, 9.99, 0.5],
      ["600", "purchase", 0, 0, 0], // crossgraded copy: its own event says family
      ["660", "purchase", 9.99, 9.99, 0.5], // the member's own chain covers it, inside the family window
      ["670", "renewal", 9.99, 9.99, 0.5], // its own event says not family, inside the family window
      ["900", "one_time", 0, 0, 0],
    ]);
    const events = Object.fromEntries((await h.db.select().from(schema.events)).map((e) => [e.id, [(e.payload as any).event.price, (e.payload as any).event.price_in_purchased_currency]]));
    expect(events).toEqual({ evt_fam: [0, 0], evt_sent: [9.99, 9.99], evt_own: [9.99, 9.99], evt_cross: [0, 0], evt_both: [9.99, 9.99] });
  });

  it("runs on a database with no family copies", async () => {
    await migration();
    expect(await h.db.select().from(schema.transactions)).toEqual([]);
  });
});

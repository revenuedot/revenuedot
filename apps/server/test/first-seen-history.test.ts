import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { asc } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import { setAppleRootsForTesting } from "../src/stores/apple/index.js";
import { FIRST_SEEN_HISTORY_MS } from "../src/services/purchases.js";
import { tick } from "../src/services/tick.js";
import { applyPurchases } from "../src/services/purchases.js";
import { getOrCreateCustomer } from "../src/repo/customers.js";
import type { VerifiedPurchase } from "../src/stores/types.js";
import { DAY, T0, appleHarness, notificationBody, renewalInfo, signJws, transaction, type AppleHarness, type Pki } from "./apple-fixtures.js";
import { makePki } from "./apple-fixtures.js";

// A purchase that first reaches RevenueDot long after it was made (an app restoring purchases from years ago, an annual
// subscriber whose purchase predates the switch) is history: it is recorded, but no webhook or partner integration hears
// of it, so Google Analytics, Meta, Mixpanel and the rest never count an old sale as a new one.

let pki: Pki;
let h: AppleHarness | undefined;
beforeAll(async () => { pki = await makePki(); setAppleRootsForTesting([pki.rootPem]); });
afterAll(() => setAppleRootsForTesting(null));
afterEach(async () => { await h?.close(); h = undefined; });

const withHook = async (x: AppleHarness) =>
  x.db.insert(schema.webhooks).values({ id: "wh1", projectId: "proj1", name: "Hook", url: "https://hooks.example.com/rd", signingSecret: "whsec_x", environment: "both" });
const delivered = async (x: AppleHarness) => {
  const rows = await x.db.select().from(schema.webhookDeliveries);
  const events = new Map((await x.db.select().from(schema.events)).map((e) => [e.id, e]));
  return rows.map((r) => events.get(r.eventId)!.type).sort();
};
const recorded = async (x: AppleHarness) => (await x.db.select().from(schema.events).orderBy(asc(schema.events.createdAt))).map((e) => e.type);

describe("purchases first seen long after they were made", () => {
  it("records a restored, long-expired subscription without delivering its events", async () => {
    h = await appleHarness();
    await withHook(h);
    const old = transaction({ transactionId: "2000000100", purchaseDate: T0 - 400 * DAY, originalPurchaseDate: T0 - 400 * DAY, expiresDate: T0 - 393 * DAY, signedDate: T0 - 400 * DAY });
    expect((await h.postReceipt("user1", await signJws(old, pki))).status).toBe(200);
    expect(await recorded(h)).toEqual(["INITIAL_PURCHASE", "EXPIRATION"]);
    expect(await delivered(h)).toEqual([]);
    // The sale stays in the ledger at its own date, so charts still count it.
    const [sale] = await h.db.select().from(schema.transactions);
    expect(sale).toMatchObject({ storeTransactionId: "2000000100", kind: "purchase", purchasedAt: new Date(T0 - 400 * DAY) });
    // The EXPIRATION is dated when access ended, and the expiry sweep announces nothing late.
    const [expiration] = (await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION");
    expect(expiration?.eventTimestampMs).toBe(T0 - 393 * DAY);
    await tick(h.db, h.now(), (async () => new Response("{}")) as unknown as typeof fetch);
    expect(await recorded(h)).toEqual(["INITIAL_PURCHASE", "EXPIRATION"]);
    expect(await delivered(h)).toEqual([]);
  });

  it("still announces the end of a history chain that was active when first seen", async () => {
    h = await appleHarness();
    await withHook(h);
    const monthly = transaction({ transactionId: "2000000150", purchaseDate: T0 - 20 * DAY, originalPurchaseDate: T0 - 20 * DAY, expiresDate: T0 + 10 * DAY, signedDate: T0 - 20 * DAY });
    await h.postReceipt("user5", await signJws(monthly, pki));
    expect(await delivered(h)).toEqual([]);
    h.setNow(T0 + 11 * DAY);
    await tick(h.db, h.now(), (async () => new Response("{}")) as unknown as typeof fetch);
    expect(await delivered(h)).toEqual(["EXPIRATION"]);
  });

  it("records an active chain bought before the switch without delivering it, then delivers its next renewal", async () => {
    h = await appleHarness();
    await withHook(h);
    const annual = transaction({ transactionId: "2000000200", productId: "pro_annual", purchaseDate: T0 - 100 * DAY, originalPurchaseDate: T0 - 100 * DAY, expiresDate: T0 + 265 * DAY, signedDate: T0 - 100 * DAY, price: 39990 });
    await h.postReceipt("user2", await signJws(annual, pki));
    expect(await recorded(h)).toEqual(["INITIAL_PURCHASE"]);
    expect(await delivered(h)).toEqual([]);

    h.setNow(T0 + 265 * DAY);
    const renewed = transaction({ transactionId: "2000000201", originalTransactionId: "2000000200", productId: "pro_annual", purchaseDate: T0 + 265 * DAY, originalPurchaseDate: T0 - 100 * DAY, expiresDate: T0 + 630 * DAY, signedDate: T0 + 265 * DAY, price: 39990 });
    const res = await h.notify(await notificationBody(pki, "DID_RENEW", undefined, renewed, renewalInfo({ originalTransactionId: "2000000200", productId: "pro_annual", autoRenewProductId: "pro_annual" }), { signedDate: T0 + 265 * DAY }));
    expect(res.status).toBe(200);
    expect(await delivered(h)).toEqual(["RENEWAL"]);
  });

  it("delivers a purchase first seen within the window (a late notification retry)", async () => {
    h = await appleHarness();
    await withHook(h);
    const late = transaction({ transactionId: "2000000300", purchaseDate: T0 - (FIRST_SEEN_HISTORY_MS - DAY), originalPurchaseDate: T0 - (FIRST_SEEN_HISTORY_MS - DAY), expiresDate: T0 + 20 * DAY, signedDate: T0 - 6 * DAY });
    await h.postReceipt("user3", await signJws(late, pki));
    expect(await delivered(h)).toEqual(["INITIAL_PURCHASE"]);
  });

  it("delivers a recent refund that arrives with a purchase's first sighting", async () => {
    h = await appleHarness();
    await withHook(h);
    const refunded = transaction({ transactionId: "2000000500", productId: "lifetime", type: "Non-Consumable", purchaseDate: T0 - 20 * DAY, originalPurchaseDate: T0 - 20 * DAY, expiresDate: undefined, signedDate: T0 - DAY, price: 49990, revocationDate: T0 - DAY, revocationReason: 0 });
    await h.postReceipt("user6", await signJws(refunded, pki));
    expect(await recorded(h)).toEqual(["NON_RENEWING_PURCHASE", "CANCELLATION"]);
    expect(await delivered(h)).toEqual(["CANCELLATION"]);
  });

  // The same chain, first seen late: from the app's receipt every event is old state; from a store notification today,
  // the change it reports is news.
  const lateChain = (over: Record<string, unknown> = {}) => ({
    kind: "subscription", store: "app_store", storeKey: "2000000700", productIdentifier: "pro_monthly", isSandbox: false,
    purchaseDate: new Date(T0 - 400 * DAY), originalPurchaseDate: new Date(T0 - 400 * DAY), expiresDate: new Date(T0 - 370 * DAY),
    periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: "2000000700", originalTransactionId: "2000000700",
    unsubscribeDetectedAt: new Date(T0), price: { amount: 9.99, currency: "USD" }, ...over,
  }) as unknown as VerifiedPurchase;
  const apply = async (x: AppleHarness, p: VerifiedPurchase, fromDevice: boolean) => {
    const { customer } = await getOrCreateCustomer(x.db, "proj1", "user8", x.now());
    await applyPurchases(x.db, customer, [p], { projectId: "proj1", appId: null, appUserId: "user8", now: x.now(), fromDevice });
  };

  it("keeps every event of a long-ended chain an app restores out of partners, auto-renew state included", async () => {
    h = await appleHarness();
    await withHook(h);
    await apply(h, lateChain(), true);
    expect(await recorded(h)).toEqual(expect.arrayContaining(["INITIAL_PURCHASE", "CANCELLATION", "EXPIRATION"]));
    expect(await delivered(h)).toEqual([]);
  });

  it("delivers a change a store notification reports today for a chain first seen late, but not its old sale", async () => {
    h = await appleHarness();
    await withHook(h);
    await apply(h, lateChain({ purchaseDate: new Date(T0 - 20 * DAY), originalPurchaseDate: new Date(T0 - 20 * DAY), expiresDate: new Date(T0 + 10 * DAY) }), false);
    expect(await recorded(h)).toEqual(expect.arrayContaining(["INITIAL_PURCHASE", "CANCELLATION"]));
    expect(await delivered(h)).toEqual(["CANCELLATION"]);
  });

  it("leaves Family Sharing access as news: the date is the organizer's purchase", async () => {
    h = await appleHarness();
    await withHook(h);
    const shared = transaction({ transactionId: "2000000600", productId: "pro_annual", inAppOwnershipType: "FAMILY_SHARED", purchaseDate: T0 - 100 * DAY, originalPurchaseDate: T0 - 100 * DAY, expiresDate: T0 + 265 * DAY, signedDate: T0 - 100 * DAY, price: 39990 });
    await h.postReceipt("user7", await signJws(shared, pki));
    expect(await delivered(h)).toEqual(["INITIAL_PURCHASE"]);
  });

  it("records a restored one-time purchase from long ago without delivering it", async () => {
    h = await appleHarness();
    await withHook(h);
    const lifetime = transaction({ transactionId: "2000000400", productId: "lifetime", type: "Non-Consumable", purchaseDate: T0 - 200 * DAY, originalPurchaseDate: T0 - 200 * DAY, expiresDate: undefined, signedDate: T0 - 200 * DAY, price: 49990 });
    await h.postReceipt("user4", await signJws(lifetime, pki));
    expect(await recorded(h)).toEqual(["NON_RENEWING_PURCHASE"]);
    expect(await delivered(h)).toEqual([]);
    // A fresh purchase by the same customer is news.
    const fresh = transaction({ transactionId: "2000000401", productId: "coins_100", type: "Consumable", purchaseDate: T0, originalPurchaseDate: T0, expiresDate: undefined, signedDate: T0, price: 990 });
    await h.postReceipt("user4", await signJws(fresh, pki));
    expect(await delivered(h)).toEqual(["NON_RENEWING_PURCHASE"]);
  });
});

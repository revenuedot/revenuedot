/**
 * App Store ordering and transport bugs reported as revenuedot/revenuedot#213, #214 and #215:
 * - #213: a stale device copy of a transaction must not hide Apple's newer signed copy (a refund) of the same transaction.
 * - #214: a late, older notification for a one-time purchase must not undo a refund applied before it.
 * - #215: an App Store Server API body that fails mid-read is a retryable 503, not an empty history.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import { setAppleRootsForTesting } from "../src/stores/apple/index.js";
import { AppStoreServerApi } from "../src/stores/apple/api.js";
import { latestPerChain } from "../src/stores/apple/map.js";
import {
  DAY, T0, appleHarness, makeP8, makePki, mockAppleApi, notificationBody, renewalInfo, signJws, transaction,
  type AppleHarness, type Pki,
} from "./apple-fixtures.js";

let pki: Pki;
let h: AppleHarness | undefined;
beforeAll(async () => {
  pki = await makePki();
  setAppleRootsForTesting([pki.rootPem]);
});
afterAll(() => setAppleRootsForTesting(null));
afterEach(async () => { await h?.close(); h = undefined; });

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

describe("#215 App Store Server API bodies", () => {
  const api = async (respond: () => Response) => new AppStoreServerApi({
    keyId: "TEST", issuerId: "test-issuer", privateKey: await makeP8(), bundleId: "com.example.scanner",
  }, async () => respond(), () => new Date(T0));
  const broken = () => new Response(new ReadableStream({ start(c) { c.error(new Error("body connection reset")); } }), { status: 200 });

  it("returns a retryable error when an Apple HTTP body cannot be read", async () => {
    const a = await api(broken);
    await expect(a.history("sandbox", "2000000001")).rejects.toMatchObject({ status: 503 });
  });

  it("reads valid JSON and refuses malformed JSON with 503", async () => {
    const ok = await api(() => Response.json({ signedTransactions: ["a.b.c"], hasMore: false }));
    expect(await ok.history("sandbox", "2000000001")).toEqual(["a.b.c"]);
    const bad = await api(() => new Response("{not json", { status: 200 }));
    await expect(bad.history("sandbox", "2000000001")).rejects.toMatchObject({ status: 503 });
  });

  it("keeps empty 202 and 204 mutation answers working", async () => {
    for (const status of [202, 204]) {
      const a = await api(() => new Response(null, { status }));
      await expect(a.sendConsumptionInformation("sandbox", "2000000001", { customerConsented: true })).resolves.toEqual({});
      await expect(a.configureRealtimeUrl("sandbox", "https://example.com/rt")).resolves.toEqual({});
    }
  });

  it("answers POST /v1/receipts with 503 (never 4xx) when the history body fails mid-read", async () => {
    h = await appleHarness({ credentials: { key_id: "TEST", issuer_id: "test-issuer", private_key: await makeP8() }, fetch: async () => broken() });
    const res = await h.postReceipt("buyer", await signJws(transaction(), pki));
    expect(res.status).toBe(503);
  });
});

describe("#213 copies of the same App Store transaction", () => {
  const stale = transaction();
  const refunded = transaction({ revocationDate: T0 + 5 * DAY, revocationReason: 0, signedDate: T0 + 5 * DAY });
  const reversed = transaction({ signedDate: T0 + 6 * DAY });

  it("keeps Apple's newer signed copy in both arrival orders", () => {
    expect(latestPerChain([stale, refunded])).toEqual([refunded]);
    expect(latestPerChain([refunded, stale])).toEqual([refunded]);
    const once = (over: Record<string, unknown>) => transaction({ transactionId: "3000000002", originalTransactionId: "3000000002", productId: "lifetime", type: "Non-Consumable", expiresDate: undefined, ...over });
    const oneRefunded = once({ revocationDate: T0 + 5 * DAY, signedDate: T0 + 5 * DAY });
    expect(latestPerChain([once({}), oneRefunded])).toEqual([oneRefunded]);
    expect(latestPerChain([oneRefunded, once({})])).toEqual([oneRefunded]);
  });

  it("keeps a newer refund reversal over the refund, in both orders", () => {
    expect(latestPerChain([stale, refunded, reversed])).toEqual([reversed]);
    expect(latestPerChain([reversed, refunded, stale])).toEqual([reversed]);
  });

  it("keeps upgrade selection: the higher product wins over every copy of the upgraded transaction", () => {
    const higher = transaction({ transactionId: "2000000009", originalTransactionId: "2000000001", productId: "pro_annual", purchaseDate: T0 + DAY, expiresDate: T0 + 366 * DAY, signedDate: T0 + DAY });
    const upgraded = transaction({ isUpgraded: true, signedDate: T0 + DAY });
    expect(latestPerChain([stale, higher, upgraded])).toEqual([higher]);
    expect(latestPerChain([stale, upgraded, higher])).toEqual([higher]);
    expect(latestPerChain([upgraded, stale, higher])).toEqual([higher]);
  });

  it("keeps Apple's newer refund when the device reposts the old JWS", async () => {
    const old = transaction();
    const at = T0 + 5 * DAY;
    const revoked = transaction({ revocationDate: at, revocationReason: 0, signedDate: at });
    const signed = await signJws(revoked, pki);
    const api = mockAppleApi({ production: {
      transactions: [signed],
      statuses: { data: [{ lastTransactions: [{
        originalTransactionId: old.originalTransactionId, status: 5, signedTransactionInfo: signed,
        signedRenewalInfo: await signJws(renewalInfo({ autoRenewStatus: 0, signedDate: at }), pki),
      }] }] } as never,
    } });
    h = await appleHarness({ credentials: { key_id: "TEST", issuer_id: "test-issuer", private_key: await makeP8() }, fetch: api.fetch });
    h.setNow(at + 1000);
    const res = await h.postReceipt("buyer", await signJws(old, pki), { is_restore: true });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.subscriber.subscriptions.pro_monthly.refunded_at).toBe(iso(at));
    expect(Date.parse(body.subscriber.entitlements.pro.expires_date)).toBeLessThanOrEqual(at);
  });
});

describe("#214 a late, older notification for a one-time purchase", () => {
  const first = transaction({ transactionId: "3000000002", originalTransactionId: "3000000002", productId: "lifetime", type: "Non-Consumable", expiresDate: undefined });
  const at = T0 + 5 * DAY;
  const refund = transaction({ ...first, revocationDate: at, revocationReason: 0, signedDate: at });
  const ledger = async () => (await h!.db.select({ kind: schema.transactions.kind, occurrence: schema.transactions.occurrence, usd: schema.transactions.revenueUsd })
    .from(schema.transactions).where(and(eq(schema.transactions.store, "app_store"), eq(schema.transactions.storeTransactionId, "3000000002"))))
    .map((r) => `${r.kind}:${r.occurrence}:${r.usd}`).sort();
  const expires = async () => (await h!.customerInfo("buyer")).subscriber.entitlements.pro.expires_date;
  const notify = async (type: string, tx: typeof first, signedDate: number) =>
    expect((await h!.notify(await notificationBody(pki, type, undefined, tx, null, { signedDate }))).status).toBe(200);

  /** Bought at T0 from the device, refunded at T0 + 5 days. */
  async function refunded() {
    h = await appleHarness();
    expect((await h.postReceipt("buyer", await signJws(first, pki))).status).toBe(200);
    h.setNow(at);
    await notify("REFUND", refund, at);
    expect(Date.parse(await expires())).toBe(at);
    await h.newEvents();
  }

  it("does not resurrect a refunded lifetime purchase on an old charge", async () => {
    await refunded();
    const before = await expires();
    h!.setNow(at + 1000);
    await notify("ONE_TIME_CHARGE", first, T0 + 1000);
    expect(await expires()).toBe(before);
    // No false reversal: no event, and the ledger still holds the sale and one refund.
    expect(await h!.newEvents()).toEqual([]);
    expect(await ledger()).toEqual(["one_time:0:9.99", "refund:0:-9.99"]);
    // A stale device copy of the purchase changes nothing either.
    expect((await h!.postReceipt("buyer", await signJws(first, pki))).status).toBe(200);
    expect(await expires()).toBe(before);
    expect(await h!.newEvents()).toEqual([]);
  });

  it("records a duplicate refund once", async () => {
    await refunded();
    h!.setNow(at + 1000);
    await notify("REFUND", refund, at);
    await notify("REFUND", refund, at + 1000);
    expect(await h!.newEvents()).toEqual([]);
    expect(await ledger()).toEqual(["one_time:0:9.99", "refund:0:-9.99"]);
  });

  it("applies a genuinely newer refund reversal, and another refund after it", async () => {
    await refunded();
    h!.setNow(at + DAY);
    await notify("REFUND_REVERSED", transaction({ ...first, signedDate: at + DAY }), at + DAY);
    expect(await expires()).toBeNull();
    expect((await h!.newEvents()).map((e) => e.type)).toEqual(["REFUND_REVERSED"]);
    // The older REFUND delivered again after the reversal does not refund it again.
    await notify("REFUND", refund, at);
    expect(await expires()).toBeNull();
    expect(await h!.newEvents()).toEqual([]);
    const again = T0 + 8 * DAY;
    h!.setNow(again);
    await notify("REFUND", transaction({ ...first, revocationDate: again, revocationReason: 0, signedDate: again }), again);
    expect(Date.parse(await expires())).toBe(again);
    expect((await h!.newEvents()).map((e) => e.type)).toEqual(["CANCELLATION"]);
    expect(await ledger()).toEqual(["one_time:0:9.99", "refund:0:-9.99", "refund:2:-9.99", "refund_reversal:1:9.99"]);
  });
});

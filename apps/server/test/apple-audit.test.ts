import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import type { Deps } from "../src/context.js";
import { createSecretKey } from "../src/services/auth.js";
import { appleFacts, compareChain, dayOf, runAppleAudit, storedFacts } from "../src/services/apple-audit.js";
import { importAppleTransactions } from "../src/services/apple-transactions.js";
import { withStoreSecrets } from "../src/services/store-secrets.js";
import { tick } from "../src/services/tick.js";
import { subscriptionStatus } from "../src/routes/v2/shapes.js";
import { defaultStores } from "../src/stores/index.js";
import { createAppleStore, setAppleRootsForTesting } from "../src/stores/apple/index.js";
import type { FetchFn } from "../src/stores/apple/api.js";
import type { AppleRenewalInfo, AppleTransaction } from "../src/stores/apple/map.js";
import { APP_ID, DAY, T0, appleHarness, makeP8, makePki, notificationBody, renewalInfo, signJws, transaction, type AppleHarness, type Pki } from "./apple-fixtures.js";
import { TEST_ENCRYPTION_KEY } from "./store-secret-helpers.js";

let pki: Pki;
let p8: string;
let h: AppleHarness | undefined;
beforeAll(async () => { pki = await makePki(); p8 = await makeP8(); setAppleRootsForTesting([pki.rootPem]); });
afterAll(() => setAppleRootsForTesting(null));
afterEach(async () => { await h?.close(); h = undefined; });

const HOUR = 3_600_000;
const NOW = T0 + 100 * DAY;
const HEARTBEAT = "https://heartbeat.example.com/hb/abc";
const creds = () => ({ subscription_key_id: "KEY123", subscription_key_issuer: "issuer-1", subscription_private_key: p8 });

/** One chain as Apple has it: its transactions, its status, its renewal info, and the other chains its status answer lists. */
interface Chain { txs: AppleTransaction[]; status: number; renewal?: AppleRenewalInfo | null; with?: string[] }

/**
 * A mock App Store Server API: transaction history, Get All Subscription Statuses (signed at the time of the request,
 * as Apple does), the notification history, and a 429 once for the ids in `limitOnce`.
 */
function mockApple(chains: Record<string, Chain>, o: { history?: string[]; historyPageSize?: number; historyDelayMs?: number; limitOnce?: string[]; now?: () => number; refuseKey?: boolean; notFound?: Record<string, number[]> } = {}) {
  const calls: { method: string; path: string }[] = [];
  const limited = new Set<string>();
  const chainOf = (id: string) => Object.entries(chains).find(([otid, c]) => otid === id || c.txs.some((t) => t.transactionId === id));
  const latest = (c: Chain) => [...c.txs].sort((a, b) => b.purchaseDate - a.purchaseDate)[0]!;
  const fetchFn: FetchFn = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init?.method ?? "GET", path: u.pathname });
    if (u.hostname === "heartbeat.example.com") return new Response("ok");
    if (o.refuseKey) return new Response("{}", { status: 401 });
    if (u.pathname === "/inApps/v1/notifications/history") {
      if (o.historyDelayMs) await new Promise((r) => setTimeout(r, o.historyDelayMs));
      const all = o.history ?? [];
      const from = Number(u.searchParams.get("paginationToken") ?? 0);
      const size = o.historyPageSize ?? 20;
      const more = from + size < all.length;
      return Response.json({ notificationHistory: all.slice(from, from + size).map((p) => ({ signedPayload: p, sendAttempts: [{ attemptDate: T0, sendAttemptResult: "SUCCESS" }] })), hasMore: more, ...(more ? { paginationToken: String(from + size) } : {}) });
    }
    const id = decodeURIComponent(u.pathname.split("/").pop()!);
    if (o.limitOnce?.includes(id) && !limited.has(id) && u.pathname.startsWith("/inApps/v1/subscriptions/")) {
      limited.add(id);
      return new Response("{}", { status: 429, headers: { "retry-after": String((o.now?.() ?? NOW) + 90_000) } });
    }
    const queued = u.pathname.startsWith("/inApps/v1/subscriptions/") ? o.notFound?.[id]?.shift() : undefined;
    if (queued !== undefined) return new Response(JSON.stringify({ errorCode: queued, errorMessage: "Not found." }), { status: 404 });
    const found = chainOf(id);
    if (!found) return new Response(JSON.stringify({ errorCode: 4040010, errorMessage: "Transaction id not found." }), { status: 404 });
    const [otid, chain] = found;
    if (u.pathname.startsWith("/inApps/v2/history/")) {
      return Response.json({ signedTransactions: await Promise.all(chain.txs.map((t) => signJws(t, pki))), hasMore: false });
    }
    if (u.pathname.startsWith("/inApps/v1/subscriptions/")) {
      const signedAt = o.now?.() ?? NOW;
      const entry = async (id: string, c: Chain) => {
        const last = latest(c);
        const r = c.renewal === null ? null : { ...(c.renewal ?? renewalInfo({ originalTransactionId: id, productId: last.productId, autoRenewProductId: last.productId })), signedDate: signedAt };
        return { originalTransactionId: id, status: c.status, signedTransactionInfo: await signJws({ ...last, signedDate: signedAt }, pki), ...(r ? { signedRenewalInfo: await signJws(r, pki) } : {}) };
      };
      const lastTransactions = [await entry(otid, chain), ...await Promise.all((chain.with ?? []).map((w) => entry(w, chains[w]!)))];
      return Response.json({ data: [{ subscriptionGroupIdentifier: "g1", lastTransactions }] });
    }
    return new Response("{}", { status: 404 });
  };
  return { fetch: fetchFn, calls, beats: () => calls.filter((c) => c.path.startsWith("/hb/")).map((c) => c.path) };
}

const depsOf = (harness: AppleHarness, fetchFn: FetchFn): Deps => ({
  db: harness.db, now: harness.now, stores: { ...defaultStores(), app_store: createAppleStore({ fetch: fetchFn, now: harness.now }) },
  encryptionKey: TEST_ENCRYPTION_KEY, fetch: fetchFn as unknown as typeof fetch, appleAuditHeartbeatUrl: HEARTBEAT,
}) as Deps;

const appRow = async (harness: AppleHarness, deps: Deps) => withStoreSecrets(deps, (await harness.db.select().from(schema.apps).where(eq(schema.apps.id, APP_ID)))[0]!);
const subs = (harness: AppleHarness) => harness.db.select().from(schema.subscriptions).orderBy(asc(schema.subscriptions.storeKey));
const runs = (harness: AppleHarness) => harness.db.select().from(schema.appleAuditRuns).orderBy(asc(schema.appleAuditRuns.createdAt));
const findings = (harness: AppleHarness) => harness.db.select().from(schema.appleAuditFindings).orderBy(asc(schema.appleAuditFindings.originalTransactionId));
async function withHook(harness: AppleHarness) {
  await harness.db.insert(schema.webhooks).values({ id: "wh1", projectId: "proj1", name: "Hook", url: "https://hooks.example.com/rd", signingSecret: "whsec_x", environment: "both" });
}

/** Runs the scheduled audit until today's pass is no longer running (a minute apart, like the cron). */
async function pass(harness: AppleHarness, deps: Deps, max = 20) {
  for (let i = 0; i < max; i++) {
    await runAppleAudit(deps, harness.now(), { budgetMs: 60_000 });
    const all = await runs(harness);
    if (all.length && all.every((r) => r.status !== "running")) return all.at(-1)!;
    harness.setNow(harness.now().getTime() + 60_000);
  }
  throw new Error("the pass did not finish");
}

/** A RevenueCat customer import of one chain, the way the CLI posts it. */
async function rcImport(harness: AppleHarness, user: string, t: AppleTransaction, o: { status?: string; endsAt?: number; billingIssue?: boolean; autoRenew?: boolean; price?: number } = {}) {
  const { key } = await createSecretKey(harness.db, "proj1", "import");
  const res = await harness.request("/v2/projects/proj1/import/customers", { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ customers: [{
    id: user, first_seen_at: t.originalPurchaseDate, last_seen_at: t.purchaseDate,
    subscriptions: [{ source_id: `sub_rc_${t.transactionId}`, app_id: APP_ID, store: "app_store", product_identifier: t.productId, environment: "production",
      starts_at: t.originalPurchaseDate, current_period_starts_at: t.purchaseDate, current_period_ends_at: o.endsAt ?? t.expiresDate, status: o.status ?? "expired",
      auto_renewal_status: o.autoRenew === false ? "will_not_renew" : "will_renew", ...(o.billingIssue ? { billing_issues_detected_at: t.expiresDate } : {}),
      store_subscription_identifier: t.transactionId, original_transaction_id: t.originalTransactionId, price: { amount: o.price ?? 9.99, currency: "USD" },
      transactions: [{ id: t.transactionId, purchased_at: t.purchaseDate, revenue_usd: o.price ?? 9.99 }] }],
  }] }) });
  expect(res.status).toBe(200);
}

describe("comparing a chain with Apple", () => {
  const row = (over: Partial<typeof schema.subscriptions.$inferSelect>) => ({
    id: "sub_1", projectId: "proj1", customerId: "c1", appId: APP_ID, store: "app_store", storeKey: "1", productIdentifier: "pro_monthly", productPlanIdentifier: null,
    isSandbox: false, purchaseDate: new Date(NOW - 40 * DAY), originalPurchaseDate: new Date(NOW - 40 * DAY), expiresDate: new Date(NOW - 10 * DAY), periodType: "normal",
    ownershipType: "PURCHASED", unsubscribeDetectedAt: new Date(NOW - 10 * DAY), billingIssuesDetectedAt: null, gracePeriodExpiresDate: null, refundedAt: null,
    autoResumeDate: null, storeTransactionId: "1", originalTransactionId: "1", priceAmount: 9.99, priceCurrency: "USD", priceUsd: 9.99, priceTax: null,
    countryCode: "US", autoRenewProductId: "pro_monthly", entitlementIdentifier: null, cancelReason: null, priceIncreaseStatus: null, expiredEventAt: new Date(NOW - 10 * DAY),
    presentedOfferingId: null, cancelSurveyReason: null, offerType: null, offerId: null, eligibleWinBackOfferIds: null, winBackOffersAt: null, storeVersion: null,
    unsubscribeFlips: 0, billingFlips: 0, refundFlips: 0, pauseFlips: 0, productFlips: 0, priceIncreaseFlips: 0, ownerFlips: 0, updatedAt: new Date(NOW), storeCheckedAt: null,
    billingRetryEndedAt: null, ...over,
  }) as typeof schema.subscriptions.$inferSelect;
  const tx = transaction({ transactionId: "1", purchaseDate: NOW - 40 * DAY, originalPurchaseDate: NOW - 40 * DAY, expiresDate: NOW - 10 * DAY });
  const now = new Date(NOW);

  it("tells billing retry from expired after billing retry", () => {
    const apple = appleFacts(2, tx, renewalInfo({ originalTransactionId: "1", autoRenewStatus: 1, expirationIntent: 2, isInBillingRetryPeriod: false }));
    const failed = { billingIssuesDetectedAt: new Date(NOW - 10 * DAY) };
    expect(compareChain(apple, storedFacts(row(failed), now))).toEqual([{ field: "status", stored: "billing_retry", apple: "expired" }]);
    expect(compareChain(apple, storedFacts(row({ ...failed, billingRetryEndedAt: new Date(NOW - 5 * DAY) }), now))).toEqual([]);
    const retrying = appleFacts(3, tx, renewalInfo({ originalTransactionId: "1", autoRenewStatus: 1, isInBillingRetryPeriod: true }));
    expect(compareChain(retrying, storedFacts(row(failed), now))).toEqual([]);
    expect(compareChain(retrying, storedFacts(row({ ...failed, billingRetryEndedAt: new Date(NOW - 5 * DAY) }), now))).toEqual([{ field: "status", stored: "expired", apple: "billing_retry" }]);
  });

  it("finds a free trial stored as a paid period, and access first", () => {
    const trial = { ...tx, offerType: 1, offerDiscountType: "FREE_TRIAL", price: 0 } as AppleTransaction;
    const diffs = compareChain(appleFacts(2, trial, renewalInfo({ originalTransactionId: "1", autoRenewStatus: 0 })), storedFacts(row({}), now));
    expect(diffs.map((d) => d.field)).toEqual(["period_type", "offer_type", "price"]);
    const active = compareChain(appleFacts(1, { ...tx, expiresDate: NOW + 20 * DAY }, renewalInfo({ originalTransactionId: "1" })), storedFacts(row({}), now));
    expect(active[0]).toEqual({ field: "access", stored: false, apple: true });
  });

  it("reports in_billing_retry while Apple retries, also after EXPIRATION was recorded, and expired once Apple gives up", () => {
    const failed = row({ billingIssuesDetectedAt: new Date(NOW - 10 * DAY) });
    expect(subscriptionStatus(failed, now).status).toBe("in_billing_retry");
    expect(subscriptionStatus({ ...failed, billingRetryEndedAt: new Date(NOW - DAY) }, now).status).toBe("expired");
    // Other stores: billing retry ends with EXPIRATION, as before.
    expect(subscriptionStatus({ ...failed, store: "play_store" }, now).status).toBe("expired");
    // Apple retries 60 days at most: a chain stored before billing_retry_ended_at existed is expired after that.
    const old = row({ billingIssuesDetectedAt: new Date(NOW - 70 * DAY), expiresDate: new Date(NOW - 70 * DAY) });
    expect(subscriptionStatus(old, now).status).toBe("expired");
    expect(storedFacts(old, now).status).toBe("expired");
    // The 60 days count from the failed renewal, not from the end of the grace period inside them.
    const graced = row({ billingIssuesDetectedAt: new Date(NOW - 70 * DAY), expiresDate: new Date(NOW - 70 * DAY), gracePeriodExpiresDate: new Date(NOW - 54 * DAY) });
    expect(subscriptionStatus(graced, now).status).toBe("expired");
  });
});

describe("the daily App Store audit", () => {
  it("finds nothing to heal in chains RevenueDot read from Apple, and pings the heartbeat once for the day", async () => {
    const a1 = transaction({ transactionId: "9000000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 40 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
    const b1 = transaction({ transactionId: "9100000001", purchaseDate: NOW - 50 * DAY, originalPurchaseDate: NOW - 50 * DAY, expiresDate: NOW - 20 * DAY, offerType: 1, offerDiscountType: "FREE_TRIAL", price: 0, signedDate: NOW - 50 * DAY });
    const g1 = transaction({ transactionId: "9200000001", purchaseDate: NOW - 32 * DAY, originalPurchaseDate: NOW - 32 * DAY, expiresDate: NOW - 2 * DAY, signedDate: NOW - 32 * DAY });
    const mock = mockApple({
      "9000000001": { txs: [a1], status: 1 },
      "9100000001": { txs: [b1], status: 2, renewal: renewalInfo({ originalTransactionId: "9100000001", autoRenewStatus: 0, expirationIntent: 2, isInBillingRetryPeriod: false }) },
      "9200000001": { txs: [g1], status: 4, renewal: renewalInfo({ originalTransactionId: "9200000001", isInBillingRetryPeriod: true, expirationIntent: 2, gracePeriodExpiresDate: NOW + 4 * DAY }) },
    });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const results = await importAppleTransactions(deps, await appRow(h, deps), ["9000000001", "9100000001", "9200000001"].map((transaction_id) => ({ transaction_id })));
    expect(results.map((r) => r.status)).toEqual(["created", "created", "created"]);
    const run = await pass(h, deps);
    expect(run).toMatchObject({ status: "done", phase: "done", day: dayOf(h.now()), checked: 3, withDiffs: 0, healed: 0, remaining: 0, missing: 0, errors: 0 });
    expect(await findings(h)).toEqual([]);
    expect(mock.beats()).toEqual(["/hb/abc"]);
    // The day is reported once.
    await runAppleAudit(deps, h.now());
    expect(mock.beats()).toEqual(["/hb/abc"]);
    // Expired after billing retry: billing_retry_ended_at; in grace: none.
    const [a, b, g] = await subs(h);
    expect(b!.billingRetryEndedAt).not.toBeNull();
    expect(g!.billingRetryEndedAt).toBeNull();
    expect(a!.billingRetryEndedAt).toBeNull();
  });

  it("heals what a RevenueCat import got wrong from Apple, quietly, with the refund in the sales ledger, and a re-import keeps it", async () => {
    // A failed free trial RevenueCat counted as a paid period with a billing issue, and an annual refunded a month after
    // purchase that RevenueCat imported as an early expiry.
    const t1 = transaction({ transactionId: "8000000001", purchaseDate: NOW - 60 * DAY, originalPurchaseDate: NOW - 60 * DAY, expiresDate: NOW - 57 * DAY, offerType: 1, offerDiscountType: "FREE_TRIAL", price: 0, signedDate: NOW - 60 * DAY });
    const y1 = transaction({ transactionId: "8100000001", productId: "pro_annual", purchaseDate: NOW - 200 * DAY, originalPurchaseDate: NOW - 200 * DAY, expiresDate: NOW + 165 * DAY, price: 39990, revocationDate: NOW - 170 * DAY, revocationReason: 0, signedDate: NOW - 170 * DAY });
    const mock = mockApple({
      "8000000001": { txs: [t1], status: 2, renewal: renewalInfo({ originalTransactionId: "8000000001", autoRenewStatus: 0, expirationIntent: 2, isInBillingRetryPeriod: false }) },
      "8100000001": { txs: [y1], status: 5, renewal: renewalInfo({ originalTransactionId: "8100000001", productId: "pro_annual", autoRenewProductId: "pro_annual", autoRenewStatus: 0 }) },
    });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW - DAY);
    await rcImport(h, "user-t", t1, { billingIssue: true, autoRenew: false });
    await rcImport(h, "user-y", { ...y1, revocationDate: undefined } as AppleTransaction, { endsAt: NOW - 170 * DAY, autoRenew: false, price: 39.99 });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const run = await pass(h, deps);
    expect(run).toMatchObject({ status: "done", checked: 2, withDiffs: 2, healed: 2, remaining: 0 });
    expect(run.diffs).toMatchObject({ period_type: 1, offer_type: 1, price: 1, status: 1, expires_date: 1, refunded_at: 1 });
    const f = await findings(h);
    expect(f.map((x) => [x.originalTransactionId, x.kind, x.healed, x.remaining])).toEqual([["8000000001", "diff", true, []], ["8100000001", "diff", true, []]]);
    const [t, y] = await subs(h);
    expect(t).toMatchObject({ periodType: "trial", offerType: "free_trial", priceAmount: 0 });
    expect(y!.refundedAt?.getTime()).toBe(NOW - 170 * DAY);
    expect(y!.expiresDate?.getTime()).toBe(NOW + 165 * DAY);
    // The refund is in the ledger; nothing went to the webhook.
    const ledger = await h.db.select().from(schema.transactions).where(eq(schema.transactions.storeTransactionId, "8100000001"));
    expect(ledger.map((l) => l.kind).sort()).toEqual(["purchase", "refund"]);
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
    // RevenueCat's view of the same period never replaces Apple's again.
    await rcImport(h, "user-t", t1, { billingIssue: true, autoRenew: false });
    await rcImport(h, "user-y", { ...y1, revocationDate: undefined } as AppleTransaction, { endsAt: NOW - 170 * DAY, autoRenew: false, price: 39.99 });
    const [t2, y2] = await subs(h);
    expect(t2).toMatchObject({ periodType: "trial", offerType: "free_trial", priceAmount: 0 });
    expect(y2!.refundedAt?.getTime()).toBe(NOW - 170 * DAY);
    expect(mock.beats()).toEqual(["/hb/abc"]);
  });

  it("imports chains Apple knows and RevenueDot lacks: other chains of an answer and purchases in the last 48 hours of notifications", async () => {
    const a1 = transaction({ transactionId: "7000000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 10 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
    const b1 = transaction({ transactionId: "7100000001", productId: "pro_annual", purchaseDate: NOW - 300 * DAY, originalPurchaseDate: NOW - 300 * DAY, expiresDate: NOW + 65 * DAY, signedDate: NOW - 300 * DAY });
    const c1 = transaction({ transactionId: "7200000001", purchaseDate: NOW - 20 * HOUR, originalPurchaseDate: NOW - 20 * HOUR, expiresDate: NOW + 30 * DAY - 20 * HOUR, signedDate: NOW - 20 * HOUR });
    const lost = JSON.parse(await notificationBody(pki, "SUBSCRIBED", "INITIAL_BUY", c1, renewalInfo({ originalTransactionId: "7200000001" }), { signedDate: NOW - 20 * HOUR })).signedPayload as string;
    const mock = mockApple({
      "7000000001": { txs: [a1], status: 1, with: ["7100000001"] },
      "7100000001": { txs: [b1], status: 1, renewal: renewalInfo({ originalTransactionId: "7100000001", productId: "pro_annual", autoRenewProductId: "pro_annual" }) },
      "7200000001": { txs: [c1], status: 1 },
    }, { history: [lost] });
    h = await appleHarness({ credentials: { ...creds(), track_new_purchases: true }, fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "7000000001" }]);
    const run = await pass(h, deps);
    expect(run).toMatchObject({ status: "done", missing: 2, missingHealed: 2, remaining: 0 });
    expect((await subs(h)).map((s) => s.storeKey)).toEqual(["7000000001", "7100000001", "7200000001"]);
    expect((await findings(h)).map((x) => [x.originalTransactionId, x.kind, x.healed])).toEqual([["7100000001", "missing", true], ["7200000001", "missing", true]]);
    // The purchase whose notification was lost 20 hours ago is news; the annual bought 300 days ago is history.
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    const sent = await h.db.select({ eventId: schema.webhookDeliveries.eventId }).from(schema.webhookDeliveries);
    const events = await h.db.select().from(schema.events);
    const delivered = events.filter((e) => sent.some((s) => s.eventId === e.id)).map((e) => (e.payload as any).event.original_transaction_id);
    expect(delivered).toContain("7200000001");
    expect(delivered).not.toContain("7100000001");
  });

  it("waits out Apple's rate limit and carries on with the chain it stopped at", async () => {
    const chains: Record<string, Chain> = {};
    for (let i = 1; i <= 5; i++) {
      const id = `600000000${i}`;
      chains[id] = { txs: [transaction({ transactionId: id, purchaseDate: NOW - 5 * DAY, originalPurchaseDate: NOW - 5 * DAY, expiresDate: NOW + 25 * DAY, signedDate: NOW - 5 * DAY })], status: 1 };
    }
    const limits = { limitOnce: [] as string[], now: () => h!.now().getTime() };
    const mock = mockApple(chains, limits);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await importAppleTransactions(deps, await appRow(h, deps), Object.keys(chains).map((transaction_id) => ({ transaction_id })));
    expect(await subs(h)).toHaveLength(5);
    limits.limitOnce.push("6000000003");
    await runAppleAudit(deps, h.now(), { budgetMs: 60_000 });
    const [paused] = await runs(h);
    expect(paused).toMatchObject({ status: "running", checked: 2, cursor: "6000000002" });
    expect(paused!.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(NOW + 60_000);
    expect(paused!.lastError).toMatch(/rate limit/);
    // Not before Apple's Retry-After.
    await runAppleAudit(deps, h.now(), { budgetMs: 60_000 });
    expect((await runs(h))[0]!.checked).toBe(2);
    h.setNow(NOW + 2 * 60_000);
    const run = await pass(h, deps);
    expect(run).toMatchObject({ status: "done", checked: 5, withDiffs: 0, remaining: 0 });
    const reads = mock.calls.filter((c) => c.path.startsWith("/inApps/v1/subscriptions/")).map((c) => c.path.split("/").pop());
    // Chains before the limit are read once by the audit (after the import's own read); the limited one and those read
    // beside it are read again when the pass carries on, and counted once.
    expect(reads.filter((id) => id === "6000000001")).toHaveLength(2);
    expect(reads.filter((id) => id === "6000000003")).toHaveLength(3);
  });

  it("reports what healing cannot fix: the heartbeat fails, the API lists it, and an asked-for pass that fixes it pings ok", async () => {
    const a1 = transaction({ transactionId: "5000000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 10 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
    const chains: Record<string, Chain> = { "5000000001": { txs: [a1], status: 1 } };
    const mock = mockApple(chains);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "5000000001" }]);
    // A chain stored as production that Apple does not know there.
    const [s] = await subs(h);
    await h.db.insert(schema.subscriptions).values({ ...s!, id: "sub_ghost", storeKey: "5100000001", storeTransactionId: "5100000001", originalTransactionId: "5100000001" });
    const run = await pass(h, deps);
    expect(run).toMatchObject({ status: "done", checked: 2, withDiffs: 1, healed: 0, remaining: 1 });
    expect(mock.beats()).toEqual(["/hb/abc/fail"]);
    const { key } = await createSecretKey(h.db, "proj1", "audit");
    const auth = { Authorization: `Bearer ${key}`, "content-type": "application/json" };
    const got = await (await h.request(`/v2/projects/proj1/apps/${APP_ID}/apple_audit`, { headers: auth })).json();
    expect(got.latest).toMatchObject({ status: "done", checked: 2, remaining: 1 });
    expect(got.open_findings).toEqual([expect.objectContaining({ original_transaction_id: "5100000001", kind: "absent", healed: false })]);
    // Apple learns of it (it was a sandbox chain mislabelled before; here: Apple now knows it), and a pass asked for on the API heals it.
    chains["5100000001"] = { txs: [transaction({ transactionId: "5100000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 10 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY })], status: 1 };
    h.setNow(NOW + HOUR);
    const started = await h.request(`/v2/projects/proj1/apps/${APP_ID}/actions/run_apple_audit`, { method: "POST", headers: auth });
    expect(started.status).toBe(202);
    const asked = await pass(h, deps);
    expect(asked).toMatchObject({ trigger: "api", status: "done", remaining: 0 });
    expect(mock.beats()).toEqual(["/hb/abc/fail", "/hb/abc"]);
  });

  it("records that Apple gave up retrying from its EXPIRED notification, and a renewal clears it", async () => {
    const f1 = transaction({ transactionId: "4000000001", purchaseDate: NOW - 70 * DAY, originalPurchaseDate: NOW - 70 * DAY, expiresDate: NOW - 40 * DAY, signedDate: NOW - 70 * DAY });
    const mock = mockApple({});
    h = await appleHarness({ credentials: { ...creds(), track_new_purchases: true }, fetch: mock.fetch });
    h.setNow(NOW - 40 * DAY + HOUR);
    expect((await h.notify(await notificationBody(pki, "DID_FAIL_TO_RENEW", undefined, f1, renewalInfo({ originalTransactionId: "4000000001", isInBillingRetryPeriod: true, expirationIntent: 2 }), { signedDate: h.now().getTime() }))).status).toBe(200);
    const [retrying] = await subs(h);
    expect(retrying).toMatchObject({ billingRetryEndedAt: null });
    expect(retrying!.billingIssuesDetectedAt).not.toBeNull();
    h.setNow(NOW);
    expect((await h.notify(await notificationBody(pki, "EXPIRED", "BILLING_RETRY", f1, renewalInfo({ originalTransactionId: "4000000001", autoRenewStatus: 0, isInBillingRetryPeriod: false, expirationIntent: 2 }), { signedDate: h.now().getTime() }))).status).toBe(200);
    const [ended] = await subs(h);
    expect(ended!.billingRetryEndedAt?.getTime()).toBe(NOW);
    expect(subscriptionStatus(ended!, h.now()).status).toBe("expired");
    const f2 = transaction({ transactionId: "4000000002", originalTransactionId: "4000000001", purchaseDate: NOW + DAY, originalPurchaseDate: NOW - 70 * DAY, expiresDate: NOW + 31 * DAY, signedDate: NOW + DAY });
    h.setNow(NOW + DAY);
    expect((await h.notify(await notificationBody(pki, "SUBSCRIBED", "RESUBSCRIBE", f2, renewalInfo({ originalTransactionId: "4000000001" }), { signedDate: h.now().getTime() }))).status).toBe(200);
    const [renewed] = await subs(h);
    expect(renewed).toMatchObject({ billingRetryEndedAt: null, billingIssuesDetectedAt: null, storeTransactionId: "4000000002" });
  });
});

describe("the daily App Store audit's coverage", () => {
  it("covers every App Store app with a key, one daily pass per day however often the cron runs", async () => {
    const mock = mockApple({});
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await h.db.insert(schema.apps).values({ id: "app_nokey", projectId: "proj1", name: "No key", type: "app_store", bundleId: "com.example.nokey", publicKey: "appl_nokey" });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await Promise.all([runAppleAudit(deps, h.now()), runAppleAudit(deps, h.now())]);
    const all = await h.db.select().from(schema.appleAuditRuns).where(and(eq(schema.appleAuditRuns.trigger, "daily")));
    expect(all.map((r) => r.appId)).toEqual([APP_ID]);
    // An app with no chains and nothing in Apple's notification history: a clean pass.
    expect(await pass(h, deps)).toMatchObject({ status: "done", checked: 0, remaining: 0 });
    expect(mock.beats()).toEqual(["/hb/abc"]);
    // The next UTC day gets its own pass.
    h.setNow(NOW + DAY);
    await runAppleAudit(deps, h.now());
    expect((await runs(h)).map((r) => r.day)).toEqual([dayOf(new Date(NOW)), dayOf(new Date(NOW + DAY))]);
  });
});

describe("the daily App Store audit: what review found", () => {
  const deliveredTypes = async (harness: AppleHarness, otid: string) => {
    const sent = new Set((await harness.db.select({ eventId: schema.webhookDeliveries.eventId }).from(schema.webhookDeliveries)).map((d) => d.eventId));
    return (await harness.db.select().from(schema.events)).filter((e) => sent.has(e.id) && (e.payload as any).event.original_transaction_id === otid).map((e) => (e.payload as any).event.type).sort();
  };

  it("announces a recent refund RevenueCat imported as an early expiry, and nothing else of the correction", async () => {
    const y1 = transaction({ transactionId: "3100000001", productId: "pro_annual", purchaseDate: NOW - 30 * DAY, originalPurchaseDate: NOW - 30 * DAY, expiresDate: NOW + 335 * DAY, price: 39990, revocationDate: NOW - 2 * DAY, revocationReason: 0, signedDate: NOW - 2 * DAY });
    const mock = mockApple({ "3100000001": { txs: [y1], status: 5, renewal: renewalInfo({ originalTransactionId: "3100000001", productId: "pro_annual", autoRenewProductId: "pro_annual", autoRenewStatus: 0 }) } });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW - DAY);
    await rcImport(h, "user-y", { ...y1, revocationDate: undefined } as AppleTransaction, { endsAt: NOW - 2 * DAY, autoRenew: false, price: 39.99 });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    expect(await pass(h, deps)).toMatchObject({ status: "done", healed: 1, remaining: 0 });
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    expect(await deliveredTypes(h, "3100000001")).toEqual(["CANCELLATION"]);
    const refunds = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.storeTransactionId, "3100000001"), eq(schema.transactions.kind, "refund")));
    expect(refunds).toHaveLength(1);
  });

  it("never books or announces a refund the ledger already has, after an import overwrote the chain's own refund", async () => {
    const r1 = transaction({ transactionId: "3200000001", purchaseDate: NOW - 5 * DAY, originalPurchaseDate: NOW - 5 * DAY, expiresDate: NOW + 25 * DAY, revocationDate: NOW - 2 * DAY, revocationReason: 0, signedDate: NOW - 2 * DAY });
    const mock = mockApple({ "3200000001": { txs: [r1], status: 5, renewal: renewalInfo({ originalTransactionId: "3200000001", autoRenewStatus: 0 }) } });
    h = await appleHarness({ credentials: { ...creds(), track_new_purchases: true }, fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW - 2 * DAY + 60_000);
    expect((await h.notify(await notificationBody(pki, "REFUND", undefined, r1, renewalInfo({ originalTransactionId: "3200000001", autoRenewStatus: 0 }), { signedDate: h.now().getTime() }))).status).toBe(200);
    // An older import wrote RevenueCat's view over it: no refund, access to the refund date.
    await h.db.update(schema.subscriptions).set({ refundedAt: null, expiresDate: new Date(NOW - 2 * DAY), storeVersion: null });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    const before = (await h.db.select().from(schema.webhookDeliveries)).length;
    expect(await pass(h, deps)).toMatchObject({ status: "done", healed: 1, remaining: 0 });
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    expect((await h.db.select().from(schema.webhookDeliveries)).length).toBe(before);
    const refunds = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.storeTransactionId, "3200000001"), eq(schema.transactions.kind, "refund")));
    expect(refunds).toHaveLength(1);
  });

  it("finds a chain stored under a later transaction id through its history, and heals it in one pass", async () => {
    const k1 = transaction({ transactionId: "3300000001", purchaseDate: NOW - 40 * DAY, originalPurchaseDate: NOW - 40 * DAY, expiresDate: NOW - 10 * DAY, signedDate: NOW - 40 * DAY });
    const k2 = transaction({ transactionId: "3300000002", originalTransactionId: "3300000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 40 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
    const mock = mockApple({ "3300000001": { txs: [k1, k2], status: 1 } });
    h = await appleHarness({ credentials: { ...creds(), track_new_purchases: true }, fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "3300000001" }]);
    await h.db.update(schema.subscriptions).set({ storeKey: "3300000002", originalTransactionId: null });
    const run = await pass(h, deps);
    expect(run).toMatchObject({ status: "done", withDiffs: 1, healed: 1, remaining: 0, missing: 0 });
    expect((await subs(h)).map((s) => [s.storeKey, s.originalTransactionId])).toEqual([["3300000001", "3300000001"]]);
  });

  it("imports nothing Apple knows that RevenueDot lacks when the app does not track new purchases", async () => {
    const a1 = transaction({ transactionId: "3400000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 10 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
    const b1 = transaction({ transactionId: "3410000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 10 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
    const mock = mockApple({ "3400000001": { txs: [a1], status: 1, with: ["3410000001"] }, "3410000001": { txs: [b1], status: 1 } });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "3400000001" }]);
    expect(await pass(h, deps)).toMatchObject({ status: "done", missing: 0, remaining: 0 });
    expect(await subs(h)).toHaveLength(1);
  });

  it("leaves heals it has no time for to the pass's recheck, and refuses to run beside a history import", async () => {
    const chains: Record<string, Chain> = {};
    for (let i = 1; i <= 3; i++) {
      const id = `350000000${i}`;
      chains[id] = { txs: [transaction({ transactionId: id, purchaseDate: NOW - 60 * DAY, originalPurchaseDate: NOW - 60 * DAY, expiresDate: NOW - 57 * DAY, offerType: 1, offerDiscountType: "FREE_TRIAL", price: 0, signedDate: NOW - 60 * DAY })], status: 2,
        renewal: renewalInfo({ originalTransactionId: id, autoRenewStatus: 0 }) };
    }
    const mock = mockApple(chains);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW - DAY);
    for (const [id, c] of Object.entries(chains)) await rcImport(h, `user-${id}`, c.txs[0]!, { autoRenew: false });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await runAppleAudit(deps, h.now(), { budgetMs: 5500 });
    const [first] = await runs(h);
    expect(first).toMatchObject({ status: "running", checked: 3, withDiffs: 3, healed: 0, remaining: 3 });
    expect((await findings(h)).map((f) => [f.healed, f.attempts])).toEqual([[false, 0], [false, 0], [false, 0]]);
    expect(await pass(h, deps)).toMatchObject({ status: "done", healed: 3, remaining: 0 });
    // An open history import: the API refuses, the cron waits.
    await h.db.insert(schema.appleHistoryImports).values({ id: "ahi_open", projectId: "proj1", appId: APP_ID, trigger: "api", startDate: new Date(NOW - 180 * DAY), endDate: new Date(NOW), nextAttemptAt: new Date(NOW + DAY) });
    const { key } = await createSecretKey(h.db, "proj1", "audit");
    const res = await h.request(`/v2/projects/proj1/apps/${APP_ID}/actions/run_apple_audit`, { method: "POST", headers: { Authorization: `Bearer ${key}` } });
    expect(res.status).toBe(409);
  });

  it("a RevenueCat re-import of a chain RevenueDot read from Apple still adds the chain's earlier sales to the ledger", async () => {
    const e1 = transaction({ transactionId: "3600000001", purchaseDate: NOW - 40 * DAY, originalPurchaseDate: NOW - 40 * DAY, expiresDate: NOW - 10 * DAY, signedDate: NOW - 40 * DAY });
    const e2 = transaction({ transactionId: "3600000002", originalTransactionId: "3600000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 40 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
    const mock = mockApple({});
    h = await appleHarness({ credentials: { ...creds(), track_new_purchases: true }, fetch: mock.fetch });
    h.setNow(NOW - 10 * DAY + 60_000);
    expect((await h.notify(await notificationBody(pki, "DID_RENEW", undefined, e2, renewalInfo({ originalTransactionId: "3600000001" }), { signedDate: h.now().getTime() }))).status).toBe(200);
    h.setNow(NOW);
    const { key } = await createSecretKey(h.db, "proj1", "import");
    const res = await h.request("/v2/projects/proj1/import/customers", { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ customers: [{
      id: "user-e", first_seen_at: e1.purchaseDate, last_seen_at: e2.purchaseDate,
      subscriptions: [{ source_id: "sub_rc_e", app_id: APP_ID, store: "app_store", product_identifier: "pro_monthly", environment: "production", starts_at: e1.purchaseDate,
        current_period_starts_at: e2.purchaseDate, current_period_ends_at: e2.expiresDate, status: "active", auto_renewal_status: "will_not_renew",
        store_subscription_identifier: "3600000002", original_transaction_id: "3600000001", price: { amount: 9.99, currency: "USD" },
        transactions: [{ id: "3600000001", purchased_at: e1.purchaseDate, revenue_usd: 9.99 }, { id: "3600000002", purchased_at: e2.purchaseDate, revenue_usd: 9.99 }] }],
    }] }) });
    expect(res.status).toBe(200);
    const ledger = await h.db.select().from(schema.transactions).orderBy(asc(schema.transactions.purchasedAt));
    expect(ledger.map((t) => t.storeTransactionId)).toContain("3600000001");
    // Apple's state of the period stays: auto-renew is on at Apple.
    const [s] = await subs(h);
    expect(s!.unsubscribeDetectedAt).toBeNull();
  });
});

describe("the daily App Store audit: round 2", () => {
  const deliveredOf = async (harness: AppleHarness, match: (e: any) => boolean) => {
    const sent = new Set((await harness.db.select({ eventId: schema.webhookDeliveries.eventId }).from(schema.webhookDeliveries)).map((d) => d.eventId));
    return (await harness.db.select().from(schema.events)).filter((e) => sent.has(e.id) && match((e.payload as any).event)).map((e) => (e.payload as any).event);
  };

  it("carries a long notification history on across ticks with Apple's token", async () => {
    const notes: string[] = [];
    const chains: Record<string, Chain> = {};
    for (let i = 0; i < 6; i++) {
      const id = `380000000${i}`;
      const t = transaction({ transactionId: id, purchaseDate: NOW - 30 * HOUR, originalPurchaseDate: NOW - 30 * HOUR, expiresDate: NOW + 29 * DAY, signedDate: NOW - 30 * HOUR });
      chains[id] = { txs: [t], status: 1 };
      notes.push(JSON.parse(await notificationBody(pki, "SUBSCRIBED", "INITIAL_BUY", t, renewalInfo({ originalTransactionId: id }), { signedDate: NOW - 30 * HOUR })).signedPayload as string);
    }
    const mock = mockApple(chains, { history: notes, historyPageSize: 1, historyDelayMs: 900 });
    h = await appleHarness({ credentials: { ...creds(), track_new_purchases: true }, fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await runAppleAudit(deps, h.now(), { budgetMs: 5000 });
    const [partial] = await runs(h);
    expect(partial).toMatchObject({ status: "running", phase: "history" });
    expect(partial!.cursor).not.toBeNull();
    expect(await pass(h, deps)).toMatchObject({ status: "done", missing: 6, missingHealed: 6, remaining: 0 });
    // Each page read once (Apple's token carried the pass on).
    expect(mock.calls.filter((c) => c.path === "/inApps/v1/notifications/history")).toHaveLength(6);
  });

  it("announces a one-time purchase whose notification never arrived", async () => {
    const c1 = transaction({ transactionId: "3900000001", productId: "coins_100", type: "Consumable", purchaseDate: NOW - 5 * HOUR, originalPurchaseDate: NOW - 5 * HOUR, expiresDate: undefined, signedDate: NOW - 5 * HOUR });
    const lost = JSON.parse(await notificationBody(pki, "ONE_TIME_CHARGE", undefined, c1, null, { signedDate: NOW - 5 * HOUR })).signedPayload as string;
    const mock = mockApple({ "3900000001": { txs: [c1], status: 1 } }, { history: [lost] });
    h = await appleHarness({ credentials: { ...creds(), track_new_purchases: true }, fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    expect(await pass(h, deps)).toMatchObject({ status: "done", missing: 1, missingHealed: 1, remaining: 0 });
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    expect((await deliveredOf(h, (e) => e.transaction_id === "3900000001")).map((e) => e.type)).toEqual(["NON_RENEWING_PURCHASE"]);
  });

  it("announces a renewal RevenueDot missed against Apple's record of the period before it, not an import's", async () => {
    // A free trial RevenueCat imported as a paid period with auto-renew off, and its renewal 3 days ago, which never arrived.
    const t1 = transaction({ transactionId: "4100000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 10 * DAY, expiresDate: NOW - 3 * DAY, offerType: 1, offerDiscountType: "FREE_TRIAL", price: 0, signedDate: NOW - 10 * DAY });
    const t2 = transaction({ transactionId: "4100000002", originalTransactionId: "4100000001", purchaseDate: NOW - 3 * DAY, originalPurchaseDate: NOW - 10 * DAY, expiresDate: NOW + 27 * DAY, signedDate: NOW - 3 * DAY });
    const mock = mockApple({ "4100000001": { txs: [t1, t2], status: 1 } });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW - 4 * DAY);
    await rcImport(h, "user-t", t1, { status: "active", autoRenew: false, price: 0 });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    // The expiry sweep announces the trial's end it believes in (the renewal never arrived) before the pass.
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    const earlier = new Set((await deliveredOf(h, () => true)).map((e) => e.id));
    expect(await pass(h, deps)).toMatchObject({ status: "done", healed: 1, remaining: 0 });
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    const sent = (await deliveredOf(h, (e) => e.original_transaction_id === "4100000001")).filter((e) => !earlier.has(e.id));
    expect(sent.map((e) => e.type)).toEqual(["RENEWAL"]);
    expect(sent[0]!.is_trial_conversion).toBe(true);
  });

  it("announces a scheduled downgrade once, when the renewal into it reached RevenueDot only through the audit", async () => {
    const a1 = transaction({ transactionId: "4200000001", productId: "pro_annual", purchaseDate: NOW - 365 * DAY, originalPurchaseDate: NOW - 365 * DAY, expiresDate: NOW - 2 * DAY, price: 39990, signedDate: NOW - 365 * DAY });
    const m2 = transaction({ transactionId: "4200000002", originalTransactionId: "4200000001", productId: "pro_monthly", purchaseDate: NOW - 2 * DAY, originalPurchaseDate: NOW - 365 * DAY, expiresDate: NOW + 28 * DAY, signedDate: NOW - 2 * DAY });
    const mock = mockApple({ "4200000001": { txs: [a1, m2], status: 1, renewal: renewalInfo({ originalTransactionId: "4200000001", productId: "pro_monthly", autoRenewProductId: "pro_monthly" }) } });
    h = await appleHarness({ credentials: { ...creds(), track_new_purchases: true }, fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW - 365 * DAY + 60_000);
    expect((await h.notify(await notificationBody(pki, "SUBSCRIBED", "INITIAL_BUY", a1, renewalInfo({ originalTransactionId: "4200000001", productId: "pro_annual", autoRenewProductId: "pro_annual" }), { signedDate: h.now().getTime() }))).status).toBe(200);
    h.setNow(NOW - 30 * DAY);
    expect((await h.notify(await notificationBody(pki, "DID_CHANGE_RENEWAL_PREF", "DOWNGRADE", { ...a1, signedDate: NOW - 30 * DAY }, renewalInfo({ originalTransactionId: "4200000001", productId: "pro_annual", autoRenewProductId: "pro_monthly", signedDate: NOW - 30 * DAY }), { signedDate: h.now().getTime() }))).status).toBe(200);
    // The renewal into the monthly plan never arrived.
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    expect(await pass(h, deps)).toMatchObject({ status: "done", healed: 1, remaining: 0 });
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    const types = (await deliveredOf(h, (e) => e.original_transaction_id === "4200000001")).map((e) => e.type);
    expect(types.filter((t) => t === "PRODUCT_CHANGE")).toHaveLength(1);
    expect(types.filter((t) => t === "RENEWAL")).toHaveLength(1);
  });

  it("announces an upgrade RevenueDot never heard of with the renewal, and books no refund for the upgraded period", async () => {
    const m1 = transaction({ transactionId: "4300000001", purchaseDate: NOW - 20 * DAY, originalPurchaseDate: NOW - 20 * DAY, expiresDate: NOW + 10 * DAY, signedDate: NOW - 20 * DAY });
    const up = { ...m1, isUpgraded: true, revocationDate: NOW - 2 * DAY, revocationReason: 0, signedDate: NOW - 2 * DAY } as AppleTransaction;
    const a2 = transaction({ transactionId: "4300000002", originalTransactionId: "4300000001", productId: "pro_annual", purchaseDate: NOW - 2 * DAY, originalPurchaseDate: NOW - 20 * DAY, expiresDate: NOW + 363 * DAY, price: 39990, signedDate: NOW - 2 * DAY });
    const mock = mockApple({ "4300000001": { txs: [up, a2], status: 1, renewal: renewalInfo({ originalTransactionId: "4300000001", productId: "pro_annual", autoRenewProductId: "pro_annual" }) } });
    h = await appleHarness({ credentials: { ...creds(), track_new_purchases: true }, fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW - 20 * DAY + 60_000);
    expect((await h.notify(await notificationBody(pki, "SUBSCRIBED", "INITIAL_BUY", m1, renewalInfo({ originalTransactionId: "4300000001" }), { signedDate: h.now().getTime() }))).status).toBe(200);
    // The UPGRADE notification never arrived.
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    expect(await pass(h, deps)).toMatchObject({ status: "done", healed: 1, remaining: 0 });
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    const types = (await deliveredOf(h, (e) => e.original_transaction_id === "4300000001")).map((e) => e.type);
    expect(types.filter((t) => t === "PRODUCT_CHANGE")).toHaveLength(1);
    const refunds = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.storeTransactionId, "4300000001"), eq(schema.transactions.kind, "refund")));
    expect(refunds).toEqual([]);
  });
});

describe("the daily App Store audit: chains Apple has no record of, and refused keys", () => {
  it("reports a chain Apple has no record of that gives no access as unknown to Apple, not as a difference left", async () => {
    const a1 = transaction({ transactionId: "4400000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 10 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
    const mock = mockApple({ "4400000001": { txs: [a1], status: 1 } });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "4400000001" }]);
    const [s] = await subs(h);
    // Expired long ago, and Apple answers 404 for it (in every environment).
    await h.db.insert(schema.subscriptions).values({ ...s!, id: "sub_gone", storeKey: "4410000001", storeTransactionId: "4410000001", originalTransactionId: null,
      purchaseDate: new Date(NOW - 400 * DAY), expiresDate: new Date(NOW - 393 * DAY) });
    const run = await pass(h, deps);
    expect(run).toMatchObject({ status: "done", checked: 2, withDiffs: 1, healed: 0, remaining: 0 });
    expect(run.diffs).toMatchObject({ unknown_to_apple: 1 });
    expect((await findings(h)).map((f) => [f.originalTransactionId, f.kind, f.healed, f.remaining])).toEqual([["4410000001", "absent", false, []]]);
    expect(mock.beats()).toEqual(["/hb/abc"]);
  });

  it("ends a pass at once when Apple refuses the key, and an app with no chains does not fail the day for it", async () => {
    const mock = mockApple({}, { refuseKey: true });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await runAppleAudit(deps, h.now());
    const [run] = await runs(h);
    expect(run).toMatchObject({ status: "failed" });
    expect(run!.lastError).toMatch(/rejected/);
    expect(mock.beats()).toEqual(["/hb/abc"]);
  });
});

describe("the daily App Store audit: Apple's 404s", () => {
  it("retries Apple's retryable 404 and heals the chain; a 404 that means no record is read twice before it is settled", async () => {
    const a1 = transaction({ transactionId: "4500000001", purchaseDate: NOW - 40 * DAY, originalPurchaseDate: NOW - 40 * DAY, expiresDate: NOW - 10 * DAY, signedDate: NOW - 40 * DAY });
    const a2 = transaction({ transactionId: "4500000002", originalTransactionId: "4500000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 40 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
    const chains: Record<string, Chain> = { "4500000001": { txs: [a1], status: 1 } };
    const mock = mockApple(chains);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW - 20 * DAY);
    const deps = depsOf(h, mock.fetch);
    await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "4500000001" }]);
    // Apple renewed it; RevenueDot missed that, and Apple's first answer is AccountNotFoundRetryableError.
    chains["4500000001"]!.txs.push(a2);
    h.setNow(NOW);
    const m2 = mockApple(chains, { notFound: { "4500000001": [4040002] } });
    const deps2 = depsOf(h, m2.fetch);
    const run = await pass(h, deps2);
    expect(run).toMatchObject({ status: "done", remaining: 0 });
    const [s] = await subs(h);
    expect(s!.expiresDate?.getTime()).toBe(NOW + 20 * DAY);
  });

  it("fails the pass when Apple says the key's bundle id is no app of the account", async () => {
    const a1 = transaction({ transactionId: "4600000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 10 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
    const chains: Record<string, Chain> = { "4600000001": { txs: [a1], status: 1 } };
    const ok = mockApple(chains);
    h = await appleHarness({ credentials: creds(), fetch: ok.fetch });
    h.setNow(NOW);
    await importAppleTransactions(depsOf(h, ok.fetch), await appRow(h, depsOf(h, ok.fetch)), [{ transaction_id: "4600000001" }]);
    const bad = mockApple(chains, { notFound: { "4600000001": [4040003, 4040003] } });
    const deps = depsOf(h, bad.fetch);
    const run = await pass(h, deps);
    expect(run).toMatchObject({ status: "failed" });
    expect(run.lastError).toMatch(/AppNotFoundError/);
    expect(bad.beats()).toEqual(["/hb/abc/fail"]);
  });
});

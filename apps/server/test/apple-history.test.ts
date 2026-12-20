import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import type { Deps } from "../src/context.js";
import { createSecretKey } from "../src/services/auth.js";
import { processAppleHistoryImports, queueAppleHistoryImport, reconcileAppleSubscriptions, stillRetrying } from "../src/services/apple-history.js";
import { HISTORY_SOURCE } from "../src/services/purchases.js";
import { recordDueExpirations, tick } from "../src/services/tick.js";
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
const creds = (over: Record<string, unknown> = {}) => ({ subscription_key_id: "KEY123", subscription_key_issuer: "issuer-1", subscription_private_key: p8, ...over });

/** A mock App Store Server API: notification history (2 per page, filtered by signed date) and subscription statuses. */
type Item = string | { jws: string; sendAttempts: { attemptDate: number; sendAttemptResult: string }[] };
function mockApple(o: { history?: Item[]; statuses?: Record<string, unknown>; rateLimitOnce?: number; delayMs?: number; failCalls?: number[]; pageSize?: number } = {}) {
  const calls: { method: string; path: string; body?: any }[] = [];
  let limited = false;
  let historyCalls = 0;
  const jwsOf = (i: Item) => (typeof i === "string" ? i : i.jws);
  const signedOf = (i: Item) => JSON.parse(Buffer.from(jwsOf(i).split(".")[1]!, "base64url").toString()).signedDate as number;
  const fetchFn: FetchFn = async (url, init) => {
    const u = new URL(url);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", path: u.pathname + u.search, body });
    if (u.pathname === "/inApps/v1/notifications/history") {
      historyCalls++;
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
      if (o.failCalls?.includes(historyCalls)) return new Response("{}", { status: 503 });
      const all = (o.history ?? []).filter((j) => signedOf(j) >= body.startDate && signedOf(j) <= body.endDate);
      const from = Number(u.searchParams.get("paginationToken") ?? 0);
      if (o.rateLimitOnce !== undefined && from === o.rateLimitOnce && !limited) {
        limited = true;
        return new Response("{}", { status: 429, headers: { "retry-after": "120" } });
      }
      const size = o.pageSize ?? 2;
      const page = all.slice(from, from + size);
      const more = from + size < all.length;
      return Response.json({ notificationHistory: page.map((i) => ({ signedPayload: jwsOf(i), sendAttempts: typeof i === "string" ? [{ attemptDate: signedOf(i), sendAttemptResult: "SUCCESS" }] : i.sendAttempts })), hasMore: more, ...(more ? { paginationToken: String(from + size) } : {}) });
    }
    if (u.pathname.startsWith("/inApps/v1/subscriptions/")) {
      const s = o.statuses?.[decodeURIComponent(u.pathname.split("/").pop()!)];
      return s ? Response.json(s) : new Response(JSON.stringify({ errorCode: 4040010 }), { status: 404 });
    }
    return new Response("{}", { status: 404 });
  };
  return { fetch: fetchFn, calls };
}

const depsOf = (harness: AppleHarness, fetchFn: FetchFn): Deps => ({
  db: harness.db, now: harness.now, stores: { ...defaultStores(), app_store: createAppleStore({ fetch: fetchFn, now: harness.now }) },
  encryptionKey: TEST_ENCRYPTION_KEY, fetch: fetchFn as unknown as typeof fetch,
}) as Deps;

/** One signed notification as Apple's history returns it. */
const note = async (type: string, subtype: string | undefined, tx: AppleTransaction, signedDate: number, renewal: AppleRenewalInfo | null = renewalInfo({ originalTransactionId: tx.originalTransactionId })) =>
  JSON.parse(await notificationBody(pki, type, subtype, tx, renewal, { signedDate })).signedPayload as string;

/** Chain A: bought in the window, renewed twice (Apple bills each renewal 8 hours before its period starts), still active. */
const a1 = transaction({ transactionId: "3000000001", purchaseDate: T0, expiresDate: T0 + 30 * DAY, signedDate: T0 });
const a2 = transaction({ transactionId: "3000000002", originalTransactionId: "3000000001", purchaseDate: T0 + 30 * DAY, expiresDate: T0 + 60 * DAY, signedDate: T0 + 30 * DAY - 8 * HOUR });
const a3 = transaction({ transactionId: "3000000003", originalTransactionId: "3000000001", purchaseDate: T0 + 60 * DAY, expiresDate: T0 + 90 * DAY, signedDate: T0 + 60 * DAY - 8 * HOUR });
/** Chain B: a subscriber since a year before the window, first seen at a renewal, then expired (turned off). */
const b1 = transaction({ transactionId: "4000000009", originalTransactionId: "4000000001", originalPurchaseDate: T0 - 365 * DAY, purchaseDate: T0 + 5 * DAY, expiresDate: T0 + 35 * DAY, signedDate: T0 + 5 * DAY });
/** Chain D: bought in the window and never heard of again (its period ended with no EXPIRED in the history). */
const d1 = transaction({ transactionId: "5000000001", purchaseDate: T0 + 10 * DAY, originalPurchaseDate: T0 + 10 * DAY, expiresDate: T0 + 40 * DAY, signedDate: T0 + 10 * DAY });
const NOW = T0 + 70 * DAY;

async function history() {
  return [
    await note("SUBSCRIBED", "INITIAL_BUY", a1, T0 + 1000),
    await note("DID_RENEW", undefined, b1, T0 + 5 * DAY),
    await note("SUBSCRIBED", "INITIAL_BUY", d1, T0 + 10 * DAY),
    await note("CONSUMPTION_REQUEST", undefined, d1, T0 + 12 * DAY),
    await note("DID_RENEW", undefined, a2, T0 + 30 * DAY - 8 * HOUR),
    await note("DID_CHANGE_RENEWAL_STATUS", "AUTO_RENEW_DISABLED", b1, T0 + 20 * DAY, renewalInfo({ originalTransactionId: "4000000001", autoRenewStatus: 0 })),
    await note("EXPIRED", "VOLUNTARY", b1, T0 + 35 * DAY, renewalInfo({ originalTransactionId: "4000000001", autoRenewStatus: 0 })),
    await note("DID_RENEW", undefined, a3, T0 + 60 * DAY - 8 * HOUR),
  ];
}

async function withHook(harness: AppleHarness) {
  await harness.db.insert(schema.webhooks).values({ id: "wh1", projectId: "proj1", name: "Hook", url: "https://hooks.example.com/rd", signingSecret: "whsec_x", environment: "both" });
}

const app = async (harness: AppleHarness) => (await harness.db.select().from(schema.apps).where(eq(schema.apps.id, APP_ID)))[0]!;
const runs = (harness: AppleHarness) => harness.db.select().from(schema.appleHistoryImports).orderBy(asc(schema.appleHistoryImports.createdAt));
const subs = (harness: AppleHarness) => harness.db.select().from(schema.subscriptions).orderBy(asc(schema.subscriptions.storeKey));
const txns = (harness: AppleHarness) => harness.db.select().from(schema.transactions).orderBy(asc(schema.transactions.purchasedAt));

async function replayAll(harness: AppleHarness, deps: Deps) {
  for (let i = 0; i < 5; i++) {
    const r = await processAppleHistoryImports(deps, harness.now());
    if (!r.runs) break;
  }
}

describe("importing an App Store app's notification history", () => {
  it("creates every subscriber Apple notified about, with their sales, quietly and dated at Apple's time", async () => {
    const mock = mockApple({ history: await history() });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const { run, queued } = await queueAppleHistoryImport(deps, await app(h), "api");
    expect(queued).toBe(true);
    expect(run.startDate.getTime()).toBeGreaterThan(NOW - 180 * DAY);
    await replayAll(h, deps);

    const [done] = await runs(h);
    expect(done).toMatchObject({ status: "done", notifications: 8, created: 3, skipped: 1, failed: 0, known: 4, pages: 4 });
    // Every page asked for the run's window; Apple's 20-per-page pagination was followed.
    const asks = mock.calls.filter((c) => c.path.startsWith("/inApps/v1/notifications/history"));
    expect(asks.every((c) => c.body.endDate === NOW)).toBe(true);
    // CONSUMPTION_REQUEST is not answered again.
    expect(mock.calls.some((c) => c.path.includes("consumption"))).toBe(false);

    const s = await subs(h);
    expect(s.map((x) => [x.storeKey, x.storeTransactionId, x.expiresDate?.getTime()])).toEqual([
      ["3000000001", "3000000003", T0 + 90 * DAY],
      ["4000000001", "4000000009", T0 + 35 * DAY],
      ["5000000001", "5000000001", T0 + 40 * DAY],
    ]);
    expect(s[1]!.unsubscribeDetectedAt).not.toBeNull();
    // Ended periods are settled: the expiry sweep has nothing left to announce.
    expect(s[0]!.expiredEventAt).toBeNull();
    expect(s[1]!.expiredEventAt).not.toBeNull();
    expect(s[2]!.expiredEventAt).not.toBeNull();

    // Sales: chain A's purchase and two renewals; B's first-seen period is a renewal (a years-old subscriber, not a new one).
    const t = await txns(h);
    expect(t.map((x) => [x.storeTransactionId, x.kind, x.source])).toEqual([
      ["3000000001", "purchase", HISTORY_SOURCE],
      ["4000000009", "renewal", HISTORY_SOURCE],
      ["5000000001", "purchase", HISTORY_SOURCE],
      ["3000000002", "renewal", HISTORY_SOURCE],
      ["3000000003", "renewal", HISTORY_SOURCE],
    ]);

    // Events are in the customers' history, dated when Apple signed them, and delivered nowhere.
    const ev = await h.db.select().from(schema.events);
    const renewal = ev.find((e) => e.type === "RENEWAL" && (e.payload as any).event.transaction_id === "3000000002");
    expect(renewal?.eventTimestampMs).toBe(T0 + 30 * DAY - 8 * HOUR);
    expect(ev.filter((e) => e.type === "EXPIRATION").map((e) => (e.payload as any).event.original_transaction_id).sort()).toEqual(["4000000001", "5000000001"]);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);

    // Customers are dated at Apple's time: none counts as seen in the app today.
    const cs = await h.db.select().from(schema.customers);
    expect(cs).toHaveLength(3);
    expect(cs.every((c) => c.lastSeen.getTime() < NOW)).toBe(true);
    expect(cs.map((c) => c.firstSeen.getTime()).sort((x, y) => x - y)).toEqual([T0 - 365 * DAY, T0, T0 + 10 * DAY]);

    // The minute tick afterwards announces nothing late.
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
    expect((await h.db.select().from(schema.events)).length).toBe(ev.length);
  });

  it("keeps each chain's notifications in order when a page replays chains side by side", async () => {
    // One page of 20: chain A's purchase and renewals among other chains' purchases.
    const others = await Promise.all(Array.from({ length: 12 }, (_, i) => {
      const t = transaction({ transactionId: `99000000${10 + i}`, purchaseDate: T0 + i * HOUR, originalPurchaseDate: T0 + i * HOUR, expiresDate: NOW + 30 * DAY, signedDate: T0 + i * HOUR });
      return note("SUBSCRIBED", "INITIAL_BUY", t, T0 + i * HOUR);
    }));
    const mock = mockApple({ history: [...(await history()), ...others], pageSize: 20 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    expect((await runs(h))[0]).toMatchObject({ status: "done", created: 15, failed: 0 });
    expect((await subs(h)).find((x) => x.storeKey === "3000000001")).toMatchObject({ storeTransactionId: "3000000003", expiredEventAt: null });
    expect((await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION" && (e.payload as any).event.original_transaction_id === "3000000001")).toEqual([]);
    expect((await txns(h)).filter((x) => x.storeTransactionId.startsWith("30")).map((x) => x.kind)).toEqual(["purchase", "renewal", "renewal"]);
  });

  it("replays chains of one customer (appAccountToken) in one lane, so the customer is first seen at the earliest purchase", async () => {
    const token = "7f3c2a52-6f4e-4a8e-9f0e-0b8a5b1a7c22";
    const old = transaction({ transactionId: "9910000009", originalTransactionId: "9910000001", originalPurchaseDate: T0 - 300 * DAY, purchaseDate: T0 + DAY, expiresDate: T0 + 31 * DAY, signedDate: T0 + DAY, appAccountToken: token });
    const fresh = transaction({ transactionId: "9920000001", purchaseDate: T0 + DAY + HOUR, originalPurchaseDate: T0 + DAY + HOUR, expiresDate: NOW + 30 * DAY, signedDate: T0 + DAY + HOUR, productId: "pro_annual", appAccountToken: token });
    const mock = mockApple({ history: [await note("DID_RENEW", undefined, old, T0 + DAY), await note("SUBSCRIBED", "INITIAL_BUY", fresh, T0 + DAY + HOUR)], pageSize: 20 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    const cs = await h.db.select().from(schema.customers);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.firstSeen).toEqual(new Date(T0 - 300 * DAY));
  });

  it("replays an app's runs one at a time when two were queued", async () => {
    const mock = mockApple({ history: await history() });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    // A second open run, as two queue requests at the same moment could leave.
    await h.db.insert(schema.appleHistoryImports).values({ id: "ahi_twin", projectId: "proj1", appId: APP_ID, trigger: "api", startDate: new Date(NOW - 179 * DAY), endDate: new Date(NOW), nextAttemptAt: new Date(NOW), createdAt: new Date(NOW) });
    await replayAll(h, deps);
    expect((await runs(h)).map((r) => r.status)).toEqual(["done", "done"]);
    // One customer per chain: nothing was created twice.
    expect(await h.db.select().from(schema.customers)).toHaveLength(3);
  });

  it("never claims a run while a tick holds another run of the same app", async () => {
    const mock = mockApple({ history: await history() });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const { run } = await queueAppleHistoryImport(deps, await app(h), "api");
    // An overlapping cron run holds the first run; the next one only finds its twin due.
    await h.db.update(schema.appleHistoryImports).set({ status: "running", nextAttemptAt: new Date(NOW + 2 * 60_000) }).where(eq(schema.appleHistoryImports.id, run.id));
    await h.db.insert(schema.appleHistoryImports).values({ id: "ahi_twin2", projectId: "proj1", appId: APP_ID, trigger: "api", startDate: new Date(NOW - 179 * DAY), endDate: new Date(NOW), nextAttemptAt: new Date(NOW), createdAt: new Date(NOW) });
    expect((await processAppleHistoryImports(deps, h.now())).runs).toBe(0);
    expect((await h.db.select().from(schema.appleHistoryImports).where(eq(schema.appleHistoryImports.id, "ahi_twin2")))[0]!.status).toBe("queued");
  });

  it("running it again changes nothing", async () => {
    const mock = mockApple({ history: await history() });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    const before = { s: await subs(h), t: await txns(h), e: (await h.db.select().from(schema.events)).length, c: (await h.db.select().from(schema.customers)).length };
    h.setNow(NOW + HOUR);
    const { queued } = await queueAppleHistoryImport(deps, await app(h), "dashboard");
    expect(queued).toBe(true);
    await replayAll(h, deps);
    const [, second] = await runs(h);
    expect(second).toMatchObject({ status: "done", created: 0, failed: 0 });
    // Only the write times move (a re-applied state is written again).
    const state = (x: typeof before.s[number]) => ({ ...x, updatedAt: null, storeVersion: null, winBackOffersAt: null });
    expect((await subs(h)).map(state)).toEqual(before.s.map(state));
    expect(await txns(h)).toEqual(before.t);
    expect((await h.db.select().from(schema.events)).length).toBe(before.e);
    expect((await h.db.select().from(schema.customers)).length).toBe(before.c);
  });

  it("never rolls back a newer state the app or a live notification already stored", async () => {
    const mock = mockApple({ history: (await history()).slice(0, 5) });
    h = await appleHarness({ credentials: creds({ track_new_purchases: true }), fetch: mock.fetch });
    await withHook(h);
    // Live: chain A renews at T0+60d and the customer turns auto-renew off at T0+65d.
    h.setNow(T0 + 60 * DAY - 8 * HOUR);
    expect((await h.notify(await notificationBody(pki, "DID_RENEW", undefined, a3, renewalInfo({ originalTransactionId: "3000000001" }), { signedDate: h.now().getTime() }))).status).toBe(200);
    h.setNow(T0 + 65 * DAY);
    expect((await h.notify(await notificationBody(pki, "DID_CHANGE_RENEWAL_STATUS", "AUTO_RENEW_DISABLED", a3, renewalInfo({ originalTransactionId: "3000000001", autoRenewStatus: 0 }), { signedDate: h.now().getTime() }))).status).toBe(200);
    const live = (await h.db.select().from(schema.webhookDeliveries)).length;
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    const [a] = (await subs(h)).filter((x) => x.storeKey === "3000000001");
    expect(a).toMatchObject({ storeTransactionId: "3000000003", expiresDate: new Date(T0 + 90 * DAY) });
    expect(a!.unsubscribeDetectedAt).not.toBeNull();
    // The older periods' sales are filled in (once, from history); the live one is not recorded twice.
    expect((await txns(h)).filter((x) => x.storeTransactionId.startsWith("3")).map((x) => [x.storeTransactionId, x.kind, x.source])).toEqual([
      ["3000000001", "purchase", HISTORY_SOURCE], ["3000000002", "renewal", HISTORY_SOURCE], ["3000000003", "renewal", null],
    ]);
    expect((await h.db.select().from(schema.webhookDeliveries)).length).toBe(live);
  });

  it("waits out Apple's rate limit and carries on from where it stopped", async () => {
    const mock = mockApple({ history: await history(), rateLimitOnce: 4 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await processAppleHistoryImports(deps, h.now());
    const [waiting] = await runs(h);
    expect(waiting).toMatchObject({ status: "running", pages: 2, notifications: 4 });
    expect(waiting!.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(NOW + 60_000);
    expect(waiting!.lastError).toMatch(/rate limit/);
    expect((await processAppleHistoryImports(deps, h.now())).runs).toBe(0);
    h.setNow(NOW + 5 * 60_000);
    await replayAll(h, deps);
    const [done] = await runs(h);
    expect(done).toMatchObject({ status: "done", created: 3, failed: 0 });
    expect((await subs(h)).map((x) => x.storeTransactionId)).toEqual(["3000000003", "4000000009", "5000000001"]);
    expect((await txns(h)).length).toBe(5);
  });

  it("the first saved In-App Purchase key queues an import; the API queues one and reports progress", async () => {
    const mock = mockApple({ history: await history() });
    h = await appleHarness({ fetch: mock.fetch });
    const { key } = await createSecretKey(h.db, "proj1", "test");
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await h!.request(path, { method, headers: { Authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() as any };
    };
    const ACTION = `/v2/projects/proj1/apps/${APP_ID}/actions/import_apple_history`;
    const LIST = `/v2/projects/proj1/apps/${APP_ID}/apple_history_imports`;
    h.setNow(NOW);
    expect((await call("POST", ACTION)).status).toBe(422);

    expect((await call("POST", `/v2/projects/proj1/apps/${APP_ID}`, { app_store: creds() })).status).toBe(200);
    let list = await call("GET", LIST);
    expect(list.body.items.map((r: any) => [r.status, r.trigger, r.progress])).toEqual([["queued", "key_saved", 0]]);
    // A later key change does not queue another.
    expect((await call("POST", `/v2/projects/proj1/apps/${APP_ID}`, { app_store: { subscription_key_id: "KEY456" } })).status).toBe(200);
    expect((await call("GET", LIST)).body.items).toHaveLength(1);
    // The action returns the open run instead of a second one.
    const again = await call("POST", ACTION);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ object: "apple_history_import", queued: false, id: list.body.items[0].id });

    await replayAll(h, depsOf(h, mock.fetch));
    list = await call("GET", LIST);
    expect(list.body.items[0]).toMatchObject({ status: "done", progress: 1, notifications: 8, created: 3 });
    const fresh = await call("POST", ACTION);
    expect(fresh.status).toBe(202);
    expect(fresh.body).toMatchObject({ status: "queued", trigger: "api", queued: true });
  });
});

describe("importing history: what review found", () => {
  it("grants no virtual currency and sends nothing for sales it fills in", async () => {
    const mock = mockApple({ history: (await history()).slice(0, 5) });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    await h.db.insert(schema.virtualCurrencies).values({ projectId: "proj1", code: "GEM", name: "Gems", productGrants: [{ product_ids: ["p1"], amount: 100, trial_amount: 0, expire_at_cycle_end: false }] });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    expect((await runs(h))[0]!.status).toBe("done");
    expect(await h.db.select().from(schema.virtualCurrencyBalances)).toEqual([]);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
  });

  it("keeps moving through a burst denser than one tick, by carrying Apple's pagination token over", async () => {
    const txs = Array.from({ length: 10 }, (_, i) => transaction({ transactionId: `80000000${10 + i}`, purchaseDate: T0 + i * 20_000, expiresDate: T0 + 30 * DAY, signedDate: T0 + i * 20_000 }));
    const mock = mockApple({ history: await Promise.all(txs.map((t) => note("SUBSCRIBED", "INITIAL_BUY", t, t.signedDate as number))), delayMs: 700 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(T0 + 10 * DAY);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    const notified: number[] = [];
    for (let i = 0; i < 10; i++) {
      await processAppleHistoryImports(deps, h.now(), { budgetMs: 3200 });
      const [r] = await runs(h);
      notified.push(r!.notifications);
      if (r!.status === "done") break;
      h.setNow(h.now().getTime() + 60_000);
    }
    // Apple was asked once per page: the stored token carried every tick on, with the clock moving between them.
    expect(mock.calls.filter((c) => c.path.startsWith("/inApps/v1/notifications/history")).length).toBe((await runs(h))[0]!.pages);
    // Every tick moves on (no page is read twice) until the run is done.
    expect(notified.every((n, i) => i === 0 || n > notified[i - 1]!)).toBe(true);
    expect(notified.length).toBeGreaterThan(2);
    expect(notified.at(-1)).toBe(10);
    expect((await runs(h))[0]).toMatchObject({ status: "done", created: 10 });
  }, 60_000);

  it("counts failed attempts from the stored row: a tick that applied a page starts the count again", async () => {
    const txs = Array.from({ length: 4 }, (_, i) => transaction({ transactionId: `81000000${10 + i}`, purchaseDate: T0 + i * DAY, expiresDate: T0 + 30 * DAY, signedDate: T0 + i * DAY }));
    const mock = mockApple({ history: await Promise.all(txs.map((t) => note("SUBSCRIBED", "INITIAL_BUY", t, t.signedDate as number))), failCalls: [1, 2, 3, 4, 5, 6, 7, 9] });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    let t = T0 + 10 * DAY;
    h.setNow(t);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    for (let i = 0; i < 8; i++) { await processAppleHistoryImports(deps, h.now()); t += 2 * HOUR; h.setNow(t); }
    expect((await runs(h))[0]).toMatchObject({ status: "running", pages: 1, attempts: 1 });
    for (let i = 0; i < 3; i++) { await processAppleHistoryImports(deps, h.now()); t += 2 * HOUR; h.setNow(t); }
    expect((await runs(h))[0]).toMatchObject({ status: "done", created: 4 });
  });

  it("applies a notification Apple is still retrying as news: created and announced, even with tracking off", async () => {
    const r1 = transaction({ transactionId: "8200000001", purchaseDate: NOW - 3 * HOUR, originalPurchaseDate: NOW - 3 * HOUR, expiresDate: NOW + 30 * DAY, signedDate: NOW - 3 * HOUR });
    const failing = { jws: await note("SUBSCRIBED", "INITIAL_BUY", r1, NOW - 3 * HOUR), sendAttempts: [{ attemptDate: NOW - 3 * HOUR, sendAttemptResult: "NO_RESPONSE" }, { attemptDate: NOW - 2 * HOUR, sendAttemptResult: "NO_RESPONSE" }] };
    const mock = mockApple({ history: [...(await history()), failing] });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    expect((await runs(h))[0]).toMatchObject({ status: "done", created: 4, skipped: 1 });
    expect((await subs(h)).some((x) => x.storeKey === "8200000001")).toBe(true);
    const delivered = (await h.db.select().from(schema.webhookDeliveries)).length;
    expect(delivered).toBeGreaterThan(0);
    const sale = (await txns(h)).find((x) => x.storeTransactionId === "8200000001")!;
    expect(sale.source).toBeNull();
    // Apple's retry lands later: nothing new, nothing announced twice.
    h.setNow(NOW + HOUR);
    expect((await h.notify(JSON.stringify({ signedPayload: failing.jws }))).status).toBe(200);
    expect((await subs(h)).filter((x) => x.storeKey === "8200000001")).toHaveLength(1);
    expect((await h.db.select().from(schema.webhookDeliveries)).length).toBe(delivered);
  });

  it("while an import is open, a live notification creates a purchase RevenueDot does not know yet, even with tracking off", async () => {
    const mock = mockApple({ history: await history(), rateLimitOnce: 2 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await processAppleHistoryImports(deps, h.now());
    // Chain A renews now, before the run has reached it.
    const a4 = transaction({ transactionId: "3000000004", originalTransactionId: "3000000001", purchaseDate: T0 + 90 * DAY, expiresDate: T0 + 120 * DAY, signedDate: NOW + 60_000 });
    h.setNow(NOW + 60_000);
    expect((await h.notify(await notificationBody(pki, "DID_RENEW", undefined, a4, renewalInfo({ originalTransactionId: "3000000001" }), { signedDate: h.now().getTime() }))).status).toBe(200);
    expect((await subs(h)).find((x) => x.storeKey === "3000000001")).toMatchObject({ storeTransactionId: "3000000004" });
    h.setNow(NOW + 5 * 60_000);
    await replayAll(h, deps);
    expect((await runs(h))[0]!.status).toBe("done");
    // The replay never rolls it back to an ended period, and nobody is told it expired.
    expect((await subs(h)).find((x) => x.storeKey === "3000000001")).toMatchObject({ storeTransactionId: "3000000004", expiredEventAt: null });
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    expect((await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION" && (e.payload as any).event.original_transaction_id === "3000000001")).toEqual([]);
  });

  it("records the lapse when the comeback is a notification Apple is still retrying", async () => {
    const l1 = transaction({ transactionId: "8700000001", purchaseDate: NOW - 60 * DAY, originalPurchaseDate: NOW - 60 * DAY, expiresDate: NOW - 30 * DAY, signedDate: NOW - 60 * DAY });
    const l2 = transaction({ transactionId: "8700000002", originalTransactionId: "8700000001", originalPurchaseDate: NOW - 60 * DAY, purchaseDate: NOW - 3 * HOUR, expiresDate: NOW + 30 * DAY, signedDate: NOW - 3 * HOUR });
    const back = { jws: await note("SUBSCRIBED", "RESUBSCRIBE", l2, NOW - 3 * HOUR), sendAttempts: [{ attemptDate: NOW - 3 * HOUR, sendAttemptResult: "NO_RESPONSE" }] };
    const mock = mockApple({ history: [await note("SUBSCRIBED", "INITIAL_BUY", l1, NOW - 60 * DAY), back] });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    const exp = (await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION");
    expect(exp.map((e) => e.eventTimestampMs)).toEqual([NOW - 30 * DAY]);
    expect((await subs(h))[0]).toMatchObject({ storeTransactionId: "8700000002", expiredEventAt: null });
  });

  it("keeps announcing the app's other expirations while an import is open", async () => {
    const mock = mockApple({ history: await history(), rateLimitOnce: 2 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    const live = transaction({ transactionId: "8800000001", purchaseDate: NOW - 20 * DAY, originalPurchaseDate: NOW - 20 * DAY, expiresDate: NOW + 10 * 60_000, signedDate: NOW - 20 * DAY });
    h.setNow(NOW - 20 * DAY);
    expect((await h.postReceipt("user8", await signJws(live, pki))).status).toBe(200);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await processAppleHistoryImports(deps, h.now());
    expect((await runs(h))[0]!.status).toBe("running");
    // The receipt's period ends while the run waits for Apple: the sweep announces it as usual.
    h.setNow(NOW + 20 * 60_000);
    const before = (await h.db.select().from(schema.webhookDeliveries)).length;
    expect(await recordDueExpirations(h.db, h.now())).toBe(1);
    expect((await h.db.select().from(schema.webhookDeliveries)).length).toBeGreaterThan(before);
  });

  it("does not create sandbox purchases while an import is open with tracking off", async () => {
    const mock = mockApple({ history: [] });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    const deps = depsOf(h, mock.fetch);
    h.setNow(NOW);
    await h.db.insert(schema.appleHistoryImports).values({ id: "ahi_open", projectId: "proj1", appId: APP_ID, trigger: "api", startDate: new Date(NOW - 180 * DAY), endDate: new Date(NOW), nextAttemptAt: new Date(NOW + HOUR) });
    const sbx = transaction({ transactionId: "8900000001", environment: "Sandbox", purchaseDate: NOW, originalPurchaseDate: NOW, expiresDate: NOW + DAY, signedDate: NOW });
    expect((await h.notify(await notificationBody(pki, "SUBSCRIBED", "INITIAL_BUY", sbx, renewalInfo({ originalTransactionId: "8900000001" }), { signedDate: NOW }))).status).toBe(200);
    expect(await subs(h)).toEqual([]);
    void deps;
  });

  it("never announces an old period's end while the replay has yet to reach its renewal", async () => {
    // Chain R renewed 6 hours before the run was queued; the replay writes its previous period first, which ends mid-run.
    const r1 = transaction({ transactionId: "9100000001", purchaseDate: NOW - 30 * DAY + 2 * HOUR, originalPurchaseDate: NOW - 30 * DAY + 2 * HOUR, expiresDate: NOW + 2 * HOUR, signedDate: NOW - 30 * DAY + 2 * HOUR });
    const r2 = transaction({ transactionId: "9100000002", originalTransactionId: "9100000001", originalPurchaseDate: NOW - 30 * DAY + 2 * HOUR, purchaseDate: NOW + 2 * HOUR, expiresDate: NOW + 30 * DAY, signedDate: NOW - 6 * HOUR });
    const mock = mockApple({ history: [await note("SUBSCRIBED", "INITIAL_BUY", r1, NOW - 30 * DAY + 2 * HOUR), await note("SUBSCRIBED", "INITIAL_BUY", d1, T0 + 10 * DAY), await note("DID_RENEW", undefined, r2, NOW - 6 * HOUR)], rateLimitOnce: 2 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await processAppleHistoryImports(deps, h.now());
    // The old period ends while the run waits: the sweep leaves it to the run.
    h.setNow(NOW + 3 * HOUR);
    expect(await recordDueExpirations(h.db, h.now())).toBe(0);
    await replayAll(h, deps);
    expect((await runs(h))[0]!.status).toBe("done");
    expect((await subs(h)).find((x) => x.storeKey === "9100000001")).toMatchObject({ storeTransactionId: "9100000002", expiredEventAt: null });
    expect(await recordDueExpirations(h.db, h.now())).toBe(0);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
    expect((await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION" && (e.payload as any).event.original_transaction_id === "9100000001")).toEqual([]);
  });

  it("settles pending marks no run will settle, quietly", async () => {
    const mock = mockApple({ history: await history(), rateLimitOnce: 4 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await processAppleHistoryImports(deps, h.now());
    expect((await subs(h)).filter((x) => x.expiredEventAt?.getTime() === 0).length).toBeGreaterThan(0);
    // The run is gone (as when a project moves mid-run): the tick settles what it left.
    await h.db.delete(schema.appleHistoryImports);
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    const after = await subs(h);
    expect(after.filter((x) => x.expiredEventAt?.getTime() === 0)).toEqual([]);
    expect(after.find((x) => x.storeKey === "5000000001")!.expiredEventAt).not.toBeNull();
    // Chain A was only at its first period when the run went: settled at that period's end.
    expect(after.find((x) => x.storeKey === "3000000001")!.expiredEventAt).toEqual(new Date(T0 + 30 * DAY));
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
  });

  it("records the lapse of a live comeback once the replay is past the lapsed period", async () => {
    const l1 = transaction({ transactionId: "9200000001", purchaseDate: NOW - 60 * DAY, originalPurchaseDate: NOW - 60 * DAY, expiresDate: NOW - 30 * DAY, signedDate: NOW - 60 * DAY });
    const later = transaction({ transactionId: "9200000099", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 10 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
    const filler = await Promise.all([0, 1].map((i) => note("SUBSCRIBED", "INITIAL_BUY", transaction({ transactionId: `92000001${i}0`, purchaseDate: NOW - 9 * DAY + i, originalPurchaseDate: NOW - 9 * DAY + i, expiresDate: NOW + 21 * DAY, signedDate: NOW - 9 * DAY + i }), NOW - 9 * DAY + i)));
    const mock = mockApple({ history: [await note("SUBSCRIBED", "INITIAL_BUY", l1, NOW - 60 * DAY), await note("SUBSCRIBED", "INITIAL_BUY", later, NOW - 10 * DAY), ...filler], rateLimitOnce: 2 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await processAppleHistoryImports(deps, h.now());
    // The run is past L's period (cursor NOW − 10 days); L comes back live.
    const l2 = transaction({ transactionId: "9200000002", originalTransactionId: "9200000001", originalPurchaseDate: NOW - 60 * DAY, purchaseDate: NOW + 60_000, expiresDate: NOW + 30 * DAY, signedDate: NOW + 60_000 });
    h.setNow(NOW + 60_000);
    expect((await h.notify(await notificationBody(pki, "SUBSCRIBED", "RESUBSCRIBE", l2, renewalInfo({ originalTransactionId: "9200000001" }), { signedDate: h.now().getTime() }))).status).toBe(200);
    const exp = (await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION" && (e.payload as any).event.original_transaction_id === "9200000001");
    expect(exp.map((e) => e.eventTimestampMs)).toEqual([NOW - 30 * DAY]);
  });

  for (const via of ["notification", "receipt"] as const) {
    it(`announces a pending period that ended after the run was queued when its subscriber comes back mid-run (${via})`, async () => {
      const p1 = transaction({ transactionId: "9300000001", purchaseDate: NOW - 30 * DAY + HOUR, originalPurchaseDate: NOW - 30 * DAY + HOUR, expiresDate: NOW + HOUR, signedDate: NOW - 30 * DAY + HOUR });
      const mock = mockApple({ history: [await note("SUBSCRIBED", "INITIAL_BUY", p1, NOW - 30 * DAY + HOUR), ...(await history()).slice(0, 3)], rateLimitOnce: 2 });
      h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
      await withHook(h);
      h.setNow(NOW);
      const deps = depsOf(h, mock.fetch);
      await queueAppleHistoryImport(deps, await app(h), "api");
      await processAppleHistoryImports(deps, h.now());
      expect((await subs(h)).find((x) => x.storeKey === "9300000001")!.expiredEventAt?.getTime()).toBe(0);
      // The period ends an hour after the run was queued; the subscriber comes back three hours later, before Apple's EXPIRED.
      const p2 = transaction({ transactionId: "9300000002", originalTransactionId: "9300000001", originalPurchaseDate: NOW - 30 * DAY + HOUR, purchaseDate: NOW + 4 * HOUR, expiresDate: NOW + 30 * DAY, signedDate: NOW + 4 * HOUR });
      h.setNow(NOW + 4 * HOUR);
      if (via === "notification") expect((await h.notify(await notificationBody(pki, "SUBSCRIBED", "RESUBSCRIBE", p2, renewalInfo({ originalTransactionId: "9300000001" }), { signedDate: h.now().getTime() }))).status).toBe(200);
      else expect((await h.postReceipt("$RCAnonymousID:93000000000000000000000000000001", await signJws(p2, pki))).status).toBe(200);
      const exp = (await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION" && (e.payload as any).event.original_transaction_id === "9300000001");
      expect(exp.map((e) => e.eventTimestampMs)).toEqual([NOW + HOUR]);
      const delivered = await h.db.select().from(schema.webhookDeliveries);
      expect(delivered.some((d) => d.eventId === exp[0]!.id)).toBe(true);
    });
  }

  it("settles a failed run's leftovers against the run's end date: a period that ended after it is announced", async () => {
    const p1 = transaction({ transactionId: "9500000001", purchaseDate: NOW - 30 * DAY + HOUR, originalPurchaseDate: NOW - 30 * DAY + HOUR, expiresDate: NOW + HOUR, signedDate: NOW - 30 * DAY + HOUR });
    const mock = mockApple({ history: [await note("SUBSCRIBED", "INITIAL_BUY", p1, NOW - 30 * DAY + HOUR), ...(await history()).slice(0, 3)], rateLimitOnce: 2 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await processAppleHistoryImports(deps, h.now());
    // The run fails before it could settle anything (as when its settle runs out of time).
    await h.db.update(schema.appleHistoryImports).set({ status: "failed", finishedAt: h.now() });
    h.setNow(NOW + 2 * HOUR);
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    const chain = (await subs(h)).find((x) => x.storeKey === "9500000001")!;
    expect(chain.expiredEventAt?.getTime()).not.toBe(0);
    const exp = (await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION" && (e.payload as any).event.original_transaction_id === "9500000001");
    expect(exp).toHaveLength(1);
    expect((await h.db.select().from(schema.webhookDeliveries)).some((d) => d.eventId === exp[0]!.id)).toBe(true);
    // Chain A's replayed period ended long before the run: settled quietly, at its end.
    const a = (await subs(h)).find((x) => x.storeKey === "3000000001")!;
    expect(a.expiredEventAt).toEqual(new Date(T0 + 30 * DAY));
    const aExp = (await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION" && (e.payload as any).event.original_transaction_id === "3000000001");
    expect((await h.db.select().from(schema.webhookDeliveries)).some((d) => d.eventId === aExp[0]?.id)).toBe(false);
  });

  it("importing again after a failed run settles what it left against that run's end date first", async () => {
    const p1 = transaction({ transactionId: "9600000001", purchaseDate: NOW - 30 * DAY + HOUR, originalPurchaseDate: NOW - 30 * DAY + HOUR, expiresDate: NOW + HOUR, signedDate: NOW - 30 * DAY + HOUR });
    const mock = mockApple({ history: [await note("SUBSCRIBED", "INITIAL_BUY", p1, NOW - 30 * DAY + HOUR), ...(await history()).slice(0, 3)], rateLimitOnce: 2 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await processAppleHistoryImports(deps, h.now());
    await h.db.update(schema.appleHistoryImports).set({ status: "failed", finishedAt: h.now() });
    // "Import again" two hours later, before the tick settled the failed run's leftovers.
    h.setNow(NOW + 2 * HOUR);
    const { queued } = await queueAppleHistoryImport(deps, await app(h), "dashboard");
    expect(queued).toBe(true);
    const chain = (await subs(h)).find((x) => x.storeKey === "9600000001")!;
    // Ended after the failed run was queued: back with the sweep, which announces it.
    expect(chain.expiredEventAt).not.toBeNull();
    const exp = (await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION" && (e.payload as any).event.original_transaction_id === "9600000001");
    expect(exp).toHaveLength(1);
    expect((await h.db.select().from(schema.webhookDeliveries)).some((d) => d.eventId === exp[0]!.id)).toBe(true);
  });

  for (const delay of [0, 4, 12, 25]) {
    it(`records a comeback's lapse once, for the right customer, when the receipt and Apple's notification arrive together (+${delay} ms)`, async () => {
      const p1 = transaction({ transactionId: "9400000001", purchaseDate: NOW - 30 * DAY + HOUR, originalPurchaseDate: NOW - 30 * DAY + HOUR, expiresDate: NOW + HOUR, signedDate: NOW - 30 * DAY + HOUR });
      const mock = mockApple({ history: [await note("SUBSCRIBED", "INITIAL_BUY", p1, NOW - 30 * DAY + HOUR), ...(await history()).slice(0, 3)], rateLimitOnce: 2 });
      h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
      await withHook(h);
      h.setNow(NOW);
      const deps = depsOf(h, mock.fetch);
      await queueAppleHistoryImport(deps, await app(h), "api");
      await processAppleHistoryImports(deps, h.now());
      const p2 = transaction({ transactionId: "9400000002", originalTransactionId: "9400000001", originalPurchaseDate: NOW - 30 * DAY + HOUR, purchaseDate: NOW + 4 * HOUR, expiresDate: NOW + 30 * DAY, signedDate: NOW + 4 * HOUR });
      h.setNow(NOW + 4 * HOUR);
      const dev = "$RCAnonymousID:94000000000000000000000000000001";
      const body = await notificationBody(pki, "SUBSCRIBED", "RESUBSCRIBE", p2, renewalInfo({ originalTransactionId: "9400000001" }), { signedDate: h.now().getTime() });
      const jws = await signJws(p2, pki);
      const [b, a] = await Promise.all([h.postReceipt(dev, jws), new Promise((r) => setTimeout(r, delay)).then(() => h!.notify(body))]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const exp = (await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION" && (e.payload as any).event.original_transaction_id === "9400000001");
      expect(exp).toHaveLength(1);
      const [owner] = await h.db.select().from(schema.customerAliases).where(eq(schema.customerAliases.appUserId, dev));
      expect(exp[0]!.customerId).toBe(owner!.customerId);
    });
  }

  it("records a replayed refund decline Refund Control never saw, and never overwrites an outcome", async () => {
    const r = transaction({ transactionId: "8600000001", purchaseDate: T0, originalPurchaseDate: T0, expiresDate: T0 + 30 * DAY, signedDate: T0 });
    const s2 = transaction({ transactionId: "8600000011", purchaseDate: T0, originalPurchaseDate: T0, expiresDate: T0 + 30 * DAY, signedDate: T0 });
    const mock = mockApple({ history: [
      await note("SUBSCRIBED", "INITIAL_BUY", r, T0),
      await note("SUBSCRIBED", "INITIAL_BUY", s2, T0),
      await note("REFUND_DECLINED", undefined, r, T0 + 2 * DAY),
      await note("REFUND_DECLINED", undefined, s2, T0 + 2 * DAY),
    ] });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    // Refund Control already knows s2 was refunded later.
    await h.db.insert(schema.refundRequests).values({ id: "rfq_known", projectId: "proj1", appId: APP_ID, store: "app_store", isSandbox: false, transactionId: "8600000011", originalTransactionId: "8600000011", productId: "pro_monthly", requestedAt: new Date(T0 + 3 * DAY), consumptionStatus: "not_requested", outcome: "approved", outcomeAt: new Date(T0 + 4 * DAY), createdAt: new Date(T0 + 3 * DAY) });
    h.setNow(T0 + 10 * DAY);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    const rr = await h.db.select().from(schema.refundRequests);
    expect(rr.map((x) => [x.transactionId, x.outcome]).sort()).toEqual([["8600000001", "declined"], ["8600000011", "approved"]]);
  });

  it("records an EXPIRATION for each lapse of a subscriber who came back", async () => {
    const l1 = transaction({ transactionId: "8300000001", purchaseDate: T0, expiresDate: T0 + 30 * DAY, signedDate: T0 });
    const l2 = transaction({ transactionId: "8300000002", originalTransactionId: "8300000001", purchaseDate: T0 + 40 * DAY, expiresDate: T0 + 70 * DAY, signedDate: T0 + 40 * DAY });
    const off = (signedDate: number) => renewalInfo({ originalTransactionId: "8300000001", autoRenewStatus: 0, signedDate });
    const mock = mockApple({ history: [
      await note("SUBSCRIBED", "INITIAL_BUY", l1, T0),
      await note("EXPIRED", "VOLUNTARY", l1, T0 + 30 * DAY, off(T0 + 30 * DAY)),
      await note("SUBSCRIBED", "RESUBSCRIBE", l2, T0 + 40 * DAY),
      await note("EXPIRED", "VOLUNTARY", l2, T0 + 70 * DAY, off(T0 + 70 * DAY)),
    ] });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(T0 + 80 * DAY);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    const exp = (await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION").map((e) => e.eventTimestampMs).sort((a, b) => a - b);
    expect(exp).toEqual([T0 + 30 * DAY, T0 + 70 * DAY]);
    // And again changes nothing.
    h.setNow(T0 + 81 * DAY);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    expect((await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION")).toHaveLength(2);
    expect(await recordDueExpirations(h.db, h.now())).toBe(0);
  });
});

describe("importing history: round 2", () => {
  it("knows when Apple will retry: 1, 12, 24, 48 and 72 hours after the previous try", () => {
    const H0 = Date.parse("2026-12-01T00:00:00Z");
    const tries = (...hours: number[]) => hours.map((x) => ({ attemptDate: H0 + x * HOUR, sendAttemptResult: "NO_RESPONSE" }));
    expect(stillRetrying([], H0)).toBe(false);
    expect(stillRetrying(tries(0), H0 + 2 * HOUR)).toBe(true);
    expect(stillRetrying(tries(0), H0 + 4 * HOUR)).toBe(false);
    // Four tries (0, 1, 13, 37 h): the fifth is due 48 h after the fourth, 85 h after the first.
    expect(stillRetrying(tries(0, 1, 13, 37), H0 + 80 * HOUR)).toBe(true);
    expect(stillRetrying(tries(0, 1, 13, 37), H0 + 90 * HOUR)).toBe(false);
    expect(stillRetrying(tries(0, 1, 13, 37, 85, 157), H0 + 158 * HOUR)).toBe(false);
    expect(stillRetrying([{ attemptDate: H0, sendAttemptResult: "NO_RESPONSE" }, { attemptDate: H0 + HOUR, sendAttemptResult: "SUCCESS" }], H0 + 2 * HOUR)).toBe(false);
  });

  it("a key removed mid-run ends the run and settles what it replayed, quietly", async () => {
    const mock = mockApple({ history: await history(), rateLimitOnce: 4 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await processAppleHistoryImports(deps, h.now());
    expect((await runs(h))[0]).toMatchObject({ status: "running", created: 3 });
    const { key } = await createSecretKey(h.db, "proj1", "test");
    const res = await h.request(`/v2/projects/proj1/apps/${APP_ID}`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ app_store: { subscription_key_id: null } }) });
    expect(res.status).toBe(200);
    h.setNow(NOW + 5 * 60_000);
    await processAppleHistoryImports(deps, h.now());
    const [r] = await runs(h);
    expect(r).toMatchObject({ status: "failed" });
    expect(r!.lastError).toMatch(/in-app purchase key/i);
    // Chain D ended long ago: settled with an EXPIRATION nobody is sent, and the sweep has nothing left.
    expect((await subs(h)).find((x) => x.storeKey === "5000000001")!.expiredEventAt).not.toBeNull();
    expect(await recordDueExpirations(h.db, h.now())).toBe(0);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
  });

  it("announces the app's expirations already due before the run opens", async () => {
    const mock = mockApple({ history: [] });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    const ended = transaction({ transactionId: "8400000001", purchaseDate: T0, originalPurchaseDate: T0, expiresDate: T0 + 30 * DAY, signedDate: T0 });
    expect((await h.postReceipt("user9", await signJws(ended, pki))).status).toBe(200);
    const before = (await h.db.select().from(schema.webhookDeliveries)).length;
    // The period ended a minute ago and the sweep has not run yet.
    h.setNow(T0 + 30 * DAY + 60_000);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "dashboard");
    const exp = (await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION");
    expect(exp).toHaveLength(1);
    expect((await h.db.select().from(schema.webhookDeliveries)).length).toBeGreaterThan(before);
  });

  it("settles only what it replayed: a purchase the app posts during the run, which ended since, is announced as usual", async () => {
    const mock = mockApple({ history: await history(), rateLimitOnce: 4 });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await processAppleHistoryImports(deps, h.now());
    // While the run waits for Apple, the app posts a subscription RevenueDot never saw, which ended 2 days ago. (One
    // that ended long before it was first seen is history: services/purchases.ts FIRST_SEEN_HISTORY_MS.)
    const old = transaction({ transactionId: "8500000001", purchaseDate: NOW - 32 * DAY, originalPurchaseDate: NOW - 32 * DAY, expiresDate: NOW - 2 * DAY, signedDate: NOW - 32 * DAY });
    expect((await h.postReceipt("user7", await signJws(old, pki))).status).toBe(200);
    h.setNow(NOW + 5 * 60_000);
    await replayAll(h, deps);
    expect((await runs(h))[0]).toMatchObject({ status: "done", lastError: null });
    const live = (await subs(h)).find((x) => x.storeKey === "8500000001")!;
    expect(live.expiredEventAt).toBeNull();
    // The sweep announces it now that the run is over.
    const before = (await h.db.select().from(schema.webhookDeliveries)).length;
    expect(await recordDueExpirations(h.db, h.now())).toBe(1);
    expect((await h.db.select().from(schema.webhookDeliveries)).length).toBeGreaterThan(before);
  });

  it("never walks a RevenueCat-imported chain back to an older state of the same period", async () => {
    // user1's period started on day 0, auto-renew went off on day 2 and Apple refunded it on day 5; the import (day 10)
    // has all of that but no store version. Apple's history replays the period's notifications from day 0.
    const t1 = transaction({ transactionId: "9700000001", purchaseDate: T0, originalPurchaseDate: T0, expiresDate: T0 + 30 * DAY, signedDate: T0 });
    const refunded = { ...t1, revocationDate: T0 + 5 * DAY, revocationReason: 0, signedDate: T0 + 5 * DAY };
    const mock = mockApple({ history: [
      await note("SUBSCRIBED", "INITIAL_BUY", t1, T0 + 1000),
      await note("DID_CHANGE_RENEWAL_STATUS", "AUTO_RENEW_DISABLED", t1, T0 + 2 * DAY, renewalInfo({ originalTransactionId: "9700000001", autoRenewStatus: 0 })),
      await note("REFUND", undefined, refunded as AppleTransaction, T0 + 5 * DAY, renewalInfo({ originalTransactionId: "9700000001", autoRenewStatus: 0 })),
    ] });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(T0 + 10 * DAY);
    const { key } = await createSecretKey(h.db, "proj1", "import");
    const res = await h.request("/v2/projects/proj1/import/customers", { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ customers: [{
      id: "user1", first_seen_at: T0, last_seen_at: T0 + DAY,
      subscriptions: [{ source_id: "sub_rc_r", app_id: APP_ID, store: "app_store", product_identifier: "pro_monthly", environment: "production",
        starts_at: T0, current_period_starts_at: T0, current_period_ends_at: T0 + 30 * DAY, status: "expired", auto_renewal_status: "will_not_renew",
        refunded_at: T0 + 5 * DAY, store_subscription_identifier: "9700000001", original_transaction_id: "9700000001", price: { amount: 9.99, currency: "USD" },
        transactions: [{ id: "9700000001", purchased_at: T0, revenue_usd: 9.99 }] }],
    }] }) });
    expect(res.status).toBe(200);
    const before = { s: (await subs(h))[0]!, t: await txns(h), e: (await h.db.select().from(schema.events)).length };
    expect(before.s.refundedAt).not.toBeNull();
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    // One page at a time, checking the chain never loses its refund on the way.
    for (let i = 0; i < 5; i++) {
      const r = await processAppleHistoryImports(deps, h.now(), { budgetMs: 2500 });
      expect((await subs(h))[0]!.refundedAt).not.toBeNull();
      const ent = (await h.customerInfo("user1")).subscriber.entitlements.pro;
      expect(!ent || Date.parse(ent.expires_date) <= h.now().getTime()).toBe(true);
      if (!r.runs) break;
    }
    expect((await runs(h))[0]!.status).toBe("done");
    expect((await txns(h)).filter((x) => x.kind === "refund_reversal")).toEqual([]);
    expect((await h.db.select().from(schema.events)).filter((e) => e.type === "UNCANCELLATION" || e.type === "REFUND_REVERSED")).toEqual([]);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
  });

  it("records Apple's refund of a period a RevenueCat import has without its refund", async () => {
    const t1 = transaction({ transactionId: "9800000001", purchaseDate: T0, originalPurchaseDate: T0, expiresDate: T0 + 30 * DAY, signedDate: T0 });
    const refunded = { ...t1, revocationDate: T0 + 5 * DAY, revocationReason: 0, signedDate: T0 + 5 * DAY };
    const mock = mockApple({ history: [
      await note("SUBSCRIBED", "INITIAL_BUY", t1, T0 + 1000),
      await note("REFUND", undefined, refunded as AppleTransaction, T0 + 5 * DAY, renewalInfo({ originalTransactionId: "9800000001", autoRenewStatus: 0 })),
    ] });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(T0 + 10 * DAY);
    const { key } = await createSecretKey(h.db, "proj1", "import");
    // What the CLI sends: RevenueCat's subscription has no refund date.
    const res = await h.request("/v2/projects/proj1/import/customers", { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ customers: [{
      id: "user1", first_seen_at: T0, last_seen_at: T0 + DAY,
      subscriptions: [{ source_id: "sub_rc_x", app_id: APP_ID, store: "app_store", product_identifier: "pro_monthly", environment: "production",
        starts_at: T0, current_period_starts_at: T0, current_period_ends_at: T0 + 30 * DAY, status: "active", auto_renewal_status: "will_renew",
        store_subscription_identifier: "9800000001", original_transaction_id: "9800000001", price: { amount: 9.99, currency: "USD" },
        transactions: [{ id: "9800000001", purchased_at: T0, revenue_usd: 9.99 }] }],
    }] }) });
    expect(res.status).toBe(200);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    const [sub] = await subs(h);
    expect(sub!.refundedAt).toEqual(new Date(T0 + 5 * DAY));
    expect((await txns(h)).filter((x) => x.kind === "refund").map((x) => x.revenueUsd)).toEqual([-9.99]);
    const ent = (await h.customerInfo("user1")).subscriber.entitlements.pro;
    expect(!ent || Date.parse(ent.expires_date) <= h.now().getTime()).toBe(true);
  });

  it("keeps a chain the RevenueCat import split after a lapse with its customer when the replay reaches it from before the lapse", async () => {
    // Apple's chain 5000000001 (bought 120 days ago), lapsed, resubscribed as 5000000007, renewed as 5000000009. The import
    // has only the second half, keyed by 5000000007 (not Apple's original), for user1; Apple's lookups 404 here.
    const t = (id: string, start: number, over: Record<string, unknown> = {}) => transaction({ transactionId: id, originalTransactionId: "5000000001", originalPurchaseDate: T0 - 120 * DAY, purchaseDate: start, expiresDate: start + 30 * DAY, signedDate: start, ...over });
    const off = renewalInfo({ originalTransactionId: "5000000001", autoRenewStatus: 0 });
    const mock = mockApple({ history: [
      await note("SUBSCRIBED", "INITIAL_BUY", t("5000000001", T0 - 120 * DAY), T0 - 120 * DAY),
      await note("EXPIRED", "VOLUNTARY", t("5000000001", T0 - 120 * DAY), T0 - 90 * DAY, off),
      await note("SUBSCRIBED", "RESUBSCRIBE", t("5000000007", T0 - 30 * DAY), T0 - 30 * DAY),
      await note("DID_RENEW", undefined, t("5000000009", T0), T0),
    ] });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    const { key } = await createSecretKey(h.db, "proj1", "import");
    const res = await h.request("/v2/projects/proj1/import/customers", { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ customers: [{
      id: "user1", first_seen_at: T0 - 30 * DAY, last_seen_at: T0 - DAY,
      subscriptions: [{ source_id: "sub_rc_b", app_id: APP_ID, store: "app_store", product_identifier: "pro_monthly", environment: "production",
        starts_at: T0 - 30 * DAY, current_period_starts_at: T0, current_period_ends_at: T0 + 30 * DAY, status: "active", auto_renewal_status: "will_renew",
        store_subscription_identifier: "5000000009", original_transaction_id: null, price: { amount: 9.99, currency: "USD" },
        transactions: [{ id: "5000000007", purchased_at: T0 - 30 * DAY, revenue_usd: 9.99 }, { id: "5000000009", purchased_at: T0, revenue_usd: 9.99 }] }],
    }] }) });
    expect(res.status).toBe(200);
    expect((await subs(h)).map((x) => [x.storeKey, x.originalTransactionId])).toEqual([["5000000007", null]]);
    h.setNow(T0 + DAY);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    const after = await subs(h);
    expect(after.map((x) => [x.storeKey, x.storeTransactionId])).toEqual([["5000000001", "5000000009"]]);
    const owner = (await h.db.select().from(schema.customers).where(eq(schema.customers.id, after[0]!.customerId)))[0]!;
    expect(owner.originalAppUserId).toBe("user1");
    expect((await h.customerInfo("user1")).subscriber.entitlements.pro?.expires_date).toBeTruthy();
    // Each sale once: the replay's first purchase and the imported second half.
    const sold = (await txns(h)).filter((x) => x.kind !== "refund").map((x) => x.storeTransactionId).sort();
    expect(sold).toEqual(["5000000001", "5000000007", "5000000009"]);
  });

  it("a device posting again after an import folded its chain carries on as the imported customer", async () => {
    // An anonymous device bought chain 7000000001 (transaction 7000000002); an import without the key then added user1's
    // row for the same chain keyed 7000000002. The device's next post folds the two (merging the device into user1).
    h = await appleHarness();
    const dev = "$RCAnonymousID:0a1b2c3d4e5f60718293a4b5c6d7e8f9";
    const tx = transaction({ transactionId: "7000000002", originalTransactionId: "7000000001", purchaseDate: T0, originalPurchaseDate: T0 - 30 * DAY, expiresDate: T0 + 30 * DAY });
    expect((await h.postReceipt(dev, await signJws(tx, pki))).status).toBe(200);
    const { key } = await createSecretKey(h.db, "proj1", "import");
    const res = await h.request("/v2/projects/proj1/import/customers", { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ customers: [{
      id: "user1", first_seen_at: T0 - 30 * DAY, last_seen_at: T0 - DAY,
      subscriptions: [{ source_id: "sub_rc_c", app_id: APP_ID, store: "app_store", product_identifier: "pro_monthly", environment: "production",
        starts_at: T0, current_period_starts_at: T0, current_period_ends_at: T0 + 30 * DAY, status: "active", auto_renewal_status: "will_renew",
        store_subscription_identifier: "7000000002", original_transaction_id: null, transactions: [{ id: "7000000002", purchased_at: T0, revenue_usd: 9.99 }] }],
    }] }) });
    expect(res.status).toBe(200);
    expect((await subs(h)).map((x) => x.storeKey).sort()).toEqual(["7000000001", "7000000002"]);
    h.setNow(T0 + HOUR);
    expect((await h.postReceipt(dev, await signJws(tx, pki), { is_restore: true })).status).toBe(200);
    const after = await subs(h);
    expect(after).toHaveLength(1);
    const owner = (await h.db.select().from(schema.customers).where(eq(schema.customers.id, after[0]!.customerId)))[0]!;
    expect(owner.originalAppUserId).toBe("user1");
    expect((await h.customerInfo(dev)).subscriber.entitlements.pro?.expires_date).toBeTruthy();
  });

  it("writes replayed events at the real time, dated at Apple's", async () => {
    const mock = mockApple({ history: (await history()).slice(0, 3) });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await queueAppleHistoryImport(deps, await app(h), "api");
    await replayAll(h, deps);
    const ev = await h.db.select().from(schema.events);
    expect(ev.length).toBeGreaterThan(0);
    expect(ev.every((e) => e.createdAt.getTime() >= NOW && e.eventTimestampMs < NOW)).toBe(true);
  });
});

describe("App Store reconcile", () => {
  /** Chain R: renews monthly; the period ending at T0+30d was renewed at Apple but the DID_RENEW never reached us. */
  const r1 = transaction({ transactionId: "6000000001", purchaseDate: T0, expiresDate: T0 + 30 * DAY, signedDate: T0 });
  const r2 = transaction({ transactionId: "6000000002", originalTransactionId: "6000000001", purchaseDate: T0 + 30 * DAY, expiresDate: T0 + 60 * DAY, signedDate: T0 + 30 * DAY + 2 * HOUR });

  async function statuses() {
    return { "6000000001": { data: [{ subscriptionGroupIdentifier: "g1", lastTransactions: [{ originalTransactionId: "6000000001", status: 1, signedTransactionInfo: await signJws(r2, pki), signedRenewalInfo: await signJws(renewalInfo({ originalTransactionId: "6000000001", signedDate: r2.signedDate }), pki) }] }] } };
  }

  it("reads a chain whose period ended with no word from Apple once, and applies it like a notification", async () => {
    const mock = mockApple({ statuses: await statuses() });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    expect((await h.postReceipt("user1", await signJws(r1, pki))).status).toBe(200);
    const deps = depsOf(h, mock.fetch);
    // Not yet: the period ended 10 minutes ago, Apple's notification may still be on its way.
    h.setNow(T0 + 30 * DAY + 10 * 60_000);
    expect(await reconcileAppleSubscriptions(deps, h.now())).toEqual({ checked: 0, changed: 0 });
    h.setNow(T0 + 30 * DAY + 3 * HOUR);
    const hooksBefore = (await h.db.select().from(schema.webhookDeliveries)).length;
    expect(await reconcileAppleSubscriptions(deps, h.now())).toEqual({ checked: 1, changed: 1 });
    const [s] = await subs(h);
    expect(s).toMatchObject({ storeTransactionId: "6000000002", expiresDate: new Date(T0 + 60 * DAY) });
    expect(s!.storeCheckedAt).toEqual(h.now());
    // The renewal found this way is announced as usual.
    const ev = await h.db.select().from(schema.events).where(and(eq(schema.events.type, "RENEWAL")));
    expect(ev).toHaveLength(1);
    expect((await h.db.select().from(schema.webhookDeliveries)).length).toBeGreaterThan(hooksBefore);
    // Read once per period: nothing to do until the new period ends the same way.
    const asked = mock.calls.filter((c) => c.path.startsWith("/inApps/v1/subscriptions/")).length;
    h.setNow(T0 + 31 * DAY);
    expect(await reconcileAppleSubscriptions(deps, h.now())).toEqual({ checked: 0, changed: 0 });
    expect(mock.calls.filter((c) => c.path.startsWith("/inApps/v1/subscriptions/")).length).toBe(asked);
  });

  it("an app without a usable key never crowds out the others", async () => {
    const mock = mockApple({ statuses: await statuses() });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    expect((await h.postReceipt("user1", await signJws(r1, pki))).status).toBe(200);
    await h.db.insert(schema.apps).values({ id: "app_two", projectId: "proj1", name: "Two", type: "app_store", bundleId: "com.example.two", publicKey: "appl_two", credentials: { subscription_key_id: "K2" } });
    const [good] = await subs(h);
    await h.db.insert(schema.subscriptions).values({ ...good!, id: "sub_bad", appId: "app_two", storeKey: "9000000001", storeTransactionId: "9000000001", originalTransactionId: "9000000001", expiresDate: new Date(T0 + 30 * DAY + HOUR) });
    const deps = depsOf(h, mock.fetch);
    h.setNow(T0 + 30 * DAY + 3 * HOUR);
    for (let i = 0; i < 2; i++) await reconcileAppleSubscriptions(deps, h.now(), { limit: 1 });
    const after = await subs(h);
    expect(after.find((x) => x.id === good!.id)).toMatchObject({ storeTransactionId: "6000000002" });
    expect(after.find((x) => x.id === "sub_bad")!.storeCheckedAt).not.toBeNull();
  });

  it("leaves alone chains Apple already reported on, sandbox chains and apps replaying their history", async () => {
    const mock = mockApple({ statuses: await statuses() });
    h = await appleHarness({ credentials: creds({ track_new_purchases: true }), fetch: mock.fetch });
    expect((await h.postReceipt("user1", await signJws(r1, pki))).status).toBe(200);
    // Apple's EXPIRED arrived after the period ended: nothing to reconcile.
    h.setNow(T0 + 30 * DAY + 60_000);
    expect((await h.notify(await notificationBody(pki, "EXPIRED", "VOLUNTARY", r1, renewalInfo({ originalTransactionId: "6000000001", autoRenewStatus: 0 }), { signedDate: h.now().getTime() }))).status).toBe(200);
    const deps = depsOf(h, mock.fetch);
    h.setNow(T0 + 30 * DAY + 3 * HOUR);
    expect(await reconcileAppleSubscriptions(deps, h.now())).toEqual({ checked: 0, changed: 0 });
    // An open history import holds the app's chains for the replay.
    await h.db.update(schema.subscriptions).set({ updatedAt: new Date(T0) });
    await queueAppleHistoryImport(deps, await app(h), "api");
    expect(await reconcileAppleSubscriptions(deps, h.now())).toEqual({ checked: 0, changed: 0 });
    await h.db.delete(schema.appleHistoryImports);
    await h.db.update(schema.subscriptions).set({ isSandbox: true });
    expect(await reconcileAppleSubscriptions(deps, h.now())).toEqual({ checked: 0, changed: 0 });
    expect(mock.calls.filter((c) => c.path.startsWith("/inApps/v1/subscriptions/"))).toEqual([]);
  });
});

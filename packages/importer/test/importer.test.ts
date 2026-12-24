// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: end-to-end tests of `revenuedot import` against a fake RevenueCat and the real RevenueDot server.
// Docs: https://revenuedot.app/docs/migrate
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import { main, readIds } from "../src/cli.js";
import { PromptCancelled } from "../src/prompt.js";
import { buildPlan, formatPlan } from "../src/plan.js";
import { RevenueCatClient } from "../src/revenuecat.js";
import { RevenueDotClient } from "../src/revenuedot.js";
import { loadState } from "../src/state.js";
import { verifyImport } from "../src/verify.js";
import { formatReport } from "../src/run.js";
import { ANON, DAY, PROJECT, T0, TOKENS_CSV } from "./fixtures.js";
import { RC_KEY, TARGET, bridge, dump, serveHarness, setup, spec, type Env } from "./helpers.js";

let e: Env | undefined;
afterEach(async () => { await e?.close(); e = undefined; });

const verify = (env: Env, over: { limit?: number } = {}) => {
  const rc = new RevenueCatClient({ apiKey: RC_KEY, projectId: PROJECT, baseUrl: env.rc.url, http: { sleep: async () => {} } });
  const rd = new RevenueDotClient({ url: TARGET, apiKey: env.h.ids.secretKey, http: { fetch: bridge(env.h) } });
  return rd.project().then(() => verifyImport(rc, rd, { concurrency: 3, ...over }));
};
const subOf = async (env: Env, appUserId: string) => {
  const [a] = await env.h.db.select().from(schema.customerAliases).where(eq(schema.customerAliases.appUserId, appUserId));
  return env.h.db.select().from(schema.subscriptions).where(eq(schema.subscriptions.customerId, a!.customerId));
};

describe("revenuedot import", () => {
  it("brings over the catalog, SDK keys and every customer without events, and verify finds no differences", async () => {
    e = await setup();
    // A device already reached RevenueDot with the anonymous id before the import.
    await e.h.fetch(`/v1/subscribers/${encodeURIComponent(ANON)}`);
    e.rc.maxPage = 4;
    const r = await e.run();

    // Every response the fake served matched RevenueCat's published response schema for that operation.
    expect(e.rc.schemaErrors).toEqual([]);
    if (spec) {
      expect([...spec.checked]).toEqual(expect.arrayContaining([
        "GET /v2/projects/{project_id}/apps 200", "GET /v2/projects/{project_id}/apps/{app_id}/public_api_keys 200",
        "GET /v2/projects/{project_id}/offerings/{offering_id}/packages 200", "GET /v2/projects/{project_id}/customers 200",
        "GET /v2/projects/{project_id}/customers/{customer_id} 200", "GET /v2/projects/{project_id}/customers/{customer_id}/subscriptions 200",
        "GET /v2/projects/{project_id}/customers/{customer_id}/purchases 200", "GET /v2/projects/{project_id}/subscriptions/{subscription_id}/transactions 200",
      ]));
    }
    expect(r.catalog.apps).toEqual({ created: 2, matched: 3, updated: 0 });
    expect(r.catalog.publicKeys.updated).toBe(3);
    expect(r.catalog.products).toMatchObject({ created: 5, matched: 4 });
    expect(r.catalog.entitlements).toMatchObject({ created: 1, matched: 1 });
    expect(r.catalog.offerings).toMatchObject({ created: 1, matched: 1 });
    expect(r.customers).toMatchObject({ pass: 1, complete: true, imported: 14, created: 13, subscriptions: 9, purchases: 2, needsTokenRefresh: 1, pages: 4 });
    // The customer a device created before the import is counted, not lost from the report.
    expect(formatReport(r)).toContain("14 customers imported (13 new, 1 already in RevenueDot)");

    const db = e.h.db;
    const apps = await db.select().from(schema.apps);
    expect(apps.find((a) => a.id === "app_ios")!.publicKey).toBe("appl_RCiosShippedKey");
    expect(apps.find((a) => a.bundleId === "com.example.scannerpro")).toMatchObject({ type: "app_store", publicKey: "appl_RCnewShippedKey" });
    expect(apps.find((a) => a.type === "stripe")).toMatchObject({ name: "Scanner Web" });
    const offerings = await db.select().from(schema.offerings);
    expect(offerings.find((o) => o.lookupKey === "sale")).toMatchObject({ isCurrent: true, metadata: { discount: 50, headline: "Half price" } });
    expect(offerings.find((o) => o.lookupKey === "default")!.isCurrent).toBe(false);
    const pkgs = await db.select().from(schema.packages);
    expect(pkgs.map((p) => p.lookupKey).sort()).toEqual(["$rc_annual", "$rc_annual", "$rc_lifetime", "$rc_monthly"]);
    const old = (await db.select().from(schema.products)).find((p) => p.storeIdentifier === "old_monthly");
    expect(old!.state).toBe("inactive");

    // Credentials cannot be exported: the report names every app that needs them.
    const creds = r.problems.filter((p) => p.kind === "credentials").map((p) => p.message);
    expect(creds.some((m) => m.startsWith("Scanner iOS (app_store, com.example.scanner)") && m.includes("cannot be exported"))).toBe(true);
    expect(creds.some((m) => m.startsWith("Scanner Pro iOS"))).toBe(true);
    expect(creds.some((m) => m.startsWith("Scanner Android (play_store"))).toBe(true);
    expect(creds.some((m) => m.startsWith("Scanner Web (stripe"))).toBe(true);

    // Customers: dates, keys and access as in RevenueCat, and no lifecycle events.
    const [apple] = await subOf(e, "user_apple");
    expect(apple).toMatchObject({ store: "app_store", storeKey: "2000000001", storeTransactionId: "2000000003", appId: "app_ios", originalPurchaseDate: new Date(T0 - 65 * DAY) });
    expect((await db.select().from(schema.customerAliases).where(eq(schema.customerAliases.appUserId, ANON)))[0]!.customerId).toBe(apple!.customerId);
    expect((await subOf(e, "user_play_token"))[0]).toMatchObject({ storeKey: "tok_play_1", productIdentifier: "pro", productPlanIdentifier: "monthly" });
    expect((await subOf(e, "user_play_notoken"))[0]!.storeKey).toBe("needs_token_refresh:GPA.5555-6666-7777-88888");
    expect((await subOf(e, "user_grace"))[0]).toMatchObject({ gracePeriodExpiresDate: new Date(T0 + 5 * DAY), billingIssuesDetectedAt: new Date(T0 - DAY) });
    expect((await subOf(e, "user_promo"))[0]).toMatchObject({ store: "promotional", entitlementIdentifier: "extra" });
    const [cust] = await db.select().from(schema.customers).where(eq(schema.customers.originalAppUserId, "user_expired"));
    expect(cust!.firstSeen).toEqual(new Date(T0 - 500 * DAY));
    expect(await db.select().from(schema.events)).toEqual([]);
    expect(existsSync(e.statePath)).toBe(true);

    const v = await verify(e);
    expect(v.mismatches).toEqual([]);
    expect(v.customers).toEqual({ revenuecat: 14, revenuedot: 14, checked: 14, missingInRevenueDot: 0, onlyInRevenueDot: 0, notListedByRevenueCat: 0 });
    expect(v.activeSubscriptions).toEqual({ revenuecat: 8, revenuedot: 8 });
    expect(v.activeEntitlements).toEqual({ revenuecat: 9, revenuedot: 9 });
  });

  it("is idempotent: a second run, and a run from scratch, leave the database unchanged", async () => {
    e = await setup();
    await e.run();
    const before = await dump(e.h.db);
    const again = await e.run();
    expect(again.customers).toMatchObject({ pass: 2, complete: true, imported: 14, created: 0 });
    expect(formatReport(again)).toContain("14 customers imported (0 new, 14 already in RevenueDot)");
    expect(await dump(e.h.db)).toEqual(before);
    await e.run({ restart: true });
    expect(await dump(e.h.db)).toEqual(before);
  });

  it("a re-run keeps every catalog change made in RevenueDot after the first import, and adds only what is new in RevenueCat", async () => {
    e = await setup();
    await e.run();
    const env = e;
    const rd = async (method: string, path: string, json?: unknown) => {
      const r = await env.h.fetch(`/v2/projects/${env.h.ids.project}${path}`, { method, key: env.h.ids.secretKey, ...(json === undefined ? {} : { json }) });
      const body = await r.json().catch(() => null);
      if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(body)}`);
      return body as any;
    };
    const db = env.h.db;
    const offering = async (key: string) => (await db.select().from(schema.offerings)).find((o) => o.lookupKey === key);
    const product = async (store: string, app = "app_ios") => (await db.select().from(schema.products)).find((p) => p.storeIdentifier === store && p.appId === app)!;
    const [pro] = await db.select().from(schema.entitlements).where(eq(schema.entitlements.lookupKey, "pro"));
    const attached = async () => (await db.select().from(schema.entitlementProducts).where(eq(schema.entitlementProducts.entitlementId, pro!.id))).map((x) => x.productId).sort();

    // Decisions made in RevenueDot after the import: a new offering made current (with a placement rule pointing at it),
    // the sale's metadata and the default offering's packages edited, a product detached, an archived product reactivated,
    // and an imported offering deleted.
    const trial = await rd("POST", "/offerings", { lookup_key: "yearly_trial", display_name: "Yearly trial", metadata: { preselected_package: "$rc_annual" } });
    await rd("POST", `/offerings/${trial.id}`, { is_current: true });
    await db.insert(schema.targetingRules).values({ id: "trgt_everyone", projectId: env.h.ids.project, name: "Everyone", offeringId: trial.id, placements: { regular: trial.id }, position: 0, state: "active", revision: 1 });
    const sale = (await offering("sale"))!;
    await rd("POST", `/offerings/${sale.id}`, { metadata: { discount: 30, headline: "Edited in RevenueDot" } });
    const def = (await offering("default"))!;
    const monthly = (await db.select().from(schema.packages)).find((p) => p.offeringId === def.id && p.lookupKey === "$rc_monthly")!;
    await rd("POST", `/packages/${monthly.id}`, { display_name: "Monthly (edited)", position: 5 });
    const lifetime = await product("lifetime");
    await rd("POST", `/entitlements/${pro!.id}/actions/detach_products`, { product_ids: [lifetime.id] });
    const old = await product("old_monthly");
    expect(old.state).toBe("inactive");
    await rd("POST", `/products/${old.id}/actions/unarchive`, {});
    // RevenueCat keeps its own changes meanwhile: a new product in a new offering it makes current, and other sale metadata.
    env.rc.model.products.push({ ...env.rc.model.products.find((p) => p.id === "prod_ios_y")!, id: "prod_ios_y2", store_identifier: "pro_annual_2", display_name: "Pro annual 2" });
    env.rc.model.entitlements.find((x) => x.id === "entl_pro")!.product_ids.push("prod_ios_y2");
    env.rc.model.offerings.forEach((o) => { o.is_current = false; });
    env.rc.model.offerings.push({ ...env.rc.model.offerings.find((o) => o.id === "ofrng_sale")!, id: "ofrng_winter", lookup_key: "winter", display_name: "Winter", is_current: true, metadata: { season: "winter" },
      packages: [{ object: "package", id: "pkge_winter_y", lookup_key: "$rc_annual", display_name: "Annual", position: 0, created_at: T0, products: [{ product_id: "prod_ios_y2", eligibility_criteria: "all" }] }] });
    env.rc.model.offerings.find((o) => o.id === "ofrng_sale")!.metadata = { discount: 60, headline: "RevenueCat's new headline" };
    // Deleted last, once nothing points at it.
    await rd("DELETE", `/offerings/${def.id}`);

    const kept = async () => {
      expect((await offering("yearly_trial"))!.isCurrent).toBe(true);
      expect((await db.select().from(schema.offerings)).filter((o) => o.isCurrent).map((o) => o.lookupKey)).toEqual(["yearly_trial"]);
      expect((await offering("sale"))!.metadata).toEqual({ discount: 30, headline: "Edited in RevenueDot" });
      expect(await attached()).not.toContain(lifetime.id);
      expect((await product("old_monthly")).state).toBe("active");
      const [rule] = await db.select().from(schema.targetingRules).where(eq(schema.targetingRules.id, "trgt_everyone"));
      expect(rule).toMatchObject({ offeringId: trial.id, placements: { regular: trial.id }, state: "active", revision: 1 });
    };

    // A dry run shows what a re-run adds, and names each difference it keeps.
    const before = await dump(db);
    const dry = await env.run({ dryRun: true, publicKeys: false });
    expect(dry.catalogKeptExisting).toBe(true);
    expect(dry.catalog.offerings).toEqual({ created: 1, matched: 1, updated: 0 });
    expect(dry.catalog.products).toEqual({ created: 1, matched: 9, updated: 0 });
    const notes = dry.problems.filter((p) => p.kind === "note").map((p) => p.message);
    expect(notes).toEqual(expect.arrayContaining([
      "RevenueDot's current offering is yearly_trial, RevenueCat's is winter; kept RevenueDot's.",
      "Offering sale: its name or metadata differ from RevenueCat; kept RevenueDot's. A re-run never changes an offering RevenueDot already has.",
      "Offering default was deleted in RevenueDot after an earlier import, so it stays deleted.",
      "Product old_monthly (Scanner iOS) is archived in RevenueCat and active in RevenueDot; kept RevenueDot's.",
      "Entitlement pro: RevenueCat attaches 1 product(s) RevenueDot's does not; kept RevenueDot's.",
    ]));
    expect(formatReport(dry)).toContain("Already imported before: only what is new in RevenueCat is added");
    expect(await dump(db)).toEqual(before);

    // The re-run with the same state file adds RevenueCat's new product and offering and changes nothing else.
    const again = await env.run();
    expect(again.catalog.offerings).toEqual({ created: 1, matched: 1, updated: 0 });
    await kept();
    expect(await offering("default")).toBeUndefined();
    const winter = (await offering("winter"))!;
    expect(winter).toMatchObject({ isCurrent: false, metadata: { season: "winter" } });
    const y2 = await product("pro_annual_2");
    expect(await attached()).toContain(y2.id); // a new product gets its entitlement, so its buyers get access
    const [winterPkg] = await db.select().from(schema.packages).where(eq(schema.packages.offeringId, winter.id));
    expect((await db.select().from(schema.packageProducts).where(eq(schema.packageProducts.packageId, winterPkg!.id))).map((x) => x.productId)).toEqual([y2.id]);

    // --ids (no state file written) and a run with another state file keep the same decisions: RevenueDot says it was imported.
    const settled = await dump(db);
    await env.run({ ids: ["user_apple"] });
    expect((await dump(db)).offerings).toEqual(settled.offerings);
    await kept();
    const other = join(mkdtempSync(join(tmpdir(), "rd-import-")), "other-state.json");
    await env.run({ statePath: other, publicKeys: false });
    await kept();
    // Without the earlier state file a deletion cannot be told from an offering new in RevenueCat, so it comes back (not current).
    expect((await offering("default"))!.isCurrent).toBe(false);
    expect((await offering("winter"))!.isCurrent).toBe(false);
  });

  it("a re-run that stopped part-way is finished by the next one; --restart keeps deletions; package product differences are noted", async () => {
    e = await setup();
    await e.run();
    const env = e;
    const db = env.h.db;
    const offering = async (key: string) => (await db.select().from(schema.offerings)).find((o) => o.lookupKey === key);
    const productId = async (store: string) => (await db.select().from(schema.products)).find((p) => p.storeIdentifier === store && p.appId === "app_ios")?.id;
    const [pro] = await db.select().from(schema.entitlements).where(eq(schema.entitlements.lookupKey, "pro"));
    const attached = async () => (await db.select().from(schema.entitlementProducts).where(eq(schema.entitlementProducts.entitlementId, pro!.id))).map((x) => x.productId);

    // RevenueCat adds a product; the re-run creates it, then stops before the entitlements.
    env.rc.model.products.push({ ...env.rc.model.products.find((p) => p.id === "prod_ios_y")!, id: "prod_ios_y2", store_identifier: "pro_annual_2", display_name: "Pro annual 2" });
    env.rc.model.entitlements.find((x) => x.id === "entl_pro")!.product_ids.push("prod_ios_y2");
    const clear = env.rc.fail("/v2/projects/{project_id}/entitlements/{entitlement_id}/products");
    await expect(env.run()).rejects.toThrow(/500/);
    clear();
    const y2 = (await productId("pro_annual_2"))!;
    expect(y2).toBeTruthy();
    expect(await attached()).not.toContain(y2);
    // The next run sees a product the last finished catalog never mapped, so it finishes the addition.
    await env.run();
    expect(await attached()).toContain(y2);

    // An offering deleted in RevenueDot stays deleted through --restart, and after it.
    const def = (await offering("default"))!;
    await env.h.fetch(`/v2/projects/${env.h.ids.project}/offerings/${def.id}`, { method: "DELETE", key: env.h.ids.secretKey });
    await env.run({ restart: true, publicKeys: false });
    expect(await offering("default")).toBeUndefined();
    await env.run({ publicKeys: false });
    expect(await offering("default")).toBeUndefined();

    // RevenueCat moves the sale's annual package to the new product: kept as RevenueDot has it, and named in the notes.
    env.rc.model.offerings.find((o) => o.id === "ofrng_sale")!.packages[0]!.products = [{ product_id: "prod_ios_y2", eligibility_criteria: "all" }];
    const dry = await env.run({ dryRun: true, publicKeys: false });
    expect(dry.problems.map((p) => p.message)).toContain("Offering sale: its package products differ from RevenueCat; kept RevenueDot's. A re-run never changes an offering RevenueDot already has.");
    await env.run({ publicKeys: false });
    const sale = (await offering("sale"))!;
    const [pkg] = await db.select().from(schema.packages).where(eq(schema.packages.offeringId, sale.id));
    expect((await db.select().from(schema.packageProducts).where(eq(schema.packageProducts.packageId, pkg!.id))).map((x) => x.productId)).toEqual([await productId("pro_annual")]);
  });

  it("a re-run never takes over a RevenueDot object it did not create: one made in RevenueDot, or by an --ids run", async () => {
    e = await setup();
    await e.run();
    const env = e;
    const db = env.h.db;
    const rd = async (method: string, path: string, json?: unknown) => {
      const r = await env.h.fetch(`/v2/projects/${env.h.ids.project}${path}`, { method, key: env.h.ids.secretKey, ...(json === undefined ? {} : { json }) });
      const body = await r.json().catch(() => null);
      if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(body)}`);
      return body as any;
    };
    const offering = async (key: string) => (await db.select().from(schema.offerings)).find((o) => o.lookupKey === key)!;
    const sale = env.rc.model.offerings.find((o) => o.id === "ofrng_sale")!;

    // An offering and a product made in RevenueDot; RevenueCat later adds the same lookup key and store id (archived).
    const mine = await rd("POST", "/offerings", { lookup_key: "spring", display_name: "Spring (RevenueDot)", metadata: { mine: true } });
    const minePkg = await rd("POST", `/offerings/${mine.id}/packages`, { lookup_key: "$rc_annual", display_name: "Mine", position: 3 });
    const myProduct = await rd("POST", "/products", { store_identifier: "pro_weekly", app_id: "app_ios", type: "subscription", display_name: "Weekly (RevenueDot)" });
    env.rc.model.products.push({ ...env.rc.model.products.find((p) => p.id === "prod_ios_m")!, id: "prod_ios_w", store_identifier: "pro_weekly", state: "inactive" });
    env.rc.model.offerings.push({ ...sale, id: "ofrng_spring", lookup_key: "spring", display_name: "Spring", is_current: false, metadata: { theirs: true },
      packages: [{ ...sale.packages[0]!, id: "pkge_spring_y", display_name: "Annual", position: 0 }] });
    // An --ids run (which never writes the state file) creates RevenueCat's new offering; it is then edited in RevenueDot.
    env.rc.model.offerings.push({ ...sale, id: "ofrng_summer", lookup_key: "summer", display_name: "Summer", is_current: false, metadata: { season: "summer" },
      packages: [{ ...sale.packages[0]!, id: "pkge_summer_y" }] });
    await env.run({ ids: ["user_apple"] });
    expect(await offering("summer")).toMatchObject({ metadata: { season: "summer" } });
    // (spring and pro_weekly were matched above, not created, so they stay as RevenueDot made them.)
    await rd("POST", `/offerings/${(await offering("summer")).id}`, { metadata: { season: "edited in RevenueDot" } });

    const r = await env.run({ publicKeys: false });
    expect(r.catalog.offerings.updated).toBe(0);
    expect(await offering("spring")).toMatchObject({ displayName: "Spring (RevenueDot)", metadata: { mine: true } });
    expect((await db.select().from(schema.packages)).find((p) => p.id === minePkg.id)).toMatchObject({ displayName: "Mine", position: 3 });
    expect((await db.select().from(schema.products)).find((p) => p.id === myProduct.id)!.state).toBe("active");
    expect(await offering("summer")).toMatchObject({ metadata: { season: "edited in RevenueDot" } });
  });

  it("a create whose answer was lost is finished by the next run", async () => {
    e = await setup();
    await e.run();
    const env = e;
    const sale = env.rc.model.offerings.find((o) => o.id === "ofrng_sale")!;
    env.rc.model.offerings.push({ ...sale, id: "ofrng_winter", lookup_key: "winter", display_name: "Winter", is_current: false, packages: [{ ...sale.packages[0]!, id: "pkge_winter_y" }] });
    // RevenueDot saves the offering, but the answer never arrives; the retry then meets "already exists".
    const base = bridge(env.h);
    let dropped = false;
    const lossy: typeof base = async (url, init) => {
      const res = await base(url, init);
      if (!dropped && init?.method === "POST" && new URL(url).pathname.endsWith("/offerings")) { dropped = true; throw new TypeError("fetch failed"); }
      return res;
    };
    await expect(env.run({ targetHttp: { fetch: lossy, sleep: async () => {} }, publicKeys: false })).rejects.toThrow();
    const winter = () => env.h.db.select().from(schema.offerings).where(eq(schema.offerings.lookupKey, "winter"));
    const [made] = await winter();
    expect(await env.h.db.select().from(schema.packages).where(eq(schema.packages.offeringId, made!.id))).toHaveLength(0);
    await env.run({ publicKeys: false });
    expect(await env.h.db.select().from(schema.packages).where(eq(schema.packages.offeringId, made!.id))).toHaveLength(1);
    expect(loadState(env.statePath)!.catalogPending).toBeUndefined();

    // A create RevenueDot refuses made nothing, so it is not left pending (an offering made by hand later stays the user's).
    env.rc.model.offerings.push({ ...sale, id: "ofrng_autumn", lookup_key: "autumn", display_name: "Autumn", is_current: false, packages: [] });
    const refusing: typeof base = async (url, init) =>
      init?.method === "POST" && new URL(url).pathname.endsWith("/offerings") ? new Response(JSON.stringify({ type: "parameter_error", message: "no" }), { status: 422, headers: { "content-type": "application/json" } }) : base(url, init);
    await expect(env.run({ targetHttp: { fetch: refusing, sleep: async () => {} }, publicKeys: false })).rejects.toThrow(/422/);
    expect(loadState(env.statePath)!.catalogPending?.offerings ?? []).not.toContain("ofrng_autumn");
  });

  it("an app create whose answer was lost makes one app, not two", async () => {
    e = await setup();
    const env = e;
    const base = bridge(env.h);
    const lost: string[] = [];
    let creates = 0;
    // The first create is saved but its answer breaks off while it is read; the second never reaches the server.
    const lossy: typeof base = async (url, init) => {
      if (init?.method !== "POST" || !new URL(url).pathname.endsWith("/apps")) return base(url, init);
      creates++;
      if (creates === 2) throw new TypeError("fetch failed");
      const res = await base(url, init);
      if (creates > 1) return res;
      lost.push(((await res.json()) as { id: string }).id);
      return new Response(new ReadableStream({ start(c) { c.error(new DOMException("The operation was aborted due to timeout", "TimeoutError")); } }), { status: 201 });
    };
    const retries: (number | null)[] = [];
    const r = await env.run({ targetHttp: { fetch: lossy, sleep: async () => {}, onRetry: (x) => { retries.push(x.status); } } });
    expect(r.catalog.apps).toEqual({ created: 2, matched: 3, updated: 0 });
    expect(creates).toBe(3);
    expect(retries).toEqual([null, null]);
    const apps = await env.h.db.select().from(schema.apps);
    expect(apps.map((a) => a.id)).toContain(lost[0]);
    expect(apps).toHaveLength(5);
  });

  it("stops when RevenueDot cannot say whether the project was imported, instead of treating it as new", async () => {
    e = await setup();
    await e.run();
    const env = e;
    const base = bridge(env.h);
    const failing: typeof base = (url, init) => (new URL(url).pathname.endsWith("/import/status") ? Promise.resolve(new Response(JSON.stringify({ message: "down" }), { status: 503, headers: { "content-type": "application/json" } })) : base(url, init));
    await expect(env.run({ targetHttp: { fetch: failing, sleep: async () => {} }, statePath: join(mkdtempSync(join(tmpdir(), "rd-import-")), "s.json") })).rejects.toThrow(/503/);
  });

  it("a first import into a project that already has offerings still makes RevenueCat's current offering current", async () => {
    e = await setup();
    // The harness project starts with a current "default" offering and no import.
    expect((await e.h.db.select().from(schema.offerings)).find((o) => o.isCurrent)!.lookupKey).toBe("default");
    const r = await e.run();
    expect(r.catalogKeptExisting).toBe(false);
    expect((await e.h.db.select().from(schema.offerings)).filter((o) => o.isCurrent).map((o) => o.lookupKey)).toEqual(["sale"]);
  });

  it("waits out 429 rate limits for the time in Retry-After", async () => {
    e = await setup();
    e.rc.rateLimit("/v2/projects/{project_id}/customers", 2, 3);
    e.rc.rateLimit("/v2/projects/{project_id}/customers/{customer_id}/subscriptions", 1, 1);
    const r = await e.run();
    expect(r.customers.imported).toBe(14);
    expect(e.sleeps.filter((ms) => ms === 3000)).toHaveLength(2);
    expect(e.sleeps).toContain(1000);
    expect(e.rc.schemaErrors).toEqual([]);
  });

  it("resumes after a failure at the page that failed, without refetching finished pages", async () => {
    e = await setup();
    e.rc.maxPage = 3;
    const clear = e.rc.fail("/v2/projects/{project_id}/customers/{customer_id}/subscriptions", (r) => r.path.includes("user_stripe"));
    await expect(e.run()).rejects.toThrow(/500/);
    const saved = loadState(e.statePath)!;
    expect(saved.customers).toMatchObject({ after: "user_lifetime", imported: 6, complete: false });
    expect(await e.h.db.select().from(schema.customers)).toHaveLength(6);

    clear();
    const fetchedBefore = e.rc.requests.filter((r) => r.path.endsWith("/customers/user_apple")).length;
    const r = await e.run();
    expect(r.customers).toMatchObject({ pass: 1, imported: 14, complete: true });
    expect(e.rc.requests.filter((r) => r.path.endsWith("/customers/user_apple")).length).toBe(fetchedBefore);
    expect(await e.h.db.select().from(schema.customers)).toHaveLength(14);
    expect((await verify(e)).mismatches).toEqual([]);
  });

  it("dry run reads everything and writes nothing", async () => {
    e = await setup();
    const before = await dump(e.h.db);
    const r = await e.run({ dryRun: true });
    expect(r.dryRun).toBe(true);
    expect(r.catalog.apps).toMatchObject({ created: 2, matched: 3 });
    expect(r.customers).toMatchObject({ imported: 14, subscriptions: 9, purchases: 2 });
    expect(r.googleWithoutToken).toBe(1);
    expect(await dump(e.h.db)).toEqual(before);
    expect(existsSync(e.statePath)).toBe(false);
  });

  it("skips a RevenueCat app that has no bundle id or package name instead of stopping the import", async () => {
    e = await setup();
    const m = e.rc.model;
    // An Android app added in RevenueCat and never set up, with one product.
    m.apps.push({ object: "app", id: "appa_bare", name: "Scanner Android Draft", created_at: T0, type: "play_store", project_id: PROJECT, play_store: { package_name: null } });
    m.products.push({ ...m.products[0]!, id: "prod_bare", app_id: "appa_bare", store_identifier: "bare_monthly" });
    const r = await e.run();
    expect(r.catalog.apps).toEqual({ created: 2, matched: 3, updated: 0 });
    expect(r.customers).toMatchObject({ complete: true, imported: 14 });
    expect(r.problems.some((p) => p.kind === "skipped" && p.message.startsWith(`App "Scanner Android Draft" (play_store) has no package_name`))).toBe(true);
    expect(r.problems.some((p) => p.kind === "credentials" && p.message.startsWith("Scanner Android Draft"))).toBe(false);
    const apps = await e.h.db.select().from(schema.apps);
    expect(apps.some((a) => a.name === "Scanner Android Draft")).toBe(false);
    expect((await e.h.db.select().from(schema.products)).some((p) => p.storeIdentifier === "bare_monthly")).toBe(false);

    // Added in RevenueDot under the same name with a package name, the next run brings its products over.
    await e.h.db.insert(schema.apps).values({ id: "app_bare", projectId: (await e.h.db.select().from(schema.apps))[0]!.projectId, name: "Scanner Android Draft", type: "play_store", bundleId: "com.example.draft", publicKey: "goog_draftlocal" });
    const again = await e.run();
    expect(again.problems.some((p) => p.kind === "skipped" && p.message.includes("Scanner Android Draft"))).toBe(false);
    expect((await e.h.db.select().from(schema.products)).find((p) => p.storeIdentifier === "bare_monthly")?.appId).toBe("app_bare");
  });

  it("an app without a package name does not take over a RevenueDot app that belongs to another RevenueCat app, even by name", async () => {
    e = await setup();
    const m = e.rc.model;
    const play = m.apps.find((a) => a.type === "play_store")!;
    m.apps.push({ object: "app", id: "appa_bare", name: play.name, created_at: T0, type: "play_store", project_id: PROJECT, play_store: { package_name: null } });
    m.publicKeys.appa_bare = [{ object: "public_api_key", id: "pk_bare", key: "goog_RCdraftKey", environment: "production", app_id: "appa_bare", created_at: T0 }];
    await e.run();
    const apps = await e.h.db.select().from(schema.apps);
    expect(apps.find((a) => a.type === "play_store")!.publicKey).toBe("goog_RCplayShippedKey");
  });

  it("verify reports customers whose access differs, and missing customers", async () => {
    e = await setup();
    await e.run();
    const m = e.rc.model;
    const find = (id: string) => m.customers.find((c) => c.id === id)!;
    // RevenueCat now says: user_expired resubscribed; user_apple renewed further; a brand-new customer appeared.
    find("user_expired").active = [{ object: "customer.active_entitlement", entitlement_id: "entl_pro", expires_at: T0 + 10 * DAY }];
    find("user_expired").subscriptions[0]!.gives_access = true;
    find("user_apple").active = [{ object: "customer.active_entitlement", entitlement_id: "entl_pro", expires_at: T0 + 55 * DAY }];
    m.customers.push({ ...find("user_plain_1"), id: "user_late", aliases: [] });
    // Deleted in RevenueCat after the import: RevenueDot keeps it, and verify names it.
    m.customers = m.customers.filter((c) => c.id !== "user_plain_1");
    const v = await verify(e);
    expect(v.mismatchedCustomers).toBe(3);
    expect(v.mismatches.map((x) => [x.customer, x.kind])).toEqual([
      ["user_apple", "entitlement_expiry"],
      ["user_expired", "active_subscriptions"],
      ["user_expired", "entitlement_only_in_revenuecat"],
      ["user_late", "missing_customer"],
    ]);
    expect(v.customers).toMatchObject({ revenuecat: 14, revenuedot: 14, checked: 14, missingInRevenueDot: 1, onlyInRevenueDot: 1 });
    expect(v.onlyInRevenueDot).toEqual(["user_plain_1"]);
  });

  it("verify checks each customer once while RevenueCat's list order shifts under it", async () => {
    e = await setup();
    await e.run();
    const m = e.rc.model;
    e.rc.maxPage = 3;
    // Live activity: the first customer of each page served becomes the most recent and moves to the end of the list,
    // so a walk with starting_after meets it again.
    let shifts = 0;
    e.rc.onList = (template, items) => {
      if (!template.endsWith("/customers") || shifts++ >= 4 || !items.length) return;
      const i = m.customers.findIndex((c) => c.id === items[0]!.id);
      m.customers.push(...m.customers.splice(i, 1));
    };
    const reads = () => e!.rc.requests.filter((r) => /\/customers\/[^/]+$/.test(r.path)).length;
    const before = reads();
    const v = await verify(e);
    expect(v.customers).toEqual({ revenuecat: 14, revenuedot: 14, checked: 14, missingInRevenueDot: 0, onlyInRevenueDot: 0, notListedByRevenueCat: 0 });
    expect(v.mismatches).toEqual([]);
    expect(shifts).toBeGreaterThan(1);
    // One read per customer, though the walk met some of them twice.
    expect(reads() - before).toBe(14);
  });

  it("verify checks a RevenueDot customer RevenueCat's list leaves out by id, and counts it as RevenueCat's", async () => {
    e = await setup();
    await e.run();
    const m = e.rc.model;
    e.rc.unlisted.add("user_apple");
    m.customers.find((c) => c.id === "user_apple")!.active = [{ object: "customer.active_entitlement", entitlement_id: "entl_pro", expires_at: T0 + 55 * DAY }];
    const v = await verify(e);
    expect(v.customers).toEqual({ revenuecat: 14, revenuedot: 14, checked: 14, missingInRevenueDot: 0, onlyInRevenueDot: 0, notListedByRevenueCat: 1 });
    expect(v.mismatches.map((x) => [x.customer, x.kind])).toEqual([["user_apple", "entitlement_expiry"]]);
  });

  it("walks RevenueCat's customer list by its own next-page cursor, which can name a customer by another id", async () => {
    e = await setup();
    e.rc.maxPage = 4;
    // Like RevenueCat (ChatPub, 2026-12-20): the cursor is a customer's original anonymous id, not the listed id. A walk
    // by the last listed id starts over from the first page forever.
    e.rc.customerCursor = (c) => `$RCAnonymousID:${c.id}`;
    const r = await e.run();
    expect(r.customers).toMatchObject({ pass: 1, imported: 14, complete: true });
    expect(r.customers.caughtUp ?? 0).toBe(0);
    const v = await verify(e);
    expect(v.customers).toMatchObject({ revenuecat: 14, revenuedot: 14, missingInRevenueDot: 0 });
    expect(v.mismatches).toEqual([]);
    expect(v.warnings).toBeUndefined();
  });

  it("a customer RevenueCat's list order moves behind the cursor during the walk is imported by the catch-up", async () => {
    e = await setup();
    const m = e.rc.model;
    e.rc.maxPage = 4;
    const last = m.customers[m.customers.length - 1]!.id;
    let moved = false;
    e.rc.onList = (template) => {
      if (moved || !template.endsWith("/customers")) return;
      moved = true;
      m.customers.unshift(...m.customers.splice(m.customers.length - 1, 1));
    };
    const r = await e.run();
    expect(r.customers).toMatchObject({ pass: 1, imported: 14, caughtUp: 1, complete: true });
    expect(formatReport(r)).toContain("1 of them imported at the end");
    const [a] = await e.h.db.select().from(schema.customerAliases).where(eq(schema.customerAliases.appUserId, last));
    expect(a).toBeDefined();
    expect((await verify(e)).mismatches).toEqual([]);
    // The next pass finds nothing to catch up.
    const again = await e.run();
    expect(again.customers).toMatchObject({ pass: 2, imported: 14, complete: true });
    expect(again.customers.caughtUp ?? 0).toBe(0);
  });

  it("--ids imports exactly the given customers by id, even ones RevenueCat's list leaves out, without touching the state file", async () => {
    e = await setup();
    e.rc.unlisted.add("user_apple");
    e.rc.unlisted.add("user_grace");
    const r = await e.run({ ids: ["user_apple", "user_grace", "user_apple", "nobody"] });
    expect(r.requestedIds).toBe(3);
    expect(r.customers).toMatchObject({ imported: 2 });
    expect(r.problems).toContainEqual({ kind: "skipped", message: "nobody: not found in RevenueCat" });
    expect(formatReport(r)).toContain("Customers (by id: 3 requested)");
    expect(existsSync(e.statePath)).toBe(false);
    const ids = (await e.h.db.select().from(schema.customerAliases)).map((a) => a.appUserId);
    expect(ids).toEqual(expect.arrayContaining(["user_apple", "user_grace"]));
    expect(await e.h.db.select().from(schema.customers)).toHaveLength(2);
    // Running it again changes nothing.
    const before = await dump(e.h.db);
    await e.run({ ids: ["user_apple", "user_grace"] });
    expect(await dump(e.h.db)).toEqual(before);
  });

  it("readIds takes a JSON id array, verify's mismatches, or one id per line", () => {
    expect(readIds('["a","b"]')).toEqual(["a", "b"]);
    expect(readIds('[{"customer":"a","kind":"missing_customer"},{"id":"b"}]')).toEqual(["a", "b"]);
    expect(readIds("a\n\n b \r\nc\n")).toEqual(["a", "b", "c"]);
  });

  it("readIds takes the report `import verify --json` writes: the customers a re-import fixes, never onlyInRevenueDot", () => {
    // Same shape and pretty-printing as the real SuperScan report of 2026-10-02, with made-up ids.
    const text = readFileSync(new URL("./verify-report.json", import.meta.url), "utf8");
    expect(readIds(text)).toEqual([
      "13QLxxxxxxxxxxxxxxxxxxxxxx32",
      "328BE39F-0000-4E84-9D99-000000000000",
      "$RCAnonymousID:00000000000000000000000000000001",
      "late-renewal",
      "renewed-further",
    ]);
    expect(readIds(JSON.stringify({ ...JSON.parse(text), mismatches: [] }))).toEqual([]);
  });

  it("readIds rejects JSON it cannot read instead of treating each line as an id", () => {
    expect(() => readIds('{\n  "customers": {\n')).toThrow(/--ids: the file is not valid JSON/);
    expect(() => readIds('[\n  "a",\n')).toThrow(/--ids: the file is not valid JSON/);
    expect(() => readIds('{"customers": {}}')).toThrow(/no mismatches array/);
  });

  it("import --ids takes the file import verify --json wrote and fixes every re-importable mismatch", async () => {
    e = await setup();
    const server = await serveHarness(e.h);
    const dir = mkdtempSync(join(tmpdir(), "rd-cli-"));
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: { REVENUEDOT_API_KEY: e.h.ids.secretKey } };
    const common = ["--rc-key", RC_KEY, "--rc-project", PROJECT, "--rc-url", e.rc.url, "--to", server.url];
    try {
      expect(await main(["import", "--from-revenuecat", ...common, "--state", join(dir, "s.json")], io)).toBe(0);
      const m = e.rc.model;
      const find = (id: string) => m.customers.find((c) => c.id === id)!;
      // user_expired resubscribed in RevenueCat after the import; user_late is new; user_plain_1 was deleted there.
      const until = T0 + 10 * DAY;
      const s = find("user_expired").subscriptions[0]!;
      find("user_expired").active = [{ object: "customer.active_entitlement", entitlement_id: "entl_pro", expires_at: until }];
      Object.assign(s, { gives_access: true, status: "active", auto_renewal_status: "will_renew", current_period_starts_at: T0 - 20 * DAY, current_period_ends_at: until, ends_at: until });
      s.transactions!.push({ ...s.transactions![0]!, id: "3000000002", purchased_at: T0 - 20 * DAY, expiration_date: until, effective_expiration_date: until });
      m.customers.push({ ...find("user_plain_2"), id: "user_late", aliases: [] });
      m.customers = m.customers.filter((c) => c.id !== "user_plain_1");

      out.length = 0;
      expect(await main(["import", "verify", ...common, "--json"], io)).toBe(1);
      const file = join(dir, "verify.json");
      writeFileSync(file, out.join("\n"));
      const written = JSON.parse(readFileSync(file, "utf8"));
      expect(written.mismatches.map((x: { customer: string; kind: string }) => [x.customer, x.kind])).toEqual([
        ["user_expired", "active_subscriptions"],
        ["user_expired", "entitlement_only_in_revenuecat"],
        ["user_late", "missing_customer"],
      ]);
      expect(written.onlyInRevenueDot).toEqual(["user_plain_1"]);
      expect(readIds(readFileSync(file, "utf8"))).toEqual(["user_expired", "user_late"]);

      out.length = 0;
      expect(await main(["import", "--from-revenuecat", ...common, "--ids", file, "--json"], io)).toBe(0);
      const r = JSON.parse(out[out.length - 1]!);
      expect(r.requestedIds).toBe(2);
      expect(r.customers).toMatchObject({ imported: 2 });
      expect(r.problems.filter((p: { kind: string }) => p.kind === "skipped")).toEqual([]);

      out.length = 0;
      const code = await main(["import", "verify", ...common, "--json"], io);
      expect(JSON.parse(out.join("\n")).mismatches).toEqual([]);
      expect(code).toBe(0);

      const bad = join(dir, "bad.json");
      writeFileSync(bad, '{\n  "customers": {\n');
      err.length = 0;
      expect(await main(["import", "--from-revenuecat", ...common, "--ids", bad], io)).toBe(2);
      expect(err.join("\n")).toContain("--ids: the file is not valid JSON");

      const clean = join(dir, "clean.json");
      writeFileSync(clean, out.join("\n"));
      err.length = 0;
      expect(await main(["import", "--from-revenuecat", ...common, "--ids", clean], io)).toBe(0);
      expect(err.join("\n")).toContain("lists no customers to import");
    } finally {
      await server.close();
    }
  });

  it("plan prints the cutover steps with this project's notification URLs and missing credentials", async () => {
    e = await setup();
    await e.run();
    const rd = new RevenueDotClient({ url: TARGET, apiKey: e.h.ids.secretKey, http: { fetch: bridge(e.h) } });
    const text = formatPlan(await buildPlan(rd, { to: "https://rd.example.com", rcProject: PROJECT }));
    expect(text).toContain("https://rd.example.com/v1/notifications/apple/app_ios");
    expect(text).toContain("https://rd.example.com/v1/notifications/google/app_play");
    expect(text).toContain("notification_forward_url");
    expect(text).toContain("1 Google Play subscriptions have no purchase token yet");
    expect(text).toMatch(/Scanner Pro iOS \(app_store, com\.example\.scannerpro, app id app\w+\): the App Store In-App Purchase key/);
    expect(text).toContain('Purchases.proxyURL = URL(string: "https://rd.example.com")!');
  });

  it("plan gives the proxy line for all nine RevenueCat SDKs, without a trailing slash (purchases-js rejects one)", async () => {
    e = await setup();
    const rd = new RevenueDotClient({ url: TARGET, apiKey: e.h.ids.secretKey, http: { fetch: bridge(e.h) } });
    const text = formatPlan(await buildPlan(rd, { to: "https://rd.example.com/", rcProject: PROJECT }));
    for (const line of [
      '- iOS (Swift): Purchases.proxyURL = URL(string: "https://rd.example.com")!',
      '- Android (Kotlin): Purchases.proxyURL = URL("https://rd.example.com")',
      '- React Native: await Purchases.setProxyURL("https://rd.example.com")',
      '- Flutter: await Purchases.setProxyURL("https://rd.example.com");',
      '- Web (purchases-js): Purchases.configure({ apiKey, appUserId, httpConfig: { proxyURL: "https://rd.example.com" }, flags: { collectAnalyticsEvents: false } })',
      '- Capacitor: await Purchases.setProxyURL({ url: "https://rd.example.com" });',
      '- Kotlin Multiplatform: Purchases.proxyURL = "https://rd.example.com"',
      '- Unity: on the Purchases component, set Proxy URL (under Advanced) to https://rd.example.com',
      '- Cordova: Purchases.setProxyURL("https://rd.example.com");',
    ]) expect(text).toContain(line);
    expect(text).not.toContain("https://rd.example.com/\"");
    // Printed commands carry no keys: the CLI asks for them, so they stay out of shell history.
    expect(text).toContain(`Run: npx revenuedot import --from-revenuecat --rc-project ${PROJECT} --to https://rd.example.com (it asks for both secret keys)`);
    expect(text).toContain(`npx revenuedot import verify --rc-project ${PROJECT} --to https://rd.example.com`);
    expect(text).not.toMatch(/--rc-key|--to-key/);
  });
});

describe("the revenuedot command", () => {
  it("asks RevenueCat for pages of 50 by default; a page that times out stops with advice to use a smaller --page-size", async () => {
    e = await setup();
    await e.run({ limit: 60, dryRun: true });
    expect(e.rc.requests.find((r) => r.template === "/v2/projects/{project_id}/customers")!.query.get("limit")).toBe("50");

    // The server takes longer than the client waits for any page of more than 4 customers.
    const base = bridge(e.h);
    let importCalls = 0;
    const slow: typeof base = async (url, init) => {
      if (url.endsWith("/import/customers")) {
        importCalls++;
        if (JSON.parse(String(init?.body)).customers.length > 4) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return base(url, init);
    };
    const target = { fetch: slow, sleep: async () => {}, timeoutMs: 60_000 };
    await expect(e.run({ targetHttp: target })).rejects.toThrow("RevenueDot did not finish importing a page of 14 customers within 60 s. Run the same command again with --page-size 7: it resumes at this page.");
    expect(importCalls).toBe(2);
    expect(loadState(e.statePath)!.customers).toMatchObject({ imported: 0, complete: false });
    const r = await e.run({ targetHttp: target, pageSize: 4 });
    expect(r.customers).toMatchObject({ imported: 14, complete: true, pages: 4 });
    expect((await verify(e)).mismatches).toEqual([]);
  });

  it("imports, verifies and plans over real HTTP, with usage errors as exit code 2", async () => {
    e = await setup();
    const server = await serveHarness(e.h);
    const dir = mkdtempSync(join(tmpdir(), "rd-cli-"));
    const csv = join(dir, "tokens.csv");
    writeFileSync(csv, TOKENS_CSV);
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: { REVENUEDOT_API_KEY: e.h.ids.secretKey } };
    const common = ["--rc-key", RC_KEY, "--rc-project", PROJECT, "--rc-url", e.rc.url, "--to", server.url];
    try {
      expect(await main(["import", "--from-revenuecat", ...common, "--state", join(dir, "s.json"), "--google-tokens", csv], io)).toBe(0);
      const report = out.join("\n");
      expect(report).toContain("Import finished");
      expect(report).toContain("14 customers imported (14 new, 0 already in RevenueDot)");
      expect(report).toContain("Store credentials to re-enter in RevenueDot");
      expect(report).toContain("1 Google Play subscriptions need a purchase token");
      expect(err.some((l) => l.startsWith("customers: 14 imported"))).toBe(true);

      out.length = 0;
      expect(await main(["import", "verify", ...common], io)).toBe(0);
      expect(out.join("\n")).toContain("No differences: 14 customers match.");

      out.length = 0;
      expect(await main(["import", "plan", "--to", server.url], io)).toBe(0);
      expect(out.join("\n")).toContain(`${server.url}/v1/notifications/apple/app_ios`);

      expect(await main(["import", "--rc-project", PROJECT], { ...io, env: {} })).toBe(2);
      err.length = 0;
      expect(await main(["import", ...common, "--page-size", "101"], io)).toBe(1);
      expect(err.join("\n")).toContain("--page-size must be 100 or less");
      expect(await main(["import", ...common.slice(2), "--rc-key", "appl_public"], io)).toBe(2);
      expect(await main(["import", "--dry-run", ...common, "--json"], io)).toBe(0);
      expect(JSON.parse(out[out.length - 1]!)).toMatchObject({ dryRun: true, customers: { imported: 14 } });
    } finally {
      await server.close();
    }
  });

  it("asks for missing keys on a terminal with hidden input, and never prints them", async () => {
    e = await setup();
    const server = await serveHarness(e.h);
    const dir = mkdtempSync(join(tmpdir(), "rd-cli-"));
    const rdKey = e.h.ids.secretKey;
    const RC_Q = "RevenueCat secret API key (v2, sk_...): ";
    const RD_Q = "RevenueDot secret API key for the target project: ";
    const out: string[] = [];
    const err: string[] = [];
    const asked: string[] = [];
    let answers: (string | Error)[] = [];
    const prompt = async (q: string, o: { hidden: boolean }) => {
      asked.push(q);
      expect(o.hidden).toBe(true);
      const a = answers.shift();
      if (a === undefined || a instanceof Error) throw a ?? new Error("unexpected prompt");
      return a;
    };
    const tty = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: {}, prompt };
    const base = ["--rc-project", PROJECT, "--rc-url", e.rc.url, "--to", server.url];
    const dryRun = ["import", "--from-revenuecat", ...base, "--state", join(dir, "s.json"), "--dry-run"];
    const reset = (next: (string | Error)[]) => { asked.length = 0; answers = next; };
    try {
      // Both keys missing on a terminal: asked for in order, then the import runs.
      reset([RC_KEY, rdKey]);
      expect(await main(dryRun, tty)).toBe(0);
      expect(asked).toEqual([RC_Q, RD_Q]);
      expect(out.join("\n")).toContain("Dry run: nothing was written to RevenueDot.");

      // plan needs only the RevenueDot key.
      reset([rdKey]);
      expect(await main(["import", "plan", "--to", server.url], tty)).toBe(0);
      expect(asked).toEqual([RD_Q]);

      // A flag or an environment variable skips the prompt.
      reset([]);
      // (verify runs and finds differences: the dry run above wrote nothing.)
      expect(await main(["import", "verify", "--rc-key", RC_KEY, ...base], { ...tty, env: { REVENUEDOT_API_KEY: rdKey } })).toBe(1);
      expect(out.join("\n")).toContain("Differences found");
      expect(await main(["import", "plan", "--to", server.url, "--to-key", rdKey], tty)).toBe(0);
      expect(await main(["import", "plan", "--to", server.url], { ...tty, env: { REVENUEDOT_API_KEY: rdKey } })).toBe(0);
      expect(asked).toEqual([]);

      // A public SDK key or an empty answer is refused and asked again; three bad answers end with a usage error.
      reset(["appl_public", "", RC_KEY, rdKey]);
      err.length = 0;
      expect(await main(dryRun, tty)).toBe(0);
      expect(asked).toEqual([RC_Q, RC_Q, RC_Q, RD_Q]);
      expect(err).toContain("The key must be a RevenueCat secret key (sk_...) or OAuth token (atk_...), not a public SDK key.");
      expect(err).toContain("No key entered.");
      reset(["", "goog_public", ""]);
      expect(await main(dryRun, tty)).toBe(2);
      expect(asked).toEqual([RC_Q, RC_Q, RC_Q]);

      // Ctrl+C at a prompt exits with 130 and asks nothing more.
      reset([new PromptCancelled()]);
      expect(await main(dryRun, tty)).toBe(130);
      expect(asked).toEqual([RC_Q]);

      // Other missing flags are reported before any key is asked for.
      reset([]);
      err.length = 0;
      expect(await main(["import", "--rc-project", PROJECT], tty)).toBe(2);
      expect(asked).toEqual([]);
      expect(err[0]).toMatch(/^Missing --to\.\n/);

      // Without a terminal: the old usage error naming the flags, plus where to type them instead.
      err.length = 0;
      expect(await main(["import", ...base], { out: tty.out, err: tty.err, env: {} })).toBe(2);
      expect(err[0]).toMatch(/^Missing --rc-key, --to-key\.\nOr run it in a terminal: the CLI then asks for each missing key and hides what you type\.\n/);
      err.length = 0;
      expect(await main(["import", "plan", "--to", server.url], { out: tty.out, err: tty.err, env: {} })).toBe(2);
      expect(err[0]).toMatch(/^Missing --to-key\.\nOr run it in a terminal/);

      // Nothing printed, on stdout or stderr, contains either key.
      const printed = [...out, ...err].join("\n");
      expect(printed).not.toContain(RC_KEY);
      expect(printed).not.toContain(rdKey);
    } finally {
      await server.close();
    }
  });
});

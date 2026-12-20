// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: an app's legacy SDK keys. Issuing a new key or importing a shipped one keeps the earlier key working,
// so builds already in users' hands keep their purchases while new builds ship the new key.
// Docs: https://revenuedot.app/docs/api
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import { createSecretKey, MAX_LEGACY_PUBLIC_KEYS, resolveKey } from "../src/services/auth.js";
import { applyRows, ImportError } from "../src/services/archive/import.js";
import { APP_ID, KEY, appleHarness, type AppleHarness } from "./apple-fixtures.js";

let h: AppleHarness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

async function rest(harness: AppleHarness) {
  const { key } = await createSecretKey(harness.db, "proj1", "keys");
  return (path: string, init: RequestInit = {}) => harness.request(path, { ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" } });
}

const sdk = (harness: AppleHarness, key: string) =>
  harness.request("/v1/subscribers/u1", { headers: { Authorization: `Bearer ${key}`, "X-Platform": "iOS" } });

describe("POST /v2/projects/{id}/apps/{app}/public_api_keys", () => {
  it("issues a new key and keeps the old one working", async () => {
    h = await appleHarness();
    const call = await rest(h);
    const res = await call(`/v2/projects/proj1/apps/${APP_ID}/public_api_keys`, { method: "POST" });
    expect(res.status).toBe(201);
    const issued = await res.json() as { key: string; legacy: boolean; id: string };
    expect(issued).toMatchObject({ object: "public_api_key", id: `pk_${APP_ID}`, app_id: APP_ID, environment: "production", legacy: false });
    expect(issued.key).toMatch(/^appl_[0-9a-f]{32}$/);
    expect(issued.key).not.toBe(KEY);

    const [row] = await h.db.select().from(schema.apps).where(eq(schema.apps.id, APP_ID));
    expect(row!.publicKey).toBe(issued.key);
    expect(row!.legacyPublicKeys).toEqual([KEY]);

    // Both keys authenticate the SDK, as the same app.
    expect((await sdk(h, issued.key)).ok).toBe(true);
    expect((await sdk(h, KEY)).ok).toBe(true);
    expect((await resolveKey(h.db, KEY))?.app?.id).toBe(APP_ID);
    expect((await resolveKey(h.db, issued.key))?.app?.id).toBe(APP_ID);
    expect(await resolveKey(h.db, "appl_unknown")).toBeNull();
    expect((await sdk(h, "appl_unknown")).status).toBe(401);

    // The app's URL scheme still comes from the key shipped builds registered it with.
    const app = await (await call(`/v2/projects/proj1/apps/${APP_ID}`)).json() as { custom_url_scheme: string };
    expect(app.custom_url_scheme).toBe(`rc-${KEY.replace(/^[a-z]+_/, "").slice(0, 10).toLowerCase()}`);

    const list = await (await call(`/v2/projects/proj1/apps/${APP_ID}/public_api_keys`)).json() as { items: { key: string; legacy: boolean; id: string }[] };
    expect(list.items.map((k) => [k.key, k.legacy, k.id])).toEqual([[issued.key, false, `pk_${APP_ID}`], [KEY, true, `pk_${APP_ID}_${KEY.slice(-8)}`]]);
  });

  it("keeps at most the newest legacy keys", async () => {
    h = await appleHarness();
    const call = await rest(h);
    const issued: string[] = [];
    for (let i = 0; i < MAX_LEGACY_PUBLIC_KEYS + 2; i++) {
      issued.push((await (await call(`/v2/projects/proj1/apps/${APP_ID}/public_api_keys`, { method: "POST" })).json() as { key: string }).key);
    }
    const [row] = await h.db.select().from(schema.apps).where(eq(schema.apps.id, APP_ID));
    expect(row!.publicKey).toBe(issued.at(-1));
    expect(row!.legacyPublicKeys).toHaveLength(MAX_LEGACY_PUBLIC_KEYS);
    expect(row!.legacyPublicKeys[0]).toBe(issued.at(-2));
    expect(row!.legacyPublicKeys).not.toContain(KEY);
  });

  it("needs a key with write access to the project", async () => {
    h = await appleHarness();
    const res = await h.request(`/v2/projects/proj1/apps/${APP_ID}/public_api_keys`, { method: "POST", headers: { Authorization: `Bearer ${KEY}` } });
    expect(res.status).toBeGreaterThanOrEqual(401);
    const [row] = await h.db.select().from(schema.apps).where(eq(schema.apps.id, APP_ID));
    expect(row!.publicKey).toBe(KEY);
  });
});

describe("POST /v2/projects/{id}/import/apps/{app}/public_key with legacy keys", () => {
  it("keeps the replaced key as a legacy key", async () => {
    h = await appleHarness();
    const call = await rest(h);
    const res = await call(`/v2/projects/proj1/import/apps/${APP_ID}/public_key`, { method: "POST", body: JSON.stringify({ public_key: "appl_ShippedKey123" }) });
    expect(res.status).toBe(200);
    const [row] = await h.db.select().from(schema.apps).where(eq(schema.apps.id, APP_ID));
    expect(row!.publicKey).toBe("appl_ShippedKey123");
    expect(row!.legacyPublicKeys).toEqual([KEY]);
    expect((await sdk(h, KEY)).ok).toBe(true);
    expect((await sdk(h, "appl_ShippedKey123")).ok).toBe(true);
  });

  it("refuses a key that is another app's legacy key", async () => {
    h = await appleHarness();
    const call = await rest(h);
    await h.db.insert(schema.apps).values({ id: "app_other", projectId: "proj1", name: "Other", type: "app_store", bundleId: "com.other", publicKey: "appl_other", legacyPublicKeys: ["appl_OldShipped"] });
    const res = await call(`/v2/projects/proj1/import/apps/${APP_ID}/public_key`, { method: "POST", body: JSON.stringify({ public_key: "appl_OldShipped" }) });
    expect(res.status).toBe(409);
    // Re-sending an app's own legacy key (the importer's re-run) changes nothing: the current key stays current.
    const back = await call(`/v2/projects/proj1/import/apps/app_other/public_key`, { method: "POST", body: JSON.stringify({ public_key: "appl_OldShipped" }) });
    expect(back.status).toBe(200);
    expect(await back.json()).toMatchObject({ key: "appl_OldShipped", legacy: true });
    const [row] = await h.db.select().from(schema.apps).where(eq(schema.apps.id, "app_other"));
    expect(row!.publicKey).toBe("appl_other");
    expect(row!.legacyPublicKeys).toEqual(["appl_OldShipped"]);
  });

  it("keeps an issued key current when the importer runs again", async () => {
    h = await appleHarness();
    const call = await rest(h);
    const imported = "appl_ShippedKey123";
    expect((await call(`/v2/projects/proj1/import/apps/${APP_ID}/public_key`, { method: "POST", body: JSON.stringify({ public_key: imported }) })).status).toBe(200);
    const issued = (await (await call(`/v2/projects/proj1/apps/${APP_ID}/public_api_keys`, { method: "POST" })).json() as { key: string }).key;
    expect((await call(`/v2/projects/proj1/import/apps/${APP_ID}/public_key`, { method: "POST", body: JSON.stringify({ public_key: imported }) })).status).toBe(200);
    const [row] = await h.db.select().from(schema.apps).where(eq(schema.apps.id, APP_ID));
    expect(row!.publicKey).toBe(issued);
    expect(row!.legacyPublicKeys).toEqual([imported, KEY]);
  });
});

describe("one SDK key per app on the server", () => {
  it("refuses any write that would give two apps the same current or legacy key", async () => {
    h = await appleHarness();
    await h.db.insert(schema.projects).values({ id: "proj2", name: "Other" });
    await h.db.update(schema.apps).set({ legacyPublicKeys: ["appl_victimOld"] }).where(eq(schema.apps.id, APP_ID));
    // Another project's app taking the legacy key as its current key, or as a legacy key, or the reverse.
    await expect(h.db.insert(schema.apps).values({ id: "app_x", projectId: "proj2", name: "X", type: "app_store", bundleId: "com.x", publicKey: "appl_victimOld" })).rejects.toThrow();
    await expect(h.db.insert(schema.apps).values({ id: "app_y", projectId: "proj2", name: "Y", type: "app_store", bundleId: "com.y", publicKey: "appl_y", legacyPublicKeys: ["appl_victimOld"] })).rejects.toThrow();
    await expect(h.db.insert(schema.apps).values({ id: "app_z", projectId: "proj2", name: "Z", type: "app_store", bundleId: "com.z", publicKey: "appl_z", legacyPublicKeys: [KEY] })).rejects.toThrow();
    await h.db.insert(schema.apps).values({ id: "app_ok", projectId: "proj2", name: "OK", type: "app_store", bundleId: "com.ok", publicKey: "appl_ok", legacyPublicKeys: ["appl_okOld"] });
    expect((await resolveKey(h.db, "appl_victimOld"))?.app?.id).toBe(APP_ID);
  });
});

describe("archive moves and legacy SDK keys", () => {
  it("refuses an apps row that brings another project's current or legacy key", async () => {
    h = await appleHarness();
    await h.db.insert(schema.projects).values({ id: "proj2", name: "Mover" });
    await h.db.update(schema.apps).set({ legacyPublicKeys: ["appl_victimOld"] }).where(eq(schema.apps.id, APP_ID));
    const row = (key: string, legacy: string[]) => ({ id: "app_moved", project_id: "proj2", name: "Moved", type: "app_store", bundle_id: "com.moved", public_key: key, legacy_public_keys: legacy, credentials: {}, secret_hints: {}, created_at: new Date(0).toISOString() });
    const apply = (r: ReturnType<typeof row>) => applyRows(h!.db, "proj2", "apps", Object.keys(r), [JSON.stringify(r)], { userId: "u1", now: new Date(0), from: null });
    await expect(apply(row("appl_victimOld", []))).rejects.toBeInstanceOf(ImportError);
    await expect(apply(row("appl_moved", ["appl_victimOld"]))).rejects.toBeInstanceOf(ImportError);
    await expect(apply(row("appl_moved", [KEY]))).rejects.toBeInstanceOf(ImportError);
    await apply(row("appl_moved", ["appl_movedOld"]));
    const [moved] = await h.db.select().from(schema.apps).where(eq(schema.apps.id, "app_moved"));
    expect(moved).toMatchObject({ projectId: "proj2", publicKey: "appl_moved", legacyPublicKeys: ["appl_movedOld"] });
    expect((await resolveKey(h.db, "appl_victimOld"))?.app?.id).toBe(APP_ID);
    expect((await resolveKey(h.db, "appl_movedOld"))?.app?.id).toBe("app_moved");
  });
});

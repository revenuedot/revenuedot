// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: an app's legacy SDK keys. Issuing a new key or importing a shipped one keeps the earlier key working,
// so builds already in users' hands keep their purchases while new builds ship the new key.
// Docs: https://revenuedot.app/docs/api
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import { createSecretKey, MAX_LEGACY_PUBLIC_KEYS, resolveKey } from "../src/services/auth.js";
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

    const list = await (await call(`/v2/projects/proj1/apps/${APP_ID}/public_api_keys`)).json() as { items: { key: string; legacy: boolean; id: string }[] };
    expect(list.items.map((k) => [k.key, k.legacy, k.id])).toEqual([[issued.key, false, `pk_${APP_ID}`], [KEY, true, `pk_${APP_ID}_1`]]);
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
    // Re-importing an app's own legacy key makes it current again, without listing it twice.
    const back = await call(`/v2/projects/proj1/import/apps/app_other/public_key`, { method: "POST", body: JSON.stringify({ public_key: "appl_OldShipped" }) });
    expect(back.status).toBe(200);
    const [row] = await h.db.select().from(schema.apps).where(eq(schema.apps.id, "app_other"));
    expect(row!.publicKey).toBe("appl_OldShipped");
    expect(row!.legacyPublicKeys).toEqual(["appl_other"]);
  });
});

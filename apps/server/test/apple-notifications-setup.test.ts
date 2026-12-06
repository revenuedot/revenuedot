import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import { createSecretKey } from "../src/services/auth.js";
import { setAppleRootsForTesting } from "../src/stores/apple/index.js";
import type { FetchFn } from "../src/stores/apple/api.js";
import { APP_ID, BUNDLE, appleHarness, makeP8, makePki, notificationBody, type AppleHarness, type Pki } from "./apple-fixtures.js";

/**
 * 1-click "Apply in App Store Connect" + "Send Apple Test Notification"
 * (POST /v2/projects/{project_id}/apps/{app_id}/actions/apply_notification_settings)
 * against mocked App Store Connect (api.appstoreconnect.apple.com) and App Store Server API
 * (api.storekit.itunes.apple.com / api.storekit-sandbox.itunes.apple.com) endpoints.
 */

const APPLY = `/v2/projects/proj1/apps/${APP_ID}/actions/apply_notification_settings`;
const SETTINGS = `/v2/projects/proj1/apps/${APP_ID}/store_settings`;
const ASC_ISSUER = "69a6de70-79a7-47e3-e053-5b8c7c11a4d1";
const IAP_ISSUER = "69a6de94-014f-47e3-e053-5b8c7c11a4d1";
const jsonRes = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface MockAppleOptions {
  apps?: { id: string; bundleId: string; name: string }[];
  ascForbid?: "role" | "agreements" | null;
  ascDown?: boolean;
  testStatus?: number;
  testToken?: string;
  checkStatus?: number;
  checkBody?: Record<string, unknown>;
  onTestRequested?: (env: "production" | "sandbox") => Promise<void> | void;
}

function mockAppleCloud(opts: MockAppleOptions = {}) {
  const ascCalls: { method: string; path: string; kid: string | null; iss: string | null; body: any }[] = [];
  const serverCalls: { env: "production" | "sandbox"; method: string; path: string; kid: string | null; iss: string | null; bid: string | null }[] = [];
  const apps = opts.apps ?? [{ id: "6400000001", bundleId: BUNDLE, name: "Wisekey" }];

  const fetchFn: FetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const token = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    const hdr = token ? decodeProtectedHeader(token) : {};
    const claims = token ? decodeJwt(token) : {};
    const method = (init.method ?? "GET").toUpperCase();
    const parsedBody = typeof init.body === "string" && init.body ? JSON.parse(init.body) : undefined;

    if (u.host === "api.appstoreconnect.apple.com") {
      ascCalls.push({ method, path: u.pathname + u.search, kid: (hdr.kid as string) ?? null, iss: (claims.iss as string) ?? null, body: parsedBody });
      if (opts.ascDown) return new Response("", { status: 503 });
      if (opts.ascForbid === "agreements") {
        return jsonRes(403, { errors: [{ status: "403", code: "FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED", title: "A required agreement is missing or has expired." }] });
      }
      if (opts.ascForbid === "role") {
        return jsonRes(403, { errors: [{ status: "403", code: "FORBIDDEN_ERROR", title: "This request is forbidden", detail: "The API key in use does not allow this request" }] });
      }
      if (method === "GET" && u.pathname === "/v1/apps") {
        const want = u.searchParams.get("filter[bundleId]");
        const list = want ? apps.filter((a) => a.bundleId === want) : apps;
        return jsonRes(200, { data: list.map((a) => ({ type: "apps", id: a.id, attributes: { bundleId: a.bundleId, name: a.name } })) });
      }
      const patch = /^\/v1\/apps\/(\d+)$/.exec(u.pathname);
      if (method === "PATCH" && patch) {
        const found = apps.find((a) => a.id === patch[1]);
        if (!found) return jsonRes(404, { errors: [{ status: "404", code: "NOT_FOUND", title: "Not found" }] });
        return jsonRes(200, { data: { type: "apps", id: found.id, attributes: { bundleId: found.bundleId, name: found.name, ...parsedBody?.data?.attributes } } });
      }
      return jsonRes(404, { errors: [{ status: "404", code: "NOT_FOUND", title: "Not found" }] });
    }

    if (u.host === "api.storekit.itunes.apple.com" || u.host === "api.storekit-sandbox.itunes.apple.com") {
      const env = u.host.includes("sandbox") ? "sandbox" : "production";
      serverCalls.push({ env, method, path: u.pathname, kid: (hdr.kid as string) ?? null, iss: (claims.iss as string) ?? null, bid: (claims.bid as string) ?? null });
      if (method === "POST" && u.pathname === "/inApps/v1/notifications/test") {
        const st = opts.testStatus ?? 200;
        if (st !== 200) return jsonRes(st, { errorCode: st === 404 ? 4040005 : 4000000, errorMessage: `Apple error ${st}` });
        await opts.onTestRequested?.(env);
        return jsonRes(200, { testNotificationToken: opts.testToken ?? "tok_apple_test_123" });
      }
      if (method === "GET" && u.pathname.startsWith("/inApps/v1/notifications/test/")) {
        const st = opts.checkStatus ?? 200;
        if (st !== 200) return jsonRes(st, { errorCode: 4040008, errorMessage: "Test notification token not found" });
        return jsonRes(200, opts.checkBody ?? { firstSendAttemptResult: "SUCCESS", sendAttempts: [{ attemptDate: Date.now(), sendAttemptResult: "SUCCESS" }] });
      }
      return jsonRes(404, {});
    }

    throw new Error(`unexpected fetch ${url}`);
  };

  return { fetchFn, ascCalls, serverCalls };
}

let ascP8: string;
let iapP8: string;
let pki: Pki;
beforeAll(async () => {
  ascP8 = await makeP8();
  iapP8 = await makeP8();
  pki = await makePki();
});

const ascCreds = () => ({ app_store_connect_api_key: ascP8, app_store_connect_api_key_id: "ASCKEY1234", app_store_connect_api_key_issuer: ASC_ISSUER });
const iapCreds = () => ({ subscription_private_key: iapP8, subscription_key_id: "IAPKEY5678", subscription_key_issuer: IAP_ISSUER });

describe("Apple Server Notifications v2: 1-click Apply in App Store Connect + Send Apple Test Notification", () => {
  let h: AppleHarness | undefined;
  afterEach(async () => {
    setAppleRootsForTesting(null);
    await h?.close();
    h = undefined;
  });

  async function setup(mock: ReturnType<typeof mockAppleCloud>, credentials: Record<string, unknown>, opts: { apiUrl?: string } = {}) {
    h = await appleHarness({ credentials, fetch: mock.fetchFn, apiUrl: opts.apiUrl });
    const { key } = await createSecretKey(h.db, "proj1", "setup");
    const call = async (method: string, path: string, body?: unknown, authKey = key) => {
      const res = await h!.request(path, {
        method,
        headers: { Authorization: `Bearer ${authKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json() as any };
    };
    return { call, key };
  }

  it("applies both Production and Sandbox V2 URLs via ASC PATCH /v1/apps/{id}, sends a sandbox test notification, and saves non-secret metadata", async () => {
    const mock = mockAppleCloud();
    const { call } = await setup(mock, { ...ascCreds(), ...iapCreds() }, { apiUrl: "https://api.revenuedot.app" });

    const r = await call("POST", APPLY, {});
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      object: "notification_settings",
      app_id: APP_ID,
      store: "app_store",
      action: "apply",
      applied: true,
      app_store_app_id: "6400000001",
      app_name: "Wisekey",
      destination: `https://api.revenuedot.app/v1/notifications/apple/${APP_ID}`,
      production_url: `https://api.revenuedot.app/v1/notifications/apple/${APP_ID}`,
      sandbox_url: `https://api.revenuedot.app/v1/notifications/apple/${APP_ID}`,
      version: "V2",
      test_notification: {
        environment: "sandbox",
        status: "delivered",
        token: "tok_apple_test_123",
        first_send_attempt_result: "SUCCESS",
        received: true,
        error: null,
      },
    });

    // Verified App Store Connect GET + PATCH payload and JWT claims.
    expect(mock.ascCalls).toHaveLength(2);
    expect(mock.ascCalls[0]).toMatchObject({ method: "GET", kid: "ASCKEY1234", iss: ASC_ISSUER });
    expect(mock.ascCalls[1]).toMatchObject({
      method: "PATCH",
      path: "/v1/apps/6400000001",
      kid: "ASCKEY1234",
      iss: ASC_ISSUER,
      body: {
        data: {
          type: "apps",
          id: "6400000001",
          attributes: {
            subscriptionStatusUrl: `https://api.revenuedot.app/v1/notifications/apple/${APP_ID}`,
            subscriptionStatusUrlVersion: "V2",
            subscriptionStatusUrlForSandbox: `https://api.revenuedot.app/v1/notifications/apple/${APP_ID}`,
            subscriptionStatusUrlVersionForSandbox: "V2",
          },
        },
      },
    });

    // Verified App Store Server API test notification + status lookup using IAP key.
    expect(mock.serverCalls).toEqual([
      { env: "sandbox", method: "POST", path: "/inApps/v1/notifications/test", kid: "IAPKEY5678", iss: IAP_ISSUER, bid: BUNDLE },
      { env: "sandbox", method: "GET", path: "/inApps/v1/notifications/test/tok_apple_test_123", kid: "IAPKEY5678", iss: IAP_ISSUER, bid: BUNDLE },
    ]);

    // store_settings exposes the applied metadata without leaking secrets.
    const st = await call("GET", SETTINGS);
    expect(st.status).toBe(200);
    expect(st.body.apple).toMatchObject({
      app_store_app_id: "6400000001",
      notifications_applied_url: `https://api.revenuedot.app/v1/notifications/apple/${APP_ID}`,
    });
    expect(typeof st.body.apple.notifications_applied_at).toBe("number");
    expect(JSON.stringify(st.body)).not.toContain("PRIVATE KEY");
  });

  it("verifies receipt through our own /v1/notifications/apple/{appId} endpoint even when Apple's status lookup returns 404", async () => {
    setAppleRootsForTesting([pki.rootPem]);
    const mock = mockAppleCloud({
      checkStatus: 404,
      onTestRequested: async () => {
        const body = await notificationBody(pki, "TEST", undefined, null, null, { data: { bundleId: BUNDLE, environment: "Sandbox" } });
        const res = await h!.request(`/v1/notifications/apple/${APP_ID}`, { method: "POST", headers: { "content-type": "application/json" }, body });
        expect(res.status).toBe(200);
      },
    });
    const { call } = await setup(mock, { ...ascCreds(), ...iapCreds() });
    const r = await call("POST", APPLY, { action: "test", environment: "sandbox" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      action: "test",
      applied: false,
      test_notification: { environment: "sandbox", status: "delivered", token: "tok_apple_test_123", first_send_attempt_result: null, received: true, error: null },
    });
    const st = await call("GET", SETTINGS);
    expect(st.body.last_notification_at).not.toBeNull();
  });

  it("supports standalone test notification on production without an ASC key, async 'sent' state, and Apple delivery errors", async () => {
    // Only IAP key configured (no ASC key): standalone production test succeeds asynchronously ("sent").
    const asyncMock = mockAppleCloud({ checkStatus: 404 });
    const { call } = await setup(asyncMock, { ...iapCreds() });
    const sent = await call("POST", APPLY, { action: "test", environment: "production" });
    expect(sent.status).toBe(200);
    expect(sent.body.test_notification).toEqual({
      environment: "production",
      status: "sent",
      token: "tok_apple_test_123",
      first_send_attempt_result: null,
      received: false,
      error: null,
    });
    expect(asyncMock.ascCalls).toHaveLength(0);
    expect(asyncMock.serverCalls[0]!.env).toBe("production");
    await h!.close(); h = undefined;

    // Apple attempted delivery and got a non-200 HTTP response from the server.
    const failedMock = mockAppleCloud({ checkBody: { firstSendAttemptResult: "UNSUCCESSFUL_HTTP_RESPONSE_CODE" } });
    const { call: call2 } = await setup(failedMock, { ...iapCreds() });
    const failed = await call2("POST", APPLY, { action: "test", environment: "sandbox" });
    expect(failed.status).toBe(200);
    expect(failed.body.test_notification).toMatchObject({
      status: "failed",
      first_send_attempt_result: "UNSUCCESSFUL_HTTP_RESPONSE_CODE",
      received: false,
    });
    expect(failed.body.test_notification.error).toContain("UNSUCCESSFUL_HTTP_RESPONSE_CODE");
  });

  it("keeps Apply successful when IAP key is absent (skipped), send_test is false, or Apple's test call answers 404 while URL propagates", async () => {
    // Only ASC key saved: URLs applied, test skipped.
    const m1 = mockAppleCloud();
    const { call: c1 } = await setup(m1, { ...ascCreds() });
    const r1 = await c1("POST", APPLY, {});
    expect(r1.status).toBe(200);
    expect(r1.body.applied).toBe(true);
    expect(r1.body.test_notification).toMatchObject({ status: "skipped", received: false });
    expect(m1.serverCalls).toHaveLength(0);

    // send_test: false omits test notification completely.
    const r2 = await c1("POST", APPLY, { send_test: false });
    expect(r2.status).toBe(200);
    expect(r2.body.applied).toBe(true);
    expect(r2.body.test_notification).toBeNull();
    await h!.close(); h = undefined;

    // Both keys saved, but Apple returns 404 to POST /notifications/test: Apply stays 200 with applied: true and test_notification.status: "failed".
    const m2 = mockAppleCloud({ testStatus: 404 });
    const { call: c2 } = await setup(m2, { ...ascCreds(), ...iapCreds() });
    const r3 = await c2("POST", APPLY, {});
    expect(r3.status).toBe(200);
    expect(r3.body.applied).toBe(true);
    expect(r3.body.test_notification).toMatchObject({ status: "failed", received: false });
    expect(r3.body.test_notification.error).toMatch(/no Server Notifications URL/);

    // Standalone action: "test" with 404 returns 422 store_error.
    const r4 = await c2("POST", APPLY, { action: "test" });
    expect(r4.status).toBe(422);
    expect(r4.body.type).toBe("store_error");
  });

  it("reports clear errors for missing keys, unknown bundle IDs, ASC 403 role/agreement failures, Apple outages, Mac App Store, permissions, and unsupported stores", async () => {
    // Missing ASC key on apply; missing IAP key on test.
    const m = mockAppleCloud();
    const { call } = await setup(m, {});
    expect((await call("POST", APPLY, {})).body.message).toMatch(/Save the App Store Connect API key first/);
    expect((await call("POST", APPLY, { action: "test" })).body.message).toMatch(/Save the In-App Purchase key first/);
    await h!.close(); h = undefined;

    // Missing bundle ID in ASC team.
    const noApp = mockAppleCloud({ apps: [] });
    const { call: cNoApp } = await setup(noApp, { ...ascCreds() });
    const rNoApp = await cNoApp("POST", APPLY, {});
    expect(rNoApp.status).toBe(422);
    expect(rNoApp.body.message).toMatch(/no app with bundle ID com\.example\.scanner/);
    await h!.close(); h = undefined;

    // ASC 403 role refusal & agreements refusal.
    const roleDenied = mockAppleCloud({ ascForbid: "role" });
    const { call: cRole } = await setup(roleDenied, { ...ascCreds() });
    expect((await cRole("POST", APPLY, {})).body.message).toMatch(/App Manager or Admin role/);
    await h!.close(); h = undefined;

    const agrDenied = mockAppleCloud({ ascForbid: "agreements" });
    const { call: cAgr } = await setup(agrDenied, { ...ascCreds() });
    expect((await cAgr("POST", APPLY, {})).body.message).toMatch(/agreement is missing or expired/);
    await h!.close(); h = undefined;

    // ASC 503 outage -> retryable 422 store_error; Mac App Store works too; read-only key -> 403; Play Store -> 422.
    const down = mockAppleCloud({ ascDown: true });
    const { call: cDown } = await setup(down, { ...ascCreds() });
    const rDown = await cDown("POST", APPLY, {});
    expect(rDown.status).toBe(422);
    expect(rDown.body.retryable).toBe(true);

    const readOnly = (await createSecretKey(h!.db, "proj1", "ro", ["project_configuration:apps:read"])).key;
    expect((await cDown("POST", APPLY, {}, readOnly)).status).toBe(403);

    await h!.db.insert(schema.apps).values({ id: "app_play", projectId: "proj1", name: "Play", type: "play_store", bundleId: "com.x", publicKey: "goog_x", credentials: {} });
    expect((await cDown("POST", APPLY.replace(APP_ID, "app_play"), {})).status).toBe(422);

    // Mac App Store supported identically.
    await h!.close(); h = undefined;
    const mac = mockAppleCloud();
    const { call: cMac } = await setup(mac, { ...ascCreds(), ...iapCreds() });
    await h!.db.update(schema.apps).set({ type: "mac_app_store" }).where(eq(schema.apps.id, APP_ID));
    const rMac = await cMac("POST", APPLY, {});
    expect(rMac.status).toBe(200);
    expect(rMac.body).toMatchObject({ store: "mac_app_store", applied: true, test_notification: { status: "delivered" } });
  });
});

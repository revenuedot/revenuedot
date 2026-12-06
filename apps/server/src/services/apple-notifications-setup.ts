import { and, desc, eq, gte, isNotNull, isNull } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import type { AppRecord, Deps } from "../context.js";
import { RCError } from "../errors.js";
import { AppleApiClientError, type AppleEnv } from "../stores/apple/api.js";
import { AppStoreConnectApi, ConnectError, connectCredentials } from "../stores/apple/connect.js";
import { appleApiFor, appleHttpFor, expectedBundleId } from "../stores/apple/index.js";
import { appleKeyConfigured } from "../routes/v2/shapes.js";
import { V2Error } from "../routes/v2/common.js";
import { withStoreSecrets } from "./store-secrets.js";

export interface AppleTestNotificationResult {
  environment: AppleEnv;
  status: "delivered" | "sent" | "failed" | "skipped";
  token: string | null;
  first_send_attempt_result: string | null;
  received: boolean;
  error: string | null;
}

export interface AppleNotificationSettingsResult {
  object: "notification_settings";
  app_id: string;
  store: "app_store" | "mac_app_store";
  action: "apply" | "test";
  applied: boolean;
  app_store_app_id: string | null;
  app_name: string | null;
  destination: string;
  production_url: string;
  sandbox_url: string;
  version: "V2";
  test_notification: AppleTestNotificationResult | null;
}

const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isMockedApple(deps: Pick<Deps, "stores" | "fetch">): boolean {
  const store = deps.stores.app_store as { customFetch?: boolean } | undefined;
  return Boolean(deps.fetch || store?.customFetch);
}

function connectFailure(e: ConnectError): V2Error {
  if (e.kind === "unavailable") return new V2Error(422, "store_error", e.message, undefined, true);
  if (e.status === 403 && e.code && /AGREEMENT/i.test(e.code)) {
    return new V2Error(422, "store_error", `Apple refused the request (403 ${e.code}): an agreement is missing or expired. Accept the latest agreements under Business in App Store Connect.`);
  }
  if (e.kind === "credentials") {
    const msg = e.message.includes("App Manager") ? e.message.replace("App Manager role.", "App Manager or Admin role.") : `${e.message} Make sure the key has the App Manager or Admin role.`;
    return new V2Error(422, "store_error", msg, "app_store_connect_api_key");
  }
  return new V2Error(422, "store_error", `App Store Connect refused the notification URL: ${e.message}`);
}

function appleTestError(e: unknown): { message: string; retryable: boolean } {
  if (e instanceof AppleApiClientError) return { message: `The App Store rejected the test notification request: ${e.message}`, retryable: false };
  if (e instanceof RCError) return { message: e.message, retryable: e.status >= 500 };
  return { message: e instanceof Error ? e.message : String(e), retryable: false };
}

async function testNotificationReceived(deps: Pick<Deps, "db">, appId: string, since: Date): Promise<boolean> {
  const N = schema.storeNotifications;
  const [hit] = await deps.db.select({ id: N.id }).from(N)
    .where(and(eq(N.appId, appId), eq(N.type, "TEST"), gte(N.receivedAt, since), isNotNull(N.processedAt), isNull(N.error)))
    .orderBy(desc(N.receivedAt)).limit(1);
  return !!hit;
}

async function runAppleTestNotification(
  deps: Deps,
  opened: AppRecord,
  env: AppleEnv,
  opts: { throwOnFailure: boolean },
): Promise<AppleTestNotificationResult> {
  let api;
  try {
    api = appleApiFor(deps.stores, opened, deps.fetch, deps.now);
  } catch (e) {
    const { message, retryable } = appleTestError(e);
    if (opts.throwOnFailure) throw new V2Error(422, "store_error", message, "subscription_private_key", retryable);
    return { environment: env, status: "failed", token: null, first_send_attempt_result: null, received: false, error: message };
  }
  if (!api) {
    const msg = "Save the In-App Purchase key first.";
    if (opts.throwOnFailure) throw new V2Error(422, "store_error", msg, "subscription_private_key");
    return { environment: env, status: "skipped", token: null, first_send_attempt_result: null, received: false, error: "Save the In-App Purchase key to send an Apple test notification." };
  }

  const startedAt = deps.now();
  let reqRes: { testNotificationToken?: string } | null;
  try {
    reqRes = await api.requestTestNotification(env);
  } catch (e) {
    const { message, retryable } = appleTestError(e);
    if (opts.throwOnFailure) throw new V2Error(422, "store_error", message, undefined, retryable);
    return { environment: env, status: "failed", token: null, first_send_attempt_result: null, received: false, error: message };
  }

  if (!reqRes || !reqRes.testNotificationToken) {
    const msg = `Apple has no Server Notifications URL configured for this app in ${env}. Apply the URL in App Store Connect first, then send a test notification.`;
    if (opts.throwOnFailure) throw new V2Error(422, "store_error", msg);
    return { environment: env, status: "failed", token: null, first_send_attempt_result: null, received: false, error: msg };
  }

  const token = reqRes.testNotificationToken;
  // In production, give Apple a short moment to deliver the TEST webhook to our endpoint before checking status.
  if (!isMockedApple(deps)) await sleep(800);

  let attemptResult: string | null = null;
  try {
    const st = await api.getTestNotificationStatus(env, token);
    attemptResult = s(st?.firstSendAttemptResult) ?? s(st?.sendAttempts?.at(-1)?.sendAttemptResult);
  } catch {
    // Status lookup is best-effort: Apple often takes a second or two before the attempt record is queryable.
  }
  const receivedInDb = await testNotificationReceived(deps, opened.id, startedAt);
  if (receivedInDb || attemptResult === "SUCCESS") {
    return { environment: env, status: "delivered", token, first_send_attempt_result: attemptResult, received: true, error: null };
  }
  if (attemptResult) {
    return {
      environment: env,
      status: "failed",
      token,
      first_send_attempt_result: attemptResult,
      received: false,
      error: `Apple attempted to send the test notification and reported ${attemptResult}.`,
    };
  }
  return { environment: env, status: "sent", token, first_send_attempt_result: null, received: false, error: null };
}

/**
 * 1-click "Apply in App Store Connect": resolves the app by bundle ID with the stored App Store Connect API key,
 * configures BOTH Production and Sandbox Server Notifications URLs as V2 (`PATCH /v1/apps/{id}`), persists the
 * applied metadata, and optionally fires an Apple test notification (`POST /inApps/v1/notifications/test`) when
 * the In-App Purchase key is configured.
 */
export async function applyAppleNotificationSettings(
  deps: Deps,
  row: AppRecord,
  destination: string,
  opts: { environment: AppleEnv; sendTest: boolean },
): Promise<AppleNotificationSettingsResult> {
  const bundleId = expectedBundleId(row);
  if (!bundleId) throw new V2Error(422, "store_error", "Add the app's bundle ID in App details first.", "bundle_id");

  let opened: AppRecord;
  try { opened = await withStoreSecrets(deps, row); } catch (e) { throw new V2Error(422, "store_error", e instanceof Error ? e.message : String(e)); }

  const ascCreds = connectCredentials(opened);
  if (!ascCreds) throw new V2Error(422, "store_error", "Save the App Store Connect API key first.", "app_store_connect_api_key");

  const { fetchFn, now } = appleHttpFor(deps.stores, deps.fetch, deps.now);
  const asc = new AppStoreConnectApi(ascCreds, fetchFn, now);

  let found;
  try {
    found = await asc.appByBundleId(bundleId);
    if (!found) {
      throw new V2Error(422, "store_error", `App Store Connect has no app with bundle ID ${bundleId}. Check the bundle ID in App details or create the key in the Apple team that owns this app.`, "bundle_id");
    }
    await asc.updateAppNotificationUrls(found.id, destination);
  } catch (e) {
    if (e instanceof V2Error) throw e;
    if (e instanceof ConnectError) throw connectFailure(e);
    throw e;
  }

  const credentials: Record<string, unknown> = {
    ...(row.credentials ?? {}),
    apple_app_id: found.id,
    apple_notifications_applied_at: deps.now().getTime(),
    apple_notifications_applied_url: destination,
  };
  await deps.db.update(schema.apps).set({ credentials }).where(eq(schema.apps.id, row.id));

  let testNotification: AppleTestNotificationResult | null = null;
  if (opts.sendTest) {
    if (!appleKeyConfigured(row)) {
      testNotification = {
        environment: opts.environment,
        status: "skipped",
        token: null,
        first_send_attempt_result: null,
        received: false,
        error: "Save the In-App Purchase key to send an Apple test notification.",
      };
    } else {
      testNotification = await runAppleTestNotification(deps, opened, opts.environment, { throwOnFailure: false });
    }
  }

  return {
    object: "notification_settings",
    app_id: row.id,
    store: row.type === "mac_app_store" ? "mac_app_store" : "app_store",
    action: "apply",
    applied: true,
    app_store_app_id: found.id,
    app_name: s(found.attributes?.name),
    destination,
    production_url: destination,
    sandbox_url: destination,
    version: "V2",
    test_notification: testNotification,
  };
}

/**
 * 1-click "Send Apple Test Notification": calls App Store Server API `POST /inApps/v1/notifications/test` with the
 * stored In-App Purchase key and checks delivery status / receipt.
 */
export async function sendAppleTestNotification(
  deps: Deps,
  row: AppRecord,
  destination: string,
  opts: { environment: AppleEnv },
): Promise<AppleNotificationSettingsResult> {
  let opened: AppRecord;
  try { opened = await withStoreSecrets(deps, row); } catch (e) { throw new V2Error(422, "store_error", e instanceof Error ? e.message : String(e)); }

  if (!appleKeyConfigured(row)) throw new V2Error(422, "store_error", "Save the In-App Purchase key first.", "subscription_private_key");

  const testNotification = await runAppleTestNotification(deps, opened, opts.environment, { throwOnFailure: true });
  return {
    object: "notification_settings",
    app_id: row.id,
    store: row.type === "mac_app_store" ? "mac_app_store" : "app_store",
    action: "test",
    applied: false,
    app_store_app_id: s(row.credentials?.apple_app_id),
    app_name: null,
    destination,
    production_url: destination,
    sandbox_url: destination,
    version: "V2",
    test_notification: testNotification,
  };
}

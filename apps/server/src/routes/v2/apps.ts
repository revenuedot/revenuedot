import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { newId } from "@revenuedot/core";
import { schema } from "@revenuedot/db";
import type { Deps } from "../../context.js";
import { V2Error, body, conflict, listOf, notFound, paginate, paramError, scope, type V2Router } from "./common.js";
import { appShape } from "./shapes.js";
import { depsSecretKey } from "../../services/secrets.js";
import { appleKeySet, sealStoreSecrets, storeSecretFields, stripeConnected, takeStoreSecrets } from "../../services/store-secrets.js";
import { PADDLE_KEY_RE } from "../../stores/paddle/api.js";
import { hasHistoryImport, queueAppleHistoryImport } from "../../services/apple-history.js";
import { legacyKeyId, legacyKeysAfter } from "../../services/auth.js";

/** RevenueCat's app types, plus `galaxy` (Samsung Galaxy Store; RevenueCat's v2 API has no Galaxy app object, a RevenueDot extension). */
const APP_TYPES = ["amazon", "app_store", "mac_app_store", "play_store", "stripe", "rc_billing", "roku", "paddle", "test_store", "galaxy"] as const;

/** Public SDK key prefix per store, matching the prefixes the RevenueCat SDKs expect. */
const KEY_PREFIX: Record<string, string> = {
  app_store: "appl_", mac_app_store: "mac_", play_store: "goog_", amazon: "amzn_", stripe: "strp_", rc_billing: "rcb_", roku: "roku_", paddle: "pdl_", test_store: "test_", galaxy: "galx_",
};

const details = z.record(z.string(), z.unknown());
const AppCreate = z.object({
  name: z.string().trim().min(1).max(255),
  type: z.enum(APP_TYPES),
  app_store: details.optional(), mac_app_store: details.optional(), play_store: details.optional(), amazon: details.optional(),
  stripe: details.optional(), rc_billing: details.nullable().optional(), roku: details.nullable().optional(), paddle: details.nullable().optional(), galaxy: details.optional(),
});
const AppUpdate = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  app_store: details.optional(), mac_app_store: details.optional(), play_store: details.optional(), amazon: details.optional(),
  stripe: details.optional(), rc_billing: details.optional(), roku: details.optional(), paddle: details.optional(), galaxy: details.optional(),
});

/** The identifier field each store's details must carry (stored in `apps.bundle_id`). */
const ID_FIELD: Record<string, string> = { app_store: "bundle_id", mac_app_store: "bundle_id", play_store: "package_name", amazon: "package_name", galaxy: "package_name" };

/** Splits a store details object into the bundle/package id and the rest (credentials and settings, stored as given). */
function splitDetails(type: string, d: Record<string, unknown> | null | undefined) {
  const out: Record<string, unknown> = {};
  let id: string | undefined;
  for (const [k, v] of Object.entries(d ?? {})) {
    if (k === ID_FIELD[type]) { if (typeof v !== "string" || !v) throw paramError(`${type}.${k} must be a non-empty string.`, `${type}.${k}`); id = v; continue; }
    if (v !== undefined) out[k] = v;
  }
  return { id, rest: out };
}

/**
 * Checks the Amazon, Stripe, Paddle, Roku and Galaxy credential fields before they are stored (a pasted publishable key or a webhook secret in
 * the key field fails here, not on the first purchase). null clears a field and is always allowed.
 */
function checkStoreFields(type: string, rest: Record<string, unknown>) {
  const bad = (field: string, msg: string) => { throw paramError(`${type}.${field} ${msg}`, `${type}.${field}`); };
  const val = (k: string) => (rest[k] === undefined || rest[k] === null ? null : rest[k]);
  const text = (k: string, max = 500) => {
    const v = val(k);
    if (v === null) return null;
    if (typeof v !== "string" || !v.trim() || v.length > max) bad(k, "must be a non-empty string.");
    return (v as string).trim();
  };
  const bool = (k: string) => { const v = val(k); if (v !== null && typeof v !== "boolean") bad(k, "must be true or false."); };
  if (type === "app_store" || type === "mac_app_store") bool("allow_xcode_storekit1_receipts");
  if (type === "amazon") {
    text("shared_secret");
    const arn = text("sns_topic_arn", 256);
    if (arn && !/^arn:aws(-cn|-us-gov)?:sns:[a-z0-9-]+:\d{12}:[\w.-]+$/.test(arn)) bad("sns_topic_arn", "must be an SNS topic ARN such as arn:aws:sns:us-east-1:123456789012:topic.");
    bool("track_new_purchases");
  }
  if (type === "stripe") {
    // Set only by "Connect with Stripe" (services/stripe-connect.ts): an API body can never point an app at a connected account.
    for (const k of ["stripe_connect_account_id", "stripe_connect_mode", "stripe_connected"]) if (k in rest) bad(k, "is set by Connect with Stripe, not through the API.");
    const key = text("stripe_secret_key");
    if (key && /^pk_/.test(key)) bad("stripe_secret_key", "is a publishable key (pk_…). Use a restricted key (rk_…) or a secret key (sk_…).");
    if (key && !/^(rk|sk)_(live|test)_[A-Za-z0-9]+$/.test(key)) bad("stripe_secret_key", "must be a Stripe restricted key (rk_live_… or rk_test_…) or secret key (sk_…).");
    const whsec = text("stripe_webhook_secret");
    if (whsec && !/^whsec_[A-Za-z0-9+/=]+$/.test(whsec)) bad("stripe_webhook_secret", "must be the endpoint's signing secret (whsec_…).");
    const acct = text("stripe_account_id", 100);
    if (acct && !/^acct_[A-Za-z0-9]+$/.test(acct)) bad("stripe_account_id", "must be a Stripe account id (acct_…).");
    const src = val("app_user_id_source");
    if (src !== null && !["metadata", "customer_id", "anonymous"].includes(String(src))) bad("app_user_id_source", "must be metadata, customer_id or anonymous.");
    const mk = text("app_user_id_metadata_key", 40);
    if (mk && !/^[\w.-]+$/.test(mk)) bad("app_user_id_metadata_key", "must be a Stripe metadata key (letters, digits, _ . -; at most 40).");
    const reg = val("register_on");
    if (reg !== null && reg !== "invoice_paid" && reg !== "invoice_created") bad("register_on", "must be invoice_paid or invoice_created.");
    bool("track_new_purchases");
  }
  // Store commission programs (services/commission.ts): App Store Small Business Program and Amazon Small Business
  // Accelerator, as RevenueCat's entry and exit dates (an exit needs an entry; exit after entry; periods do not overlap).
  const programField = type === "app_store" || type === "mac_app_store" ? "small_business_program" : type === "amazon" ? "small_business_accelerator" : null;
  if (programField && rest[programField] !== undefined && rest[programField] !== null) {
    const v = rest[programField] as Record<string, unknown>;
    if (typeof v !== "object" || Array.isArray(v)) bad(programField, "must be an object { enrolled, periods }.");
    if (v.enrolled !== undefined && typeof v.enrolled !== "boolean") bad(`${programField}.enrolled`, "must be true or false.");
    const periods = v.periods === undefined ? [] : v.periods;
    if (!Array.isArray(periods) || periods.length > 10) bad(`${programField}.periods`, "must be a list of at most 10 { entry_date, exit_date } periods.");
    const day = /^\d{4}-\d{2}-\d{2}$/;
    const parsed = (periods as Array<Record<string, unknown>>).map((x, i) => {
      if (!x || typeof x !== "object") bad(`${programField}.periods[${i}]`, "must be { entry_date, exit_date }.");
      const entry = x.entry_date, exit = x.exit_date ?? null;
      if (typeof entry !== "string" || !day.test(entry) || Number.isNaN(Date.parse(entry))) bad(`${programField}.periods[${i}].entry_date`, "is required: a date such as 2024-01-01 (needed for an exit date too).");
      if (exit !== null && (typeof exit !== "string" || !day.test(exit) || Number.isNaN(Date.parse(exit)))) bad(`${programField}.periods[${i}].exit_date`, "must be a date such as 2025-06-30, or null while still enrolled.");
      if (exit !== null && (exit as string) <= (entry as string)) bad(`${programField}.periods[${i}].exit_date`, "must be after the entry date.");
      return { entry_date: entry as string, exit_date: exit as string | null };
    }).sort((a, b) => (a.entry_date < b.entry_date ? -1 : 1));
    for (let i = 1; i < parsed.length; i++) {
      const prev = parsed[i - 1]!;
      if (prev.exit_date === null || prev.exit_date > parsed[i]!.entry_date) bad(`${programField}.periods`, "must not overlap: each period must end before the next one starts.");
    }
    rest[programField] = { enrolled: v.enrolled !== false && parsed.length > 0, periods: parsed };
  }
  if (type === "paddle") {
    const key = text("paddle_api_key", 200);
    if (key && /^(live|test)_[a-z0-9]+$/.test(key)) bad("paddle_api_key", "is a client-side token (live_… or test_…). Use a server-side API key (pdl_live_apikey_… or pdl_sdbx_apikey_…) from Paddle → Developer tools → Authentication.");
    if (key && !PADDLE_KEY_RE.test(key)) bad("paddle_api_key", "must be a Paddle API key (pdl_live_apikey_… or pdl_sdbx_apikey_…, 69 characters).");
    const secret = text("paddle_webhook_secret", 200);
    if (secret && !/^pdl_ntfset_[A-Za-z0-9_]+$/.test(secret)) bad("paddle_webhook_secret", "must be the notification destination's secret key (pdl_ntfset_…).");
    const setting = text("paddle_notification_setting_id", 100);
    if (setting && !/^ntfset_[a-z0-9]+$/.test(setting)) bad("paddle_notification_setting_id", "must be a Paddle notification setting id (ntfset_…).");
    bool("paddle_is_sandbox");
    const src = val("app_user_id_source");
    if (src !== null && !["custom_data", "anonymous"].includes(String(src))) bad("app_user_id_source", "must be custom_data or anonymous.");
    const ck = text("app_user_id_custom_data_key", 40);
    if (ck && !/^[\w.-]+$/.test(ck)) bad("app_user_id_custom_data_key", "must be a custom_data key (letters, digits, _ . -; at most 40).");
    bool("track_new_purchases");
  }
  if (type === "roku") {
    if (typeof rest.roku_channel_id === "number") rest.roku_channel_id = String(rest.roku_channel_id);
    const key = text("roku_api_key", 100);
    if (key && !/^[A-Za-z0-9]{20,64}$/.test(key)) bad("roku_api_key", "must be the Roku Pay web services API key (letters and digits, from the Roku developer dashboard).");
    const ch = text("roku_channel_id", 20);
    if (ch && !/^[A-Za-z0-9_-]{1,20}$/.test(ch)) bad("roku_channel_id", "must be the channel id shown on the Roku channel page.");
    text("roku_channel_name", 30);
    bool("track_new_purchases");
  }
  if (type === "galaxy") {
    const id = text("galaxy_service_account_id", 100);
    if (id && !/^[\w.@:-]{4,100}$/.test(id)) bad("galaxy_service_account_id", "must be the service account id shown in Seller Portal → Assistance → API Service.");
    const pk = text("galaxy_service_account_private_key", 10_000);
    if (pk && !/PRIVATE KEY-----/.test(pk) && !/^[A-Za-z0-9+/=\s]{100,}$/.test(pk)) bad("galaxy_service_account_private_key", "must be the service account's private key file (-----BEGIN PRIVATE KEY-----).");
    const pub = text("galaxy_iap_public_key", 5_000);
    if (pub && !/PUBLIC KEY-----/.test(pub) && !/^[A-Za-z0-9+/=\s]{100,}$/.test(pub)) bad("galaxy_iap_public_key", "must be the IAP public key from Seller Portal (an RSA public key).");
    bool("track_new_purchases");
  }
}

/** Takes `notification_forward_url` out of the details: undefined = unchanged, null or "" = off, else an http(s) URL. */
function forwardUrl(rest: Record<string, unknown>): string | null | undefined {
  if (!("notification_forward_url" in rest)) return undefined;
  const v = rest.notification_forward_url;
  delete rest.notification_forward_url;
  if (v === null || v === "") return null;
  if (typeof v !== "string" || !/^https?:\/\/[^\s/]+/i.test(v.trim()) || v.length > 2048) throw paramError("notification_forward_url must be an http(s) URL.", "notification_forward_url");
  return v.trim();
}

const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

export function appRoutes(r: V2Router, deps: Deps) {
  const { db } = deps;
  const P = "/v2/projects/:project_id/apps";
  const find = async (projectId: string, id: string) => {
    const [a] = await db.select().from(schema.apps).where(and(eq(schema.apps.projectId, projectId), eq(schema.apps.id, id))).limit(1);
    if (!a) throw notFound("App");
    return a;
  };

  // The first In-App Purchase key saved on an App Store app imports Apple's last 180 days of notifications
  // (services/apple-history.ts): subscribers from before RevenueDot appear without waiting for their next renewal.
  const importHistoryOnFirstKey = async (row: typeof schema.apps.$inferSelect) => {
    if ((row.type !== "app_store" && row.type !== "mac_app_store") || !appleKeySet(row) || (await hasHistoryImport(db, row.id))) return;
    try { await queueAppleHistoryImport(deps, row, "key_saved"); } catch (e) { console.error(`queueing the history import of app ${row.id} failed`, e); }
  };

  r.get(P, scope("project_configuration:apps:read"), async (c) => {
    const rows = await db.select().from(schema.apps).where(eq(schema.apps.projectId, c.get("projectId")));
    return c.json(paginate(c, rows, (a) => a.id, (a) => a.createdAt.getTime(), appShape));
  });

  r.post(P, scope("project_configuration:apps:read_write"), async (c) => {
    const b = await body(c, AppCreate);
    const d = b[b.type as keyof typeof b] as Record<string, unknown> | null | undefined;
    const { id: bundleId, rest } = splitDetails(b.type, d);
    const fwd = forwardUrl(rest);
    checkStoreFields(b.type, rest);
    // Amazon and Stripe secrets are sealed in apps.secrets, never stored in credentials (services/store-secrets.ts).
    const secretUpdate = takeStoreSecrets(b.type, rest);
    for (const [k, v] of Object.entries(rest)) if (v === null) delete rest[k];
    if (ID_FIELD[b.type] && !bundleId) throw paramError(`${b.type}.${ID_FIELD[b.type]} is required for ${b.type} apps.`, `${b.type}.${ID_FIELD[b.type]}`);
    const sealed = storeSecretFields(b.type).length
      ? await sealStoreSecrets({ type: b.type, credentials: rest, secrets: null }, secretUpdate, await depsSecretKey(deps))
      : { secrets: null, secretHints: {}, credentials: rest };
    const [row] = await db.insert(schema.apps).values({
      id: newId("app", 8), projectId: c.get("projectId"), name: b.name, type: b.type, bundleId: bundleId ?? null,
      publicKey: `${KEY_PREFIX[b.type]}${randomKey()}`, credentials: sealed.credentials, secrets: sealed.secrets, secretHints: sealed.secretHints,
      notificationForwardUrl: fwd ?? null, createdAt: deps.now(),
    }).returning();
    await importHistoryOnFirstKey(row!);
    return c.json(appShape(row!), 201);
  });

  r.get(`${P}/:app_id`, scope("project_configuration:apps:read"), async (c) => c.json(appShape(await find(c.get("projectId"), c.req.param("app_id")))));

  r.post(`${P}/:app_id`, scope("project_configuration:apps:read_write"), async (c) => {
    const a = await find(c.get("projectId"), c.req.param("app_id"));
    const b = await body(c, AppUpdate);
    for (const t of APP_TYPES) if (t !== a.type && b[t as keyof typeof b] !== undefined) throw paramError(`${t} details can only be sent for ${t} apps.`, t);
    const { id: bundleId, rest } = splitDetails(a.type, b[a.type as keyof typeof b] as Record<string, unknown> | undefined);
    // RevenueDot extension: `notification_forward_url` (store notifications are copied there, e.g. to RevenueCat during a dual run).
    const fwd = forwardUrl(rest);
    checkStoreFields(a.type, rest);
    const secretUpdate = takeStoreSecrets(a.type, rest);
    if (a.type === "stripe" && stripeConnected(a) && (secretUpdate.stripe_secret_key || secretUpdate.stripe_webhook_secret)) {
      throw new V2Error(409, "resource_already_exists", "This app is connected with Stripe Connect. Disconnect it before adding a restricted key or a webhook signing secret.", "stripe.stripe_secret_key");
    }
    // null clears a credential; other values replace it.
    let credentials: Record<string, unknown> = { ...a.credentials };
    for (const [k, v] of Object.entries(rest)) { if (v === null) delete credentials[k]; else credentials[k] = v; }
    // Amazon and Stripe secrets are (re)sealed when one changes or one is still plain in credentials from before sealing.
    let sealed: { secrets: string | null; secretHints: Record<string, string> } | null = null;
    if (Object.keys(secretUpdate).length || storeSecretFields(a.type).some((f) => f in credentials)) {
      const s = await sealStoreSecrets({ type: a.type, credentials, secrets: a.secrets, secretHints: a.secretHints }, secretUpdate, await depsSecretKey(deps));
      credentials = s.credentials;
      sealed = { secrets: s.secrets, secretHints: s.secretHints };
    }
    // New credentials (or package name) are checked with the store on the next tick; a failing alert resolves only once the store accepts them.
    const recheck = bundleId || Object.keys(rest).some((k) => !k.startsWith("small_business_")) || Object.keys(secretUpdate).length ? { credentialsCheckedAt: null } : {};
    const [row] = await db.update(schema.apps).set({ ...(b.name ? { name: b.name } : {}), ...(bundleId ? { bundleId } : {}), ...(fwd !== undefined ? { notificationForwardUrl: fwd } : {}), credentials, ...(sealed ?? {}), ...recheck })
      .where(and(eq(schema.apps.projectId, a.projectId), eq(schema.apps.id, a.id))).returning();
    if (!appleKeySet(a)) await importHistoryOnFirstKey(row!);
    return c.json(appShape(row!));
  });

  // Deleting an app deletes its products (and their entitlement/package links); purchases keep their history.
  r.delete(`${P}/:app_id`, scope("project_configuration:apps:read_write"), async (c) => {
    const a = await find(c.get("projectId"), c.req.param("app_id"));
    await db.delete(schema.apps).where(and(eq(schema.apps.projectId, a.projectId), eq(schema.apps.id, a.id)));
    return c.json({ object: "app", id: a.id, deleted_at: deps.now().getTime() });
  });

  // The app's current key first, then its legacy keys (still accepted, for builds that ship them).
  const keyShapes = (a: typeof schema.apps.$inferSelect) => [a.publicKey, ...(a.legacyPublicKeys ?? [])].map((key, i) => ({
    object: "public_api_key" as const, id: i ? legacyKeyId(a.id, key) : `pk_${a.id}`, key, environment: a.type === "test_store" ? "sandbox" : "production",
    app_id: a.id, created_at: a.createdAt.getTime(), legacy: i > 0,
  }));

  r.get(`${P}/:app_id/public_api_keys`, scope("project_configuration:apps:read"), async (c) => {
    const a = await find(c.get("projectId"), c.req.param("app_id"));
    return c.json(listOf(c, keyShapes(a), null));
  });

  // Issues a new SDK key for new builds. The key it replaces stays valid as a legacy key, so builds in users' hands keep working.
  r.post(`${P}/:app_id/public_api_keys`, scope("project_configuration:apps:read_write"), async (c) => {
    const a = await find(c.get("projectId"), c.req.param("app_id"));
    const key = `${KEY_PREFIX[a.type] ?? ""}${randomKey()}`;
    const [row] = await db.update(schema.apps).set({ publicKey: key, legacyPublicKeys: legacyKeysAfter(a, key) })
      .where(and(eq(schema.apps.id, a.id), eq(schema.apps.publicKey, a.publicKey))).returning();
    if (!row) throw conflict("The app's key changed while this request ran. Try again.");
    return c.json(keyShapes(row)[0], 201);
  });
}


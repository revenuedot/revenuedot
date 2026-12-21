import { sql } from "drizzle-orm";
import { bigint, boolean, doublePrecision, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, type AnyPgColumn } from "drizzle-orm/pg-core";

const ts = (n: string) => timestamp(n, { withTimezone: true, mode: "date" });
const created = () => ts("created_at").notNull().defaultNow();

/** A project groups apps across stores that share one catalog and one set of customers. */
export const projects = pgTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** What happens when a receipt already owned by another non-anonymous user is posted. */
  transferBehavior: text("transfer_behavior").notNull().default("transfer"),
  sandboxTransferBehavior: text("sandbox_transfer_behavior"),
  /** Customer Center configuration (appearance, screens, support, localization) merged over the built-in default. */
  customerCenter: jsonb("customer_center").$type<Record<string, unknown>>(),
  /** Refund Control settings: { default_preference, customer_consented } (prd/lifecycle/PRD.md). */
  refundSettings: jsonb("refund_settings").$type<{ default_preference?: string; customer_consented?: boolean }>(),
  /** Who may unlock entitlements and in-app currency with sandbox purchases: "anybody", "allowlist" or "nobody" (prd/project-settings). */
  sandboxTestingAccess: text("sandbox_testing_access").notNull().default("anybody"),
  /** App user ids allowed to test when `sandboxTestingAccess` is "allowlist". */
  sandboxTesters: text("sandbox_testers").array().notNull().default(sql`'{}'::text[]`),
  /** The project's owner; only they may transfer ownership. Null on projects whose owner left (any admin may then). */
  ownerUserId: text("owner_user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  /** Brand: colour and gradient presets for the colour pickers and the SDK's `ui_config.app.colors`. */
  brand: jsonb("brand").$type<{ color_presets?: unknown[]; gradient_presets?: unknown[] }>(),
  /** Auth (prd/auth): { enabled, allow_anonymous }. */
  authSettings: jsonb("auth_settings").$type<{ enabled?: boolean; allow_anonymous?: boolean }>(),
  /** What RevenueDot AI may do here (prd/ai-assistant/PRD.md): "read_write" (writes ask first), "read_only" or "disabled". */
  aiAccess: text("ai_access").notNull().default("read_write"),
  /** When an admin hid the first-sale card on the Overview. */
  firstSaleDismissedAt: ts("first_sale_dismissed_at"),
  /** Benchmarks (prd/attribution-benchmarks-insights, RevenueDot Cloud only): the project shares anonymized values. Off by default. */
  benchmarksShare: boolean("benchmarks_share").notNull().default(false),
  /** The app's category for its benchmark peer group ("health_fitness" …), chosen by an admin. */
  benchmarksCategory: text("benchmarks_category"),
  benchmarksSharedAt: ts("benchmarks_shared_at"),
  /** Payment recovery settings (prd/payment-recovery/PRD.md): { enabled, steps, window_days, include_sandbox, sender_name }. */
  recoverySettings: jsonb("recovery_settings").$type<Record<string, unknown>>(),
  /**
   * A move between servers (prd/moves-export/PRD.md): "incoming" (target, being copied in), "paused" (source, writes wait
   * during the last copy), "forwarded" (source, every request goes to `movedToUrl`), or null.
   */
  moveState: text("move_state"),
  movedToUrl: text("moved_to_url"),
  moveUpdatedAt: ts("move_updated_at"),
  /** When this project was copied in from another RevenueDot server; Cloud billing ignores revenue recorded before it. */
  movedInAt: ts("moved_in_at"),
  movedInFrom: text("moved_in_from"),
  /** The first RevenueCat customer import (POST /v2/projects/{id}/import/customers); onboarding emails switch to the migration path. */
  rcImportAt: ts("rc_import_at"),
  createdAt: created(),
});

/** One app per store. `publicKey` is what the SDK sends as its API key (appl_, goog_, rcb_, test_ ...). */
export const apps = pgTable("apps", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  type: text("type").notNull(),
  bundleId: text("bundle_id"),
  publicKey: text("public_key").notNull(),
  /**
   * Earlier SDK keys that still authenticate, newest first: the key an app had before a new one was issued
   * (POST /v2/projects/{id}/apps/{app}/public_api_keys) or before an imported key replaced it. Builds already in users'
   * hands keep working while new builds ship `publicKey`.
   */
  legacyPublicKeys: text("legacy_public_keys").array().notNull().default(sql`'{}'::text[]`),
  /** Store settings that are not secret: key ids, issuer ids, bundle ids, options. Every secret lives sealed in `secrets`. */
  credentials: jsonb("credentials").$type<Record<string, unknown>>().notNull().default({}),
  /**
   * Every store secret (App Store .p8 keys, Play service account, shared secrets, Stripe, Paddle, Roku and Galaxy keys),
   * sealed with AES-GCM like integration secrets (services/secrets.ts, migration 0041); `secretHints` is what the dashboard
   * may show (set, a Stripe key's mode and last four, a service account's client_email).
   */
  secrets: text("secrets"),
  secretHints: jsonb("secret_hints").$type<Record<string, string>>().notNull().default({}),
  notificationForwardUrl: text("notification_forward_url"),
  /** Last notification that was processed for a purchase we know (what "Ready" in setup health means). */
  lastNotificationAt: ts("last_notification_at"),
  /** Google Play: when the daily voided-purchases scan last ran for this app. */
  voidedPurchasesCheckedAt: ts("voided_purchases_checked_at"),
  /** Whether the store accepted the credentials the last time we knew: "ok", "failing", or null (not checked yet). */
  credentialsStatus: text("credentials_status"),
  credentialsError: text("credentials_error"),
  credentialsCheckedAt: ts("credentials_checked_at"),
  /** App Store apps: Apple Retention Messaging configuration (messages, defaults, real-time rules); see services/retention.ts. */
  retentionMessaging: jsonb("retention_messaging").$type<Record<string, unknown>>(),
  createdAt: created(),
}, (t) => [uniqueIndex("apps_public_key").on(t.publicKey), index("apps_project").on(t.projectId), index("apps_legacy_public_keys").using("gin", t.legacyPublicKeys)]);

/** Secret API keys (sk_...) for the REST API. Only the hash is stored. */
export const apiKeys = pgTable("api_keys", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  version: integer("version").notNull().default(2),
  hash: text("hash").notNull(),
  prefix: text("prefix").notNull(),
  permissions: jsonb("permissions").$type<string[]>().notNull().default([]),
  lastUsedAt: ts("last_used_at"),
  /** OAuth keys (routes/oauth.ts): who granted the key, and to which client (Account settings → Security). */
  createdByUserId: text("created_by_user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  oauthClientId: text("oauth_client_id").references((): AnyPgColumn => oauthClients.id, { onDelete: "set null" }),
  createdAt: created(),
}, (t) => [uniqueIndex("api_keys_hash").on(t.hash), index("api_keys_created_by").on(t.createdByUserId)]);

/**
 * Subscriber access tokens from `POST /v2/projects/{id}/apps/{id}/authenticate`: short-lived, bound to one app and one app
 * user id, stored only as a SHA-256 hash. The SDK endpoints accept them in place of the app's public key.
 */
export const subscriberTokens = pgTable("subscriber_tokens", {
  hash: text("hash").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull().references(() => apps.id, { onDelete: "cascade" }),
  appUserId: text("app_user_id").notNull(),
  expiresAt: ts("expires_at").notNull(),
  /** The Auth sign-in session that issued this token (prd/auth); revoking the session deletes its tokens. */
  sessionId: text("session_id").references((): AnyPgColumn => identitySessions.id, { onDelete: "cascade" }),
  createdAt: created(),
}, (t) => [index("subscriber_tokens_expiry").on(t.expiresAt)]);

export const products = pgTable("products", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull().references(() => apps.id, { onDelete: "cascade" }),
  storeIdentifier: text("store_identifier").notNull(),
  type: text("type").notNull().default("subscription"),
  displayName: text("display_name"),
  /** ISO 8601 period for subscriptions (P1W, P1M, P1Y); used by the Test Store and MRR normalisation. */
  duration: text("duration"),
  /** Test Store price (what the SDK shows for Test Store products); amount in micros of `test_store_price_currency`. */
  testStorePriceMicros: bigint("test_store_price_micros", { mode: "number" }),
  testStorePriceCurrency: text("test_store_price_currency"),
  state: text("state").notNull().default("active"),
  createdAt: created(),
}, (t) => [uniqueIndex("products_app_store_id").on(t.appId, t.storeIdentifier)]);

/**
 * Test Store prices by currency (RevenueCat's `…/products/{id}/test_store_prices` and `…/prices`), one row per currency.
 * The product's `test_store_price_*` columns stay the default price: always one of these rows, used for
 * `indicative_price` and when no price matches the customer's currency (apps/server/src/services/test-store-prices.ts).
 */
export const productPrices = pgTable("product_prices", {
  id: text("id").primaryKey(),
  productId: text("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  currency: text("currency").notNull(),
  amountMicros: bigint("amount_micros", { mode: "number" }).notNull(),
  createdAt: created(),
}, (t) => [uniqueIndex("product_prices_currency").on(t.productId, t.currency)]);

/** One store price in one territory (App Store territory `USA`, Google Play region `US`), amount in micros of `currency`. */
export interface StorePrice { territory: string; currency: string; amount_micros: number }

/**
 * What the store has for each product of an app, as last read (prd/catalog/PRD.md "Store prices and status"): type,
 * period, the store's state, the base price and every territory's price. Replaced as a whole on each refresh.
 */
export const storeListings = pgTable("store_listings", {
  appId: text("app_id").notNull().references(() => apps.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  storeIdentifier: text("store_identifier").notNull(),
  type: text("type").notNull(),
  displayName: text("display_name"),
  duration: text("duration"),
  /** The store's own state: APPROVED, READY_TO_SUBMIT … (App Store), ACTIVE, DRAFT, INACTIVE (Google Play). */
  storeState: text("store_state"),
  groupId: text("group_id"),
  groupName: text("group_name"),
  /** The store's id for the product: the App Store Connect subscription or in-app purchase id, the Play product id. */
  storeRef: text("store_ref"),
  baseTerritory: text("base_territory"),
  baseCurrency: text("base_currency"),
  basePriceMicros: bigint("base_price_micros", { mode: "number" }),
  prices: jsonb("prices").$type<StorePrice[]>().notNull().default([]),
  /** Whether the product editor can change this product's prices (Google Play one-time products cannot). */
  editable: boolean("editable").notNull().default(true),
  note: text("note"),
  refreshedAt: ts("refreshed_at").notNull(),
}, (t) => [primaryKey({ columns: [t.appId, t.storeIdentifier] }), index("store_listings_project").on(t.projectId)]);

/** The last price refresh of each app: when, whether it worked, and the store's error when it did not. */
export const storeListingSyncs = pgTable("store_listing_syncs", {
  appId: text("app_id").primaryKey().references(() => apps.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  status: text("status").notNull(),
  error: text("error"),
  itemCount: integer("item_count").notNull().default(0),
  refreshedAt: ts("refreshed_at").notNull(),
}, (t) => [index("store_listing_syncs_project").on(t.projectId)]);

/**
 * A product editor file (prd/catalog/PRD.md "Product editor"): the uploaded CSV, its validation, and the commit to the
 * store. `status`: invalid, ready, committing, committed, partially_committed, failed, discarded.
 */
/**
 * Where an App Store edit's products are sold, chosen by the user (never inferred from price rows): every current
 * territory minus `exclude`, or exactly `territories`; whether territories Apple adds later join; and whether existing
 * products of the file get it too.
 */
export interface ProductEditAvailability { mode: "all" | "selected"; territories?: string[]; exclude?: string[]; available_in_new_territories: boolean; include_existing?: boolean }
export interface ProductEditOptions { preserve_current_price?: boolean; availability?: ProductEditAvailability | null }
export interface ProductEditStep { status: "pending" | "succeeded" | "failed"; error?: string | null; note?: string | null; territories?: number; added?: string[]; removed?: string[]; available_in_new_territories?: boolean; at?: number }
/** One product of an App Store edit: whether the file creates it, and its create and availability steps. */
export interface ProductEditSteps { new: boolean; /** The product's first line in the file. */ line?: number; create?: ProductEditStep; availability?: ProductEditStep }

export const productEdits = pgTable("product_edits", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull().references(() => apps.id, { onDelete: "cascade" }),
  store: text("store").notNull(),
  status: text("status").notNull(),
  fileName: text("file_name").notNull(),
  csv: text("csv").notNull(),
  errors: jsonb("errors").$type<{ line: number | null; message: string }[]>().notNull().default([]),
  warnings: jsonb("warnings").$type<{ line: number | null; message: string }[]>().notNull().default([]),
  summary: jsonb("summary").$type<Record<string, number>>().notNull().default({}),
  options: jsonb("options").$type<ProductEditOptions>().notNull().default({}),
  /** Store ids of products this edit created, so a retry never creates one twice. */
  created: jsonb("created").$type<Record<string, string>>().notNull().default({}),
  /** App Store: the create and availability steps of each product of the file, by store identifier (prices are the rows). */
  steps: jsonb("steps").$type<Record<string, ProductEditSteps>>().notNull().default({}),
  createdBy: text("created_by"),
  lockedUntil: ts("locked_until"),
  committedAt: ts("committed_at"),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [index("product_edits_project").on(t.projectId, t.createdAt)]);

/** One change of a product editor file: a price in one territory, or one territory's price of a new product. */
export const productEditRows = pgTable("product_edit_rows", {
  editId: text("edit_id").notNull().references(() => productEdits.id, { onDelete: "cascade" }),
  idx: integer("idx").notNull(),
  /** price_change or new_product. */
  kind: text("kind").notNull(),
  line: integer("line"),
  storeIdentifier: text("store_identifier").notNull(),
  territory: text("territory").notNull(),
  currency: text("currency").notNull(),
  oldMicros: bigint("old_micros", { mode: "number" }),
  newMicros: bigint("new_micros", { mode: "number" }).notNull(),
  /** New products: { type, duration, display_name, group }. */
  product: jsonb("product").$type<Record<string, string | null>>(),
  /** pending, succeeded, failed. */
  status: text("status").notNull().default("pending"),
  error: text("error"),
  attempts: integer("attempts").notNull().default(0),
  updatedAt: ts("updated_at"),
}, (t) => [primaryKey({ columns: [t.editId, t.idx] })]);

export const entitlements = pgTable("entitlements", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  lookupKey: text("lookup_key").notNull(),
  displayName: text("display_name").notNull(),
  state: text("state").notNull().default("active"),
  createdAt: created(),
}, (t) => [uniqueIndex("entitlements_lookup").on(t.projectId, t.lookupKey)]);

export const entitlementProducts = pgTable("entitlement_products", {
  entitlementId: text("entitlement_id").notNull().references(() => entitlements.id, { onDelete: "cascade" }),
  productId: text("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.entitlementId, t.productId] })]);

export const offerings = pgTable("offerings", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  lookupKey: text("lookup_key").notNull(),
  displayName: text("display_name").notNull(),
  isCurrent: boolean("is_current").notNull().default(false),
  metadata: jsonb("metadata").$type<Record<string, unknown> | null>(),
  state: text("state").notNull().default("active"),
  createdAt: created(),
}, (t) => [uniqueIndex("offerings_lookup").on(t.projectId, t.lookupKey)]);

export const packages = pgTable("packages", {
  id: text("id").primaryKey(),
  offeringId: text("offering_id").notNull().references(() => offerings.id, { onDelete: "cascade" }),
  lookupKey: text("lookup_key").notNull(),
  displayName: text("display_name").notNull(),
  position: integer("position").notNull().default(0),
  createdAt: created(),
}, (t) => [uniqueIndex("packages_lookup").on(t.offeringId, t.lookupKey)]);

export const packageProducts = pgTable("package_products", {
  packageId: text("package_id").notNull().references(() => packages.id, { onDelete: "cascade" }),
  productId: text("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
  eligibilityCriteria: text("eligibility_criteria").notNull().default("all"),
}, (t) => [primaryKey({ columns: [t.packageId, t.productId] })]);

/** A customer. `id` is internal; the first app user id seen is `originalAppUserId`. */
export const customers = pgTable("customers", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  originalAppUserId: text("original_app_user_id").notNull(),
  firstSeen: ts("first_seen").notNull().defaultNow(),
  lastSeen: ts("last_seen").notNull().defaultNow(),
  lastSeenAppVersion: text("last_seen_app_version"),
  lastSeenPlatform: text("last_seen_platform"),
  lastSeenCountry: text("last_seen_country"),
  /** SDK headers of the customer's last request: X-Version, X-Platform-Flavor, X-Platform-Version, X-Client-Build-Version. */
  lastSeenSdkVersion: text("last_seen_sdk_version"),
  lastSeenSdkFlavor: text("last_seen_sdk_flavor"),
  lastSeenPlatformVersion: text("last_seen_platform_version"),
  lastSeenAppBuild: text("last_seen_app_build"),
  originalApplicationVersion: text("original_application_version"),
  originalPurchaseDate: ts("original_purchase_date"),
  /** Offering forced for this customer by the REST API (overrides the current offering). */
  offeringOverrideId: text("offering_override_id"),
}, (t) => [index("customers_project").on(t.projectId, t.lastSeen, t.id), index("customers_project_first_seen").on(t.projectId, t.firstSeen, t.id), index("customers_project_id").on(t.projectId, t.id),
  // Customers whose app called RevenueDot (imports leave the SDK fields empty): the lifecycle emails count them to tell a shipped app update from a test build.
  index("customers_project_sdk_seen").on(t.projectId).where(sql`${t.lastSeenSdkVersion} IS NOT NULL`)]);

/** Every app user id that points at a customer (the original id is an alias too). */
export const customerAliases = pgTable("customer_aliases", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appUserId: text("app_user_id").notNull(),
  customerId: text("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  createdAt: created(),
}, (t) => [primaryKey({ columns: [t.projectId, t.appUserId] }), index("aliases_customer").on(t.customerId)]);

export const customerAttributes = pgTable("customer_attributes", {
  customerId: text("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  key: text("key").notNull(),
  value: text("value"),
  updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
}, (t) => [primaryKey({ columns: [t.customerId, t.key] })]);

/**
 * First-class attribution (prd/attribution-benchmarks-insights §1): one row per customer, rebuilt from the reserved
 * attribution attributes ($mediaSource, $campaign … $appleAds*, partner ids) whenever one changes. Apple Search Ads ids
 * are kept in *_id; the names come from the project's Apple Search Ads connection when it has loaded them.
 */
export const customerAttribution = pgTable("customer_attribution", {
  customerId: text("customer_id").primaryKey().references(() => customers.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  mediaSource: text("media_source"),
  campaign: text("campaign"),
  campaignId: text("campaign_id"),
  adGroup: text("ad_group"),
  adGroupId: text("ad_group_id"),
  ad: text("ad"),
  adId: text("ad_id"),
  keyword: text("keyword"),
  keywordId: text("keyword_id"),
  creative: text("creative"),
  claimType: text("claim_type"),
  conversionType: text("conversion_type"),
  attributionCountry: text("attribution_country"),
  /** Attribution partners' device ids: { appsflyer_id, adjust_id, branch_id, kochava_device_id, singular_device_id, tenjin_id, airbridge_device_id }. */
  partnerIds: jsonb("partner_ids").$type<Record<string, string>>().notNull().default({}),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [index("customer_attribution_media").on(t.projectId, t.mediaSource), index("customer_attribution_campaign").on(t.projectId, t.campaign)]);

/** Current state of one subscription chain (Apple original transaction id, Google purchase token). */
export const subscriptions = pgTable("subscriptions", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  customerId: text("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  appId: text("app_id").references(() => apps.id, { onDelete: "set null" }),
  store: text("store").notNull(),
  /** Stable store key for the chain: Apple original_transaction_id, Google purchase token, or a promotional id. */
  storeKey: text("store_key").notNull(),
  productIdentifier: text("product_identifier").notNull(),
  productPlanIdentifier: text("product_plan_identifier"),
  isSandbox: boolean("is_sandbox").notNull().default(false),
  purchaseDate: ts("purchase_date").notNull(),
  originalPurchaseDate: ts("original_purchase_date").notNull(),
  expiresDate: ts("expires_date"),
  periodType: text("period_type").notNull().default("normal"),
  ownershipType: text("ownership_type").notNull().default("PURCHASED"),
  unsubscribeDetectedAt: ts("unsubscribe_detected_at"),
  billingIssuesDetectedAt: ts("billing_issues_detected_at"),
  gracePeriodExpiresDate: ts("grace_period_expires_date"),
  refundedAt: ts("refunded_at"),
  autoResumeDate: ts("auto_resume_date"),
  storeTransactionId: text("store_transaction_id"),
  originalTransactionId: text("original_transaction_id"),
  priceAmount: doublePrecision("price_amount"),
  priceCurrency: text("price_currency"),
  priceUsd: doublePrecision("price_usd"),
  /** Tax inside `price_amount` as the store reported it for this period (Stripe), so a sale recorded from this row keeps it. */
  priceTax: doublePrecision("price_tax"),
  countryCode: text("country_code"),
  autoRenewProductId: text("auto_renew_product_id"),
  /** Promotional grants: the entitlement they unlock. */
  entitlementIdentifier: text("entitlement_identifier"),
  /** Why auto-renew is off when the store says more than "the customer turned it off": PRICE_INCREASE, DEVELOPER_INITIATED, BILLING_ERROR. */
  cancelReason: text("cancel_reason"),
  /** Price increase consent: "pending" (consent required, no answer yet), "accepted", or null (none outstanding). */
  priceIncreaseStatus: text("price_increase_status"),
  /** Set when EXPIRATION was recorded for the current period; cleared on renewal. */
  expiredEventAt: ts("expired_event_at"),
  /** Offering identifier the SDK sent with the purchase (presented_offering_identifier); the first one seen stays. */
  presentedOfferingId: text("presented_offering_id"),
  /** Google Play: the customer's answer to the cancel survey (`cancelSurveyResult.reason`), for the cancel reasons chart. */
  cancelSurveyReason: text("cancel_survey_reason"),
  /** Offer of the current period: free_trial, introductory, promotional, offer_code, win_back or unspecified (null: none). */
  offerType: text("offer_type"),
  /** The store's offer id (Apple offerIdentifier, Google offerId). */
  offerId: text("offer_id"),
  /** App Store: the win-back offers Apple says this customer may redeem (renewal info `eligibleWinBackOfferIds`), best first. */
  eligibleWinBackOfferIds: jsonb("eligible_win_back_offer_ids").$type<string[]>(),
  /** When `eligibleWinBackOfferIds` was last read from Apple. */
  winBackOffersAt: ts("win_back_offers_at"),
  /**
   * The store's own time for the state stored here (Stripe: the paying invoice's `created`; App Store: the signed
   * transaction's `signedDate`), null when the store gives none. A request whose version is older never replaces the
   * period it read (services/purchases.ts applySubscription).
   */
  storeVersion: ts("store_version"),
  /**
   * How many times each event-producing state flipped (auto-renew on/off, billing issue, refund, pause, product or
   * scheduled product, price-increase consent, owner). Bumped by the same UPDATE that writes the state, so two requests
   * applying one change get the same number: it is the last part of that change's event `dedup_key`.
   */
  unsubscribeFlips: integer("unsubscribe_flips").notNull().default(0),
  billingFlips: integer("billing_flips").notNull().default(0),
  refundFlips: integer("refund_flips").notNull().default(0),
  pauseFlips: integer("pause_flips").notNull().default(0),
  productFlips: integer("product_flips").notNull().default(0),
  priceIncreaseFlips: integer("price_increase_flips").notNull().default(0),
  ownerFlips: integer("owner_flips").notNull().default(0),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  /**
   * When the App Store reconcile (services/apple-history.ts) last read this chain from Apple because its period ended with
   * no word from Apple. A chain is read again only after a later period ends the same way.
   */
  storeCheckedAt: ts("store_checked_at"),
  /**
   * App Store: when Apple stopped retrying the failed renewal (the chain is EXPIRED after billing retry, Apple status 2),
   * null while Apple still retries it (status 3 or 4) or no renewal failed. `billing_issues_detected_at` stays set either
   * way (RevenueCat reports both as a billing error); this tells "in billing retry" from "expired". A new period clears it.
   */
  billingRetryEndedAt: ts("billing_retry_ended_at"),
}, (t) => [uniqueIndex("subscriptions_store_key").on(t.projectId, t.store, t.storeKey), index("subscriptions_customer").on(t.customerId), index("subscriptions_project_updated").on(t.projectId, t.updatedAt, t.id),
  // The App Store reconcile's candidates: production App Store chains by the end of their period.
  index("subscriptions_apple_expiry").on(t.expiresDate).where(sql`${t.store} IN ('app_store', 'mac_app_store') AND ${t.isSandbox} = false`),
  // A chain by any of its transactions (imported-chain adoption, which a history replay runs for every notification).
  index("subscriptions_store_tx").on(t.projectId, t.store, t.storeTransactionId),
  // A chain by its original transaction id (the daily App Store audit's duplicate and missing-chain checks).
  index("subscriptions_original_tx").on(t.projectId, t.store, t.originalTransactionId),
  // Periods an App Store history replay wrote and has not settled yet (expired_event_at = the epoch: services/expiration.ts).
  index("subscriptions_replay_pending").on(t.appId).where(sql`${t.expiredEventAt} = '1970-01-01T00:00:00Z'::timestamptz`)]);

export const nonSubscriptions = pgTable("non_subscriptions", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  customerId: text("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  appId: text("app_id").references(() => apps.id, { onDelete: "set null" }),
  store: text("store").notNull(),
  productIdentifier: text("product_identifier").notNull(),
  storeTransactionId: text("store_transaction_id").notNull(),
  isSandbox: boolean("is_sandbox").notNull().default(false),
  isConsumable: boolean("is_consumable").notNull().default(false),
  /** PURCHASED, or FAMILY_SHARED for a family member's copy of an App Store non-consumable (a $0 sale; the row keeps Apple's price). */
  ownershipType: text("ownership_type").notNull().default("PURCHASED"),
  purchaseDate: ts("purchase_date").notNull(),
  refundedAt: ts("refunded_at"),
  priceAmount: doublePrecision("price_amount"),
  priceCurrency: text("price_currency"),
  priceUsd: doublePrecision("price_usd"),
  countryCode: text("country_code"),
  /** Offering identifier the SDK sent with the purchase (presented_offering_identifier). */
  presentedOfferingId: text("presented_offering_id"),
  /** As on subscriptions: refund and owner flips, the last part of a refund, reversal or transfer event's `dedup_key`. */
  refundFlips: integer("refund_flips").notNull().default(0),
  ownerFlips: integer("owner_flips").notNull().default(0),
  /** As on subscriptions: the store's time for the stored state (App Store signedDate); an older one never replaces it. */
  storeVersion: ts("store_version"),
}, (t) => [uniqueIndex("non_subs_store_tx").on(t.projectId, t.store, t.storeTransactionId), index("non_subs_customer").on(t.customerId)]);

/** Every billing event (purchase, renewal, refund) for revenue charts and the transaction feed. */
export const transactions = pgTable("transactions", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  customerId: text("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  appId: text("app_id"),
  store: text("store").notNull(),
  storeTransactionId: text("store_transaction_id").notNull(),
  productIdentifier: text("product_identifier").notNull(),
  kind: text("kind").notNull(),
  isSandbox: boolean("is_sandbox").notNull().default(false),
  purchasedAt: ts("purchased_at").notNull(),
  expiresAt: ts("expires_at"),
  revenueUsd: doublePrecision("revenue_usd").notNull().default(0),
  priceAmount: doublePrecision("price_amount"),
  priceCurrency: text("price_currency"),
  countryCode: text("country_code"),
  /**
   * Tax inside `price_amount` (same currency) as the store reported it (Stripe, Paddle, Google orders), with
   * `tax_source` 'store'. Null when the store reported none: readers estimate it from the country (core tax.ts).
   */
  taxAmount: doublePrecision("tax_amount"),
  taxSource: text("tax_source"),
  /** Offer used for this transaction (see subscriptions.offerType) and the store's offer id. */
  offerType: text("offer_type"),
  offerId: text("offer_id"),
  /** "import" for rows written by a RevenueCat import (history, not a live sale); null for everything RevenueDot saw happen. */
  source: text("source"),
  /**
   * Which refund or reversal of the sale this row is: a refund taken back and refunded again is a second refund row.
   * The purchase's `refund_flips` after the change (0 for sales and for rows from before migration 0051).
   */
  occurrence: integer("occurrence").notNull().default(0),
  /** When RevenueDot recorded the row (incremental data exports read this; rows from before migration 0013 carry its run time). */
  createdAt: created(),
}, (t) => [uniqueIndex("transactions_store_tx_occurrence").on(t.projectId, t.store, t.storeTransactionId, t.kind, t.occurrence), index("transactions_time").on(t.projectId, t.purchasedAt), index("transactions_project_created").on(t.projectId, t.createdAt, t.id), index("transactions_customer").on(t.customerId, t.purchasedAt),
  // Onboarding emails (services/journeys.ts) find a project's first and last live sale and first test purchase from these
  // without reading imported history: each lookup stops at its first row.
  index("transactions_live_sales").on(t.projectId, t.createdAt).where(sql`${t.source} IS NULL AND NOT ${t.isSandbox} AND ${t.revenueUsd} > 0 AND ${t.kind} IN ('purchase', 'renewal', 'one_time')`),
  index("transactions_sandbox").on(t.projectId, t.createdAt).where(sql`${t.isSandbox}`)]);

/** Customer lifecycle events; the source for webhooks and the customer history timeline (paged newest first on events_customer_time). */
export const events = pgTable("events", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  customerId: text("customer_id").references(() => customers.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  environment: text("environment").notNull(),
  appId: text("app_id"),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  eventTimestampMs: bigint("event_timestamp_ms", { mode: "number" }).notNull(),
  createdAt: created(),
  /**
   * One real-world change, one event. Sales: `<type>:<webhook store>:<transaction id>` (services/events.ts saleEventKey;
   * a database trigger fills it on live inserts that leave it out, migration 0051). Other lifecycle events: the type, the
   * chain and the flip count of the state that changed (services/purchases.ts lifecycleKey). Two requests recording the
   * same change insert one row; the other insert does nothing and queues no webhooks.
   */
  dedupKey: text("dedup_key"),
}, (t) => [index("events_project_time").on(t.projectId, t.eventTimestampMs), index("events_customer_time").on(t.customerId, t.eventTimestampMs, t.id), index("events_project_created").on(t.projectId, t.createdAt, t.id),
  uniqueIndex("events_dedup").on(t.projectId, t.dedupKey).where(sql`${t.dedupKey} IS NOT NULL`)]);

export const webhooks = pgTable("webhooks", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  url: text("url").notNull(),
  authorizationHeader: text("authorization_header"),
  signingSecret: text("signing_secret").notNull(),
  environment: text("environment").notNull().default("both"),
  appId: text("app_id"),
  eventTypes: jsonb("event_types").$type<string[] | null>(),
  enabled: boolean("enabled").notNull().default(true),
  /** Delivery attempts in a row that failed; 0 after any success. 5 or more opens a "webhook failing" alert. */
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  lastError: text("last_error"),
  createdAt: created(),
});

export const webhookDeliveries = pgTable("webhook_deliveries", {
  id: text("id").primaryKey(),
  webhookId: text("webhook_id").notNull().references(() => webhooks.id, { onDelete: "cascade" }),
  eventId: text("event_id").notNull().references(() => events.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
  responseStatus: integer("response_status"),
  responseMs: integer("response_ms"),
  lastError: text("last_error"),
  /** Every attempt (newest last, at most 10): time, HTTP status, latency, error, the response's first 4 KB (scrubbed) and the signature sent. Cleared after 30 days. */
  attemptLog: jsonb("attempt_log").$type<DeliveryAttempt[]>().notNull().default([]),
  createdAt: created(),
}, (t) => [index("deliveries_due").on(t.status, t.nextAttemptAt), uniqueIndex("deliveries_unique").on(t.webhookId, t.eventId),
  index("deliveries_attempt_log_age").on(t.createdAt).where(sql`${t.attemptLog} <> '[]'::jsonb`)]);

/** One delivery attempt, kept on webhook and integration deliveries for the delivery details drawer. */
export interface DeliveryAttempt {
  /** When the request was sent (ms). */
  at: number;
  status: number | null;
  ms: number | null;
  error: string | null;
  /** The first 4,096 characters of the answer, with the delivery's secrets and bearer tokens replaced. */
  response_body: string | null;
  /** Webhooks: the X-RevenueDot-Webhook-Signature header of this attempt (also sent as X-RevenueCat-Webhook-Signature; re-signed every time). */
  signature?: string | null;
  /** Integrations: method and URL of each request, credentials removed. */
  request?: string | null;
}

/** Dashboard users. */
export const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  name: text("name"),
  passwordHash: text("password_hash"),
  /** RevenueDot Cloud plan for this account, copied from billing_accounts: none (building, no card), pro or enterprise. */
  plan: text("plan").notNull().default("none"),
  /** When the user proved they read this inbox (verification link, password reset or invite). Cloud gates secret keys and invites on it. */
  emailVerifiedAt: ts("email_verified_at"),
  /** Alert emails (failing notifications, webhooks, store credentials) for projects this user administers. */
  alertEmails: boolean("alert_emails").notNull().default(true),
  /** Integration failure alerts (services/alerts.ts, kind "integration"); only when alertEmails is on too. */
  integrationAlertEmails: boolean("integration_alert_emails").notNull().default(true),
  /** Account settings (prd/account-settings/PRD.md): "system", "light" or "dark". */
  theme: text("theme").notNull().default("system"),
  /** Accent tint "#RRGGBB" replacing the gold accent in the dashboard; null keeps the gold. */
  tint: text("tint"),
  /** First day of the week, 0 = Sunday … 6 = Saturday (charts' weekly buckets, date pickers, the weekly summary). */
  weekStart: integer("week_start").notNull().default(1),
  /** Currency the dashboard shows money in (ISO 4217, one of the charts' currencies). The API stays USD. */
  displayCurrency: text("display_currency").notNull().default("USD"),
  /** TOTP secret (RFC 6238), sealed with services/secrets.ts. Set but not enabled while setup waits for a first code. */
  totpSecret: text("totp_secret"),
  /** When two-factor authentication was turned on; null: off. */
  totpEnabledAt: ts("totp_enabled_at"),
  /** The last accepted TOTP time step, so a code is never accepted twice. */
  totpLastStep: bigint("totp_last_step", { mode: "number" }),
  passwordChangedAt: ts("password_changed_at"),
  /** The weekly AI growth insights digest for projects this user administers (prd/attribution-benchmarks-insights). */
  insightsEmails: boolean("insights_emails").notNull().default(true),
  /** Cloud onboarding and growth emails (prd/onboarding-emails/PRD.md): setup help, tips and product news. */
  productEmails: boolean("product_emails").notNull().default(true),
  /** IANA time zone from the browser ("Europe/Berlin"), so journey emails arrive in the reader's daytime. */
  timeZone: text("time_zone"),
  /** "new" (first in-app purchases) or "revenuecat" (switching), from the welcome email or the Overview. */
  journeyPath: text("journey_path"),
  /** This user's referral code (app.revenuedot.app/signup?ref=…), made when the referral email first goes out. */
  referralCode: text("referral_code"),
  /** The referral code this account signed up with, as given. */
  referredBy: text("referred_by"),
  createdAt: created(),
}, (t) => [uniqueIndex("users_email").on(t.email), uniqueIndex("users_referral_code").on(t.referralCode), index("users_referred_by").on(t.referredBy)]);

/** A user's access to a project. `role`: "admin", "developer" or "viewer". */
export const memberships = pgTable("memberships", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  role: text("role").notNull().default("admin"),
}, (t) => [primaryKey({ columns: [t.userId, t.projectId] })]);

export const sessions = pgTable("sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  expiresAt: ts("expires_at").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  /** Updated at most every 5 minutes (services/sessions.ts). */
  lastSeenAt: ts("last_seen_at"),
  userAgent: text("user_agent"),
  ip: text("ip"),
  /** How the session began: password, two_factor, signup, reset, invite, email_change or sso. */
  method: text("method").notNull().default("password"),
}, (t) => [index("sessions_user").on(t.userId)]);

/**
 * Which SDK builds call the SDK endpoints, per app: one row per platform, flavor (native or the hybrid SDK) and version.
 * Written at most once a minute per row; the dashboard's SDK compatibility panel reads it through setup_health.
 */
export const sdkVersions = pgTable("sdk_versions", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  /** "" when the request was not tied to an app. */
  appId: text("app_id").notNull().default(""),
  platform: text("platform").notNull(),
  platformFlavor: text("platform_flavor").notNull().default("native"),
  platformFlavorVersion: text("platform_flavor_version").notNull().default(""),
  sdkVersion: text("sdk_version").notNull(),
  lastPlatformVersion: text("last_platform_version"),
  lastAppVersion: text("last_app_version"),
  lastAppBuild: text("last_app_build"),
  lastBundleId: text("last_bundle_id"),
  lastAppUserId: text("last_app_user_id"),
  firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
}, (t) => [primaryKey({ name: "sdk_versions_pk", columns: [t.projectId, t.appId, t.platform, t.platformFlavor, t.platformFlavorVersion, t.sdkVersion] })]);

/** Raw store notifications as received, for replay, forwarding and audit. */
export const storeNotifications = pgTable("store_notifications", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull(),
  store: text("store").notNull(),
  type: text("type"),
  subtype: text("subtype"),
  environment: text("environment"),
  body: text("body").notNull(),
  processedAt: ts("processed_at"),
  error: text("error"),
  /**
   * A request that failed authentication (no or a bad signature, an unverifiable sender): kept for the "rejected requests"
   * count, never part of the app's notification status, so anyone who knows an app id cannot turn it to failing.
   */
  rejected: boolean("rejected").notNull().default(false),
  /** The forward's HTTP status; 0 = no answer; -1 = no answer after the cron's retry (Apple only). */
  forwardStatus: integer("forward_status"),
  receivedAt: created(),
}, (t) => [index("notifications_app_time").on(t.appId, t.receivedAt), index("notifications_rejected_time").on(t.receivedAt).where(sql`${t.rejected}`)]);

/**
 * Imports of an App Store app's notification history (services/apple-history.ts): Apple's last 180 days of Server
 * Notifications V2, replayed through the notification handler so every subscriber who bought, renewed or changed in that
 * time exists with Apple's state. One row per run; the cron works on it a page at a time and records where it stopped.
 */
export const appleHistoryImports = pgTable("apple_history_imports", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull().references(() => apps.id, { onDelete: "cascade" }),
  /** queued, running (a tick holds it until `next_attempt_at`), done or failed. */
  status: text("status").notNull().default("queued"),
  /** What started it: key_saved (the In-App Purchase key was first saved), dashboard or api. */
  trigger: text("trigger").notNull(),
  /** The window asked of Apple. `cursor`: the signed date of the last notification applied. */
  startDate: ts("start_date").notNull(),
  endDate: ts("end_date").notNull(),
  cursor: ts("cursor"),
  /**
   * The query Apple is paging through: its start date and the token for its next page, kept across ticks so a run always
   * moves forward. When Apple refuses the token, the next query starts a little before `cursor`.
   */
  queryStart: ts("query_start"),
  paginationToken: text("pagination_token"),
  pages: integer("pages").notNull().default(0),
  /** Notifications read, and of those: changed or confirmed a known purchase, created one, skipped, failed. */
  notifications: integer("notifications").notNull().default(0),
  known: integer("known").notNull().default(0),
  created: integer("created").notNull().default(0),
  skipped: integer("skipped").notNull().default(0),
  failed: integer("failed").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  nextAttemptAt: ts("next_attempt_at").notNull(),
  createdAt: created(),
  startedAt: ts("started_at"),
  finishedAt: ts("finished_at"),
}, (t) => [index("apple_history_imports_due").on(t.status, t.nextAttemptAt), index("apple_history_imports_app").on(t.appId, t.createdAt)]);

/**
 * The daily App Store audit (services/apple-audit.ts, prd/apple-audit/PRD.md): one row per app per pass. A pass reads
 * every production subscription chain the app has from Get All Subscription Statuses, compares Apple's state with the
 * stored one field by field, heals each difference from Apple and reads it again. The cron works on a pass within a
 * budget, a page of chains at a time (`cursor`: the last store key read).
 */
export const appleAuditRuns = pgTable("apple_audit_runs", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull().references(() => apps.id, { onDelete: "cascade" }),
  /** The UTC day (YYYY-MM-DD) the pass is for. */
  day: text("day").notNull(),
  /** daily (the cron) or api (asked for on the API). */
  trigger: text("trigger").notNull(),
  /** running (a tick holds it until `next_attempt_at`), done or failed. */
  status: text("status").notNull().default("running"),
  /** history (Apple's notifications of the last 48 hours), chains (the stored chains), recheck (what is still different), done. */
  phase: text("phase").notNull().default("history"),
  /** history: Apple's pagination token for the next page; chains: the last store key read. */
  cursor: text("cursor"),
  /** Chains read from Apple, of those with a difference, healed (no difference left after the heal) and still different. */
  checked: integer("checked").notNull().default(0),
  withDiffs: integer("with_diffs").notNull().default(0),
  healed: integer("healed").notNull().default(0),
  remaining: integer("remaining").notNull().default(0),
  /** Chains Apple knows that RevenueDot had not stored, and of those imported. */
  missing: integer("missing").notNull().default(0),
  missingHealed: integer("missing_healed").notNull().default(0),
  /** Chains that could not be read or healed (Apple refused or failed); they count as not checked. */
  errors: integer("errors").notNull().default(0),
  /** Differences found, by field (before healing). */
  diffs: jsonb("diffs").$type<Record<string, number>>().notNull().default({}),
  appleCalls: integer("apple_calls").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  nextAttemptAt: ts("next_attempt_at").notNull(),
  createdAt: created(),
  startedAt: ts("started_at"),
  finishedAt: ts("finished_at"),
}, (t) => [index("apple_audit_runs_app").on(t.appId, t.day), index("apple_audit_runs_due").on(t.status, t.nextAttemptAt),
  // One daily pass per app per day, however many cron runs overlap; passes asked for on the API come on top.
  uniqueIndex("apple_audit_runs_daily").on(t.appId, t.day).where(sql`${t.trigger} = 'daily'`)]);

/** One chain a pass found different from Apple (or missing, or unreadable), with what differed and whether healing fixed it. */
export const appleAuditFindings = pgTable("apple_audit_findings", {
  id: text("id").primaryKey(),
  runId: text("run_id").notNull().references(() => appleAuditRuns.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull().references(() => apps.id, { onDelete: "cascade" }),
  originalTransactionId: text("original_transaction_id").notNull(),
  /** The stored chain, when there is one. */
  subscriptionId: text("subscription_id"),
  /** diff (fields differ), missing (Apple knows it, RevenueDot did not), duplicate (several rows for one chain), absent (Apple does not know a stored chain), error. */
  kind: text("kind").notNull(),
  /** Apple's status for the chain: 1 active, 2 expired, 3 billing retry, 4 grace period, 5 revoked. */
  appleStatus: integer("apple_status"),
  /** What differed when found, and what still differs after healing: [{ field, stored, apple }]. */
  fields: jsonb("fields").$type<{ field: string; stored: unknown; apple: unknown }[]>().notNull().default([]),
  remaining: jsonb("remaining").$type<{ field: string; stored: unknown; apple: unknown }[]>().notNull().default([]),
  healed: boolean("healed").notNull().default(false),
  error: text("error"),
  /** Times the pass read and healed it: once when found, once more in the pass's recheck if it was still different. */
  attempts: integer("attempts").notNull().default(1),
  createdAt: created(),
}, (t) => [index("apple_audit_findings_run").on(t.runId, t.healed), index("apple_audit_findings_app").on(t.appId, t.createdAt)]);

/** What the audit told the heartbeat monitor for each UTC day (REVENUEDOT_APPLE_AUDIT_HEARTBEAT_URL): ok or fail. */
export const appleAuditDays = pgTable("apple_audit_days", {
  day: text("day").primaryKey(),
  verdict: text("verdict").notNull(),
  reportedAt: ts("reported_at").notNull(),
});

/**
 * OAuth 2.1 clients for MCP clients (Claude, ChatGPT, Cursor ...), registered with dynamic client registration (RFC 7591).
 * Public clients only: no secret, PKCE (S256) on every authorization.
 */
export const oauthClients = pgTable("oauth_clients", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
  createdAt: created(),
});

/**
 * One-time authorization codes (only the hash is stored). Exchanging a code creates a secret API key (sk_...) scoped to
 * the project and permissions the user approved; that key is the OAuth access token and is revoked like any other key.
 */
export const oauthCodes = pgTable("oauth_codes", {
  hash: text("hash").primaryKey(),
  clientId: text("client_id").notNull().references(() => oauthClients.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  scope: text("scope").notNull(),
  permissions: jsonb("permissions").$type<string[]>().notNull(),
  /** RFC 8707 resource indicator the client asked for (the MCP server URL), if any. */
  resource: text("resource"),
  expiresAt: ts("expires_at").notNull(),
});

/**
 * Daily exchange rates by source, cached. `ecb`: ECB reference rates, units per 1 EUR (EUR included as 1).
 * `usd`: the fawazahmed0 currency-api (every ISO currency), units per 1 USD. Purchases convert to USD at the rate of
 * their purchase date, or the last day before it with rates; ECB first, `usd` for currencies the ECB does not publish.
 */
export const fxRates = pgTable("fx_rates", {
  source: text("source").notNull().default("ecb"),
  /** YYYY-MM-DD. */
  date: text("date").notNull(),
  rates: jsonb("rates").$type<Record<string, number>>().notNull(),
  fetchedAt: ts("fetched_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.source, t.date] })]);

/**
 * Single-use email links: password resets (1 hour) and email verification (24 hours). Only the SHA-256 of the token is
 * stored. `email` is the address the link was sent to, so a link stops working if the account's email changes.
 */
export const authTokens = pgTable("auth_tokens", {
  hash: text("hash").primaryKey(),
  kind: text("kind").notNull(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  /** Email change links: the address the account moves to once the link is used. */
  newEmail: text("new_email"),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  createdAt: created(),
}, (t) => [index("auth_tokens_user").on(t.userId, t.kind)]);

/** Two-factor recovery codes (prd/account-settings): 10 per user, SHA-256 only, each works once. */
export const twoFactorRecoveryCodes = pgTable("two_factor_recovery_codes", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  hash: text("hash").notNull(),
  usedAt: ts("used_at"),
  createdAt: created(),
}, (t) => [primaryKey({ columns: [t.userId, t.hash] })]);

/**
 * Email notifications a user chose per project (Account settings → Notifications). No row: everything off.
 * `anomalySensitivity`: "low", "medium" or "high" (packages/core/src/anomaly.ts).
 */
export const notificationPrefs = pgTable("notification_prefs", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  weeklySummary: boolean("weekly_summary").notNull().default(false),
  experimentResults: boolean("experiment_results").notNull().default(false),
  anomalyAlerts: boolean("anomaly_alerts").notNull().default(false),
  anomalySensitivity: text("anomaly_sensitivity").notNull().default("medium"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.projectId] })]);

/**
 * One row per email of services/account-notifications.ts, written before it is sent, so every email goes out once:
 * kind "weekly_summary" (key: the week's first day), "experiment_enough_data" / "experiment_ended" (key: experiment id),
 * "revenue_anomaly" (key: the day). `tokenHash`: SHA-256 of the email's one-click unsubscribe link (RFC 8058), which
 * turns that kind off for that project.
 */
export const notificationSends = pgTable("notification_sends", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  key: text("key").notNull(),
  tokenHash: text("token_hash"),
  sentAt: ts("sent_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.projectId, t.kind, t.key] }), uniqueIndex("notification_sends_token").on(t.tokenHash)]);

/**
 * One row per onboarding or growth email (prd/onboarding-emails/PRD.md), written before it is sent: each step goes to a
 * person at most once. `tokenHash`: SHA-256 of the email's one-click unsubscribe link, which turns product emails off.
 */
export const journeySends = pgTable("journey_sends", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  step: text("step").notNull(),
  tokenHash: text("token_hash"),
  sentAt: ts("sent_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.step] }), uniqueIndex("journey_sends_token").on(t.tokenHash), index("journey_sends_time").on(t.userId, t.sentAt)]);

/**
 * One-click answers from onboarding and growth emails (prd/onboarding-emails/PRD.md): `kind` "nps" (value 0 to 10) or
 * "cancel" (the reason a customer left Pro), with an optional comment. The latest answer per user and kind wins.
 */
export const journeyFeedback = pgTable("journey_feedback", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  value: text("value").notNull(),
  comment: text("comment"),
  createdAt: created(),
}, (t) => [primaryKey({ columns: [t.userId, t.kind] })]);

/** The daily revenue anomaly check per project and UTC day (YYYY-MM-DD): run once, emailed from the result. */
export const anomalyChecks = pgTable("anomaly_checks", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  day: text("day").notNull(),
  result: jsonb("result").$type<Record<string, unknown>>().notNull(),
  checkedAt: ts("checked_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.projectId, t.day] })]);

/** Invitations to a project by email. The link token is stored as a SHA-256; resending replaces it. */
export const invites = pgTable("invites", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role").notNull(),
  tokenHash: text("token_hash").notNull(),
  invitedBy: text("invited_by").references(() => users.id, { onDelete: "set null" }),
  expiresAt: ts("expires_at").notNull(),
  lastSentAt: ts("last_sent_at").notNull().defaultNow(),
  acceptedAt: ts("accepted_at"),
  acceptedBy: text("accepted_by").references(() => users.id, { onDelete: "set null" }),
  revokedAt: ts("revoked_at"),
  createdAt: created(),
}, (t) => [uniqueIndex("invites_token").on(t.tokenHash), index("invites_project").on(t.projectId, t.email)]);

/** Fixed-window counters for rate limits (password reset, verification resend, invites). Works on Workers and Node alike. */
export const rateLimits = pgTable("rate_limits", {
  key: text("key").primaryKey(),
  windowStart: ts("window_start").notNull(),
  count: integer("count").notNull().default(0),
});

/**
 * One row per thing that can break: kind "store_notifications" or "store_credentials" (subject = app id), "webhook"
 * (subject = webhook id) or "integration" (subject = integration id). The tick opens, reminds (at most once a day) and resolves it, and emails the project's admins.
 */
export const alerts = pgTable("alerts", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  subjectId: text("subject_id").notNull(),
  status: text("status").notNull(),
  message: text("message"),
  openedAt: ts("opened_at").notNull(),
  lastNotifiedAt: ts("last_notified_at"),
  resolvedAt: ts("resolved_at"),
}, (t) => [uniqueIndex("alerts_subject").on(t.kind, t.subjectId), index("alerts_project").on(t.projectId, t.status)]);

/** In-app currencies (virtual currencies). A purchase of a granting product credits the customer's balance. */
export const virtualCurrencies = pgTable("virtual_currencies", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  code: text("code").notNull(),
  name: text("name").notNull(),
  description: text("description"),
  state: text("state").notNull().default("active"),
  /** [{ product_ids, amount, trial_amount, expire_at_cycle_end }] as set through the API. */
  productGrants: jsonb("product_grants").$type<{ product_ids: string[]; amount: number; trial_amount: number; expire_at_cycle_end: boolean }[]>().notNull().default([]),
  createdAt: created(),
}, (t) => [primaryKey({ columns: [t.projectId, t.code] })]);

export const virtualCurrencyBalances = pgTable("virtual_currency_balances", {
  customerId: text("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  code: text("code").notNull(),
  balance: integer("balance").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.customerId, t.code] })]);

/** Ledger of balance changes. `sourceKey` makes a grant idempotent (a store transaction id or an API Idempotency-Key). */
export const virtualCurrencyTransactions = pgTable("virtual_currency_transactions", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  customerId: text("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  code: text("code").notNull(),
  amount: integer("amount").notNull(),
  /** `api` (adjustment through the REST API), `purchase` (product grant), `sdk` (spend from the app) or `ad_reward` (a verified rewarded ad, prd/ads/PRD.md). */
  source: text("source").notNull(),
  sourceKey: text("source_key"),
  reference: text("reference"),
  createdAt: created(),
}, (t) => [index("vc_tx_customer").on(t.customerId),
  // Incremental in-app currency exports read one project's ledger by time (services/exports/tables.ts).
  index("vc_tx_project_created").on(t.projectId, t.createdAt, t.id), uniqueIndex("vc_tx_source_key").on(t.projectId, t.customerId, t.code, t.sourceKey)]);

/** Who changed what in a project. Written by a middleware on every successful v2 write. */
export const auditLogs = pgTable("audit_logs", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  actionType: text("action_type").notNull(),
  targetType: text("target_type").notNull(),
  targetIdentifier: text("target_identifier").notNull(),
  actorType: text("actor_type").notNull(),
  actorIdentifier: text("actor_identifier").notNull(),
  additionalData: jsonb("additional_data").$type<Record<string, unknown>>().notNull().default({}),
  occurredAt: ts("occurred_at").notNull().defaultNow(),
}, (t) => [index("audit_logs_project_time").on(t.projectId, t.occurredAt)]);

/**
 * Paywalls (paywall components, "Paywalls V2"). A paywall belongs to at most one offering. `draft` and `published` each hold one
 * version of the content: { components_config, components_localizations, default_locale, state_declarations, exit_offers,
 * play_store_product_change_mode, revision }. `revision` bumps on every draft write and rejects stale writes.
 */
export interface PaywallContent {
  components_config: Record<string, unknown> | null;
  components_localizations: Record<string, Record<string, unknown>>;
  default_locale: string | null;
  automatically_scale_font_size: boolean;
  exit_offers: Record<string, unknown> | null;
  state_declarations: Record<string, unknown> | null;
  play_store_product_change_mode: Record<string, unknown> | null;
  revision: number;
}

export const paywalls = pgTable("paywalls", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name"),
  offeringId: text("offering_id").references(() => offerings.id, { onDelete: "set null" }),
  automaticallyScaleFontSize: boolean("automatically_scale_font_size").notNull().default(true),
  revision: integer("revision").notNull().default(1),
  draft: jsonb("draft").$type<PaywallContent | null>(),
  published: jsonb("published").$type<PaywallContent | null>(),
  /** The dashboard template form that produced the draft (RevenueDot only), so the form can be reopened. */
  template: jsonb("template").$type<Record<string, unknown> | null>(),
  publishedAt: ts("published_at"),
  createdAt: created(),
}, (t) => [index("paywalls_project").on(t.projectId), uniqueIndex("paywalls_offering").on(t.offeringId)]);

/** A named snapshot of a paywall's draft. */
export const paywallVersions = pgTable("paywall_versions", {
  id: text("id").primaryKey(),
  paywallId: text("paywall_id").notNull().references(() => paywalls.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  revision: integer("revision").notNull(),
  content: jsonb("content").$type<PaywallContent>().notNull(),
  createdAt: created(),
});

/** Images and fonts uploaded for paywalls, served publicly at /assets/{project}/{object_name}. Bytes are kept as base64 text. */
export const mediaAssets = pgTable("media_assets", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  objectName: text("object_name").notNull(),
  originalName: text("original_name").notNull(),
  contentType: text("content_type").notNull(),
  size: integer("size").notNull(),
  width: integer("width"),
  height: integer("height"),
  altText: text("alt_text"),
  /** Fonts: { name (PostScript), family_name, style, weight, hash (MD5 hex) }. */
  meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
  dataBase64: text("data_base64").notNull(),
  createdAt: created(),
}, (t) => [index("media_assets_project").on(t.projectId), uniqueIndex("media_assets_object").on(t.projectId, t.objectName)]);

/** A chart view saved from the Charts page: the chart and its range, resolution, segment, filters, selectors, environment and compare switch. */
export const savedCharts = pgTable("saved_charts", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  chartName: text("chart_name").notNull(),
  view: jsonb("view").$type<Record<string, unknown>>().notNull().default({}),
  createdBy: text("created_by"),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [index("saved_charts_project").on(t.projectId)]);

/**
 * A note on a day or a date range that every chart of the project shows (prd/charts/PRD.md "Annotations", migration 0028).
 * Days are UTC, YYYY-MM-DD; a single day has `end_date` = `start_date`.
 */
export const chartAnnotations = pgTable("chart_annotations", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  startDate: text("start_date").notNull(),
  endDate: text("end_date").notNull(),
  title: text("title").notNull(),
  description: text("description"),
  createdBy: text("created_by"),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [index("chart_annotations_project").on(t.projectId, t.startDate)]);

/**
 * A public, revocable link to a picture of one chart view (prd/charts/PRD.md "Share preview", migration 0028). `token` is
 * the unguessable part of the public URL (`cs_` and 32 characters, 192 random bits); the public pages find a link by its
 * SHA-256 (`token_hash`), so how long a lookup takes says nothing about the token. `id` names the link everywhere else
 * (the API, the audit log). `snapshot` holds the numbers computed when the link was made: series, labels and summary
 * values, never customer data; `image` is its 1200×630 PNG preview (base64), drawn once then.
 */
export const chartShares = pgTable("chart_shares", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  token: text("token").notNull(),
  tokenHash: text("token_hash").notNull(),
  chartName: text("chart_name").notNull(),
  view: jsonb("view").$type<Record<string, unknown>>().notNull().default({}),
  snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
  image: text("image"),
  createdBy: text("created_by"),
  createdAt: created(),
  revokedAt: ts("revoked_at"),
}, (t) => [index("chart_shares_project").on(t.projectId, t.createdAt), uniqueIndex("chart_shares_token_hash").on(t.tokenHash)]);

/**
 * Daily chart rollups (prd/charts/PRD.md "Daily rollups", core charts/rollup.ts): per project, environment, generation
 * and UTC day, the day's values of the charts that add up over days, in USD. Each build writes a new generation from
 * scratch; the state switches to it when it is complete, and the replaced one is deleted when the next build starts.
 */
export const chartRollups = pgTable("chart_rollups", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  isSandbox: boolean("is_sandbox").notNull(),
  generation: integer("generation").notNull(),
  /** The UTC day's start (ms). */
  dayMs: bigint("day_ms", { mode: "number" }).notNull(),
  /** `chart` or `chart:selector value` → the measures' values. */
  data: jsonb("data").$type<Record<string, (number | null)[]>>().notNull(),
}, (t) => [primaryKey({ columns: [t.projectId, t.isSandbox, t.generation, t.dayMs] })]);

/** Each project and environment's rollups: the generation served, the one being built, the lease and when charts were viewed. */
export const chartRollupState = pgTable("chart_rollup_state", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  isSandbox: boolean("is_sandbox").notNull(),
  /**
   * The complete generation that is served, the code fingerprint it was built with, the `now` it was built as of, and
   * when it was switched to (freshness and the rebuild interval are measured from this).
   */
  generation: integer("generation"),
  version: text("version"),
  computedAt: ts("computed_at"),
  switchedAt: ts("switched_at"),
  /** The database's clock when the served generation's build started: it read the rows recorded by then. */
  rowsAt: ts("rows_at"),
  /** The generation being built (null: none), the `now` it is built as of, and its cost so far. */
  buildGeneration: integer("build_generation"),
  /** The code fingerprint of the build in progress (the served one keeps `version` until the switch). */
  buildVersion: text("build_version"),
  buildNow: ts("build_now"),
  /** The database's clock at the build's start: every run of the build reads only rows recorded by then. */
  buildRowsAt: ts("build_rows_at"),
  /** A paused build's place: the last customer id of the batches added so far (services/charts/rollups.ts). */
  buildCursor: text("build_cursor"),
  /** A paused build's running total: each day's values of the batches added so far. */
  buildPartial: jsonb("build_partial").$type<[number, Record<string, (number | null)[]>][]>(),
  buildRuns: integer("build_runs").notNull().default(0),
  buildMs: integer("build_ms").notNull().default(0),
  /** When a chart of this project and environment was last asked for with realtime=false: only those are built. */
  viewedAt: ts("viewed_at"),
  /** One run at a time: the run holding the lease, and until when. */
  leaseToken: text("lease_token"),
  leaseUntil: ts("lease_until"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.projectId, t.isSandbox] })]);

/** A saved set of conditions on customers (RevenueCat's audience rules: groups OR-ed, conditions in a group AND-ed). */
export const audiences = pgTable("audiences", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  rules: jsonb("rules").$type<{ groups: { conditions: { field: string; operator: string; value?: string; currency?: string }[] }[] }>().notNull(),
  createdAt: created(),
  updatedAt: ts("updated_at"),
});

/**
 * Targeting: rules evaluated in `position` order when the SDK fetches offerings. The first live rule whose audience matches
 * the customer decides the current offering and the offering per placement. No match: the project's current offering.
 */
export const targetingRules = pgTable("targeting_rules", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** Null targets every customer. */
  audienceId: text("audience_id").references(() => audiences.id, { onDelete: "restrict" }),
  offeringId: text("offering_id").notNull().references(() => offerings.id, { onDelete: "cascade" }),
  /** Placement identifier → offering id (null shows no paywall for that placement). */
  placements: jsonb("placements").$type<Record<string, string | null>>().notNull().default({}),
  position: integer("position").notNull(),
  state: text("state").notNull().default("inactive"),
  startsAt: ts("starts_at"),
  endsAt: ts("ends_at"),
  revision: integer("revision").notNull().default(1),
  createdAt: created(),
}, (t) => [index("targeting_rules_project").on(t.projectId, t.position)]);

/** One arm of an experiment: what `Offerings.current` returns to customers in it, and per-placement offerings. */
export interface ExperimentVariant { id: string; name: string; offering_id: string; placements: Record<string, string | null> }

/**
 * Offering experiments (prd/experiments/PRD.md): a control (`a`) and up to three treatments (`b`, `c`, `d`) in `variants`.
 * `offeringA` and `offeringB` mirror the first two variants for older readers and archives written before migration 0031.
 */
export const experiments = pgTable("experiments", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  status: text("status").notNull().default("draft"),
  /** introductory_offer, free_trial_offer, paywall_design, price_point, subscription_duration, subscription_ordering or other. */
  type: text("type").notNull().default("other"),
  primaryMetric: text("primary_metric").notNull().default("initial_conversion_rate"),
  secondaryMetrics: jsonb("secondary_metrics").$type<string[]>().notNull().default([]),
  /** The hypothesis, in Markdown. */
  notes: text("notes").notNull().default(""),
  /**
   * "new": customers first seen after the start; "new_and_existing": anyone who asks while it runs. The column default is
   * the pre-0031 behaviour (for rows an older server writes); the API always sets it, "new" unless asked otherwise.
   */
  enrollment: text("enrollment").notNull().default("new_and_existing"),
  trackPaywallViews: boolean("track_paywall_views").notNull().default(false),
  audienceId: text("audience_id").references(() => audiences.id, { onDelete: "restrict" }),
  /** Conditions written for this experiment only (the audience rule format), instead of a saved audience. */
  audienceRules: jsonb("audience_rules").$type<{ groups: { conditions: { field: string; operator: string; value?: string; currency?: string }[] }[] } | null>(),
  /** Share of eligible customers enrolled, 1 to 100. */
  enrollmentPercent: integer("enrollment_percent").notNull().default(100),
  variants: jsonb("variants").$type<ExperimentVariant[]>().notNull().default([]),
  /** Enrollment order among the project's experiments: 1 is checked first. */
  priority: integer("priority").notNull().default(0),
  offeringA: text("offering_a").references(() => offerings.id, { onDelete: "set null" }),
  offeringB: text("offering_b").references(() => offerings.id, { onDelete: "set null" }),
  startedAt: ts("started_at"),
  pausedAt: ts("paused_at"),
  stoppedAt: ts("stopped_at"),
  createdAt: created(),
  updatedAt: ts("updated_at"),
}, (t) => [index("experiments_project").on(t.projectId), index("experiments_project_priority").on(t.projectId, t.priority)]);

export const experimentEnrollments = pgTable("experiment_enrollments", {
  experimentId: text("experiment_id").notNull().references(() => experiments.id, { onDelete: "cascade" }),
  customerId: text("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  variant: text("variant").notNull(),
  enrolledAt: ts("enrolled_at").notNull(),
  /** Enrolled from a test device (the Test Store or an iOS sandbox build): production results leave these customers out. */
  isSandbox: boolean("is_sandbox").notNull().default(false),
}, (t) => [primaryKey({ columns: [t.experimentId, t.customerId] }), index("experiment_enrollments_customer").on(t.customerId)]);

/** Content-addressed blobs served to the SDKs' remote configuration (workflows, ui_config). `ref` = base64url(SHA-256(bytes)[0..24]). */
export const configBlobs = pgTable("config_blobs", {
  ref: text("ref").primaryKey(),
  data: text("data").notNull(),
  createdAt: created(),
});

/**
 * Paywall, Customer Center and ad events the SDKs post to /v1/events, for the paywall, ad and survey charts.
 * `id` is the SDK's event id, so a resent batch is stored once. `customerId` is resolved from `appUserId` when known.
 */
export const sdkEvents = pgTable("sdk_events", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  id: text("id").notNull(),
  appId: text("app_id"),
  customerId: text("customer_id").references(() => customers.id, { onDelete: "cascade" }),
  appUserId: text("app_user_id"),
  type: text("type").notNull(),
  isSandbox: boolean("is_sandbox").notNull().default(false),
  occurredAt: ts("occurred_at").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  receivedAt: ts("received_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.projectId, t.id] }), index("sdk_events_project_time").on(t.projectId, t.occurredAt), index("sdk_events_customer").on(t.customerId),
  // The Ads Overview reads one project's ad events by type and time (prd/ads/PRD.md).
  index("sdk_events_project_type_time").on(t.projectId, t.type, t.occurredAt),
  // Incremental paywall event exports read by when events arrived (services/exports/tables.ts).
  index("sdk_events_project_received").on(t.projectId, t.receivedAt)]);

/** One row per customer per UTC day on which the SDK called us (the Active Customers chart). `day` is YYYY-MM-DD. */
export const customerActivity = pgTable("customer_activity", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  customerId: text("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  day: text("day").notNull(),
}, (t) => [primaryKey({ columns: [t.customerId, t.day] }), index("customer_activity_project_day").on(t.projectId, t.day)]);

/**
 * Third-party integrations (Slack, Segment, Amplitude, Mixpanel, PostHog, Firebase/GA4, BigQuery, AppsFlyer, Adjust, Meta).
 * Every event that webhooks get is also queued to each enabled integration whose filters match (services/events.ts).
 * `settings` holds the non-secret fields; `secrets` the API keys and tokens, sealed with AES-GCM (services/secrets.ts);
 * `secretHints` the last characters of each secret, for the dashboard. `eventNames` overrides the default event names.
 */
export const integrations = pgTable("integrations", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  environment: text("environment").notNull().default("production"),
  appId: text("app_id"),
  eventTypes: jsonb("event_types").$type<string[] | null>(),
  settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
  secrets: text("secrets"),
  secretHints: jsonb("secret_hints").$type<Record<string, string>>().notNull().default({}),
  eventNames: jsonb("event_names").$type<Record<string, string>>().notNull().default({}),
  /** Delivery attempts in a row that failed (each retry counts); 0 after any success. The dashboard shows "Failing" while above 0. */
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  /**
   * Deliveries in a row that ended failed (no retry left, or an error a retry cannot fix); 0 after any delivered one.
   * 10 or more opens an "integration failing" alert (services/alerts.ts).
   */
  failedDeliveriesInRow: integer("failed_deliveries_in_row").notNull().default(0),
  lastError: text("last_error"),
  lastDeliveredAt: ts("last_delivered_at"),
  createdAt: created(),
  updatedAt: ts("updated_at"),
}, (t) => [index("integrations_project").on(t.projectId)]);

/** One event queued to one integration: the same retry schedule as webhooks. `skipped` = nothing to send (no device id, unmapped event). */
export const integrationDeliveries = pgTable("integration_deliveries", {
  id: text("id").primaryKey(),
  integrationId: text("integration_id").notNull().references(() => integrations.id, { onDelete: "cascade" }),
  eventId: text("event_id").notNull().references(() => events.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
  /** The partner's event name (e.g. rc_initial_purchase_event) or Slack's message title. */
  sentAs: text("sent_as"),
  /** Method and URL of the last request, without credentials. */
  request: text("request"),
  /** The last request body with credentials scrubbed (first 4,000 characters), for the delivery log. */
  requestBody: text("request_body"),
  responseStatus: integer("response_status"),
  responseMs: integer("response_ms"),
  /** The first 1,000 characters of the partner's answer to the last attempt. */
  responseBody: text("response_body"),
  lastError: text("last_error"),
  /** Every attempt (newest last, at most 10), as on webhook deliveries. Cleared after 30 days. */
  attemptLog: jsonb("attempt_log").$type<DeliveryAttempt[]>().notNull().default([]),
  createdAt: created(),
}, (t) => [index("integration_deliveries_attempt_log_age").on(t.createdAt).where(sql`${t.attemptLog} <> '[]'::jsonb`), index("integration_deliveries_due").on(t.status, t.nextAttemptAt), uniqueIndex("integration_deliveries_unique").on(t.integrationId, t.eventId), index("integration_deliveries_log").on(t.integrationId, t.createdAt)]);

/**
 * Scheduled data exports: CSV or Parquet files of transactions, customers, subscriptions, events and paywall events,
 * written to S3, R2 (S3-compatible), Google Cloud Storage or Azure Blob Storage, or kept by RevenueDot and emailed as
 * download links, every few hours, daily or weekly. `cursor` holds each table's high-water mark for incremental runs.
 * `columns` is the chosen columns per table (a table missing from it gets every column, new ones included).
 * `secrets` is sealed like integration secrets.
 */
export const exportJobs = pgTable("export_jobs", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  destination: text("destination").notNull(),
  destinationConfig: jsonb("destination_config").$type<Record<string, unknown>>().notNull().default({}),
  secrets: text("secrets"),
  secretHints: jsonb("secret_hints").$type<Record<string, string>>().notNull().default({}),
  format: text("format").notNull().default("csv"),
  compression: text("compression").notNull().default("gzip"),
  schedule: text("schedule").notNull().default("daily"),
  hourUtc: integer("hour_utc").notNull().default(3),
  weekday: integer("weekday"),
  /** Schedule "interval": hours between runs (4, 6, 8 or 12), counted from hour_utc. */
  intervalHours: integer("interval_hours"),
  mode: text("mode").notNull().default("incremental"),
  /** CSV only: false (the default, as RevenueCat) writes one file per table; true splits it every 10,000 rows. Parquet is always split. */
  splitFiles: boolean("split_files").notNull().default(false),
  tables: jsonb("tables").$type<string[]>().notNull(),
  columns: jsonb("columns").$type<Record<string, string[]>>().notNull().default({}),
  environment: text("environment").notNull().default("both"),
  cursor: jsonb("cursor").$type<Record<string, number>>().notNull().default({}),
  nextRunAt: ts("next_run_at"),
  lastRunAt: ts("last_run_at"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  lastError: text("last_error"),
  createdAt: created(),
  updatedAt: ts("updated_at"),
}, (t) => [index("export_jobs_project").on(t.projectId), index("export_jobs_due").on(t.enabled, t.nextRunAt)]);

/** `chunks`: an email export's file kept in that many pieces, served as one file (services/exports/upload.ts). */
export interface ExportFile { table: string; key: string; rows: number; bytes: number; chunks?: number }
/**
 * A single-file CSV being written across ticks: `chunks` pieces of rows encoded so far, `staged` bytes of them held in
 * RevenueDot's file store until there are enough for a part, and `pieces` uploaded (S3 parts with their ETags, Azure
 * blocks, or kept pieces of an email export). `destination`: where the pieces went. `sent`: every piece is sent and only
 * completing the multipart upload or committing the block list is left.
 */
export interface ExportUpload { key: string; contentType: string; destination?: string; chunks: number; rows: number; bytes: number; staged: number; pieces: number; uploadId?: string; etags?: string[]; sent?: boolean }
/**
 * Where an unfinished run stopped: the index into the job's tables, the page cursor inside it, the last part written.
 * `buffered`: rows read for the current chunk but not yet written, kept in RevenueDot's file store under `seq` because the
 * tick ran out of time mid-chunk (gzip of CSV text without the header for CSV, or of JSON rows for Parquet; `columns` is the CSV's columns). `pace`: measured milliseconds per row read and per chunk written, to size the next reads.
 */
export interface ExportProgress {
  table: number; cursor: { t: string; id: string } | null; part: number; upload?: ExportUpload;
  buffered?: { seq: number; rows: number; columns?: string }; pace?: { msPerRow?: number; chunkMs?: number; stashMs?: number };
}

export const exportRuns = pgTable("export_runs", {
  id: text("id").primaryKey(),
  jobId: text("job_id").notNull().references(() => exportJobs.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("queued"),
  trigger: text("trigger").notNull(),
  mode: text("mode").notNull(),
  /** Rows changed after windowStart and up to windowEnd (incremental); windowStart is null for a full export. */
  windowStart: ts("window_start"),
  windowEnd: ts("window_end").notNull(),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
  files: jsonb("files").$type<ExportFile[]>().notNull().default([]),
  /** Set while a run is spread over several ticks (services/exports/run.ts); null when it has not started or is done. */
  progress: jsonb("progress").$type<ExportProgress | null>(),
  rows: integer("rows").notNull().default(0),
  bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
  error: text("error"),
  startedAt: ts("started_at"),
  finishedAt: ts("finished_at"),
  /** Email destination: when the download links were sent, and when the kept files were deleted (7 days after the run). */
  notifiedAt: ts("notified_at"),
  filesDeletedAt: ts("files_deleted_at"),
  createdAt: created(),
}, (t) => [index("export_runs_job").on(t.jobId, t.createdAt), index("export_runs_due").on(t.status, t.nextAttemptAt)]);

/**
 * Refund Control policies, evaluated in `position` order when Apple asks about a refund (CONSUMPTION_REQUEST): the first
 * policy whose rules match the customer decides the refund preference; no match uses the project's default.
 */
/**
 * Exact customer counts of large projects (prd/lifecycle/PRD.md "Scale"): list cards, audience previews, Refund Control
 * policy counts and win-back previews whose conditions run in JavaScript. The tick walks the project page by page from
 * `cursor`, adding to `partial`, and stores `result` with `counted_at`; small projects are counted in the request instead.
 */
export const customerCounts = pgTable("customer_counts", {
  /** sha-256 of the project, kind and spec. */
  key: text("key").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  spec: jsonb("spec").notNull(),
  result: jsonb("result"),
  countedAt: ts("counted_at"),
  /** "pending" while a count is wanted (first one, or a refresh of a stale one); "idle" otherwise. */
  state: text("state").notNull().default("pending"),
  /** The time conditions are evaluated at, fixed for a whole pass. */
  asOf: ts("as_of"),
  /** Last customer id counted in this pass, and the running totals. */
  cursor: text("cursor"),
  partial: jsonb("partial"),
  leaseUntil: ts("lease_until"),
  requestedAt: ts("requested_at").notNull().defaultNow(),
  readAt: ts("read_at").notNull().defaultNow(),
}, (t) => [index("customer_counts_due").on(t.state, t.requestedAt), index("customer_counts_project").on(t.projectId)]);

export const refundPolicies = pgTable("refund_policies", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** first_purchase_date, platform, recent_renewal or custom (the template the policy started from). */
  template: text("template").notNull().default("custom"),
  rules: jsonb("rules").$type<{ groups: { conditions: { field: string; operator: string; value?: string; currency?: string }[] }[] }>().notNull(),
  /** prefer_refund, prefer_prorated_refund, prefer_no_refund, consumption_only or do_not_respond. */
  preference: text("preference").notNull(),
  position: integer("position").notNull(),
  createdAt: created(),
  updatedAt: ts("updated_at"),
}, (t) => [index("refund_policies_project").on(t.projectId, t.position)]);

/**
 * One refund request per store transaction: Apple's CONSUMPTION_REQUEST (answered with consumption information), or a
 * refund we learned of without a request (Apple REFUND, Google voided purchases and chargebacks).
 * `consumptionStatus`: pending, sent, skipped, failed, expired or not_applicable. `outcome`: pending, approved or declined.
 */
export const refundRequests = pgTable("refund_requests", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id"),
  customerId: text("customer_id").references(() => customers.id, { onDelete: "set null" }),
  appUserId: text("app_user_id"),
  store: text("store").notNull(),
  isSandbox: boolean("is_sandbox").notNull().default(false),
  transactionId: text("transaction_id").notNull(),
  originalTransactionId: text("original_transaction_id"),
  productId: text("product_id"),
  amountUsd: doublePrecision("amount_usd"),
  reason: text("reason"),
  requestedAt: ts("requested_at").notNull(),
  deadlineAt: ts("deadline_at"),
  policyId: text("policy_id"),
  policyName: text("policy_name"),
  preference: text("preference"),
  consumptionStatus: text("consumption_status").notNull(),
  consumption: jsonb("consumption").$type<Record<string, unknown>>(),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: ts("next_attempt_at"),
  lastError: text("last_error"),
  sentAt: ts("sent_at"),
  outcome: text("outcome").notNull().default("pending"),
  outcomeAt: ts("outcome_at"),
  createdAt: created(),
}, (t) => [uniqueIndex("refund_requests_tx").on(t.projectId, t.store, t.transactionId), index("refund_requests_project_time").on(t.projectId, t.requestedAt), index("refund_requests_due").on(t.consumptionStatus, t.nextAttemptAt), index("refund_requests_customer").on(t.customerId)]);

/** Customer Center retention offers: a promotional offer shown when a customer cancels (`cancel`) or asks for a refund (`refund`). */
export const retentionOffers = pgTable("retention_offers", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  trigger: text("trigger").notNull(),
  name: text("name").notNull(),
  title: text("title").notNull(),
  subtitle: text("subtitle").notNull().default(""),
  /** app_store or play_store: which SDK reads the offer ids. */
  store: text("store").notNull(),
  /** Store product id → store offer id (Apple promotional offer id, Google offer id). */
  productMapping: jsonb("product_mapping").$type<Record<string, string>>().notNull().default({}),
  active: boolean("active").notNull().default(true),
  createdAt: created(),
  updatedAt: ts("updated_at"),
}, (t) => [index("retention_offers_project").on(t.projectId)]);

/** Tickets customers send from the Customer Center (`POST /v1/customercenter/support/create-ticket`). */
export const supportTickets = pgTable("support_tickets", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id"),
  customerId: text("customer_id").references(() => customers.id, { onDelete: "set null" }),
  appUserId: text("app_user_id").notNull(),
  customerEmail: text("customer_email").notNull(),
  description: text("description").notNull(),
  /** open or closed. */
  status: text("status").notNull().default("open"),
  /** The support address the ticket was emailed to, and whether the mailer accepted it. */
  emailedTo: text("emailed_to"),
  emailed: boolean("emailed").notNull().default(false),
  createdAt: created(),
  closedAt: ts("closed_at"),
}, (t) => [index("support_tickets_project").on(t.projectId, t.createdAt), index("support_tickets_customer").on(t.customerId)]);

/** Win-back campaigns: email churned subscribers an offer. Audience, email and offer are JSON (services/winback.ts). */
export const winbackCampaigns = pgTable("winback_campaigns", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** draft, active or paused. */
  status: text("status").notNull().default("draft"),
  audience: jsonb("audience").$type<Record<string, unknown>>().notNull(),
  email: jsonb("email").$type<Record<string, unknown>>().notNull(),
  offer: jsonb("offer").$type<Record<string, unknown>>().notNull(),
  sendHourUtc: integer("send_hour_utc").notNull().default(16),
  trackOpens: boolean("track_opens").notNull().default(false),
  lastRunAt: ts("last_run_at"),
  createdAt: created(),
  updatedAt: ts("updated_at"),
}, (t) => [index("winback_campaigns_project").on(t.projectId)]);

/** One win-back email to one customer. `token` (random) identifies the email in its tracking and unsubscribe links. */
export const winbackSends = pgTable("winback_sends", {
  id: text("id").primaryKey(),
  campaignId: text("campaign_id").notNull().references(() => winbackCampaigns.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  customerId: text("customer_id").references(() => customers.id, { onDelete: "set null" }),
  email: text("email").notNull(),
  token: text("token").notNull(),
  offerUrl: text("offer_url").notNull(),
  sentAt: ts("sent_at").notNull(),
  openedAt: ts("opened_at"),
  clickedAt: ts("clicked_at"),
  unsubscribedAt: ts("unsubscribed_at"),
  error: text("error"),
}, (t) => [uniqueIndex("winback_sends_token").on(t.token), uniqueIndex("winback_sends_once").on(t.campaignId, t.customerId), index("winback_sends_project").on(t.projectId, t.sentAt), index("winback_sends_customer").on(t.customerId)]);

/** Addresses that unsubscribed from a project's marketing email (win-back). Lower-cased. */
export const emailSuppressions = pgTable("email_suppressions", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  reason: text("reason").notNull().default("unsubscribed"),
  createdAt: created(),
}, (t) => [primaryKey({ columns: [t.projectId, t.email] })]);

/* ---- Web billing, purchase links, funnels, web discounts, domains (prd/web-billing/PRD.md, migration 0018) ---- */

/** Checkout look and redemption settings of one Stripe web provider (an app of type `stripe`). */
export const webConfigs = pgTable("web_configs", {
  appId: text("app_id").primaryKey().references(() => apps.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [index("web_configs_project").on(t.projectId)]);

/** A product sold on the web: the RevenueDot product and the Stripe product and price it was created with (or linked to). */
export const webProducts = pgTable("web_products", {
  productId: text("product_id").primaryKey().references(() => products.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull().references(() => apps.id, { onDelete: "cascade" }),
  stripeProductId: text("stripe_product_id").notNull(),
  stripePriceId: text("stripe_price_id").notNull(),
  /** Price in the currency's minor unit (cents; yen for zero-decimal currencies). */
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  currency: text("currency").notNull(),
  /** day, week, month, year; null for one-time products. */
  interval: text("interval"),
  intervalCount: integer("interval_count"),
  trialDays: integer("trial_days"),
  createdAt: created(),
}, (t) => [index("web_products_project").on(t.projectId), uniqueIndex("web_products_price").on(t.appId, t.stripePriceId)]);

/** The project's web address: a slug on RevenueDot's pay host, and an optional custom domain proven by DNS. */
export const webDomains = pgTable("web_domains", {
  projectId: text("project_id").primaryKey().references(() => projects.id, { onDelete: "cascade" }),
  slug: text("slug").notNull(),
  customDomain: text("custom_domain"),
  verificationToken: text("verification_token").notNull(),
  /** none, pending, verified, failed. */
  status: text("status").notNull().default("none"),
  verifiedAt: ts("verified_at"),
  checkedAt: ts("checked_at"),
  error: text("error"),
  createdAt: created(),
}, (t) => [
  uniqueIndex("web_domains_slug").on(t.slug),
  // Only a verified domain is exclusive: a project that adds a domain it cannot prove never blocks the one that can.
  uniqueIndex("web_domains_custom").on(t.customDomain).where(sql`${t.status} = 'verified'`),
]);

/** A checkout link for one offering. `slug` shares the project's namespace with funnels. */
export const purchaseLinks = pgTable("purchase_links", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull().references(() => apps.id, { onDelete: "cascade" }),
  offeringId: text("offering_id").notNull().references(() => offerings.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  /** Applied without a code. */
  discountId: text("discount_id"),
  expiresAt: ts("expires_at"),
  disabledAt: ts("disabled_at"),
  createdAt: created(),
}, (t) => [uniqueIndex("purchase_links_slug").on(t.projectId, t.slug)]);

/** A no-code web-to-app funnel. `draft` is what the builder edits; `published` is what visitors see. */
export const funnels = pgTable("funnels", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id").references(() => apps.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  draft: jsonb("draft").$type<Record<string, unknown>>().notNull(),
  published: jsonb("published").$type<Record<string, unknown> | null>(),
  publishedAt: ts("published_at"),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("funnels_slug").on(t.projectId, t.slug)]);

/** What visitors did in a funnel: funnel_viewed, step_viewed, step_completed, checkout_started, purchase. */
export const funnelEvents = pgTable("funnel_events", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  funnelId: text("funnel_id").notNull().references(() => funnels.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull(),
  type: text("type").notNull(),
  stepId: text("step_id"),
  stepIndex: integer("step_index"),
  appUserId: text("app_user_id"),
  properties: jsonb("properties").$type<Record<string, unknown>>().notNull().default({}),
  revenueUsd: doublePrecision("revenue_usd"),
  createdAt: created(),
}, (t) => [index("funnel_events_funnel").on(t.funnelId, t.createdAt)]);

/**
 * One hosted checkout: the Stripe Checkout Session RevenueDot created, the purchase once paid, and the redemption token
 * that lets an anonymous web buyer attach the purchase to their app user id (only its SHA-256 is stored).
 */
export const webCheckouts = pgTable("web_checkouts", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull().references(() => apps.id, { onDelete: "cascade" }),
  /** purchase_link, funnel or sdk (the iOS paywall's hosted checkout). */
  sourceType: text("source_type").notNull(),
  sourceId: text("source_id"),
  offeringId: text("offering_id"),
  packageId: text("package_id"),
  productId: text("product_id"),
  appUserId: text("app_user_id").notNull(),
  /** The buyer had no app user id: the purchase is redeemed in the app with a redemption link. */
  anonymous: boolean("anonymous").notNull().default(false),
  email: text("email"),
  discountId: text("discount_id"),
  discountCode: text("discount_code"),
  funnelSessionId: text("funnel_session_id"),
  stripeSessionId: text("stripe_session_id"),
  /** created, completed, expired. */
  status: text("status").notNull().default("created"),
  completedAt: ts("completed_at"),
  isSandbox: boolean("is_sandbox").notNull().default(false),
  amountUsd: doublePrecision("amount_usd"),
  /** Customer attributes to set when the purchase completes: funnel answers, `$email`. */
  attributes: jsonb("attributes").$type<Record<string, string>>().notNull().default({}),
  /**
   * Redemption token = "rdrt_" + base64url(SHA-256(seed + "." + generation)). The success page and the email can show the
   * same token; an expired one is replaced by bumping the generation. Only the token's hash is looked up.
   */
  redemptionSeed: text("redemption_seed"),
  redemptionGeneration: integer("redemption_generation").notNull().default(0),
  redemptionTokenHash: text("redemption_token_hash"),
  /** Hashes of tokens this one replaced (expired links), so an old link still answers "expired" instead of "invalid". */
  previousTokenHashes: jsonb("previous_token_hashes").$type<string[]>().notNull().default([]),
  redemptionExpiresAt: ts("redemption_expires_at"),
  redemptionSentAt: ts("redemption_sent_at"),
  redeemedAt: ts("redeemed_at"),
  redeemedCustomerId: text("redeemed_customer_id"),
  redeemedAppUserId: text("redeemed_app_user_id"),
  createdAt: created(),
}, (t) => [uniqueIndex("web_checkouts_session").on(t.stripeSessionId), uniqueIndex("web_checkouts_token").on(t.redemptionTokenHash), index("web_checkouts_project").on(t.projectId, t.createdAt)]);

/** A web discount (RevenueCat's v2 `discount`), created as a Stripe coupon in every Stripe app of the project. */
export const discounts = pgTable("discounts", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  identifier: text("identifier").notNull(),
  customerFacingName: text("customer_facing_name").notNull(),
  /** percentage or fixed_amount. */
  type: text("type").notNull(),
  percentage: integer("percentage"),
  /** Amounts by currency (major units), for fixed_amount. */
  fixedAmounts: jsonb("fixed_amounts").$type<Record<string, number> | null>(),
  /** one_time, time_window, forever. */
  durationMode: text("duration_mode").notNull(),
  timeWindow: text("time_window"),
  eligibility: text("eligibility").notNull().default("everyone"),
  productIdentifiers: jsonb("product_identifiers").$type<string[] | null>(),
  maxRedemptions: integer("max_redemptions"),
  expiresAt: ts("expires_at"),
  disabledAt: ts("disabled_at"),
  timesRedeemed: integer("times_redeemed").notNull().default(0),
  /** Stripe ids per Stripe app: { [appId]: { coupon: "…" } }. */
  stripe: jsonb("stripe").$type<Record<string, { coupon: string }>>().notNull().default({}),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("discounts_identifier").on(t.projectId, t.identifier)]);

/** A code customers type at checkout. `codeKey` is the upper-cased code, unique in the project. */
export const discountCodes = pgTable("discount_codes", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  codeKey: text("code_key").notNull(),
  code: text("code").notNull(),
  discountId: text("discount_id").notNull().references(() => discounts.id, { onDelete: "cascade" }),
  timesRedeemed: integer("times_redeemed").notNull().default(0),
  /** Stripe promotion code ids per Stripe app: { [appId]: "promo_…" }. */
  stripe: jsonb("stripe").$type<Record<string, string>>().notNull().default({}),
  createdAt: created(),
}, (t) => [primaryKey({ columns: [t.projectId, t.codeKey] }), index("discount_codes_discount").on(t.discountId)]);

/**
 * Ad reward rules (prd/ads/PRD.md): what a verified rewarded ad grants. Ordered by `position`; the first enabled rule
 * whose app, ad unit and reward item match wins. `kind` is `virtual_currency` (code, amount or the network's amount
 * times `multiplier`) or `entitlement` (lookup key for `durationMinutes`).
 */
export const adRewardRules = pgTable("ad_reward_rules", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  position: integer("position").notNull(),
  appId: text("app_id"),
  adUnitId: text("ad_unit_id"),
  rewardItem: text("reward_item"),
  kind: text("kind").notNull(),
  currencyCode: text("currency_code"),
  amount: integer("amount"),
  /** Use the network's `reward_amount` times this instead of `amount` (null: fixed amount). */
  multiplier: doublePrecision("multiplier"),
  entitlementId: text("entitlement_id"),
  durationMinutes: integer("duration_minutes"),
  createdAt: created(),
  updatedAt: ts("updated_at"),
}, (t) => [index("ad_reward_rules_project").on(t.projectId, t.position)]);

/**
 * The rewards ledger: one row per server-side verification callback (AdMob SSV) or test reward. `clientTransactionId`
 * is the SDK's id from `generateRewardVerificationToken`, which the SDK polls; `rewards` is what was granted, in the
 * SDK's reward shape.
 */
export const adRewardVerifications = pgTable("ad_reward_verifications", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id"),
  customerId: text("customer_id").references(() => customers.id, { onDelete: "cascade" }),
  appUserId: text("app_user_id").notNull(),
  clientTransactionId: text("client_transaction_id").notNull(),
  network: text("network").notNull(),
  networkTransactionId: text("network_transaction_id").notNull(),
  adUnitId: text("ad_unit_id"),
  impressionId: text("impression_id"),
  rewardItem: text("reward_item"),
  rewardAmount: integer("reward_amount"),
  status: text("status").notNull(),
  failureReason: text("failure_reason"),
  ruleId: text("rule_id"),
  rewards: jsonb("rewards").$type<Record<string, unknown>[]>().notNull().default([]),
  isSandbox: boolean("is_sandbox").notNull().default(false),
  /** When the network says the reward happened (AdMob `timestamp`). */
  occurredAt: ts("occurred_at").notNull(),
  createdAt: created(),
}, (t) => [
  uniqueIndex("ad_reward_verifications_client_tx").on(t.projectId, t.clientTransactionId),
  uniqueIndex("ad_reward_verifications_network_tx").on(t.network, t.networkTransactionId),
  index("ad_reward_verifications_project").on(t.projectId, t.createdAt),
]);

/** Ad units loaded from a connected ad network (AdMob), for names and formats on the Ads Overview. */
export const adUnits = pgTable("ad_units", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  network: text("network").notNull(),
  adUnitId: text("ad_unit_id").notNull(),
  accountId: text("account_id"),
  networkAppId: text("network_app_id"),
  displayName: text("display_name").notNull(),
  format: text("format"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.projectId, t.network, t.adUnitId] })]);

/** App user ids blocked in a project: their customers get no entitlements and no currency grants (prd/project-settings §3). */
export const blockedCustomers = pgTable("blocked_customers", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appUserId: text("app_user_id").notNull(),
  note: text("note"),
  /** Who blocked it: a user id, or `key:<api key id>`. */
  blockedBy: text("blocked_by"),
  blockedAt: ts("blocked_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.projectId, t.appUserId] }), index("blocked_customers_time").on(t.projectId, t.blockedAt)]);

/** The public Verified Metrics page of a project (prd/project-settings §4). */
export const verifiedPages = pgTable("verified_pages", {
  projectId: text("project_id").primaryKey().references(() => projects.id, { onDelete: "cascade" }),
  slug: text("slug").notNull(),
  displayName: text("display_name").notNull(),
  chartType: text("chart_type").notNull().default("number_sparkline"),
  /** The 6 overview metrics in display order, each with its visibility. */
  metrics: jsonb("metrics").$type<{ id: string; visible: boolean }[]>().notNull(),
  showIcon: boolean("show_icon").notNull().default(false),
  iconAssetId: text("icon_asset_id"),
  showStoreLinks: boolean("show_store_links").notNull().default(false),
  appStoreUrl: text("app_store_url"),
  playStoreUrl: text("play_store_url"),
  /** "never_published", "published" or "inactive". */
  status: text("status").notNull().default("never_published"),
  publishedAt: ts("published_at"),
  /** A custom domain for the page (metrics.yourapp.com), proven by DNS like a web domain (services/web/domains.ts). */
  customDomain: text("custom_domain"),
  domainToken: text("domain_token"),
  /** none, pending, verified, failed. */
  domainStatus: text("domain_status").notNull().default("none"),
  domainVerifiedAt: ts("domain_verified_at"),
  domainCheckedAt: ts("domain_checked_at"),
  domainError: text("domain_error"),
  /** Cloudflare for SaaS custom hostname (Cloud with CLOUDFLARE_SAAS_*): its id and certificate status. Null elsewhere. */
  domainHostnameId: text("domain_hostname_id"),
  domainSslStatus: text("domain_ssl_status"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  createdAt: created(),
}, (t) => [
  uniqueIndex("verified_pages_slug").on(t.slug),
  // As for web domains, only a verified claim is exclusive.
  uniqueIndex("verified_pages_custom").on(t.customDomain).where(sql`${t.domainStatus} = 'verified'`),
]);

/** Identity providers for Auth (prd/auth): Firebase or OpenID Connect. */
export const authProviders = pgTable("auth_providers", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  /** "firebase" or "oidc". */
  kind: text("kind").notNull(),
  name: text("name").notNull(),
  issuer: text("issuer").notNull(),
  audiences: text("audiences").array().notNull(),
  /** Null: Firebase's published keys, or discovery from the issuer. */
  jwksUrl: text("jwks_url"),
  firebaseProjectId: text("firebase_project_id"),
  appUserIdClaim: text("app_user_id_claim").notNull().default("sub"),
  appUserIdPrefix: text("app_user_id_prefix").notNull().default(""),
  enabled: boolean("enabled").notNull().default(true),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  createdAt: created(),
}, (t) => [index("auth_providers_project").on(t.projectId)]);

/** A verified identity (provider + subject) and the app user id it signs in as. */
export const identityLinks = pgTable("identity_links", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  providerId: text("provider_id").notNull().references(() => authProviders.id, { onDelete: "cascade" }),
  subject: text("subject").notNull(),
  appUserId: text("app_user_id").notNull(),
  logins: integer("logins").notNull().default(1),
  lastLoginAt: ts("last_login_at").notNull().defaultNow(),
  createdAt: created(),
}, (t) => [primaryKey({ columns: [t.providerId, t.subject] }), index("identity_links_user").on(t.projectId, t.appUserId), index("identity_links_recent").on(t.projectId, t.lastLoginAt)]);

/** An Auth sign-in session: its refresh token (hashed, rotated on use) and the access tokens it issued. */
export const identitySessions = pgTable("identity_sessions", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull().references(() => apps.id, { onDelete: "cascade" }),
  appUserId: text("app_user_id").notNull(),
  providerId: text("provider_id").references(() => authProviders.id, { onDelete: "cascade" }),
  subject: text("subject"),
  method: text("method").notNull(),
  refreshHash: text("refresh_hash").notNull(),
  /** The refresh token this session rotated away from: presented again, it is a replay and ends the session. */
  previousRefreshHash: text("previous_refresh_hash"),
  expiresAt: ts("expires_at").notNull(),
  revokedAt: ts("revoked_at"),
  lastUsedAt: ts("last_used_at"),
  createdAt: created(),
}, (t) => [
  uniqueIndex("identity_sessions_refresh").on(t.refreshHash), index("identity_sessions_previous_refresh").on(t.previousRefreshHash),
  index("identity_sessions_user").on(t.projectId, t.appUserId),
]);
/**
 * RevenueDot AI conversations (prd/ai-assistant/PRD.md). Every conversation is listed here, whichever runtime holds its
 * messages: `durable_object` (RevenueDot Cloud, one Agents Durable Object per conversation) or `postgres` (self-host, the
 * tables below). A conversation belongs to one user in one project.
 */
export const aiConversations = pgTable("ai_conversations", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  title: text("title").notNull().default("New conversation"),
  runtime: text("runtime").notNull().default("postgres"),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [index("ai_conversations_owner").on(t.projectId, t.userId, t.updatedAt)]);

/** Self-host transcript: one AI SDK UIMessage per row, in order. */
export const aiMessages = pgTable("ai_messages", {
  conversationId: text("conversation_id").notNull().references(() => aiConversations.id, { onDelete: "cascade" }),
  id: text("id").notNull(),
  position: integer("position").notNull(),
  role: text("role").notNull(),
  message: jsonb("message").$type<Record<string, unknown>>().notNull(),
  createdAt: created(),
}, (t) => [primaryKey({ columns: [t.conversationId, t.id] }), index("ai_messages_order").on(t.conversationId, t.position)]);

/** Self-host: one answer being streamed. Its chunks are kept so a reload or another tab resumes mid-answer. */
export const aiStreams = pgTable("ai_streams", {
  id: text("id").primaryKey(),
  conversationId: text("conversation_id").notNull().references(() => aiConversations.id, { onDelete: "cascade" }),
  /** "streaming", "done", "error", "stopped" or "interrupted" (no chunk for 60 seconds, e.g. the server restarted). */
  status: text("status").notNull().default("streaming"),
  error: text("error"),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [
  index("ai_streams_conversation").on(t.conversationId, t.createdAt),
  // One answer at a time per conversation: a second chat request while one streams fails on insert (the lock).
  uniqueIndex("ai_streams_one_running").on(t.conversationId).where(sql`${t.status} = 'streaming'`),
]);

export const aiStreamChunks = pgTable("ai_stream_chunks", {
  streamId: text("stream_id").notNull().references(() => aiStreams.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull(),
  chunk: jsonb("chunk").$type<Record<string, unknown>>().notNull(),
}, (t) => [primaryKey({ columns: [t.streamId, t.seq] })]);

/** Images and .storekit files attached in the chat (both runtimes). Read back only by the project's members. */
export const aiFiles = pgTable("ai_files", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  mediaType: text("media_type").notNull(),
  size: integer("size").notNull(),
  dataBase64: text("data_base64").notNull(),
  createdAt: created(),
}, (t) => [index("ai_files_project").on(t.projectId, t.createdAt)]);

/**
 * Write tools RevenueDot AI has run, one row per approved tool call. Inserted before the write, so an approval runs at most
 * once: a replayed, resent or concurrently submitted approval of the same call is refused.
 */
export const aiToolRuns = pgTable("ai_tool_runs", {
  conversationId: text("conversation_id").notNull(),
  toolCallId: text("tool_call_id").notNull(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  toolName: text("tool_name").notNull(),
  createdAt: created(),
}, (t) => [primaryKey({ columns: [t.conversationId, t.toolCallId] })]);

/** Tokens the model used per key ("user:<id>", "project:<id>", "server") and UTC day, for the daily cost caps. */
export const aiUsage = pgTable("ai_usage", {
  key: text("key").notNull(),
  day: text("day").notNull(),
  turns: integer("turns").notNull().default(0),
  inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
  outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
}, (t) => [primaryKey({ columns: [t.key, t.day] })]);

/** Shareable cards, e.g. the project's first production sale. `id` is the unguessable token in the public URL. */
export const aiShareCards = pgTable("ai_share_cards", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  data: jsonb("data").$type<Record<string, unknown>>().notNull(),
  createdAt: created(),
}, (t) => [uniqueIndex("ai_share_cards_kind").on(t.projectId, t.kind)]);

/* ---- Stripe Connect and payment recovery (prd/web-billing/PRD.md §8, prd/payment-recovery/PRD.md, migration 0026) ---- */

/**
 * "Connect with Stripe" for one Stripe app. The connected account id itself is sealed in `apps.secrets`
 * (`stripe_connect_account_id`); `accountHash` (SHA-256 hex of it) routes the platform's Connect webhooks to the app.
 * `pending*` hold the hashed OAuth state and browser nonce while a connection is being made.
 */
export const stripeConnections = pgTable("stripe_connections", {
  appId: text("app_id").primaryKey().references(() => apps.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  /** not_connected, connected or disconnected. */
  status: text("status").notNull().default("not_connected"),
  /** oauth (an existing Stripe account) or account_link (an account created through RevenueDot's platform). */
  method: text("method"),
  /** live or test: which platform key acts for the account. */
  mode: text("mode").notNull().default("live"),
  accountHash: text("account_hash"),
  pendingStateHash: text("pending_state_hash"),
  pendingNonceHash: text("pending_nonce_hash"),
  pendingUntil: ts("pending_until"),
  pendingMode: text("pending_mode"),
  redirectUri: text("redirect_uri"),
  chargesEnabled: boolean("charges_enabled"),
  detailsSubmitted: boolean("details_submitted"),
  connectedAt: ts("connected_at"),
  connectedBy: text("connected_by"),
  disconnectedAt: ts("disconnected_at"),
  disconnectReason: text("disconnect_reason"),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [index("stripe_connections_account").on(t.accountHash)]);

/**
 * One billing issue of one subscription chain: opened when BILLING_ISSUE is derived, recovered by a renewal within the
 * window, lost when the window passes or the purchase is refunded. `token` is the random id in the email's links.
 */
export const recoveryCases = pgTable("recovery_cases", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  customerId: text("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  subscriptionId: text("subscription_id").references(() => subscriptions.id, { onDelete: "set null" }),
  appId: text("app_id"),
  store: text("store").notNull(),
  storeKey: text("store_key").notNull(),
  productId: text("product_id").notNull(),
  isSandbox: boolean("is_sandbox").notNull().default(false),
  /** open, recovered or lost. */
  status: text("status").notNull().default("open"),
  detectedAt: ts("detected_at").notNull(),
  graceExpiresAt: ts("grace_expires_at"),
  /** What the period is worth in USD: the revenue at risk. */
  atRiskUsd: doublePrecision("at_risk_usd"),
  email: text("email"),
  stepsSent: integer("steps_sent").notNull().default(0),
  /** When the next email is due; null when none is left. */
  nextStepAt: ts("next_step_at"),
  firstSentAt: ts("first_sent_at"),
  lastSentAt: ts("last_sent_at"),
  /** Why the last due step sent nothing (no_email, unsubscribed, mailer_failed, disabled). */
  skipReason: text("skip_reason"),
  token: text("token").notNull(),
  /**
   * The random id in the Customer Center link (customer info's `management_url`). Customer info is readable with the app's
   * public key, so this token never opens a Stripe portal by itself: for web purchases it only offers to email a link.
   */
  centerToken: text("center_token").notNull().default(sql`replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')`),
  clickedAt: ts("clicked_at"),
  unsubscribedAt: ts("unsubscribed_at"),
  resolvedAt: ts("resolved_at"),
  recoveredTransactionId: text("recovered_transaction_id"),
  recoveredUsd: doublePrecision("recovered_usd"),
  /** Recovered after at least one recovery email: the money RevenueDot recovered. */
  attributed: boolean("attributed").notNull().default(false),
  lostReason: text("lost_reason"),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("recovery_cases_token").on(t.token),
  uniqueIndex("recovery_cases_center_token").on(t.centerToken),
  uniqueIndex("recovery_cases_one_open").on(t.projectId, t.store, t.storeKey).where(sql`status = 'open'`),
  index("recovery_cases_project").on(t.projectId, t.detectedAt),
  index("recovery_cases_due").on(t.status, t.nextStepAt),
  index("recovery_cases_customer").on(t.customerId),
]);

/**
 * A one-time link to the Stripe customer portal, emailed when a customer asks for it from the Customer Center. Only the
 * SHA-256 of the token is kept; it works once, for 30 minutes.
 */
export const recoveryPortalLinks = pgTable("recovery_portal_links", {
  id: text("id").primaryKey(),
  caseId: text("case_id").notNull().references(() => recoveryCases.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  email: text("email").notNull(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  createdAt: created(),
}, (t) => [uniqueIndex("recovery_portal_links_token").on(t.tokenHash), index("recovery_portal_links_case").on(t.caseId)]);

/** One recovery email (or a step that could not be sent, with `error`). */
export const recoveryMessages = pgTable("recovery_messages", {
  id: text("id").primaryKey(),
  caseId: text("case_id").notNull().references(() => recoveryCases.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  step: integer("step").notNull(),
  channel: text("channel").notNull().default("email"),
  email: text("email"),
  sentAt: ts("sent_at").notNull(),
  error: text("error"),
}, (t) => [index("recovery_messages_case").on(t.caseId), index("recovery_messages_project").on(t.projectId, t.sentAt)]);

/**
 * Benchmarks (RevenueDot Cloud only, prd/attribution-benchmarks-insights §2). One project's own values for one slice
 * (platform × country), computed nightly while it shares. Used to build the aggregates and to show the project its own
 * value; never returned for another project. Deleted when the project stops sharing.
 */
export const benchmarkProjectValues = pgTable("benchmark_project_values", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  platform: text("platform").notNull(),
  country: text("country").notNull(),
  category: text("category").notNull(),
  /** { metric id: { value, sample } }; a metric under its minimum sample has value null. */
  metrics: jsonb("metrics").$type<Record<string, { value: number | null; sample: number }>>().notNull(),
  computedOn: text("computed_on").notNull(),
  computedAt: ts("computed_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.projectId, t.platform, t.country] })]);

/**
 * Published peer percentiles: no project ids, no means, no extremes. A row exists only when at least 10 projects
 * contributed (the 10th and 90th percentiles need 20); `projects` is rounded down to a multiple of 5.
 */
export const benchmarkAggregates = pgTable("benchmark_aggregates", {
  category: text("category").notNull(),
  platform: text("platform").notNull(),
  country: text("country").notNull(),
  metric: text("metric").notNull(),
  projects: integer("projects").notNull(),
  p10: doublePrecision("p10"),
  p25: doublePrecision("p25").notNull(),
  p50: doublePrecision("p50").notNull(),
  p75: doublePrecision("p75").notNull(),
  p90: doublePrecision("p90"),
  computedOn: text("computed_on").notNull(),
}, (t) => [primaryKey({ columns: [t.category, t.platform, t.country, t.metric] })]);

/** One row per UTC day the benchmark job ran: when it started and when it rebuilt the aggregates. */
export const benchmarkRuns = pgTable("benchmark_runs", {
  day: text("day").primaryKey(),
  startedAt: ts("started_at").notNull().defaultNow(),
  aggregatedAt: ts("aggregated_at"),
  projects: integer("projects").notNull().default(0),
  groups: integer("groups").notNull().default(0),
});

/**
 * AI growth insights (prd/attribution-benchmarks-insights §3): one row per project and ISO week (Monday, UTC). The
 * Overview reads it; the weekly digest emails it.
 */
export const aiInsights = pgTable("ai_insights", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  week: text("week").notNull(),
  /** "running", "ready" or "error". */
  status: text("status").notNull(),
  insights: jsonb("insights").$type<Record<string, unknown>[]>().notNull().default([]),
  /** The numbers pack the insights rest on. */
  data: jsonb("data").$type<Record<string, unknown>>(),
  provider: text("provider"),
  model: text("model"),
  error: text("error"),
  /** "schedule" or the id of the person who pressed Refresh. */
  generatedBy: text("generated_by"),
  generatedAt: ts("generated_at"),
  emailedAt: ts("emailed_at"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.projectId, t.week] })]);

/* ---- Full export, moves and Cloud billing (prd/moves-export, prd/cloud-billing, migration 0022) ---- */

export interface ArchiveFileEntry { name: string; rows: number; bytes: number; sha256: string }
export interface ArchiveTableEntry { name: string; columns: string[]; rows: number; checksum: string; files: ArchiveFileEntry[]; secretFiles?: ArchiveFileEntry[] }
/** Where an unfinished export stopped: the table index, the primary-key cursor in it, the last part, running sums. */
export interface ArchiveProgress { table: number; cursor: unknown[] | null; part: number; rows: number; sum: string }

/** One full export of a project (an archive). `secretKey` holds the passphrase-derived key, sealed, until the job ends. */
export const projectExports = pgTable("project_exports", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  /** queued, running, succeeded, failed, expired. */
  status: text("status").notNull().default("queued"),
  /** download (the dashboard or `revenuedot export`), move (`revenuedot move`), verify (checksums only, no files). */
  purpose: text("purpose").notNull().default("download"),
  includeSecrets: boolean("include_secrets").notNull().default(false),
  secretKey: text("secret_key"),
  /** PBKDF2 salt (base64) for the secrets files. */
  secretSalt: text("secret_salt"),
  /** r2, disk, s3 or db: where the files are. */
  storage: text("storage").notNull(),
  tables: jsonb("tables").$type<ArchiveTableEntry[]>().notNull().default([]),
  progress: jsonb("progress").$type<ArchiveProgress | null>(),
  manifest: jsonb("manifest").$type<Record<string, unknown> | null>(),
  rows: integer("rows").notNull().default(0),
  bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
  error: text("error"),
  requestedBy: text("requested_by"),
  createdAt: created(),
  startedAt: ts("started_at"),
  finishedAt: ts("finished_at"),
  expiresAt: ts("expires_at"),
}, (t) => [index("project_exports_project").on(t.projectId, t.createdAt), index("project_exports_due").on(t.status, t.nextAttemptAt)]);

/** Archive files when no bucket or disk is configured (and in tests). */
export const archiveBlobs = pgTable("archive_blobs", {
  key: text("key").primaryKey(),
  dataBase64: text("data_base64").notNull(),
  size: integer("size").notNull(),
  createdAt: created(),
});

/**
 * The target side of a move. Created from an import token (`rdi_`, only its hash is kept); the manifest arrives with
 * the first call, then each file. `filesDone` maps a file name to its SHA-256, so a re-sent file is skipped.
 */
export const projectImports = pgTable("project_imports", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  /** open (token issued), importing, finished, cancelled. */
  status: text("status").notNull().default("open"),
  projectId: text("project_id"),
  sourceUrl: text("source_url"),
  manifest: jsonb("manifest").$type<Record<string, unknown> | null>(),
  filesDone: jsonb("files_done").$type<Record<string, string>>().notNull().default({}),
  /** The passphrase-derived key for this import's secrets files, sealed; dropped at finish. */
  secretKey: text("secret_key"),
  report: jsonb("report").$type<Record<string, unknown>>().notNull().default({}),
  verify: jsonb("verify").$type<Record<string, unknown> | null>(),
  expiresAt: ts("expires_at").notNull(),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  finishedAt: ts("finished_at"),
}, (t) => [uniqueIndex("project_imports_token").on(t.tokenHash), index("project_imports_project").on(t.projectId)]);

/** A move this server runs for one of its projects (the dashboard's "Move this project"): a step machine over ticks. */
export const projectMoves = pgTable("project_moves", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  targetUrl: text("target_url").notNull(),
  /** The target's import token and the move's passphrase, sealed with this server's key. */
  secrets: text("secrets").notNull(),
  /** checking, ready (dry run done), copying, copied, finishing, finished, failed, cancelled. */
  status: text("status").notNull(),
  state: jsonb("state").$type<Record<string, unknown>>().notNull().default({}),
  error: text("error"),
  leaseUntil: ts("lease_until"),
  requestedBy: text("requested_by"),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [index("project_moves_project").on(t.projectId, t.createdAt)]);

/** RevenueDot Cloud billing per account (a user who owns projects). No row: no plan, no Stripe customer, not live. */
export const billingAccounts = pgTable("billing_accounts", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  /** none (building: free, no card), pro (Stripe subscription with a card on file) or enterprise (set by hand). */
  plan: text("plan").notNull().default("none"),
  /** none, active, past_due, unpaid, incomplete, paused, canceled (Stripe's subscription status, prd/cloud-billing). */
  status: text("status").notNull().default("none"),
  stripeCustomerId: text("stripe_customer_id"),
  stripeSubscriptionId: text("stripe_subscription_id"),
  currentPeriodEnd: ts("current_period_end"),
  cancelAt: ts("cancel_at"),
  /** When the account first started Pro (onboarding emails thank it once, prd/onboarding-emails/PRD.md). Kept when it lapses. The column keeps Pro's old name, Standard. */
  standardStartedAt: ts("standard_started_at"),
  /**
   * The go-live gate (prd/cloud-billing/PRD.md): when the billing pass first saw a live sale in a project this account owns,
   * and when the 14 days to start Pro end. Without a plan after `grace_ends_at`, live data and outbound deliveries pause.
   */
  liveAt: ts("live_at"),
  graceEndsAt: ts("grace_ends_at"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  createdAt: created(),
}, (t) => [uniqueIndex("billing_accounts_customer").on(t.stripeCustomerId)]);

/** Tracked revenue per project and calendar month (UTC, "YYYY-MM"), with the owner it is billed to. */
export const billingUsage = pgTable("billing_usage", {
  projectId: text("project_id").notNull(),
  month: text("month").notNull(),
  ownerUserId: text("owner_user_id"),
  projectName: text("project_name"),
  trackedRevenueUsd: doublePrecision("tracked_revenue_usd").notNull().default(0),
  transactions: integer("transactions").notNull().default(0),
  computedAt: ts("computed_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.projectId, t.month] }), index("billing_usage_owner").on(t.ownerUserId, t.month)]);

/** The last bill (in cents) reported to Stripe's meter per account and month. */
export const billingMeterReports = pgTable("billing_meter_reports", {
  userId: text("user_id").notNull(),
  month: text("month").notNull(),
  cents: integer("cents").notNull(),
  identifier: text("identifier").notNull(),
  reportedAt: ts("reported_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.month] })]);

/** Stripe invoices of RevenueDot Cloud accounts, kept from webhooks for the Billing page. */
export const billingInvoices = pgTable("billing_invoices", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  number: text("number"),
  status: text("status").notNull(),
  amountDue: integer("amount_due").notNull().default(0),
  amountPaid: integer("amount_paid").notNull().default(0),
  currency: text("currency").notNull().default("usd"),
  periodStart: ts("period_start"),
  periodEnd: ts("period_end"),
  hostedInvoiceUrl: text("hosted_invoice_url"),
  invoicePdf: text("invoice_pdf"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [index("billing_invoices_user").on(t.userId, t.createdAt)]);

/** Billing emails sent once: usage thresholds per month ("free_80"…) and dunning per invoice ("payment_failed:<invoice>"). */
export const billingNotices = pgTable("billing_notices", {
  userId: text("user_id").notNull(),
  key: text("key").notNull(),
  sentAt: ts("sent_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.key] })]);

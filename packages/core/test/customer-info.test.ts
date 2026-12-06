import { describe, expect, it } from "vitest";
import { buildCustomerInfo, type CustomerState, type Subscription } from "../src/index.js";

const DAY = 86_400_000;
const now = new Date("2026-09-01T12:00:00Z");
const at = (days: number) => new Date(now.getTime() + days * DAY);
const sub = (over: Partial<Subscription>): Subscription => ({
  productIdentifier: "pro", store: "app_store", isSandbox: false, purchaseDate: at(-30), originalPurchaseDate: at(-30),
  expiresDate: at(335), periodType: "normal", ...over,
});
const state = (subs: Subscription[], access?: CustomerState["access"]): CustomerState => ({
  originalAppUserId: "person_1", firstSeen: at(-60), lastSeen: now, originalApplicationVersion: null, originalPurchaseDate: at(-30),
  attributes: {}, subscriptions: subs, nonSubscriptions: [], ...(access ? { access } : {}),
});

// The SDKs build each EntitlementInfo from `subscriptions[entitlement.product_identifier]`: its store, expiration date,
// will-renew, period type and sandbox flag (purchases-ios EntitlementInfos.swift, purchases-android EntitlementInfoFactory).
// One product id sold on two stores must therefore show the record the entitlement was computed from.
describe("customer info: one product id on two stores", () => {
  const appleYearly = sub({ store: "app_store", storeTransactionId: "2000000001", expiresDate: at(335) });

  it("shows the active App Store record, not a Google Play record of the same product bought later that has expired", () => {
    const playLapsed = sub({ store: "play_store", productPlanIdentifier: "monthly", purchaseDate: at(-20), originalPurchaseDate: at(-20), expiresDate: at(-1), unsubscribeDetectedAt: at(-10), storeTransactionId: "GPA.1" });
    const ci = buildCustomerInfo(state([appleYearly, playLapsed]), { pro: ["pro"] }, now);
    expect(ci.subscriber.entitlements.pro).toMatchObject({ product_identifier: "pro", expires_date: "2027-08-02T12:00:00Z" });
    expect(ci.subscriber.subscriptions.pro).toMatchObject({ store: "app_store", expires_date: "2027-08-02T12:00:00Z", store_transaction_id: "2000000001", unsubscribe_detected_at: null });
  });

  it("shows the active record, not a later purchase of the same product that was refunded", () => {
    const playRefunded = sub({ store: "play_store", purchaseDate: at(-2), originalPurchaseDate: at(-2), expiresDate: at(28), refundedAt: at(-1), storeTransactionId: "GPA.2" });
    const ci = buildCustomerInfo(state([appleYearly, playRefunded]), { pro: ["pro"] }, now);
    expect(ci.subscriber.subscriptions.pro).toMatchObject({ store: "app_store", refunded_at: null });
  });

  it("follows the entitlement into a grace period, and keeps the latest purchase when both records grant the same access", () => {
    const stripeGrace = sub({ store: "stripe", purchaseDate: at(-31), expiresDate: at(-1), gracePeriodExpiresDate: at(400), billingIssuesDetectedAt: at(-1) });
    expect(buildCustomerInfo(state([appleYearly, stripeGrace]), { pro: ["pro"] }, now).subscriber.subscriptions.pro).toMatchObject({ store: "stripe" });
    const later = sub({ store: "play_store", purchaseDate: at(-5), expiresDate: at(335) });
    expect(buildCustomerInfo(state([appleYearly, later]), { pro: ["pro"] }, now).subscriber.subscriptions.pro).toMatchObject({ store: "play_store" });
  });

  it("a customer without sandbox access is shown the production record even when a sandbox one lasts longer", () => {
    const sandbox = sub({ store: "play_store", isSandbox: true, purchaseDate: at(-1), expiresDate: at(1000) });
    const ci = buildCustomerInfo(state([appleYearly, sandbox], { blocked: false, sandbox: false }), { pro: ["pro"] }, now);
    expect(ci.subscriber.subscriptions.pro).toMatchObject({ store: "app_store", is_sandbox: false });
  });
});

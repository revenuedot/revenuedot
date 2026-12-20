import type { OfferType, OwnershipType, PeriodType, Price, Store } from "@revenuedot/core";

/** A purchase proven by a store (or by the Test Store), normalised for storage. */
export interface VerifiedSubscription {
  kind: "subscription";
  store: Store;
  storeKey: string;
  productIdentifier: string;
  productPlanIdentifier?: string | null;
  isSandbox: boolean;
  purchaseDate: Date;
  originalPurchaseDate: Date;
  expiresDate: Date | null;
  periodType: PeriodType;
  ownershipType?: OwnershipType;
  unsubscribeDetectedAt?: Date | null;
  billingIssuesDetectedAt?: Date | null;
  /** App Store: Apple stopped retrying the failed renewal (subscriptions.billing_retry_ended_at). `undefined` = the store did not say. */
  billingRetryEndedAt?: Date | null;
  gracePeriodExpiresDate?: Date | null;
  refundedAt?: Date | null;
  autoResumeDate?: Date | null;
  storeTransactionId: string;
  originalTransactionId?: string | null;
  price?: Price | null;
  countryCode?: string | null;
  autoRenewProductId?: string | null;
  /** Why auto-renew is off beyond "the customer turned it off". `undefined` = the store did not say (keep what is stored). */
  cancelReason?: "PRICE_INCREASE" | "DEVELOPER_INITIATED" | "BILLING_ERROR" | null;
  /** Google Play: the answer to the cancel survey (CANCEL_SURVEY_REASON_…), when the customer gave one. */
  cancelSurveyReason?: string | null;
  /** Price increase consent state. `undefined` = the store did not say (keep what is stored). */
  priceIncreaseStatus?: "pending" | "accepted" | null;
  /** Google Play: the purchase token this one replaced (`linkedPurchaseToken` of an upgrade, downgrade or resubscribe). */
  replacesStoreKey?: string | null;
  /** When the store says the replaced chain ended (its line item expiry), if known. */
  replacedExpiresDate?: Date | null;
  /** Google Play: order ids of the replaced token (to find a chain imported by order id before its token was known). */
  replacedOrderIds?: string[] | null;
  /** Other store transaction ids of this chain that the store proved (Apple receipt history), for matching imported chains. */
  chainTransactionIds?: string[] | null;
  /** The offer this period was bought with (null: none) and the store's offer id. */
  offerType?: OfferType | null;
  offerId?: string | null;
  /** App Store: win-back offers Apple says the customer may redeem, from the renewal info. `undefined` = not read now (keep). */
  eligibleWinBackOfferIds?: string[] | null;
  /**
   * The store's own time for this state (Stripe: the paying invoice's `created`; App Store: the signed transaction's
   * `signedDate`; Google Play: when its subscriptions.get answered). A request carrying an older version than the stored
   * one never replaces that period. Undefined: unknown.
   */
  storeVersion?: Date | null;
  /**
   * The store says this is what was paid for the period (Stripe: the amount of a paid invoice), so a price of 0 is a real
   * $0 sale (a 100% coupon), not a placeholder that a paid amount will replace. Its webhooks go out at once.
   */
  priceFinal?: boolean;
}

export interface VerifiedOneTime {
  kind: "non_subscription";
  store: Store;
  productIdentifier: string;
  storeTransactionId: string;
  isSandbox: boolean;
  isConsumable: boolean;
  purchaseDate: Date;
  /** App Store: FAMILY_SHARED for a family member's copy of a non-consumable (a $0 sale). Unset: bought by this customer. */
  ownershipType?: "PURCHASED" | "FAMILY_SHARED";
  refundedAt?: Date | null;
  price?: Price | null;
  countryCode?: string | null;
  /**
   * As on subscriptions: when the store signed this state (App Store: the transaction's or notification's `signedDate`).
   * A request carrying an older version than the stored one (a late notification, a stale device copy) never replaces it,
   * so it cannot undo a refund. Undefined: unknown.
   */
  storeVersion?: Date | null;
  /** The price is what the store charged (Stripe: a completed Checkout Session's total), so a 0 is a real $0 sale. */
  priceFinal?: boolean;
}

export type VerifiedPurchase = VerifiedSubscription | VerifiedOneTime;

export interface AppRow { id: string; projectId: string; type: string; bundleId: string | null; credentials: Record<string, unknown> }

/** What the SDK posted to /v1/receipts, normalised across iOS and Android. */
export interface ReceiptInput {
  fetchToken: string | null;
  appTransaction: string | null;
  transactionId: string | null;
  productIds: string[];
  platformProducts: { productId: string; basePlanId?: string; offerId?: string }[];
  price: number | null;
  currency: string | null;
  storeCountry: string | null;
  normalDuration: string | null;
  isRestore: boolean;
  isSandboxHeader: boolean;
  storeUserId: string | null;
  /** Roku SDK: the free trial and intro price lengths of the product bought ("1 Days", "1 Years"), when it has them. */
  trialDuration?: string | null;
  introDuration?: string | null;
}

/** What a store adapter may look up about chains already stored (Stripe keeps an unpaid renewal's paid period). */
export interface VerifyExtra {
  storedPeriod?: (store: Store, storeKey: string) => Promise<{ storeTransactionId: string | null; purchaseDate: Date; price: Price | null; storeVersion?: Date | null } | null>;
}

export interface StoreAdapter {
  /** Verifies what the device posted and returns every purchase it proves. Throws RCError on invalid receipts. */
  verify(app: AppRow, input: ReceiptInput, catalog: { productType: (storeId: string) => string | null; productDuration: (storeId: string) => string | null; productPrice?: (storeId: string, want?: { currency?: string | null; country?: string | null }) => Price | null }, extra?: VerifyExtra): Promise<VerifiedPurchase[]>;
}

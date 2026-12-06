import { describe, expect, it } from "vitest";
import type { InfiniteData } from "@tanstack/react-query";
import type { List } from "../src/lib/api";
import type { Delivery } from "../src/pages/setup/data";
import { deliveryPollInterval, isDuePending, testDeliveryToast, upsertDeliveryPage } from "../src/pages/setup/webhook-helpers";

const delivery = (over: Partial<Delivery> = {}): Delivery => ({
  object: "webhook_delivery",
  id: "del_1",
  webhook_integration_id: "wh_1",
  event_id: "EVT_1",
  event_type: "TEST",
  status: "delivered",
  attempts: 1,
  next_attempt_at: null,
  response_status: 200,
  response_ms: 118,
  last_error: null,
  created_at: 1_700_000_000_000,
  ...over,
});

describe("webhook test UI helpers", () => {
  it("reports settled delivery status, failure reason, or queued fallback in the toast", () => {
    expect(testDeliveryToast(delivery())).toBe("Test event delivered (HTTP 200 · 118 ms).");
    expect(testDeliveryToast(delivery({ response_ms: null }))).toBe("Test event delivered (HTTP 200).");
    expect(testDeliveryToast(delivery({ status: "pending", attempts: 1, response_status: 500, last_error: "HTTP 500" }))).toBe("Test event failed (HTTP 500). Retry scheduled.");
    expect(testDeliveryToast(delivery({ status: "pending", attempts: 1, response_status: null, last_error: null }))).toBe("Test event failed (no answer). Retry scheduled.");
    expect(testDeliveryToast(delivery({ status: "pending", attempts: 0, response_status: null, response_ms: null, last_error: null }))).toBe("Test event queued. It arrives within a few seconds.");
  });

  it("polls every 1 s for due/fresh pending deliveries or an active fast-poll window, 3 s for scheduled retries, 20 s idle", () => {
    const now = 1_700_000_000_000;
    const page = (items: Delivery[]): List<Delivery>[] => [{ object: "list", items, next_page: null, url: "/deliveries" }];

    expect(isDuePending(delivery({ status: "pending", attempts: 0, next_attempt_at: now + 60_000 }), now)).toBe(true);
    expect(isDuePending(delivery({ status: "pending", attempts: 1, next_attempt_at: now + 2_000 }), now)).toBe(true);
    expect(isDuePending(delivery({ status: "pending", attempts: 1, next_attempt_at: now + 300_000 }), now)).toBe(false);

    expect(deliveryPollInterval(page([delivery()]), now + 5_000, now)).toBe(1_000);
    expect(deliveryPollInterval(page([delivery({ status: "pending", attempts: 0 })]), 0, now)).toBe(1_000);
    expect(deliveryPollInterval(page([delivery({ status: "pending", attempts: 1, next_attempt_at: now + 300_000 })]), 0, now)).toBe(3_000);
    expect(deliveryPollInterval(page([delivery()]), 0, now)).toBe(20_000);
  });

  it("upserts a freshly delivered test event immediately at the top of matching pages without duplicating its id", () => {
    const existing = delivery({ id: "del_old", event_type: "INITIAL_PURCHASE" });
    const cache: InfiniteData<List<Delivery>> = {
      pageParams: [null],
      pages: [{ object: "list", items: [existing], next_page: null, url: "/deliveries" }],
    };
    const fresh = delivery({ id: "del_new", status: "delivered", response_status: 200, response_ms: 95 });
    const nextAll = upsertDeliveryPage(cache, fresh, "all");
    expect(nextAll!.pages[0]!.items.map((d) => d.id)).toEqual(["del_new", "del_old"]);

    // Updating the same delivery replaces in place instead of duplicating.
    const updated = delivery({ id: "del_new", status: "delivered", response_status: 200, response_ms: 102 });
    const deduped = upsertDeliveryPage(nextAll, updated, "all");
    expect(deduped!.pages[0]!.items.map((d) => d.id)).toEqual(["del_new", "del_old"]);
    expect(deduped!.pages[0]!.items[0]!.response_ms).toBe(102);

    // Non-matching status tab is left untouched.
    const ignored = upsertDeliveryPage(cache, fresh, "failed");
    expect(ignored).toBe(cache);
  });
});

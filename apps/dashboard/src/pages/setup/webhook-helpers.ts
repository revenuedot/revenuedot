import type { InfiniteData } from "@tanstack/react-query";
import type { List } from "../../lib/api";
import type { Delivery } from "./data";

/** Toast copy for a test webhook delivery, reflecting the settled outcome when inline delivery ran. */
export function testDeliveryToast(d: Pick<Delivery, "status" | "attempts" | "response_status" | "response_ms" | "last_error">): string {
  if (d.status === "delivered") {
    const ms = d.response_ms !== null ? ` · ${d.response_ms} ms` : "";
    return `Test event delivered (HTTP ${d.response_status ?? 200}${ms}).`;
  }
  if (d.attempts > 0) {
    const reason = d.last_error ?? (d.response_status !== null ? `HTTP ${d.response_status}` : "no answer");
    return `Test event failed (${reason}). Retry scheduled.`;
  }
  return "Test event queued. It arrives within a few seconds.";
}

/** True when a delivery is pending and due now (or never attempted yet), warranting fast 1-second UI polling. */
export function isDuePending(d: Pick<Delivery, "status" | "attempts" | "next_attempt_at">, now: number): boolean {
  return d.status === "pending" && (d.attempts === 0 || (d.next_attempt_at ?? 0) <= now + 5_000);
}

/** Polling cadence for the webhook deliveries table: 1 s for live in-flight/due deliveries, 3 s for scheduled retries, 20 s idle. */
export function deliveryPollInterval(pages: List<Delivery>[] | undefined, fastPollUntil: number, now: number): number {
  if (now < fastPollUntil) return 1_000;
  if (pages?.some((p) => p.items.some((d) => isDuePending(d, now)))) return 1_000;
  if (pages?.some((p) => p.items.some((d) => d.status === "pending"))) return 3_000;
  return 20_000;
}

/** Inserts or updates a freshly returned delivery at the top of the infinite query cache when it matches the active status filter. */
export function upsertDeliveryPage(
  old: InfiniteData<List<Delivery>> | undefined,
  delivery: Delivery,
  statusFilter: "all" | Delivery["status"],
): InfiniteData<List<Delivery>> | undefined {
  if (!old || !old.pages.length) return old;
  if (statusFilter !== "all" && statusFilter !== delivery.status) return old;
  const pages = old.pages.map((page, i) => {
    const filtered = page.items.filter((x) => x.id !== delivery.id);
    return i === 0 ? { ...page, items: [delivery, ...filtered] } : { ...page, items: filtered };
  });
  return { ...old, pages };
}

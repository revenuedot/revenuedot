import { describe, expect, it } from "vitest";
import type { AppleNotificationSettingsResult } from "../src/pages/setup/data";
import { formatAppleNotificationResult } from "../src/pages/setup/apple-notif-helpers";

const base = (over: Partial<AppleNotificationSettingsResult> = {}): AppleNotificationSettingsResult => ({
  object: "notification_settings",
  app_id: "app_ios",
  store: "app_store",
  action: "apply",
  applied: true,
  app_store_app_id: "6400000001",
  app_name: "Wisekey",
  destination: "https://api.revenuedot.app/v1/notifications/apple/app_ios",
  production_url: "https://api.revenuedot.app/v1/notifications/apple/app_ios",
  sandbox_url: "https://api.revenuedot.app/v1/notifications/apple/app_ios",
  version: "V2",
  test_notification: {
    environment: "sandbox",
    status: "delivered",
    token: "tok_1234567890abcdef",
    first_send_attempt_result: "SUCCESS",
    received: true,
    error: null,
  },
  ...over,
});

describe("Apple Server Notifications v2 UI feedback", () => {
  it("formats apply + delivered, apply + async sent (with polling), apply + skipped, and apply + test failure", () => {
    expect(formatAppleNotificationResult(base())).toEqual({
      tone: "ok",
      message: "Production and Sandbox V2 URLs applied in App Store Connect (Apple ID 6400000001). Apple sandbox test notification delivered.",
      pollForReceipt: false,
    });

    const sent = formatAppleNotificationResult(base({
      test_notification: { environment: "sandbox", status: "sent", token: "tok_123", first_send_attempt_result: null, received: false, error: null },
    }));
    expect(sent.tone).toBe("live");
    expect(sent.pollForReceipt).toBe(true);
    expect(sent.message).toContain("waiting for Apple to deliver it");

    const skipped = formatAppleNotificationResult(base({
      test_notification: { environment: "sandbox", status: "skipped", token: null, first_send_attempt_result: null, received: false, error: "Save the In-App Purchase key to send an Apple test notification." },
    }));
    expect(skipped).toEqual({
      tone: "ok",
      message: "Production and Sandbox V2 URLs applied in App Store Connect (Apple ID 6400000001). Save the In-App Purchase key to send an Apple test notification.",
      pollForReceipt: false,
    });

    const testFailed = formatAppleNotificationResult(base({
      test_notification: { environment: "sandbox", status: "failed", token: null, first_send_attempt_result: null, received: false, error: "Apple has no URL yet." },
    }));
    expect(testFailed.tone).toBe("bad");
    expect(testFailed.pollForReceipt).toBe(false);
    expect(testFailed.message).toContain("Test notification failed: Apple has no URL yet.");
  });

  it("formats standalone test notification states", () => {
    expect(formatAppleNotificationResult(base({ action: "test", applied: false }))).toEqual({
      tone: "ok",
      message: "Apple sandbox test notification delivered and verified.",
      pollForReceipt: false,
    });

    const pending = formatAppleNotificationResult(base({
      action: "test",
      applied: false,
      test_notification: { environment: "production", status: "sent", token: "tok_1234567890abcdef", first_send_attempt_result: null, received: false, error: null },
    }));
    expect(pending.tone).toBe("live");
    expect(pending.pollForReceipt).toBe(true);
    expect(pending.message).toContain("production");
    expect(pending.message).toContain("tok_12345678…");

    const err = formatAppleNotificationResult(base({
      action: "test",
      applied: false,
      test_notification: { environment: "sandbox", status: "failed", token: "tok_1", first_send_attempt_result: "TLS_ISSUE", received: false, error: "Apple attempted to send the test notification and reported TLS_ISSUE." },
    }));
    expect(err).toEqual({
      tone: "bad",
      message: "Apple attempted to send the test notification and reported TLS_ISSUE.",
      pollForReceipt: false,
    });
  });
});

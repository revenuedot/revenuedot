import type { AppleNotificationSettingsResult } from "./data";

export interface AppleNotifFeedback {
  tone: "ok" | "live" | "bad";
  message: string;
  pollForReceipt: boolean;
}

/** Turns the server's Apple notification apply/test response into a clear status line and whether to fast-poll store_settings. */
export function formatAppleNotificationResult(r: AppleNotificationSettingsResult): AppleNotifFeedback {
  const t = r.test_notification;
  const appLabel = r.app_store_app_id ? ` (Apple ID ${r.app_store_app_id})` : "";
  if (r.action === "apply") {
    const base = `Production and Sandbox V2 URLs applied in App Store Connect${appLabel}.`;
    if (!t || t.status === "skipped") {
      return { tone: "ok", message: t?.error ? `${base} ${t.error}` : base, pollForReceipt: false };
    }
    if (t.status === "delivered") {
      return { tone: "ok", message: `${base} Apple ${t.environment} test notification delivered.`, pollForReceipt: false };
    }
    if (t.status === "sent") {
      return {
        tone: "live",
        message: `${base} Apple ${t.environment} test notification requested — waiting for Apple to deliver it.`,
        pollForReceipt: true,
      };
    }
    return {
      tone: "bad",
      message: `${base} Test notification failed: ${t.error ?? "Apple did not accept the test request."}`,
      pollForReceipt: false,
    };
  }

  if (t?.status === "delivered") {
    return { tone: "ok", message: `Apple ${t.environment} test notification delivered and verified.`, pollForReceipt: false };
  }
  if (t?.status === "sent") {
    return {
      tone: "live",
      message: `Apple ${t.environment} test notification requested${t.token ? ` (token ${t.token.slice(0, 12)}…)` : ""}. The status above updates once Apple delivers it.`,
      pollForReceipt: true,
    };
  }
  return {
    tone: "bad",
    message: t?.error ?? "Apple could not deliver the test notification.",
    pollForReceipt: false,
  };
}

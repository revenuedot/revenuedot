import { describe, expect, it } from "vitest";
import { CRON_URL, cronRequest, isCronRequest } from "../src/cron-relay.js";

const SECRET = "c2lnbmluZy1zZWVkLWZvci10ZXN0cy1vbmx5LTEyMzQ1Ng==";
const NOW = Date.parse("2026-12-20T05:00:30Z");

describe("cron relay", () => {
  it("accepts the cron's own request for this minute and the one before", async () => {
    const req = await cronRequest(SECRET, NOW);
    expect(req.url).toBe(CRON_URL);
    expect(await isCronRequest(req, SECRET, NOW)).toBe(true);
    expect(await isCronRequest(await cronRequest(SECRET, NOW), SECRET, NOW + 60_000)).toBe(true);
  });

  it("refuses an old, unsigned, wrongly signed, public-host or GET request", async () => {
    expect(await isCronRequest(await cronRequest(SECRET, NOW), SECRET, NOW + 2 * 60_000)).toBe(false);
    expect(await isCronRequest(new Request(CRON_URL, { method: "POST" }), SECRET, NOW)).toBe(false);
    expect(await isCronRequest(await cronRequest("another-secret", NOW), SECRET, NOW)).toBe(false);
    const signed = await cronRequest(SECRET, NOW);
    expect(await isCronRequest(new Request("https://api.revenuedot.app/__revenuedot/cron", { method: "POST", headers: signed.headers }), SECRET, NOW)).toBe(false);
    expect(await isCronRequest(new Request(CRON_URL, { method: "GET", headers: signed.headers }), SECRET, NOW)).toBe(false);
    expect(await isCronRequest(signed, undefined, NOW)).toBe(false);
  });
});

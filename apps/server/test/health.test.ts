import { describe, expect, it } from "vitest";
import { healthResponse, heartbeatUrl, pingHeartbeat } from "../src/health.js";

describe("health endpoints", () => {
  it("/healthz never touches the database; /readyz answers 503 when the database does not answer in 2 seconds", async () => {
    const never = () => new Promise(() => {});
    expect((await healthResponse("/healthz", { draining: () => false, ping: () => { throw new Error("never called"); } }))!.status).toBe(200);
    const slow = await healthResponse("/readyz", { draining: () => false, ping: never });
    expect(slow!.status).toBe(503);
    expect(await slow!.json()).toEqual({ status: "database_unavailable" });
    expect(slow!.headers.get("cache-control")).toBe("no-store");
    expect((await healthResponse("/readyz", { draining: () => false, ping: async () => 1 }))!.status).toBe(200);
  }, 5_000);
});

describe("heartbeat", () => {
  it("accepts only https URLs and drops trailing slashes", () => {
    expect(heartbeatUrl(undefined)).toBeNull();
    expect(heartbeatUrl("  ")).toBeNull();
    expect(heartbeatUrl("http://hb.example.com/x")).toBeNull();
    expect(heartbeatUrl("not a url")).toBeNull();
    expect(heartbeatUrl(" https://uptime.betterstack.com/api/v1/heartbeat/abc/ ")).toBe("https://uptime.betterstack.com/api/v1/heartbeat/abc");
  });

  it("pings the URL after a finished run and <url>/fail after a failed one; never throws", async () => {
    const seen: string[] = [];
    const ok: typeof fetch = async (u) => { seen.push(String(u)); return new Response("ok"); };
    await pingHeartbeat("https://hb.example.com/t", true, ok);
    await pingHeartbeat("https://hb.example.com/t", false, ok);
    await pingHeartbeat(null, true, ok);
    expect(seen).toEqual(["https://hb.example.com/t", "https://hb.example.com/t/fail"]);
    await expect(pingHeartbeat("https://hb.example.com/t", true, async () => { throw new Error("offline"); })).resolves.toBeUndefined();
    await expect(pingHeartbeat("https://hb.example.com/t", true, async () => new Response("no", { status: 500 }))).resolves.toBeUndefined();
  });
});

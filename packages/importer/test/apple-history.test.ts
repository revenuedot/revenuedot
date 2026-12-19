import { afterEach, describe, expect, it } from "vitest";
import { appleHistoryCommand, type AppleHistoryRun } from "../src/apple-history.js";
import { main } from "../src/cli.js";
import type { RevenueDotClient } from "../src/revenuedot.js";
import { serveHarness, setup, type Env } from "./helpers.js";

const run = (over: Partial<AppleHistoryRun>): AppleHistoryRun => ({
  id: "ahi_1", app_id: "app_ios", status: "queued", progress: 0, through: null, notifications: 0, created: 0, known: 0, skipped: 0, failed: 0, last_error: null, ...over,
});

/** A RevenueDot server that has one App Store app and one Play app; the App Store import finishes on the second look. */
function fakeServer(states: AppleHistoryRun[]) {
  const posted: string[] = [];
  let looks = 0;
  const rd = {
    project: async () => ({ id: "proj1", name: "Scanner" }),
    apps: async () => [{ id: "app_ios", name: "Scanner iOS", type: "app_store" }, { id: "app_play", name: "Scanner Android", type: "play_store" }],
    post: async (path: string) => { posted.push(path); return { ...run({}), queued: true }; },
    get: async () => ({ items: [states[Math.min(looks++, states.length - 1)]] }),
  } as unknown as RevenueDotClient;
  return { rd, posted };
}

describe("npx revenuedot import apple", () => {
  let e: Env | undefined;
  afterEach(async () => { await e?.close(); e = undefined; });

  it("starts an import for each App Store app and, with --wait, prints progress until it is done", async () => {
    const { rd, posted } = fakeServer([
      run({ status: "running", progress: 0.5, through: Date.parse("2026-09-20T00:00:00Z"), notifications: 400, created: 120 }),
      run({ status: "done", progress: 1, through: Date.parse("2026-12-19T00:00:00Z"), notifications: 900, created: 310 }),
    ]);
    const out: string[] = [];
    const code = await appleHistoryCommand(rd, { wait: true, sleep: async () => {} }, { out: (s) => out.push(s), err: (s) => out.push(`ERR ${s}`) });
    expect(code).toBe(0);
    expect(posted).toEqual(["/apps/app_ios/actions/import_apple_history"]);
    expect(out).toEqual([
      "Scanner iOS: import started",
      "Scanner iOS: running, 50% (through 2026-09-20), 400 notifications read, 120 purchases added",
      "Scanner iOS: done, 100% (through 2026-12-19), 900 notifications read, 310 purchases added",
    ]);
  });

  it("fails when an import fails", async () => {
    const { rd } = fakeServer([run({ status: "failed", last_error: "The App Store rejected the in-app purchase key" })]);
    const out: string[] = [];
    expect(await appleHistoryCommand(rd, { wait: true, sleep: async () => {} }, { out: (s) => out.push(s), err: (s) => out.push(s) })).toBe(1);
    expect(out.at(-1)).toMatch(/failed, .*rejected the in-app purchase key/);
  });

  it("reports an App Store app without an In-App Purchase key (against a real server)", async () => {
    e = await setup();
    const server = await serveHarness(e.h);
    const out: string[] = [];
    const err: string[] = [];
    try {
      const code = await main(["import", "apple", "--to", server.url], { out: (s) => out.push(s), err: (s) => err.push(s), env: { REVENUEDOT_API_KEY: e.h.ids.secretKey } });
      expect(code).toBe(1);
      expect(err.join("\n")).toMatch(/In-App Purchase key/);
    } finally { await server.close(); }
  });

  it("needs --to", async () => {
    const err: string[] = [];
    expect(await main(["import", "apple"], { out: () => {}, err: (s) => err.push(s), env: { REVENUEDOT_API_KEY: "sk_x" } })).toBe(2);
    expect(err[0]).toMatch(/Missing --to/);
  });
});

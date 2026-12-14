import { afterEach, describe, expect, it } from "vitest";
import { harness, type Harness } from "../../../packages/contract/src/harness.js";
import { buildInfoFrom, type BuildInfo } from "../src/build-info.js";
import { createApp } from "../src/app.js";
import { defaultStores } from "../src/stores/index.js";

/** GET /v1/version (issue #208): the running build's commit, release tag and build time; "unknown" when not set. */
const SHA = "4b474789c0ffee00112233445566778899aabbcc";

describe("build info", () => {
  let h: Harness | undefined;
  afterEach(async () => { await h?.close(); h = undefined; });
  const appWith = async (build?: BuildInfo) => { h = await harness(); return createApp({ db: h.db, now: h.now, stores: defaultStores(), ...(build ? { build } : {}) }); };

  it("answers the build's commit, tag and time without an API key, from either host", async () => {
    const app = await appWith(buildInfoFrom({ REVENUEDOT_BUILD_COMMIT: SHA.toUpperCase(), REVENUEDOT_BUILD_VERSION: "v2026.12.07", REVENUEDOT_BUILD_TIME: "2026-12-14T09:30:00Z" }));
    for (const origin of ["http://localhost", "https://app.revenuedot.app", "https://api.revenuedot.app"]) {
      const res = await app.fetch(new Request(`${origin}/v1/version`));
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({
        version: "v2026.12.07",
        commit: SHA,
        commit_short: "4b47478",
        built_at: "2026-12-14T09:30:00.000Z",
        commit_url: `https://github.com/revenuedot/revenuedot/commit/${SHA}`,
      });
    }
  });

  it("says unknown for every field when the build carries no metadata", async () => {
    const app = await appWith();
    const res = await app.fetch(new Request("http://localhost/v1/version"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: "unknown", commit: "unknown", commit_short: "unknown", built_at: "unknown", commit_url: null });
  });

  it("never guesses: malformed values are unknown, and only the four build facts come back", () => {
    const b = buildInfoFrom({ REVENUEDOT_BUILD_COMMIT: "4b47478", REVENUEDOT_BUILD_VERSION: "v1 <script>", REVENUEDOT_BUILD_TIME: "yesterday", DATABASE_URL: "postgres://secret", REVENUEDOT_SIGNING_KEY: "x" });
    expect(b).toEqual({ version: "unknown", commit: "unknown", commit_short: "unknown", built_at: "unknown", commit_url: null });
    expect(Object.keys(buildInfoFrom({ REVENUEDOT_BUILD_COMMIT: SHA })).sort()).toEqual(["built_at", "commit", "commit_short", "commit_url", "version"]);
    expect(buildInfoFrom({ REVENUEDOT_BUILD_COMMIT: ` ${SHA}\n`, REVENUEDOT_BUILD_VERSION: "" })).toMatchObject({ commit: SHA, version: "unknown", built_at: "unknown" });
  });
});

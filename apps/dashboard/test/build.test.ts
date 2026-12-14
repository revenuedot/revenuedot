import { describe, expect, it } from "vitest";
import { buildRows, DASHBOARD_BUILD, toBuild } from "../src/lib/build";

const A = "4b474789c0ffee00112233445566778899aabbcc";
const B = "8f1b87fc00000000000000000000000000000000";

describe("build info in the dashboard (issue #208)", () => {
  it("a bundle built without metadata is unknown, never guessed", () => {
    expect(DASHBOARD_BUILD).toEqual({ version: "unknown", commit: "unknown", commit_short: "unknown", built_at: "unknown", commit_url: null });
    expect(toBuild({ commit: "4b47478", version: "", built_at: "soon" }).commit).toBe("unknown");
  });

  it("shows only the API when the bundle has no commit or the same one", () => {
    const api = toBuild({ commit: A, version: "v2026.12.07", built_at: "2026-12-14T09:30:00Z" });
    expect(api).toMatchObject({ commit_short: "4b47478", commit_url: `https://github.com/revenuedot/revenuedot/commit/${A}` });
    expect(buildRows(api, toBuild(null)).map((r) => r.label)).toEqual(["API"]);
    expect(buildRows(api, toBuild({ commit: A })).map((r) => r.label)).toEqual(["API"]);
  });

  it("shows both when the bundle's commit differs from the API's, and the API as unknown when it did not answer", () => {
    expect(buildRows(toBuild({ commit: A }), toBuild({ commit: B })).map((r) => [r.label, r.build.commit_short])).toEqual([["API", "4b47478"], ["Dashboard", "8f1b87f"]]);
    expect(buildRows(null, toBuild({ commit: B })).map((r) => [r.label, r.build.commit])).toEqual([["API", "unknown"], ["Dashboard", B]]);
  });
});

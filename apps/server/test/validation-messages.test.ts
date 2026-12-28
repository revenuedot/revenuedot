import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { harness, type Harness } from "../../../packages/contract/src/harness.js";
import { check } from "../src/validation.js";

/** API error messages keep the wording clients already parse and show, whatever zod's own defaults say. */
const first = (schema: z.ZodType, input: unknown) => {
  const r = check(schema, input);
  if (r.success) throw new Error("expected a validation error");
  const i = r.error.issues[0]!;
  return `${i.path.join(".")}: ${i.message}`;
};

describe("validation messages", () => {
  const S = z.object({
    name: z.string().min(1).max(5).optional(), n: z.number().int().min(1).max(9).optional(), positive: z.number().positive().optional(), under: z.number().lt(3).optional(),
    step: z.number().multipleOf(5).optional(), kind: z.enum(["a", "b"]).optional(), one: z.enum(["only"]).optional(), lit: z.literal("x").optional(),
    list: z.array(z.string()).min(1).max(2).optional(), exact: z.string().length(3).optional(), email: z.string().email().optional(), url: z.string().url().optional(),
    re: z.string().regex(/^a$/).optional(), map: z.record(z.string(), z.unknown()).optional(), either: z.union([z.string(), z.number()]).optional(), flag: z.boolean().optional(),
    own: z.string().min(3, "is too short").optional(),
  }).strict();

  it.each([
    [{ name: 1 }, "name: Expected string, received number"],
    [{ name: null }, "name: Expected string, received null"],
    [{ name: [] }, "name: Expected string, received array"],
    [{ name: "" }, "name: String must contain at least 1 character(s)"],
    [{ name: "abcdef" }, "name: String must contain at most 5 character(s)"],
    [{ exact: "ab" }, "exact: String must contain exactly 3 character(s)"],
    [{ exact: "abcd" }, "exact: String must contain exactly 3 character(s)"],
    [{ n: 1.5 }, "n: Expected integer, received float"],
    [{ n: "1" }, "n: Expected number, received string"],
    [{ n: 0 }, "n: Number must be greater than or equal to 1"],
    [{ n: 10 }, "n: Number must be less than or equal to 9"],
    [{ positive: 0 }, "positive: Number must be greater than 0"],
    [{ under: 3 }, "under: Number must be less than 3"],
    [{ step: 3 }, "step: Number must be a multiple of 5"],
    [{ kind: "c" }, "kind: Invalid enum value. Expected 'a' | 'b', received 'c'"],
    [{ kind: 1 }, "kind: Expected 'a' | 'b', received number"],
    [{ one: "c" }, "one: Invalid enum value. Expected 'only', received 'c'"],
    [{ lit: "y" }, 'lit: Invalid literal value, expected "x"'],
    [{ list: [] }, "list: Array must contain at least 1 element(s)"],
    [{ list: ["a", "b", "c"] }, "list: Array must contain at most 2 element(s)"],
    [{ list: {} }, "list: Expected array, received object"],
    [{ email: "nope" }, "email: Invalid email"],
    [{ url: "nope" }, "url: Invalid url"],
    [{ re: "b" }, "re: Invalid"],
    [{ map: "x" }, "map: Expected object, received string"],
    [{ either: true }, "either: Invalid input"],
    [{ flag: "true" }, "flag: Expected boolean, received string"],
    [{ own: "a" }, "own: is too short"],
    [{ other: 1, more: 2 }, ": Unrecognized key(s) in object: 'other', 'more'"],
    [[], ": Expected object, received array"],
  ])("%j", (input, message) => { expect(first(S, input)).toBe(message); });

  it("a missing field is Required", () => {
    expect(first(z.object({ name: z.string() }), {})).toBe("name: Required");
    expect(first(z.object({ kind: z.enum(["a", "b"]) }), {})).toBe("kind: Required");
  });

  it("a union names the field when one option matches in shape", () => {
    const U = z.object({ x: z.union([z.object({ days: z.number().int().min(1) }).strict(), z.object({ until: z.number().int() }).strict()]) });
    expect(first(U, { x: { days: 1.5 } })).toBe("x.days: Expected integer, received float");
    expect(first(U, { x: { days: 0 } })).toBe("x.days: Number must be greater than or equal to 1");
    expect(first(U, { x: { other: 1 } })).toBe("x: Invalid input");
  });

  it("an oversized array stops at its length limit instead of recording an issue per element (GHSA-mrhx-c7xc-m3w5)", () => {
    const r = check(z.object({ rows: z.array(z.object({ id: z.string() })).max(200) }), { rows: Array(100_000).fill(1) });
    if (r.success) throw new Error("expected a validation error");
    expect(r.error.issues.length).toBeLessThan(1_000);
    expect(r.error.issues[0]!.message).toBe("Array must contain at most 200 element(s)");
  });
});

describe("validation messages over HTTP", () => {
  let h: Harness;
  beforeEach(async () => { h = await harness(); });
  afterEach(async () => { await h.close(); });
  const post = async (path: string, body: unknown) => {
    const res = await h.fetch(`/v2/projects/proj1${path}`, { method: "POST", key: h.ids.secretKey, body: JSON.stringify(body), headers: { "content-type": "application/json" } } as any);
    return { status: res.status, body: await res.json() as any };
  };

  it("names the field and keeps the wording", async () => {
    const r = await post("/offerings", { lookup_key: 5 });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ type: "parameter_error", param: "lookup_key", message: "lookup_key: Expected string, received number" });
  });

  it("an unknown integration event name lists the valid ones", async () => {
    const r = await post("/integrations/partners", { type: "amplitude", settings: {}, event_names: { nope: "X" } });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/^event_names: unknown event 'nope'\. Use initial_purchase, /);
  });
});

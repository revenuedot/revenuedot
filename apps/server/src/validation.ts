import { z } from "zod";

/**
 * Validation messages of the API. They reach clients (`"name: Required"`), so they stay as zod 3 wrote them; zod 4 words
 * its defaults differently. A message set on a schema still wins over this map.
 */
const quoted = (values: readonly unknown[]) => values.map((v) => (typeof v === "string" ? `'${v}'` : String(v))).join(" | ");

function received(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number" && Number.isNaN(v)) return "nan";
  return typeof v;
}

const FORMATS: Record<string, string> = { regex: "Invalid" };

export const apiMessage: z.core.$ZodErrorMap = (i) => {
  switch (i.code) {
    case "invalid_type":
      if (i.input === undefined) return "Required";
      if (typeof i.input === "number" && i.expected === "int") return "Expected integer, received float";
      return `Expected ${i.expected === "record" ? "object" : i.expected === "int" ? "number" : i.expected}, received ${received(i.input)}`;
    case "invalid_value":
      if ((i.inst?._zod.def as { type?: string } | undefined)?.type === "literal") return `Invalid literal value, expected ${JSON.stringify(i.values[0])}`;
      if (i.input === undefined) return "Required";
      return typeof i.input === "string"
        ? `Invalid enum value. Expected ${quoted(i.values)}, received '${i.input}'`
        : `Expected ${quoted(i.values)}, received ${received(i.input)}`;
    case "unrecognized_keys":
      return `Unrecognized key(s) in object: ${i.keys.map((k) => `'${k}'`).join(", ")}`;
    case "invalid_key":
      return i.issues[0]?.message ?? "Invalid input";
    case "invalid_format":
      return FORMATS[i.format] ?? `Invalid ${i.format}`;
    case "too_small":
      if (i.origin === "array") return `Array must contain ${i.exact ? "exactly" : i.inclusive ? "at least" : "more than"} ${i.minimum} element(s)`;
      if (i.origin === "string") return `String must contain ${i.exact ? "exactly" : i.inclusive ? "at least" : "over"} ${i.minimum} character(s)`;
      return `Number must be ${i.inclusive ? "greater than or equal to" : "greater than"} ${i.minimum}`;
    case "too_big":
      if (i.origin === "array") return `Array must contain ${i.exact ? "exactly" : i.inclusive ? "at most" : "less than"} ${i.maximum} element(s)`;
      if (i.origin === "string") return `String must contain ${i.exact ? "exactly" : i.inclusive ? "at most" : "under"} ${i.maximum} character(s)`;
      return `Number must be ${i.inclusive ? "less than or equal to" : "less than"} ${i.maximum}`;
    case "not_multiple_of":
      return `Number must be a multiple of ${i.divisor}`;
    default:
      return "Invalid input";
  }
};

/** `safeParse` for input whose error message is sent back to the client. */
export const check = <T extends z.ZodType>(schema: T, input: unknown) => schema.safeParse(input, { error: apiMessage });

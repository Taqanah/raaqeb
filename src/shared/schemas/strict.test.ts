import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { brokenRule } from "./broken-rule.ts";
import { strict } from "./strict.ts";

const part = z.object({ a: z.string() });
const loose = z
  .object({
    kind: z.discriminatedUnion("type", [
      z.object({ part, type: z.literal("x") }),
    ]),
    list: z.array(part).default([]),
    maybe: part.optional(),
    named: z.record(z.string(), part).optional(),
    piped: part.transform(({ a }) => a).optional(),
  })
  .describe("An input.")
  .refine(({ list }) => list.length < 2, { path: ["list"] });
const kind = { part: { a: "a" }, type: "x" };
const extra = { a: "a", b: "b" };

/** Where the strict schema finds a key it does not know. */
const unknownIn = (input: unknown) =>
  strict(loose)
    .safeParse(input)
    .error?.issues.filter(({ code }) => code === "unrecognized_keys")
    .map(({ path }) => path.join("."));

describe("a strict schema", () => {
  test.each([
    ["", { b: 1, kind }],
    ["kind", { kind: { ...kind, b: 1 } }],
    ["kind.part", { kind: { ...kind, part: extra } }],
    ["list.0", { kind, list: [extra] }],
    ["maybe", { kind, maybe: extra }],
    ["named.x", { kind, named: { x: extra } }],
    ["piped", { kind, piped: extra }],
  ])("an unknown key at '%s': refused there", (at, input) => {
    expect(loose.safeParse(input).success).toBe(true);
    expect(unknownIn(input)).toEqual([at]);
  });

  test("10,000 unknown keys of 800 characters: the issue holds the first few, and the count", () => {
    const names = Array.from({ length: 10_000 }, (_, at) =>
      `${at}`.padEnd(800, "k")
    );
    const input = Object.fromEntries(names.map((name) => [name, 1]));
    const { error } = strict(z.object({})).safeParse(input);
    expect(JSON.stringify(error?.issues).length).toBeLessThan(1000);
    expect(
      error?.issues.map((issue) => brokenRule(issue, input).values)
    ).toEqual([
      {
        keys: `${names
          .slice(0, 5)
          .map((name) => `${name.slice(0, 40)}…`)
          .join(", ")}, +9995`,
      },
    ]);
  });

  test("everything else stays: defaults, transforms, refinements and words", () => {
    expect(strict(loose).parse({ kind, piped: { a: "a" } })).toEqual({
      kind: { part: { a: "a" }, type: "x" },
      list: [],
      piped: "a",
    });
    const long = { kind, list: [{ a: "a" }, { a: "a" }] };
    expect(strict(loose).safeParse(long).error?.issues[0]?.path).toEqual([
      "list",
    ]);
    expect(strict(loose).description).toBe("An input.");
  });
});

import { describe, expect, test } from "bun:test";
import { invalidAt } from "@/shared/schemas/issue.ts";
import { apply, readFile } from "./apply.ts";
import { refusalOf } from "./client.ts";

const file = `
source: shop
monitors:
  - key: site
    name: \${NAME}
    config: { type: http, url: "https://\${HOST}/\${HOST}?a=$HOME&b=\${lower}" }
    credentials: { auth: { kind: bearer, token: "\${TOKEN}" } }
`;
const env = { HOST: "shop.test", NAME: "a: b\n- c", TOKEN: 'to"ken\\1' };

/** How a file names a variable. */
const variable = (name: string) => `\${${name}}`;

describe("a file of monitors", () => {
  test("a value from the environment: filled in after the file is read, so it never changes its shape", () => {
    expect(readFile(file, env).monitors).toEqual({
      monitors: [
        {
          config: {
            type: "http",
            url: `https://shop.test/shop.test?a=$HOME&b=${variable("lower")}`,
          },
          credentials: { auth: { kind: "bearer", token: 'to"ken\\1' } },
          key: "site",
          name: "a: b\n- c",
        },
      ],
      source: "shop",
    });
  });

  test("names every variable the environment does not set, and is no use half filled", () => {
    expect(() => readFile(file, { NAME: "x" })).toThrow("HOST, TOKEN");
  });

  test("a file that is not YAML: the error says so", () => {
    expect(() => readFile("a: [", {})).toThrow("not YAML");
  });

  test("hides what the environment gave it, as it is and inside a JSON text", () => {
    const { text: hide, variables } = readFile(file, env).hidden;
    expect(hide(`sent ${env.TOKEN} to shop.test`)).toBe(
      `sent ${variable("TOKEN")} to ${variable("HOST")}`
    );
    expect(hide(JSON.stringify({ body: env.TOKEN }))).toBe(
      JSON.stringify({ body: variable("TOKEN") })
    );
    expect(variables("https://shop.test/", undefined)).toEqual([
      variable("HOST"),
    ]);
  });

  test("a variable that left the file: hidden where the install still holds its value", () => {
    const { variables } = readFile("source: shop", {
      CI: "true",
      HOOK_TOKEN: "old-hook-secret",
    }).hidden;
    const old = "https://shop.test/?token=old-hook-secret";
    expect(variables(old, "https://shop.test/")).toEqual([
      variable("HOOK_TOKEN"),
    ]);
    expect(variables("https://shop.test/", old)).toEqual([]);
    expect(variables("true", "false")).toEqual([]);
  });

  test.each([
    [422, invalidAt({ code: "too_many", path: [], values: { max: 50_000 } })],
    [413, undefined],
  ])(
    "a file larger than one call takes, answered %i: told to split it, each part with its own source",
    async (status, body) => {
      const answer = { at: 0, body, status, text: "" };
      const line = {
        command: "apply",
        delete: false,
        dryRun: true,
        file: "-",
        json: false,
      } as const;
      await expect(
        apply(() => Promise.resolve(answer), line, "source: shop", {})
      ).rejects.toThrow("split it into files, each with a source of its own");
      expect(refusalOf({ ...answer, status: 413 }).message).toContain(
        "larger than the install"
      );
    }
  );
});

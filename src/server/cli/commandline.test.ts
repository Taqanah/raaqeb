import { describe, expect, test } from "bun:test";
import { parseClientLine } from "./commandline.ts";

const refusal = (...args: Parameters<typeof parseClientLine>) => {
  const read = parseClientLine(...args);
  if (read.ok) {
    throw new Error("expected a refused line");
  }
  return read.message;
};

describe("a client command's line", () => {
  test("reads its words and flags in any order", () => {
    expect(
      parseClientLine("wait", ["--for=2m", "--json", "API", "--timeout", "1h"])
    ).toEqual({
      line: {
        command: "wait",
        forMs: 120_000,
        json: true,
        selector: { group: undefined, monitor: "API" },
        timeoutMs: 3_600_000,
      },
      ok: true,
    });
    expect(parseClientLine("wait", ["--group", "Checkout"])).toMatchObject({
      line: { forMs: 0, timeoutMs: 300_000 },
    });
    expect(
      parseClientLine("api", ["post", "/api/v1/monitors", "--input", "-"])
    ).toEqual({
      line: {
        command: "api",
        input: "-",
        method: "POST",
        path: "/api/v1/monitors",
      },
      ok: true,
    });
  });

  test("asks for the help wherever the flag stands, long or short", () => {
    for (const args of [["--help"], ["API", "-h"]]) {
      expect(parseClientLine("wait", args)).toEqual({
        line: { command: "help" },
        ok: true,
      });
    }
  });

  test.each<[string, Parameters<typeof parseClientLine>]>([
    ["wait needs a monitor", ["wait", []]],
    ["not both", ["wait", ["API", "--group", "Checkout"]]],
    ["outage needs a monitor", ["outage", ["--json"]]],
    ["quote a name", ["outage", ["Main", "site"]]],
    ["status takes no name", ["status", ["Shop"]]],
    ["unknown flag: --yes", ["status", ["--yes"]]],
    ["--group needs a value", ["status", ["--group"]]],
    ["a time as 90s", ["wait", ["API", "--for", "2"]]],
    ["a time as 90s", ["wait", ["API", "--timeout", "1d"]]],
    ["longer than --for", ["wait", ["API", "--for", "5m"]]],
    ["api takes GET", ["api", ["PATCH", "/api/v1/monitors"]]],
    ["starts with /api/v1/", ["api", ["GET", "https://a.test/api/v1/x"]]],
    ["starts with /api/v1/", ["api", ["GET"]]],
  ])(
    "a line that is wrong is refused with what is wrong, %s, and how it is used",
    (why, line) => {
      const message = refusal(...line);
      expect(message).toContain(why);
      expect(message).toContain(`Usage: raaqeb ${line[0]}`);
    }
  );
});

import { describe, expect, test } from "bun:test";
import { cpuMsOf } from "@/shared/cpu-fixture.ts";
import { observedMaxLength } from "@/shared/schemas/reason.ts";
import {
  evaluateAssertions,
  type ObservedResponse,
  statusInSet,
} from "./assertions.ts";
import { credentialMask, credentialPatterns } from "./capture.ts";

const encoder = new TextEncoder();

function response(
  overrides: Partial<ObservedResponse> & { text?: string } = {}
): ObservedResponse {
  const { text, ...rest } = overrides;
  return {
    body: encoder.encode(
      text ?? '{"status":"healthy","count":3,"nested":{"ok":true}}'
    ),
    headers: new Headers({
      "content-type": "application/json",
      "x-env": "prod",
    }),
    responseMs: 120,
    statusCode: 200,
    ...rest,
  };
}

describe("a status set", () => {
  test("a class, a code and a range each match what they name", () => {
    expect(statusInSet(["2xx"], 204)).toBe(true);
    expect(statusInSet(["2xx"], 301)).toBe(false);
    expect(statusInSet(["204"], 204)).toBe(true);
    expect(statusInSet(["204"], 200)).toBe(false);
    expect(statusInSet(["200-299"], 299)).toBe(true);
    expect(statusInSet(["200-299"], 300)).toBe(false);
    expect(statusInSet(["301", "4xx"], 404)).toBe(true);
  });
});

describe("the success rules", () => {
  test("an empty body with a passing status is up", () => {
    expect(
      evaluateAssertions(
        [{ codes: ["2xx"], kind: "status" }],
        response({ text: "" })
      )
    ).toEqual({ ok: true });
  });

  test("a status outside the set is the reason unexpected status, with the set and the code", () => {
    expect(
      evaluateAssertions(
        [{ codes: ["2xx", "304"], kind: "status" }],
        response({ statusCode: 503 })
      )
    ).toEqual({
      assertion: { codes: ["2xx", "304"], kind: "status" },
      ok: false,
      params: {
        expected: ["2xx", "304"],
        observed: 503,
        reason: "unexpected_status",
      },
      reason: "unexpected_status",
    });
  });

  test("body contains and does not contain read the body as text", () => {
    expect(
      evaluateAssertions(
        [{ kind: "body_contains", text: "healthy" }],
        response()
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAssertions(
        [{ kind: "body_not_contains", text: "error" }],
        response()
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAssertions([{ kind: "body_contains", text: "error" }], response())
    ).toEqual({
      assertion: { kind: "body_contains", text: "error" },
      ok: false,
      params: {
        expected: "error",
        observed: '{"status":"healthy","count":3,"nested":{"ok":true}}',
        reason: "assertion_failed",
      },
      reason: "assertion_failed",
    });
    expect(
      evaluateAssertions(
        [{ kind: "body_not_contains", text: "healthy" }],
        response()
      )
    ).toMatchObject({
      ok: false,
      params: { expected: "healthy", reason: "assertion_failed" },
      reason: "assertion_failed",
    });
  });

  test("JSON equals compares the value at the path as text", () => {
    expect(
      evaluateAssertions(
        [{ kind: "json_equals", path: "status", value: "healthy" }],
        response()
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAssertions(
        [{ kind: "json_equals", path: "count", value: "3" }],
        response()
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAssertions(
        [{ kind: "json_equals", path: "nested.ok", value: "true" }],
        response()
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAssertions(
        [{ kind: "json_equals", path: "status", value: "down" }],
        response()
      )
    ).toEqual({
      assertion: { kind: "json_equals", path: "status", value: "down" },
      ok: false,
      params: {
        expected: "down",
        observed: "healthy",
        reason: "assertion_failed",
      },
      reason: "assertion_failed",
    });
  });

  test("JSON matches runs the pattern over the value's text", () => {
    expect(
      evaluateAssertions(
        [{ kind: "json_matches", path: "status", pattern: "^heal" }],
        response()
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAssertions(
        [{ kind: "json_matches", path: "count", pattern: "^[0-9]+$" }],
        response()
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAssertions(
        [{ kind: "json_matches", path: "status", pattern: "^down" }],
        response()
      )
    ).toMatchObject({
      ok: false,
      params: {
        expected: "^down",
        observed: "healthy",
        reason: "assertion_failed",
      },
    });
  });

  test("a missing path or a body that is not JSON never satisfies a JSON assertion, whatever it expects, and fails with what was seen", () => {
    // An empty expected value must not equal "nothing found".
    expect(
      evaluateAssertions(
        [{ kind: "json_equals", path: "missing", value: "" }],
        response()
      )
    ).toMatchObject({
      ok: false,
      params: { expected: "", observed: "", reason: "assertion_failed" },
    });
    // A pattern that matches the empty string must not pass on a missing path.
    expect(
      evaluateAssertions(
        [{ kind: "json_matches", path: "missing", pattern: "[a-z]*" }],
        response()
      )
    ).toMatchObject({
      ok: false,
      params: { expected: "[a-z]*", observed: "", reason: "assertion_failed" },
    });
    // A pattern found in an HTML error page must not pass as if it were the field.
    expect(
      evaluateAssertions(
        [{ kind: "json_matches", path: "status", pattern: "ok" }],
        response({ text: "<html>service ok</html>" })
      )
    ).toMatchObject({
      ok: false,
      params: {
        expected: "ok",
        observed: "<html>service ok</html>",
        reason: "assertion_failed",
      },
    });
    expect(
      evaluateAssertions(
        [{ kind: "json_equals", path: "status", value: "<html>" }],
        response({ text: "<html>" })
      )
    ).toMatchObject({
      ok: false,
      params: {
        expected: "<html>",
        observed: "<html>",
        reason: "assertion_failed",
      },
    });
  });

  test("a path exists when the document has it, a null included, and not when a step is missing", () => {
    const verdict = (path: string, text = '{"data":{"id":7,"next":null}}') =>
      evaluateAssertions([{ kind: "json_exists", path }], response({ text }));
    expect(verdict("data.id")).toEqual({ ok: true });
    expect(verdict("data.next")).toEqual({ ok: true });
    expect(verdict("data.token")).toMatchObject({
      ok: false,
      params: {
        expected: "data.token",
        observed: "",
        reason: "assertion_failed",
      },
    });
    expect(verdict("data.id", "<html>")).toMatchObject({
      ok: false,
      params: { observed: "<html>" },
    });
  });

  test.each([
    ["=", 2, 3],
    ["<", 3, 2],
    ["<=", 2, 1],
    [">", 1, 2],
    [">=", 2, 3],
  ] as const)(
    "an array's length %s a number holds at %d and not at %d for two items",
    (comparison, holds, fails) => {
      const verdict = (value: number) =>
        evaluateAssertions(
          [{ comparison, kind: "json_length", path: "items", value }],
          response({ text: '{"items":["a","b"]}' })
        );
      expect(verdict(holds)).toEqual({ ok: true });
      expect(verdict(fails)).toMatchObject({
        ok: false,
        params: {
          expected: `${comparison} ${fails}`,
          observed: "2",
          reason: "assertion_failed",
        },
      });
    }
  );

  test("a body that is itself an array has its length at $", () => {
    expect(
      evaluateAssertions(
        [{ comparison: "=", kind: "json_length", path: "$", value: 2 }],
        response({ text: "[1,2]" })
      )
    ).toEqual({ ok: true });
  });

  test("only an array has a length: a string and a missing path fail whatever the number", () => {
    const verdict = (path: string) =>
      evaluateAssertions(
        [{ comparison: ">=", kind: "json_length", path, value: 0 }],
        response({ text: '{"items":[],"name":"ab"}' })
      );
    expect(verdict("items")).toEqual({ ok: true });
    expect(verdict("name")).toMatchObject({
      ok: false,
      params: { expected: ">= 0", observed: "ab" },
    });
    expect(verdict("missing")).toMatchObject({ ok: false });
  });

  test("a number is compared by value, sent as a JSON number or as text", () => {
    const verdict = (text: string, value: number) =>
      evaluateAssertions(
        [{ comparison: "<", kind: "json_number", path: "lag", value }],
        response({ text })
      );
    expect(verdict('{"lag":9}', 10)).toEqual({ ok: true });
    expect(verdict('{"lag":"9.5"}', 10)).toEqual({ ok: true });
    expect(verdict('{"lag":-1}', 0)).toEqual({ ok: true });
    expect(verdict('{"lag":10}', 9.5)).toMatchObject({
      ok: false,
      params: { expected: "< 9.5", observed: "10" },
    });
  });

  test("a value that is no number never satisfies a comparison, and the reason says so", () => {
    for (const lag of ['""', "null", "true", '"high"', "[]"]) {
      expect(
        evaluateAssertions(
          [{ comparison: "<", kind: "json_number", path: "lag", value: 5 }],
          response({ text: `{"lag":${lag}}` })
        )
      ).toMatchObject({
        ok: false,
        params: { expected: "< 5", reason: "not_a_number" },
        reason: "not_a_number",
      });
    }
  });

  test("a value is one of several when its text equals one of them whole", () => {
    const verdict = (text: string) =>
      evaluateAssertions(
        [{ kind: "json_one_of", path: "status", values: ["ok", "1"] }],
        response({ text })
      );
    expect(verdict('{"status":"ok"}')).toEqual({ ok: true });
    expect(verdict('{"status":1}')).toEqual({ ok: true });
    expect(verdict('{"status":"okay"}')).toMatchObject({
      ok: false,
      params: { expected: "ok, 1", observed: "okay" },
    });
    expect(verdict("{}")).toMatchObject({ ok: false });
  });

  test("an address is in a range of its own IP version only: ::/0 holds no IPv4 address", () => {
    const verdict = (ip: string, ...ranges: string[]) =>
      evaluateAssertions([{ kind: "resolved_ip", ranges }], response({ ip }))
        .ok;
    expect(verdict("2001:db8::1", "::/0")).toBe(true);
    expect(verdict("192.0.2.1", "::/0")).toBe(false);
    expect(verdict("192.0.2.1", "::/0", "192.0.2.0/24")).toBe(true);
    expect(verdict("192.0.2.1", "0.0.0.0/0")).toBe(true);
  });

  test("a pattern that cannot run fails the assertion by name rather than the process", () => {
    expect(
      evaluateAssertions(
        [{ kind: "json_matches", path: "status", pattern: "(" }],
        response()
      )
    ).toMatchObject({
      ok: false,
      params: { reason: "pattern_unsupported" },
      reason: "pattern_unsupported",
    });
  });

  test("header equals matches the name without case and the value exactly", () => {
    expect(
      evaluateAssertions(
        [{ kind: "header_equals", name: "X-Env", value: "prod" }],
        response()
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAssertions(
        [{ kind: "header_equals", name: "x-env", value: "Prod" }],
        response()
      )
    ).toMatchObject({
      ok: false,
      params: {
        expected: "Prod",
        observed: "prod",
        reason: "assertion_failed",
      },
    });
    expect(
      evaluateAssertions(
        [{ kind: "header_equals", name: "x-missing", value: "" }],
        response()
      )
    ).toMatchObject({
      ok: false,
      params: { expected: "", observed: "", reason: "assertion_failed" },
    });
  });

  test("response time under N is a hard assertion and the reason slow", () => {
    expect(
      evaluateAssertions(
        [{ kind: "response_time_under", ms: 500 }],
        response({ responseMs: 120 })
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAssertions(
        [{ kind: "response_time_under", ms: 100 }],
        response({ responseMs: 120 })
      )
    ).toEqual({
      assertion: { kind: "response_time_under", ms: 100 },
      ok: false,
      params: { limitMs: 100, observedMs: 120, reason: "slow" },
      reason: "slow",
    });
    expect(
      evaluateAssertions(
        [{ kind: "response_time_under", ms: 120 }],
        response({ responseMs: 120 })
      )
    ).toMatchObject({ ok: false });
  });

  test("assertions run in order and the first failure is the verdict", () => {
    const verdict = evaluateAssertions(
      [
        { codes: ["2xx"], kind: "status" },
        { kind: "body_contains", text: "missing" },
        { kind: "response_time_under", ms: 1 },
      ],
      response()
    );
    expect(verdict).toMatchObject({ ok: false, reason: "assertion_failed" });
  });

  test("an observed value is cut to 200 characters", () => {
    const verdict = evaluateAssertions(
      [{ kind: "body_contains", text: "needle" }],
      response({ text: "x".repeat(1000) })
    );
    expect(verdict).toMatchObject({
      params: { observed: "x".repeat(observedMaxLength) },
    });
  });

  test("an expected value longer than 200 characters is cut the same way in the parameters", () => {
    const verdict = evaluateAssertions(
      [{ kind: "body_contains", text: "y".repeat(300) }],
      response({ text: "short" })
    );
    expect(verdict).toMatchObject({
      assertion: { text: "y".repeat(300) },
      params: { expected: "y".repeat(observedMaxLength), observed: "short" },
    });
  });

  test("a body that is not UTF-8 still reads as text for the assertions", () => {
    expect(
      evaluateAssertions(
        [{ kind: "body_contains", text: "ok" }],
        response({ body: new Uint8Array([0xff, 0xfe, 0x6f, 0x6b]) })
      )
    ).toEqual({ ok: true });
  });
});

describe("a credential the response repeats", () => {
  const sent = () => credentialPatterns(["tok-secret"]);

  test("the success rules judge the response as it came, and the text they quote masks the credential", () => {
    expect(
      evaluateAssertions(
        [{ kind: "body_contains", text: "tok-secret" }],
        response({ text: '{"token":"tok-secret"}' }),
        sent()
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAssertions(
        [{ kind: "body_not_contains", text: "tok-secret" }],
        response({ text: '{"token":"tok-secret"}' }),
        sent()
      )
    ).toMatchObject({
      params: {
        expected: credentialMask,
        observed: `{"token":"${credentialMask}"}`,
      },
    });
  });

  test("is masked in an observed header value and an observed JSON value", () => {
    expect(
      evaluateAssertions(
        [{ kind: "header_equals", name: "x-echo", value: "other" }],
        response({ headers: new Headers({ "x-echo": "Bearer tok-secret" }) }),
        sent()
      )
    ).toMatchObject({ params: { observed: `Bearer ${credentialMask}` } });
    expect(
      evaluateAssertions(
        [{ kind: "json_equals", path: "token", value: "other" }],
        response({ text: '{"token":"tok-secret"}' }),
        sent()
      )
    ).toMatchObject({ params: { observed: credentialMask } });
  });

  test("straddling the 200-character cut leaves no part of itself in the observed value", () => {
    const before = "x".repeat(observedMaxLength - 4);
    expect(
      evaluateAssertions(
        [{ kind: "body_contains", text: "needle" }],
        response({ text: `${before}tok-secret` }),
        sent()
      )
    ).toMatchObject({
      params: { observed: `${before}${credentialMask.slice(0, 4)}` },
    });
  });
});

// Each hostile case below cost whole seconds on a backtracking engine and costs milliseconds on this one.
const hostileCpuMs = 1000;

describe("a pattern over what a hostile target sends", () => {
  const matching = (value: unknown, ...patterns: string[]) =>
    evaluateAssertions(
      patterns.map((pattern) => ({
        kind: "json_matches",
        path: "version",
        pattern,
      })),
      response({ text: JSON.stringify({ version: value }) })
    );

  test("a value too long to match is refused by name, in no time that grows with it", () => {
    let verdict: ReturnType<typeof matching> | undefined;
    const spent = cpuMsOf(() => {
      verdict = matching("1".repeat(200_000), "\\d+\\.\\d+");
    });
    expect(verdict).toEqual({
      assertion: {
        kind: "json_matches",
        path: "version",
        pattern: "\\d+\\.\\d+",
      },
      ok: false,
      params: { length: 200_000, limit: 8192, reason: "value_too_long" },
      reason: "value_too_long",
    });
    expect(spent).toBeLessThan(hostileCpuMs);
  });

  test("a value of 8,192 characters is matched to its end, and one more character is too long", () => {
    expect(matching(`${"a".repeat(8191)}b`, "b$")).toEqual({ ok: true });
    expect(matching(`${"a".repeat(8192)}b`, "b$")).toMatchObject({
      ok: false,
      reason: "value_too_long",
    });
  });

  test("a monitor's large patterns: matched against shorter values", () => {
    const large = "a{1000}";
    expect(matching("a".repeat(2043), large)).toEqual({ ok: true });
    expect(matching("a".repeat(2044), large)).toMatchObject({
      params: { length: 2044, limit: 2043 },
      reason: "value_too_long",
    });
    // 250 instructions keep the whole length, in one pattern or in two.
    const full = "a".repeat(8192);
    expect(matching(full, "a{125}", "a{121}")).toEqual({ ok: true });
    expect(matching(full, "a{125}", "a{122}")).toMatchObject({
      reason: "value_too_long",
    });
  });

  // An engine may remember a pattern it gave up on, so each round has a pattern of its own.
  test("nested repetition over a value that nearly matches: no dearer than a plain pattern", () => {
    const spent = cpuMsOf(() => {
      for (let round = 0; round < 10; round += 1) {
        expect(
          matching(`${"a".repeat(40)}!`, `^(\\w+\\s?)*${round}?$`)
        ).toMatchObject({ ok: false, reason: "assertion_failed" });
      }
    });
    expect(spent).toBeLessThan(hostileCpuMs);
  });

  test("nested repetition over a value that matches: the match is found at the same cost", () => {
    const spent = cpuMsOf(() => {
      for (let round = 0; round < 10; round += 1) {
        expect(
          matching(`${"a".repeat(40)}!b`, `(?:(a+)+!|.*b)${round}?$`)
        ).toEqual({ ok: true });
      }
    });
    expect(spent).toBeLessThan(hostileCpuMs);
  });

  test("repeats hidden behind a quote only RE2 reads: refused, and no value is matched", () => {
    const hidden = `\\Q[\\E${"(?:a?){1000}".repeat(8)}!]`;
    const spent = cpuMsOf(() => {
      expect(matching(`[${"a".repeat(8000)}`, hidden)).toMatchObject({
        ok: false,
        params: { part: "\\Q", reason: "pattern_unsupported" },
      });
    });
    expect(spent).toBeLessThan(200);
  });
});

describe("a pattern that ignores case", () => {
  const verdictOf = (pattern: string, status = "FAILED") =>
    evaluateAssertions(
      [{ kind: "json_matches", path: "status", pattern }],
      response({ text: JSON.stringify({ status }) })
    );

  test("classes that make RE2 fold the whole alphabet again and again: refused as too large", () => {
    const spent = cpuMsOf(() => {
      for (const pattern of [
        `(?i:[${"A-\uffff".repeat(1300)}])`,
        `(?i:[${"\\S".repeat(1900)}])`,
        `(?i:${"[\\S]".repeat(900)})`,
        `(?i:${"[A-\\uffff]".repeat(300)})`,
      ]) {
        const verdict = verdictOf(pattern);
        expect(verdict.ok ? "ran" : verdict.params).toEqual({
          reason: "pattern_unsupported",
        });
      }
    });
    expect(spent).toBeLessThan(200);
  });

  test("thirty wide ranges run and one more is too large, over all of a monitor's patterns", () => {
    const wide = (count: number) =>
      `(?i:${"[^\\s\u0621-\u064a]?".repeat(count)}failed)`;
    expect(verdictOf(wide(30))).toEqual({ ok: true });
    expect(verdictOf(wide(31))).toMatchObject({
      reason: "pattern_unsupported",
    });
    expect(
      evaluateAssertions(
        [wide(20), wide(11)].map((pattern) => ({
          kind: "json_matches",
          path: "status",
          pattern,
        })),
        response({ text: '{"status":"failed"}' })
      )
    ).toMatchObject({
      assertion: { pattern: wide(11) },
      reason: "pattern_unsupported",
    });
  });

  test("thirty classes of a repeated \\w: too large, where RE2 would fold each member", () => {
    const repeated = (times: number) => `(?i:[${"\\w".repeat(times)}]failed)`;
    const thirty = (times: number) =>
      evaluateAssertions(
        Array.from({ length: 30 }, () => ({
          kind: "json_matches",
          path: "status",
          pattern: repeated(times),
        })),
        response({ text: '{"status":"xfailed"}' })
      );
    expect(thirty(400)).toEqual({ ok: true });
    expect(thirty(600)).toMatchObject({ reason: "pattern_unsupported" });
  });

  test("the patterns an engineer writes: still run", () => {
    for (const [pattern, status] of [
      ["(?i:error|fail[a-z]+)", "FAILED"],
      ["^(?i:ok|healthy)$", "Healthy"],
      ["(?i:[a-z0-9_-]{1,64}@[a-z0-9.-]{1,255})", "Ops@Example.TEST"],
      ["(?i:[\u0621-\u064a a-z]{1,200})", "سليم OK"],
      ["^(?i:[0-9a-f]{128})$", "0A".repeat(64)],
      [
        "^(?i:[\\u0600-\\u06ff\\u0750-\\u077f\\u08a0-\\u08ff\\ufb50-\\ufdff\\s\\w.,:!?-]{1,300})$",
        "الحالة: سليم OK",
      ],
      [
        "^(?i:[\\w.+-]{1,64}@[\\w-]{1,63}(?:\\.[\\w-]{1,63}){1,4})$",
        "Ops@Example.TEST",
      ],
    ] as const) {
      expect(verdictOf(pattern, status)).toEqual({ ok: true });
    }
  });
});

/** Every escape and bracket form of the grammar, over each ASCII character. */
const forms: readonly ((c: string) => string)[] = [
  (c) => c,
  (c) => `a${c}`,
  (c) => `\\${c}`,
  (c) => `^\\${c}$`,
  (c) => `(a)\\${c}`,
  (c) => `\\${c}{2}`,
  (c) => `\\${c}{61}`,
  (c) => `\\${c}{L}`,
  (c) => `\\${c}L`,
  (c) => `\\${c}[a]\\E`,
  (c) => `\\c${c}`,
  (c) => `\\x${c}1`,
  (c) => `\\u00${c}1`,
  (c) => `\\ud${c}3d`,
  (c) => `\\0${c}`,
  (c) => `\\1${c}`,
  (c) => `(a)(a)(a)(a)(a)(a)(a)(a)(a)(a)(a)\\1${c}`,
  (c) => `[${c}]`,
  (c) => `[^${c}]`,
  (c) => `[a${c}]`,
  (c) => `[[${c}alpha${c}]]`,
  (c) => `[\\${c}]`,
  (c) => `[^\\${c}]`,
  (c) => `[\\${c}{61}]`,
  (c) => `[\\${c}{L}]`,
  (c) => `[\\c${c}]`,
  (c) => `[\\0${c}]`,
  (c) => `[\\${c}-~]`,
  (c) => `[!-\\${c}]`,
  (c) => `[\\d-${c}]`,
  (c) => `[${c}-~]`,
  (c) => `(?${c}a)b`,
  (c) => `(?<${c}a)b`,
  (c) => `(?${c}:^a.b$)`,
  (c) => `(?i${c}:^a.b$)`,
  (c) => `(?-${c}:^a.b$)`,
  (c) => `a{1${c}`,
  (c) => `a{1,${c}`,
];

const ascii = Array.from({ length: 128 }, (_, code) =>
  String.fromCharCode(code)
);

const textsOf = (c: string) => [
  ...new Set([
    c,
    `\\${c}`,
    `${c}a`,
    ...["", "a", "aa", "ab", "b", "L", "1", "-", "]", "_", " ", ":"],
    ...["\n", "\r", "\t", "\v", "\0", "\b", "\x07", "\x01", "\x11"],
    ...["a\nb", "a\rb", "\na.b", "\ra.b", "\u2028a.b", "a.b", "A.B"],
    ...["é", "ء", "\u00a0", "\u2028", "a".repeat(61), "aaaaaaaaaaaaL"],
  ]),
];

/** JavaScript's reading of a pattern both engines take; nothing when either refuses it. */
function readByBoth(pattern: string): RegExp | undefined {
  const verdict = verdictOn(pattern, "");
  if (!verdict.ok && verdict.reason === "pattern_unsupported") {
    return;
  }
  try {
    return new RegExp(pattern);
  } catch {
    // Not a pattern at all, which the form refuses.
  }
}

const verdictOn = (pattern: string, value: string) =>
  evaluateAssertions(
    [{ kind: "json_matches", path: "v", pattern }],
    response({ text: JSON.stringify({ v: value }) })
  );

// A test for each form and half of ASCII, so that a busy machine keeps every one far from the runner's limit.
describe("a form with each ASCII character for ◌: refused, or JavaScript's answer", () => {
  for (const form of forms) {
    for (const [half, from] of [
      ["control characters to ?", 0],
      ["@ to DEL", 64],
    ] as const) {
      test(`${form("◌")}, ${half}`, () => {
        const wrong = ascii.slice(from, from + 64).flatMap((c) => {
          const pattern = form(c);
          const javaScript = readByBoth(pattern);
          return textsOf(c)
            .filter(
              (value) =>
                javaScript &&
                verdictOn(pattern, value).ok !== javaScript.test(value)
            )
            .map((value) => `${pattern} on ${JSON.stringify(value)}`);
        });
        expect(wrong).toEqual([]);
      });
    }
  }

  test("a backreference, a lookaround and RE2's quote: the only forms refused with every character", () => {
    const refused = forms.filter(
      (form) => !ascii.some((c) => readByBoth(form(c)))
    );
    expect(refused.map((form) => form("◌"))).toEqual([
      "\\◌[a]\\E",
      "\\1◌",
      `${"(a)".repeat(11)}\\1◌`,
      "(?<◌a)b",
    ]);
  });
});

describe("a pattern's meaning", () => {
  test("a group name given twice or in Arabic: the names change nothing in the match", () => {
    for (const [pattern, matched, missed] of [
      ["^(?:(?<n>a)|(?<n>b))$", "b", "c"],
      ["^(?<الحالة>ok)$", "ok", "الحالة"],
      ["^[(?<n>]$", "?", ":"],
      ["^\\(?<n>$", "<n>", "(<"],
    ] as const) {
      const verdict = (value: string) =>
        evaluateAssertions(
          [{ kind: "json_matches", path: "v", pattern }],
          response({ text: JSON.stringify({ v: value }) })
        ).ok;
      expect([verdict(matched), verdict(missed)]).toEqual([true, false]);
    }
  });

  test("a form the two engines read differently: refused by its name", () => {
    const refusals: Record<string, string> = {
      "(?=a)": "(?=…)",
      "(?!a)": "(?!…)",
      "(?<=a)b": "(?<=…)",
      "(?<!a)b": "(?<!…)",
      "(?<y>a)\\k<y>": "\\k",
      "(?m:^a)": "(?m:…)",
      "(a)\\1": "\\1",
      "[[:alpha:]]": "[:",
      "[\\b]": "\\b",
      "[^\\p{L}]": "\\p{L}",
      "\\Aok\\z": "\\A",
      "\\pL": "\\p",
      "\\u{61}": "\\u{61}",
      "\\ud83d": "\\ud83d",
      "\\x{61}": "\\x{61}",
    };
    for (const [pattern, part] of Object.entries(refusals)) {
      expect(
        evaluateAssertions(
          [{ kind: "json_matches", path: "status", pattern }],
          response()
        )
      ).toMatchObject({
        ok: false,
        params: { part, reason: "pattern_unsupported" },
      });
    }
  });
});

describe("a text over what a hostile target sends", () => {
  test("brackets inside a JSON string: no part of the document's depth", () => {
    const text = JSON.stringify({
      log: `${"[".repeat(5000)}\\"{`,
      state: "ok",
    });
    expect(
      evaluateAssertions(
        [{ kind: "json_equals", path: "state", value: "ok" }],
        response({ text })
      )
    ).toEqual({ ok: true });
  });

  test("a text that nearly repeats itself is looked for in one pass over the body", () => {
    const text = `${"a".repeat(5000)}b${"a".repeat(5000)}`;
    const spent = cpuMsOf(() => {
      expect(
        evaluateAssertions(
          [{ kind: "body_contains", text }],
          response({ text: "a".repeat(1_048_576) })
        )
      ).toMatchObject({ ok: false, reason: "assertion_failed" });
    });
    expect(spent).toBeLessThan(hostileCpuMs);
  });

  test("JSON nested past any real document is read as no JSON", () => {
    const deep = "[".repeat(200_000) + "]".repeat(200_000);
    const spent = cpuMsOf(() => {
      for (const kind of ["json_exists", "json_equals"] as const) {
        expect(
          evaluateAssertions(
            [
              kind === "json_exists"
                ? { kind, path: "$" }
                : { kind, path: "$", value: "x" },
            ],
            response({ text: deep })
          )
        ).toMatchObject({ ok: false, reason: "assertion_failed" });
      }
    });
    expect(spent).toBeLessThan(hostileCpuMs);
    const nested = (levels: number) => ({
      text: "[".repeat(levels) + "]".repeat(levels),
    });
    const read = (levels: number) =>
      evaluateAssertions(
        [{ kind: "json_exists", path: "$" }],
        response(nested(levels))
      ).ok;
    expect(read(1000)).toBe(true);
    expect(read(1001)).toBe(false);
  });
});

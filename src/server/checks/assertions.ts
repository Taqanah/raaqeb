/**
 * The success rules' evaluator (CONTEXT.md "Success rules"): the assertions run in order, and
 * the first failure ends the check.
 */
import { inRanges } from "@/server/boot/proxies.ts";
import { nestsPast } from "@/server/nesting.ts";
import { assertionExpected } from "@/shared/domain/assertions.ts";
import type { Assertion, Comparison } from "@/shared/schemas/monitor.ts";
import {
  observedMaxLength,
  type ReasonName,
  type ReasonParams,
} from "@/shared/schemas/reason.ts";
import { type CredentialPatterns, maskCredentialText } from "./capture.ts";
import { jsonText, readJsonPath } from "./jsonpath.ts";
import { compilePatterns, type Patterns } from "./pattern.ts";

/** What an attempt observed, as the assertions read it. */
export interface ObservedResponse {
  /** The body read up to the cap. */
  readonly body: Uint8Array;
  readonly headers: Headers;
  /** The address the answering request went to; nothing when a proxy picked it. */
  readonly ip?: string | undefined;
  readonly responseMs: number;
  readonly statusCode: number;
}

export type AssertionVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly assertion: Assertion;
      readonly params: ReasonParams;
      readonly reason: ReasonName;
    };

const statusClass = /^([1-5])xx$/;
const statusRange = /^(\d{3})-(\d{3})$/;

/** Whether a status code is in a status set: `2xx`, `204` or `200-299` entries (shared/schemas/monitor.ts). */
export function statusInSet(
  codes: readonly string[],
  statusCode: number
): boolean {
  return codes.some((entry) => {
    const asClass = statusClass.exec(entry);
    if (asClass) {
      return Math.floor(statusCode / 100) === Number(asClass[1]);
    }
    const asRange = statusRange.exec(entry);
    if (asRange) {
      return (
        statusCode >= Number(asRange[1]) && statusCode <= Number(asRange[2])
      );
    }
    return Number(entry) === statusCode;
  });
}

/** Runs the assertions in order; the first failure is the verdict, the credentials sent masked in the text it quotes before the cut. */
export function evaluateAssertions(
  assertions: readonly Assertion[],
  response: ObservedResponse,
  credentials: CredentialPatterns = []
): AssertionVerdict {
  const body = new LazyBody(response.body);
  let patterns: Patterns | undefined;
  let matched = 0;
  for (const assertion of assertions) {
    let verdict: AssertionVerdict | undefined;
    if (assertion.kind === "json_matches") {
      patterns ??= compilePatterns(patternsIn(assertions));
      verdict = judgePattern(
        assertion,
        patterns.each[matched],
        patterns.textMax,
        body.at(assertion.path),
        credentials
      );
      matched += 1;
    } else {
      verdict = evaluate(assertion, response, body, credentials);
    }
    if (verdict) {
      return verdict;
    }
  }
  return { ok: true };
}

/** The assertions' patterns, in order. */
export function patternsIn(assertions: readonly Assertion[]): string[] {
  return assertions.flatMap((each) =>
    each.kind === "json_matches" ? [each.pattern] : []
  );
}

type PatternAssertion = Extract<Assertion, { readonly kind: "json_matches" }>;

function judgePattern(
  assertion: PatternAssertion,
  matches: Patterns["each"][number] | undefined,
  textMax: number,
  { found, text }: ReturnType<LazyBody["at"]>,
  credentials: CredentialPatterns
): AssertionVerdict | undefined {
  if (typeof matches !== "function") {
    const reason = "pattern_unsupported";
    const part = matches?.part?.slice(0, observedMaxLength);
    return { assertion, ok: false, params: { part, reason }, reason };
  }
  if (found && text.length > textMax) {
    const reason = "value_too_long";
    return {
      assertion,
      ok: false,
      params: { length: text.length, limit: textMax, reason },
      reason,
    };
  }
  return found && matches(text)
    ? undefined
    : failed(assertion, text, credentials);
}

/** A failing verdict for one assertion, or nothing when it passes. */
function evaluate(
  assertion: Exclude<Assertion, PatternAssertion>,
  response: ObservedResponse,
  body: LazyBody,
  credentials: CredentialPatterns
): AssertionVerdict | undefined {
  if ("path" in assertion) {
    const { observed, passes, reason } = judgeJson(
      assertion,
      body.at(assertion.path)
    );
    return passes
      ? undefined
      : failed(assertion, observed, credentials, reason);
  }
  switch (assertion.kind) {
    case "status":
      return statusInSet(assertion.codes, response.statusCode)
        ? undefined
        : {
            assertion,
            ok: false,
            params: {
              expected: [...assertion.codes],
              observed: response.statusCode,
              reason: "unexpected_status",
            },
            reason: "unexpected_status",
          };
    case "body_contains":
      return body.contains(assertion.text)
        ? undefined
        : failed(assertion, body.text, credentials);
    case "body_not_contains":
      return body.contains(assertion.text)
        ? failed(assertion, body.text, credentials)
        : undefined;
    case "header_equals": {
      // An absent header equals nothing, not even an empty expected value.
      const observed = response.headers.get(assertion.name);
      return observed === assertion.value
        ? undefined
        : failed(assertion, observed ?? "", credentials);
    }
    case "resolved_ip": {
      const { ip = "" } = response;
      // A range of one IP version holds no address of the other, though ::/0 spans both as the parser reads them.
      const ranges = assertion.ranges.filter(
        (range) => range.includes(":") === ip.includes(":")
      );
      return inRanges(ranges)(ip)
        ? undefined
        : failed(assertion, ip, credentials);
    }
    case "response_time_under":
      return response.responseMs < assertion.ms
        ? undefined
        : {
            assertion,
            ok: false,
            params: {
              limitMs: assertion.ms,
              observedMs: response.responseMs,
              reason: "slow",
            },
            reason: "slow",
          };
    default:
      return assertion satisfies never;
  }
}

type JsonAssertion = Exclude<
  Extract<Assertion, { readonly path: string }>,
  PatternAssertion
>;

/** What the path read, against a JSON assertion: whether it passes, and what it saw as text. */
function judgeJson(
  assertion: JsonAssertion,
  { found, text, value }: ReturnType<LazyBody["at"]>
): {
  readonly observed: string;
  readonly passes: boolean;
  readonly reason?: ComparisonFailure | undefined;
} {
  switch (assertion.kind) {
    case "json_equals":
      return {
        observed: text,
        passes: found && text === assertion.value,
      };
    case "json_exists":
      return { observed: text, passes: found };
    case "json_one_of":
      return {
        observed: text,
        passes: found && assertion.values.includes(text),
      };
    default: {
      const observed =
        assertion.kind === "json_length" && Array.isArray(value)
          ? String(value.length)
          : text;
      const reason =
        assertion.kind === "json_number" || Array.isArray(value)
          ? comparisonFailure(observed, assertion.comparison, assertion.value)
          : "assertion_failed";
      return {
        observed,
        passes: reason === undefined,
        reason,
      };
    }
  }
}

function failed(
  assertion: Assertion,
  observed: string,
  credentials: CredentialPatterns,
  reason: ComparisonFailure = "assertion_failed"
): AssertionVerdict {
  return {
    assertion,
    ok: false,
    params: {
      expected: quote(assertionExpected(assertion), credentials),
      observed: quote(observed, credentials),
      reason,
    },
    reason,
  };
}

/** A text as a failure detail quotes it: the credentials sent masked, then cut, so one straddling the cut leaves no prefix. */
function quote(text: string, credentials: CredentialPatterns): string {
  return maskCredentialText(text, credentials).slice(0, observedMaxLength);
}

type ComparisonFailure = "assertion_failed" | "not_a_number";

/** Why a value fails a comparison with a number, or nothing when it holds. */
export function comparisonFailure(
  observed: string,
  comparison: Comparison,
  expected: number
): ComparisonFailure | undefined {
  // `Number("")` is 0, and an empty text is no number.
  const value = observed.trim() === "" ? Number.NaN : Number(observed);
  if (Number.isNaN(value)) {
    return "not_a_number";
  }
  return compares(value, comparison, expected) ? undefined : "assertion_failed";
}

function compares(
  observed: number,
  comparison: Comparison,
  expected: number
): boolean {
  switch (comparison) {
    case "=":
      return observed === expected;
    case "<":
      return observed < expected;
    case "<=":
      return observed <= expected;
    case ">":
      return observed > expected;
    default:
      return observed >= expected;
  }
}

/** The levels a JSON body may nest; past them it is read as no JSON. */
const jsonLevelsMax = 1000;

function readDocument(
  text: string
): { readonly document: unknown } | "unreadable" {
  try {
    return { document: JSON.parse(text) };
  } catch {
    return "unreadable";
  }
}

/** The body decoded once, and parsed as JSON once, only when an assertion asks. */
class LazyBody {
  readonly #bytes: Uint8Array;
  #text: string | undefined;
  #utf8: Buffer | undefined;
  #json: { readonly document: unknown } | "unreadable" | undefined;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  /** The body as text; bytes that are not UTF-8 decode to replacement characters. */
  get text(): string {
    this.#text ??= new TextDecoder().decode(this.#bytes);
    return this.#text;
  }

  /** Whether the body holds the text. A buffer's search is one pass; a string's takes the two lengths' product on a text that nearly repeats itself. */
  contains(text: string): boolean {
    this.#utf8 ??= Buffer.from(this.text);
    return this.#utf8.includes(text);
  }

  /**
   * The value at a JSON path, and its text. Not found, with the body itself as the text
   * when the body is not JSON and an empty text when the path is missing,
   * so an assertion never passes on what it could not read.
   */
  at(path: string): {
    readonly found: boolean;
    readonly text: string;
    readonly value?: unknown;
  } {
    this.#json ??= nestsPast(this.#bytes, jsonLevelsMax)
      ? "unreadable"
      : readDocument(this.text);
    if (this.#json === "unreadable") {
      return { found: false, text: this.text };
    }
    const read = readJsonPath(this.#json.document, path);
    return read.found
      ? { found: true, text: jsonText(read.value), value: read.value }
      : { found: false, text: "" };
  }
}

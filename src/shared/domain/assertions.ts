/** How an assertion reads, on the monitor's page, in the form's test and in a notification alike. */
import type { MessageId } from "@/shared/i18n/messages.ts";
import type { Assertion } from "@/shared/schemas/monitor.ts";

/** Each kind's words, which say whether it asks for its value or forbids it. */
export const assertionLabels: Readonly<Record<Assertion["kind"], MessageId>> = {
  body_contains: "monitor_assertion_body_contains",
  body_not_contains: "monitor_assertion_body_not_contains",
  header_equals: "monitor_assertion_header_equals",
  json_equals: "monitor_assertion_json_equals",
  json_exists: "monitor_assertion_json_exists",
  json_length: "monitor_assertion_json_length",
  json_matches: "monitor_assertion_json_matches",
  json_number: "monitor_assertion_json_number",
  json_one_of: "monitor_assertion_json_one_of",
  resolved_ip: "monitor_assertion_resolved_ip",
  response_time_under: "monitor_assertion_response_time_under",
  status: "monitor_assertion_status",
};

/** What of an assertion a notification carries beside its expected value: the kind, and the header or the path it reads. */
export interface AssertionRead {
  readonly kind: Assertion["kind"];
  readonly name?: string | undefined;
  readonly path?: string | undefined;
}

/** The assertion without its value, which only a failure detail holds masked. */
export const assertionRead = (assertion: Assertion): AssertionRead => ({
  kind: assertion.kind,
  ...("name" in assertion && { name: assertion.name }),
  ...("path" in assertion && { path: assertion.path }),
});

/** The value an assertion asks for or forbids, as text. */
export function assertionExpected(assertion: Assertion): string {
  switch (assertion.kind) {
    case "status":
      return assertion.codes.join(", ");
    case "body_contains":
    case "body_not_contains":
      return assertion.text;
    case "json_matches":
      return assertion.pattern;
    case "json_exists":
      return assertion.path;
    case "json_length":
    case "json_number":
      return `${assertion.comparison} ${assertion.value}`;
    case "json_one_of":
      return assertion.values.join(", ");
    case "resolved_ip":
      return assertion.ranges.join(", ");
    case "response_time_under":
      return `< ${assertion.ms}`;
    default:
      return assertion.value;
  }
}

/** What follows the kind's words: the header or the path the assertion reads, then the value. */
export function assertionRule(
  { kind, name, path }: AssertionRead,
  expected: string
): string {
  if (name !== undefined) {
    return `${name}: ${expected}`;
  }
  // A path that must exist is its own value.
  if (path === undefined || kind === "json_exists") {
    return expected;
  }
  switch (kind) {
    case "json_length":
    case "json_number":
      return `${path} ${expected}`;
    case "json_matches":
      return `${path} ~ ${expected}`;
    default:
      return `${path} = ${expected}`;
  }
}

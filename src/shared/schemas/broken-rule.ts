/**
 * The rules an input can break, each by a code a script may match on. A schema names the code where it
 * writes the rule, as Zod's message for it (rule.ts), and `brokenRule` turns Zod's issue into the code
 * and the message that words it, for the management API and the admin's forms alike.
 */
import { z } from "zod";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { sentNames } from "./rule.ts";

/** Every code, with the message that words it. A code may be added, never renamed or removed. */
export const ruleMessages = {
  required: "monitor_error_required",
  wrong_type: "rule_wrong_type",
  whole_number: "monitor_error_whole_number",
  number: "monitor_error_number",
  too_small: "rule_too_small",
  too_large: "rule_too_large",
  too_short: "rule_too_short",
  too_long: "monitor_error_too_long",
  too_few: "rule_too_few",
  too_many: "monitor_error_too_many",
  duplicate: "rule_duplicate",
  unknown_option: "rule_unknown_option",
  unknown_key: "rule_unknown_key",
  other_rule: "monitor_error_invalid",
  unstorable_text: "rule_unstorable_text",
  install_language_text: "rule_install_language_text",
  page_language_text: "rule_page_language_text",
  time_zone: "rule_time_zone",
  time_of_day: "rule_time_of_day",
  date: "rule_date",
  date_not_reached: "rule_date_not_reached",
  date_range: "rule_date_range",
  start_past: "maintenance_refused_start_past",
  end_past: "maintenance_refused_end_past",
  end_order: "maintenance_refused_end_order",
  end_without_start: "rule_end_without_start",
  began_late: "incident_refused_began",
  end_future: "incident_refused_ended",
  no_channel: "rule_no_channel",
  no_location: "rule_no_location",
  no_monitor: "rule_no_monitor",
  no_component: "rule_no_component",
  component_left_out: "rule_component_left_out",
  http_url: "monitor_error_url",
  websocket_url: "monitor_error_websocket_url",
  url_credentials: "rule_url_credentials",
  connection_url: "rule_connection_url",
  host: "monitor_error_host",
  dns_name: "monitor_error_dns_name",
  resolver_address: "monitor_error_resolver",
  expected_with_response_code: "rule_expected_with_response_code",
  grpc_service: "monitor_error_grpc_service",
  docker_endpoint: "monitor_error_docker_endpoint",
  container_name: "monitor_error_container",
  mongodb_command: "monitor_error_command_mongodb",
  status_codes: "rule_status_codes",
  regular_expression: "monitor_error_pattern",
  pattern_unsupported: "monitor_error_pattern_unsupported",
  pattern_too_large: "monitor_error_pattern_too_large",
  json_path: "monitor_error_json_path",
  ip_range: "monitor_error_ip_range",
  cron_expression: "monitor_error_cron",
  schedule_never_fires: "rule_schedule_never_fires",
  header_name: "monitor_error_header_name",
  header_value: "monitor_error_header_value",
  header_duplicate: "monitor_error_header_duplicate",
  header_reserved: "channel_error_header_reserved",
  user_name_colon: "monitor_error_user",
  bearer_token: "monitor_error_token",
  headers_in_place_of_auth: "rule_headers_in_place_of_auth",
  state_in_both_lists: "monitor_error_state_values",
  pem_certificate: "monitor_error_pem_certificate",
  pem_key: "monitor_error_pem_key",
  starttls_needs_tls: "rule_starttls_needs_tls",
  certificate_needs_https: "monitor_error_client_certificate_https",
  key_needs_certificate: "rule_key_needs_certificate",
  tls_through_https_proxy: "monitor_error_tls_proxy",
  sign_in_needs_proxy: "rule_sign_in_needs_proxy",
  secret_not_stored: "rule_secret_not_stored",
  check_type_on_probe: "rule_check_type_on_probe",
  check_type_without_test: "rule_check_type_without_test",
  check_type_without_thresholds: "rule_check_type_without_thresholds",
  credentials_not_shared: "rule_credentials_not_shared",
  confirmations_over_locations: "rule_confirmations_over_locations",
  slug: "page_refused_slug",
  custom_domain: "page_refused_domain",
  link: "page_refused_link",
  colour: "rule_colour",
  custom_css: "rule_custom_css",
  no_allowed_address: "page_refused_access_addresses_missing",
  channel_value: "channel_refused_text",
  channel_type_change: "rule_channel_type_change",
  unknown_name: "rule_unknown_name",
  already_managed: "rule_already_managed",
} as const satisfies Readonly<Record<string, MessageId>>;
export type RuleCode = keyof typeof ruleMessages;

/** What a rule's message says beside its words. */
export type RuleValues = Readonly<Record<string, number | string>>;

export interface BrokenRule {
  readonly code: RuleCode;
  readonly id: MessageId;
  readonly values?: RuleValues;
}

/** What of a Zod issue names its rule; one read back from JSON has the same fields. */
export interface RuleIssue {
  readonly code?: string | undefined;
  readonly errors?: readonly (readonly RuleIssue[])[] | undefined;
  readonly expected?: unknown;
  readonly inclusive?: boolean | undefined;
  /** What a record's key was refused for. */
  readonly issues?: readonly RuleIssue[] | undefined;
  readonly keys?: readonly string[] | undefined;
  readonly maximum?: bigint | number | undefined;
  readonly message: string;
  readonly minimum?: bigint | number | undefined;
  /** How many unknown keys `keys` leaves out. */
  readonly more?: number | undefined;
  readonly options?: readonly unknown[] | undefined;
  readonly origin?: string | undefined;
  readonly path: readonly PropertyKey[];
  readonly values?: readonly unknown[] | undefined;
}

export const isRuleCode = (text: string): text is RuleCode =>
  Object.hasOwn(ruleMessages, text);

export const ruleCodes = Object.keys(ruleMessages).filter(isRuleCode);

/** The value at a path of an input; nothing where the path leads nowhere. */
function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  let value = input;
  for (const key of path) {
    if (typeof value !== "object" || value === null) {
      return;
    }
    value = Reflect.get(value, key);
  }
  return value;
}

type Coded = Omit<BrokenRule, "id"> & Partial<Pick<BrokenRule, "id">>;

/** A rule broken without an issue of Zod's: one a form or a server judges by itself. */
export const broken = (code: RuleCode): BrokenRule => ({
  code,
  id: ruleMessages[code],
});

/** The code a check names for itself. */
const named = (issue: RuleIssue): RuleCode | undefined =>
  isRuleCode(issue.message) ? issue.message : undefined;

/** A size's rule, by what was measured. Every bound in an input is a whole number, so an exclusive one moves by one. */
function sizeRule(issue: RuleIssue, least: boolean): Coded {
  const bound = Number(least ? issue.minimum : issue.maximum);
  const edge = issue.inclusive === false ? bound + (least ? 1 : -1) : bound;
  const values: RuleValues = least ? { min: edge } : { max: edge };
  if (issue.origin === "string") {
    if (least && edge === 1) {
      return { code: "required" };
    }
    return { code: least ? "too_short" : "too_long", values };
  }
  if (issue.origin === "bytes") {
    return { code: "too_long", id: "rule_too_many_bytes", values };
  }
  if (issue.origin === "array") {
    return { code: named(issue) ?? (least ? "too_few" : "too_many"), values };
  }
  return { code: least ? "too_small" : "too_large", values };
}

/** The values a union of literals takes; nothing for another union. */
function literalsOf(errors: RuleIssue["errors"]): unknown[] | undefined {
  const issues = errors?.flat() ?? [];
  return issues.every((each) => each.code === "invalid_value")
    ? issues.flatMap((each) => each.values ?? [])
    : undefined;
}

/** A value refused for its type by every option of a union. */
const mistyped = (errors: RuleIssue["errors"]) =>
  errors?.flat().every((each) => each.code === "invalid_type") === true;

function codedOf(issue: RuleIssue, input: unknown): Coded {
  const left = () => valueAt(input, issue.path) === undefined;
  const options = issue.options ?? issue.values ?? literalsOf(issue.errors);
  const fallback: Coded = { code: named(issue) ?? "other_rule" };
  switch (issue.code) {
    case "too_small":
      return sizeRule(issue, true);
    case "too_big":
      return sizeRule(issue, false);
    case "invalid_type":
      if (left()) {
        return { code: "required" };
      }
      return { code: issue.expected === "int" ? "whole_number" : "wrong_type" };
    case "unrecognized_keys":
      return {
        code: "unknown_key",
        values: { keys: sentNames(issue.keys ?? [], issue.more) },
      };
    case "invalid_key": {
      const [refused] = issue.issues ?? [];
      return refused ? codedOf(refused, issue.path.at(-1)) : fallback;
    }
    case "invalid_value":
    case "invalid_union":
      if (left()) {
        return { code: "required" };
      }
      if (options) {
        return {
          code: "unknown_option",
          values: { options: options.join(", ") },
        };
      }
      return mistyped(issue.errors) ? { code: "wrong_type" } : fallback;
    default:
      return fallback;
  }
}

/** The rule an issue is about, with the message that words it; the input tells a part left out from one of the wrong type. */
export function brokenRule(issue: RuleIssue, input: unknown): BrokenRule {
  const coded = codedOf(issue, input);
  return { ...broken(coded.code), ...coded };
}

/** One refused part as an answer carries it, without the words of its field. */
export const issueSchema = z.object({
  code: z
    .enum(ruleCodes)
    .describe("The rule it broke, by a code that never changes."),
  path: z
    .array(z.union([z.string(), z.number()]))
    .readonly()
    .describe("Where it is, as keys and indexes."),
  values: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});

/** What a schema refused, as an answer carries it. */
export function issueOf(
  issue: z.core.$ZodIssue | undefined,
  input: unknown
): z.infer<typeof issueSchema> {
  const { code, values } = brokenRule(
    issue ?? { message: "", path: [] },
    input
  );
  return {
    code,
    path: (issue?.path ?? []).map((key) =>
      typeof key === "number" ? key : String(key)
    ),
    ...(values && { values }),
  };
}

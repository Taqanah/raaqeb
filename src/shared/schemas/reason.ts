/**
 * The reason dictionary (CONTEXT.md "Reason", ADR-0004): why a
 * check ended as it did, as one integer code from this closed list plus a
 * small parameter object. A code is stored in the head table and the sealed
 * day, so a number is never reused: a retired reason keeps its number here
 * with a comment. The parameters live in the failure detail,
 * which the nightly job purges after the raw window, so every reason renders
 * whole from its code alone; the parameters render under it as label-value
 * tokens. Adding a reason adds a code here and two catalog messages,
 * `reason_<name>` in Arabic and English, in the same pull request.
 */
import { z } from "zod";
import type { CheckType } from "./monitor.ts";

export const reasons = {
  ok: 0,
  timeout: 1,
  dns_failed: 2,
  connection_refused: 3,
  connection_failed: 4,
  certificate_expired: 5,
  certificate_invalid: 6,
  unexpected_status: 7,
  assertion_failed: 8,
  slow: 9,
  too_many_redirects: 10,
  heartbeat_late: 11,
  unknown: 12,
  dns_mismatch: 13,
  auth_failed: 14,
  query_failed: 15,
  container_not_found: 16,
  container_not_running: 17,
  container_restarting: 18,
  container_paused: 19,
  container_dead: 20,
  container_unhealthy: 21,
  tls_required: 22,
  smtp_no_greeting: 23,
  smtp_stalled: 24,
  heartbeat_failed: 25,
  client_certificate_expired: 26,
  client_certificate_refused: 27,
  oauth2_token_failed: 28,
  tls_proxy_unsupported: 29,
  proxy_failed: 30,
  alert_open: 31,
  heartbeat_overran: 32,
  value_too_long: 33,
  pattern_unsupported: 34,
  not_a_number: 35,
} as const;

export type ReasonName = keyof typeof reasons;
export type ReasonCode = (typeof reasons)[ReasonName];
export const reasonNames = Object.keys(reasons) as ReasonName[];
/** A reason by its name, as machine values carry it (a notification's payload). */
export const reasonNameSchema = z.literal(reasonNames);

/** The name a stored code stands for, or nothing for a code this version does not know. */
export function reasonName(code: number): ReasonName | undefined {
  return reasonNames.find((name) => reasons[name] === code);
}

/** The catalog messages that render a reason, one per name, and one more where a check type's own words differ. */
export type ReasonMessageId =
  | `reason_${ReasonName}`
  | "reason_tls_required_mongodb";

/** The catalog message that renders a reason in the reader's locale, for a check of `checkType` when the words depend on it. */
export function reasonMessageId(
  name: ReasonName,
  checkType?: CheckType
): ReasonMessageId {
  // One reason code, two fixes: MySQL's sslmode and MongoDB's tls option.
  return name === "tls_required" && checkType === "mongodb"
    ? "reason_tls_required_mongodb"
    : `reason_${name}`;
}

/** An observed value kept beside a failed assertion is cut to this length. */
export const observedMaxLength = 200;

/**
 * What a reason saw, stored as JSON text in the failure detail; the `reason`
 * field names the reason so the object parses on its own. Expected and
 * observed values are text, rendered as machine tokens.
 */
export const reasonParamsSchema = z.discriminatedUnion("reason", [
  z.object({ reason: z.literal("ok") }),
  z.object({ reason: z.literal("timeout"), timeoutMs: z.int().positive() }),
  z.object({ host: z.string(), reason: z.literal("dns_failed") }),
  z.object({
    host: z.string(),
    port: z.int().min(1).max(65_535),
    reason: z.literal("connection_refused"),
  }),
  /** `code` is the driver's own code (reset, unreachable, closed). */
  z.object({ code: z.string(), reason: z.literal("connection_failed") }),
  z.object({ reason: z.literal("certificate_expired") }),
  /** `code` is the driver's verification code (self signed, name mismatch, not yet valid). */
  z.object({ code: z.string(), reason: z.literal("certificate_invalid") }),
  z.object({
    expected: z.array(z.string()),
    observed: z.int(),
    reason: z.literal("unexpected_status"),
  }),
  z.object({
    expected: z.string().max(observedMaxLength),
    observed: z.string().max(observedMaxLength),
    reason: z.literal("assertion_failed"),
  }),
  z.object({
    limitMs: z.int().positive(),
    observedMs: z.int().min(0),
    reason: z.literal("slow"),
  }),
  z.object({ reason: z.literal("too_many_redirects") }),
  z.object({
    graceMs: z.int().positive(),
    reason: z.literal("heartbeat_late"),
  }),
  z.object({ reason: z.literal("unknown") }),
  /** A DNS answer that did not match the monitor's expected value; both as text. */
  z.object({
    expected: z.string().max(observedMaxLength),
    observed: z.string().max(observedMaxLength),
    reason: z.literal("dns_mismatch"),
  }),
  /** The database server refused the sign-in (a user, a password or a database it does not accept); `code` is its own (`28P01`, `1045`) or the driver's. */
  z.object({ code: z.string(), reason: z.literal("auth_failed") }),
  /** The database server signed in and refused the query; `code` is its own (`42703`, `1054`) or the driver's. */
  z.object({ code: z.string(), reason: z.literal("query_failed") }),
  /** The Docker daemon knows no container by the monitor's name. */
  z.object({ reason: z.literal("container_not_found") }),
  /** The container is stopped: `state` is Docker's word (`exited`, `created`, `removing`), `exitCode` its last exit code. */
  z.object({
    exitCode: z.int(),
    reason: z.literal("container_not_running"),
    state: z.string().max(observedMaxLength),
  }),
  /** Docker is restarting the container by its restart policy; `exitCode` is the run that ended. */
  z.object({ exitCode: z.int(), reason: z.literal("container_restarting") }),
  z.object({ reason: z.literal("container_paused") }),
  /** Docker could not stop or remove the container. */
  z.object({ reason: z.literal("container_dead") }),
  /** The container runs and its HEALTHCHECK reports it unhealthy. */
  z.object({ reason: z.literal("container_unhealthy") }),
  /** The database server signs in only over an encrypted connection and the URL asked for none: MySQL 8's default sign-in over a plain one. */
  z.object({ reason: z.literal("tls_required") }),
  /** The SMTP server accepted the connection and never sent its greeting. */
  z.object({ reason: z.literal("smtp_no_greeting") }),
  /** The SMTP server greeted and then went quiet for the whole wait, mid-send. */
  z.object({ reason: z.literal("smtp_stalled") }),
  /** The job called its heartbeat monitor's fail address; `exitCode` is the one it gave, when it gave one. Its message is the failure detail's error. */
  z.object({
    exitCode: z.int().min(0).max(255).optional(),
    reason: z.literal("heartbeat_failed"),
  }),
  /** The monitor's client certificate is outside its validity dates, judged before any request is sent: `expired` or `not_yet_valid`. */
  z.object({
    code: z.enum(["expired", "not_yet_valid"]),
    reason: z.literal("client_certificate_expired"),
  }),
  /** The server closed the connection during the handshake of a request that carried a client certificate, which is how a server that requires one and does not accept this one answers; `code` is the driver's own. */
  z.object({
    code: z.string(),
    reason: z.literal("client_certificate_refused"),
  }),
  /** The OAuth 2.0 token endpoint did not give a token: `status` is its HTTP status when it answered, `code` the `error` it named (`invalid_client`, `invalid_scope`) when it named one. Neither when it did not answer. */
  z.object({
    code: z.string().max(64).optional(),
    reason: z.literal("oauth2_token_failed"),
    status: z.int().min(100).max(599).optional(),
  }),
  /** The monitor has a custom CA or a client certificate and its proxy is an https one: Bun would verify the proxy with that CA and hand it the certificate, so no request is sent. */
  z.object({ reason: z.literal("tls_proxy_unsupported") }),
  /** The request went through a proxy that refused it or could not be reached: `status` is the proxy's own refusal (a tunnel it would not open, or `407` for its sign-in) when it answered, nothing when it did not. */
  z.object({
    reason: z.literal("proxy_failed"),
    status: z.int().min(100).max(599).optional(),
  }),
  /** The heartbeat monitor's job ran past its limit: `observedMs` is how long it took, nothing while it has not ended. */
  z.object({
    limitMs: z.int().positive(),
    observedMs: z.int().min(0).optional(),
    reason: z.literal("heartbeat_overran"),
  }),
  /** An outside alerting tool told an external alert monitor that an alert opened and has not closed it. The tool's own words are the failure detail's error. */
  z.object({ reason: z.literal("alert_open") }),
  /** A value compared with a number limit is not a number; the limit with its sign, and the value as text. */
  z.object({
    expected: z.string().max(observedMaxLength),
    observed: z.string().max(observedMaxLength),
    reason: z.literal("not_a_number"),
  }),
  /** The value a pattern was to match is longer than one is matched against; both in characters. The value itself is in no part of it. */
  z.object({
    length: z.int().positive(),
    limit: z.int().positive(),
    reason: z.literal("value_too_long"),
  }),
  /** The assertion's pattern does not run: `part` is what in it, absent when the monitor's patterns are too large. Stored before the save refused it. */
  z.object({
    part: z.string().max(observedMaxLength).optional(),
    reason: z.literal("pattern_unsupported"),
  }),
]);
export type ReasonParams = z.infer<typeof reasonParamsSchema>;

type LimitWords =
  | "reason_value_at_least"
  | "reason_value_at_most"
  | "reason_value_over"
  | "reason_value_under";
const limitWords: ReadonlyMap<string | undefined, LimitWords> = new Map([
  ["<", "reason_value_under"],
  ["<=", "reason_value_at_most"],
  [">", "reason_value_over"],
  [">=", "reason_value_at_least"],
]);
const limitAlone = /^([<>]=?) (\S+)$/;

/** An expected value that is a limit alone, as `< 1000`, by the message that says it: an Arabic line turns a bare sign around. Nothing for any other value. */
export function limitOf(
  expected: string
): { readonly id: LimitWords; readonly limit: string } | undefined {
  const [, sign, limit] = limitAlone.exec(expected) ?? [];
  const id = limitWords.get(sign);
  return id && !Number.isNaN(Number(limit))
    ? { id, limit: String(limit) }
    : undefined;
}

/** What a check expected and saw, as the machine values its reason carries; neither for a reason that saw no value, or saw a time. */
export function seenOf(params: ReasonParams | undefined): {
  readonly expected?: string;
  readonly observed?: string;
} {
  switch (params?.reason) {
    case "assertion_failed":
    case "dns_mismatch":
    case "not_a_number":
      return { expected: params.expected, observed: params.observed };
    case "unexpected_status":
      return {
        expected: params.expected.join(", "),
        observed: String(params.observed),
      };
    // The value itself was never judged: its length and the limit alone.
    case "value_too_long":
      return {
        expected: `<= ${params.limit}`,
        observed: String(params.length),
      };
    case "pattern_unsupported":
      return params.part === undefined ? {} : { observed: params.part };
    // Docker's own words, as `docker ps` shows them: `exited (137)`.
    case "container_not_running":
      return {
        observed:
          params.state === "exited"
            ? `exited (${params.exitCode})`
            : params.state,
      };
    case "container_restarting":
      return { observed: `restarting (${params.exitCode})` };
    // The job's own exit code, as a shell says it.
    case "heartbeat_failed":
      return params.exitCode === undefined
        ? {}
        : { observed: `exit ${params.exitCode}` };
    // The token endpoint's HTTP status and the error it named, as it wrote them: `401 invalid_client`.
    case "oauth2_token_failed": {
      const said = [params.status, params.code].filter(
        (part) => part !== undefined
      );
      return said.length === 0 ? {} : { observed: said.join(" ") };
    }
    // The status the proxy refused with, when it answered at all.
    case "proxy_failed":
      return params.status === undefined
        ? {}
        : { observed: String(params.status) };
    default:
      return {};
  }
}

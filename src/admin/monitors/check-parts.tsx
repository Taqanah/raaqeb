/**
 * What one check shows beyond its row: the failure detail
 * as label-value tokens under the reason, the raw error in monospace, and a
 * capture's headers and body. The form's "test now" panel and the detail
 * page's recent checks render the same parts.
 */
import type { ReactNode } from "react";
import {
  assertionLabels,
  assertionRead,
  assertionRule,
} from "@/shared/domain/assertions.ts";
import { addressOf } from "@/shared/domain/monitors.ts";
import { formatRunTime, formatUnit } from "@/shared/i18n/format.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import { ruleMessages } from "@/shared/schemas/broken-rule.ts";
import type { CaptureHeader, CheckResult } from "@/shared/schemas/check.ts";
import type { CredentialsView } from "@/shared/schemas/credentials.ts";
import {
  type Assertion,
  type CheckType,
  checkTypeOf,
  type StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import { limitOf, type ReasonParams, seenOf } from "@/shared/schemas/reason.ts";
import { Alert, AlertDescription } from "@/shared/ui/alert.tsx";
import { Badge } from "@/shared/ui/badge.tsx";
import { TriangleAlertIcon } from "@/shared/ui/icons.tsx";
import { Token } from "@/shared/ui/token.tsx";

export const resultWords: Readonly<Record<CheckResult, MessageId>> = {
  degraded: "monitor_degraded",
  down: "monitor_status_down",
  up: "monitor_status_up",
};

/** Each check type's name, as the form offers it. */
export const checkTypeLabels: Readonly<Record<CheckType, MessageId>> = {
  dns: "monitor_type_dns",
  docker: "monitor_type_docker",
  grpc: "monitor_type_grpc",
  heartbeat: "monitor_type_heartbeat",
  webhook: "monitor_type_webhook",
  http: "monitor_type_http",
  mysql: "monitor_type_mysql",
  postgres: "monitor_type_postgres",
  redis: "monitor_type_redis",
  mongodb: "monitor_type_mongodb",
  tcp: "monitor_type_tcp_or_tls",
  udp: "monitor_type_udp",
  websocket: "monitor_type_websocket",
};

/** What a monitor is, as the list and its page show it: a TCP one by the half of its type's name that it uses; nothing for one saved with a type this version does not have. */
export function monitorTypeLabel(
  config: StoredMonitor["config"]
): MessageId | undefined {
  const type = checkTypeOf({ config });
  if (type !== "tcp") {
    return type && checkTypeLabels[type];
  }
  return config.type === "tcp" && config.tls
    ? "monitor_type_tls"
    : "monitor_type_tcp";
}

export function CheckTypeBadge({
  monitor,
}: {
  readonly monitor: StoredMonitor;
}): ReactNode {
  const { t } = useMessages();
  const label = monitorTypeLabel(monitor.config);
  return label ? <Badge variant="outline">{t(label)}</Badge> : null;
}

/** On the page and the form of a monitor whose stored settings cannot be read: that it is not checked, and the part; the form passes the stored credentials, to say which are not kept. */
export function UnreadableNotice({
  credentials,
  monitor,
}: {
  readonly credentials?: CredentialsView | undefined;
  readonly monitor: StoredMonitor | undefined;
}): ReactNode {
  const { t } = useMessages();
  if (monitor?.config.type !== "unreadable") {
    return null;
  }
  const { code, path, values } = monitor.config.issue;
  return (
    <Alert data-slot="unreadable-notice" variant="destructive">
      <TriangleAlertIcon />
      <AlertDescription>
        <p data-slot={monitor.managed && "repaired-by-file"}>
          {t(
            monitor.managed
              ? "monitor_unreadable_managed"
              : "monitor_unreadable_notice"
          )}
        </p>
        <p>
          <Token className="break-all">{path.join(".")}</Token>{" "}
          {t(ruleMessages[code], values)}
        </p>
        {/* An external alert monitor sends its headers nowhere, so it keeps them; a file brings its own. */}
        {!monitor.managed &&
        (credentials?.auth || credentials?.headers.length) &&
        checkTypeOf(monitor) !== "webhook" ? (
          <p data-slot="secrets-not-kept">{t("monitor_unreadable_secrets")}</p>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

export function Pair({
  children,
  label,
}: {
  readonly children: ReactNode;
  readonly label: string;
}): ReactNode {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="wrap-anywhere min-w-0">{children}</dd>
    </>
  );
}

/** The target, expected and observed values a reason's parameters carry, then the raw error text; nothing when the check kept none. */
export function FailureDetail({
  failure,
}: {
  readonly failure:
    | {
        readonly assertion?: Assertion | undefined;
        readonly error: string | undefined;
        readonly params: ReasonParams;
      }
    | undefined;
}): ReactNode {
  const messages = useMessages();
  const { t } = messages;
  const detail = detailOf(messages, failure);
  return (
    <>
      {detail.target === undefined &&
      detail.expected === undefined &&
      detail.observed === undefined ? null : (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
          {detail.target === undefined ? null : (
            <Pair label={t("monitor_test_target")}>{detail.target}</Pair>
          )}
          {detail.expected === undefined ? null : (
            <Pair label={t("monitor_test_expected")}>{detail.expected}</Pair>
          )}
          {detail.observed === undefined ? null : (
            <Pair label={t("monitor_test_observed")}>{detail.observed}</Pair>
          )}
        </dl>
      )}
      {failure?.error ? (
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground text-xs">
            {t("monitor_test_error")}
          </span>
          <FailureError error={failure.error} reason={failure.params.reason} />
        </div>
      ) : null}
    </>
  );
}

/** The raw error text. A failing heartbeat's is its job's message, and an open alert's is the tool's: their own words, text that follows its own direction. Any other is a driver's text, a machine token. Words break at spaces first; only a word longer than the line breaks inside. */
export function FailureError({
  error,
  reason,
}: {
  readonly error: string;
  readonly reason: ReasonParams["reason"];
}): ReactNode {
  return reason === "heartbeat_failed" || reason === "alert_open" ? (
    <p className="wrap-anywhere" dir="auto">
      {error}
    </p>
  ) : (
    <Token className="wrap-anywhere block whitespace-pre-wrap">{error}</Token>
  );
}

/** The expected and observed values a reason's parameters carry: machine values as tokens, times inline in the locale's unit. */
export function detailOf(
  { locale, t }: Pick<ReturnType<typeof useMessages>, "locale" | "t">,
  failure:
    | {
        readonly assertion?: Assertion | undefined;
        readonly params: ReasonParams;
      }
    | undefined
): {
  readonly expected?: ReactNode;
  readonly observed?: ReactNode;
  readonly target?: ReactNode;
} {
  const { assertion, params } = failure ?? {};
  switch (params?.reason) {
    // What the check tried to reach, written as the monitor's target is.
    case "connection_refused":
      return { target: <Token>{addressOf(params.host, params.port)}</Token> };
    case "dns_failed":
      return { target: <Token>{params.host}</Token> };
    // Lengths alone: the value is too long to show, and no part of it was judged.
    case "value_too_long":
      return {
        expected: t("reason_value_at_most", { limit: params.limit }),
        observed: <Token>{String(params.length)}</Token>,
      };
    case "heartbeat_overran":
      return {
        expected: t("reason_value_at_most", {
          limit: formatRunTime(locale, params.limitMs),
        }),
        ...(params.observedMs !== undefined && {
          observed: formatRunTime(locale, params.observedMs),
        }),
      };
    case "slow":
      return {
        // In words where a bare sign would turn around: an Arabic line mirrors it.
        expected: t("reason_value_under", {
          limit: formatUnit(locale, params.limitMs, "millisecond"),
        }),
        observed: formatUnit(locale, params.observedMs, "millisecond"),
      };
    default: {
      const { expected, observed } = seenOf(params);
      const limit = expected === undefined ? undefined : limitOf(expected);
      const token = (value: string | undefined) =>
        value === ""
          ? t("reason_value_empty")
          : value && <Token>{value}</Token>;
      const wanted = limit
        ? t(limit.id, { limit: limit.limit })
        : token(expected);
      return {
        // A rule may forbid its value, so its words come before it.
        expected:
          assertion &&
          (params?.reason === "assertion_failed" ||
            params?.reason === "not_a_number") ? (
            <>
              {t(assertionLabels[assertion.kind])}{" "}
              <Token className="inline-block max-w-full">
                <Rule assertion={assertion} expected={params.expected} />
              </Token>
            </>
          ) : (
            wanted
          ),
        observed: token(observed),
      };
    }
  }
}

/** A failed assertion's rule. A path may be longer than its line; a comparison's sign never parts from its number. */
function Rule({
  assertion,
  expected,
}: {
  readonly assertion: Assertion;
  readonly expected: string;
}): ReactNode {
  const rule = assertionRule(assertionRead(assertion), expected);
  return assertion.kind === "json_length" ||
    assertion.kind === "json_number" ? (
    <>
      {rule.slice(0, -expected.length)}
      <span className="whitespace-nowrap">{expected}</span>
    </>
  ) : (
    rule
  );
}

/** A capture's body as the view shows it: each control character but tab, newline and carriage return as U+FFFD, so a binary body stays readable. The stored bytes are untouched. */
export function printableBody(body: string): string {
  return body.replace(controlCharacters, "�");
}

/** C0 but tab, newline and carriage return; DEL; C1. */
const controlCharacters =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/** A response as a capture keeps it: headers with credentials redacted, the first 4 KB of the body. */
export function CapturedResponse({
  response,
}: {
  readonly response: {
    readonly body: string;
    readonly headers: readonly CaptureHeader[];
  };
}): ReactNode {
  const { t } = useMessages();
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <span className="text-muted-foreground text-xs">
          {t("monitor_test_headers")}
        </span>
        <ul className="flex flex-col gap-1 text-xs" dir="ltr">
          {response.headers.map((header, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a response repeats a header (two cookies), and the list never reorders
            <li className="break-all font-mono" key={index}>
              {header.name}:{" "}
              {header.value ?? (
                <span className="text-muted-foreground" dir="auto">
                  {t("monitor_test_redacted")}
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>
      {response.body === "" ? null : (
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground text-xs">
            {t("monitor_test_body")}
          </span>
          <pre
            className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-foreground p-3 font-mono text-background text-xs"
            dir="ltr"
          >
            {printableBody(response.body)}
          </pre>
        </div>
      )}
    </div>
  );
}

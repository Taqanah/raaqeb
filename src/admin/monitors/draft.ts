/**
 * The monitor form's draft: every field as the
 * operator types it, in the form's units (seconds for the timeout, days for
 * retention), turned into what the server functions post by the one Zod
 * schema. A refusal becomes one catalog message per field, keyed by the
 * path of the posted input (`config.url`, `credentials.headers.0.name`).
 * Pure: the form holds one draft in state and calls these.
 */
import type { z } from "zod";
import {
  type CertificateLife,
  expiryDaysOf,
  expiryWarningMs,
  hasCertificate,
} from "@/shared/domain/certificates.ts";
import { registrableHost } from "@/shared/domain/registrations.ts";
import {
  type Destinations,
  destinationsOf,
  keptSecrets,
} from "@/shared/domain/secrets.ts";
import {
  formatTimeLeft,
  formatUnit,
  normalizeDigits,
} from "@/shared/i18n/format.ts";
import type { Locale } from "@/shared/i18n/locale.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { ruleMessages } from "@/shared/schemas/broken-rule.ts";
import { tlsExpiryDefaultDays } from "@/shared/schemas/certificate.ts";
import type { ChannelChoice } from "@/shared/schemas/channel.ts";
import {
  type CredentialsView,
  type HeaderInput,
  noCredentials,
  type OAuthMethod,
  oauthMethods,
} from "@/shared/schemas/credentials.ts";
import type { Issue } from "@/shared/schemas/issue.ts";
import {
  type Assertion,
  type CaptureMode,
  type CheckType,
  type Comparison,
  captureModes,
  checkableByProbe,
  checkTypeOf,
  checkTypes,
  comparisons,
  type DatabaseCheckType,
  type DnsConfig,
  type DnsRecordType,
  type DnsResponseCode,
  type DockerConfig,
  defaultAssertions,
  dnsRecordTypes,
  dnsResponseCodes,
  dockerSocketPath,
  type GrpcConfig,
  type HeartbeatConfig,
  type HttpConfig,
  httpMethods,
  type IpVersion,
  ipVersions,
  isCalled,
  isDatabaseCheckType,
  isDatabaseConfig,
  isReadable,
  listSeparator,
  type MonitorConfig,
  type MonitorEventKind,
  type MonitorInput,
  type MonitorTest,
  mainLocation,
  monitorDefaults,
  monitorEventKinds,
  monitorInputSchema,
  reminderDefaultMs,
  retentionDaysMax,
  retentionDaysMin,
  retriesMax,
  type StartTlsProtocol,
  type StoredMonitor,
  startTlsProtocols,
  type TcpConfig,
  thresholdMax,
  timeoutMaxMs,
  timeoutMinMs,
  tlsProxyMessage,
  type WebhookConfig,
} from "@/shared/schemas/monitor.ts";

export type HttpMethod = Extract<
  MonitorInput["config"],
  { type: "http" }
>["method"];

/** One assertion row: every kind's fields as text, so switching the kind keeps what was typed. */
export interface AssertionDraft {
  /** The status set as typed: `2xx, 301`. */
  readonly codes: string;
  /** How a JSON length or number is compared. */
  readonly comparison: string;
  /** A stable React key for the row. */
  readonly key: string;
  readonly kind: Assertion["kind"];
  /** The response time in milliseconds, as typed. */
  readonly ms: string;
  /** The header name of a header assertion. */
  readonly name: string;
  readonly path: string;
  readonly pattern: string;
  readonly text: string;
  /** What is compared, as typed: a text, a number, or several values separated by commas. */
  readonly value: string;
}

/** One custom request header row; `storedName` is the name it was stored under, whose value an empty field keeps while the name is unchanged. */
export interface HeaderDraft {
  readonly key: string;
  readonly name: string;
  readonly storedName: string | undefined;
  readonly value: string;
}

/** A monitor's draft or a webhook channel's: both send request headers. */
export interface HeadersDraft {
  readonly headers: readonly HeaderDraft[];
}

/** The stored headers' rows, each value empty, which keeps the stored one. */
export const headerRows = (
  names: readonly { readonly name: string }[]
): readonly HeaderDraft[] =>
  names.map(({ name }, index) => ({
    key: `h${index}`,
    name,
    storedName: name,
    value: "",
  }));

/** The draft with one header's name or value typed. */
export function withHeader<Draft extends HeadersDraft>(
  draft: Draft,
  index: number,
  field: string,
  value: string
): Draft {
  const key = oneOf(headerFields, field);
  return key
    ? {
        ...draft,
        headers: draft.headers.map((row, at) =>
          at === index ? { ...row, [key]: value } : row
        ),
      }
    : draft;
}

/** The units a heartbeat's period and grace period are typed in. */
export const durationUnits = ["seconds", "minutes", "hours", "days"] as const;
export type DurationUnit = (typeof durationUnits)[number];

/** A heartbeat monitor's schedule: "every N" or a cron expression. */
export const scheduleKinds = ["every", "cron"] as const;
export type ScheduleKind = (typeof scheduleKinds)[number];

/** The response codes the form offers a DNS monitor. */
export const responseCodeChoices = ["NOERROR", ...dnsResponseCodes] as const;

/** The IP versions the form offers. */
export const ipVersionChoices = [
  "auto",
  ...ipVersions.map((version) => `${version}` as const),
] as const;

/** The alerting tools whose webhook body the form knows, and "other" for any other. */
export const webhookTools = [
  "axiom",
  "alertmanager",
  "grafana",
  "other",
] as const;
export type WebhookTool = (typeof webhookTools)[number];

/** What each tool's default webhook body says and where, as the form's fields hold it: Axiom's custom webhook notifier, Alertmanager's webhook receiver and Grafana's webhook contact point. */
const webhookPresets = {
  alertmanager: {
    downValues: "firing",
    keyPath: "groupKey",
    messagePaths: "commonLabels.alertname, commonAnnotations.summary",
    statePath: "status",
    upValues: "resolved",
  },
  axiom: {
    downValues: "Open",
    keyPath: "event.monitorID",
    messagePaths: "event.title, event.description",
    statePath: "action",
    upValues: "Closed",
  },
  grafana: {
    downValues: "firing",
    keyPath: "groupKey",
    messagePaths: "title",
    statePath: "status",
    upValues: "resolved",
  },
} as const;

export const authKinds = ["none", "basic", "bearer", "oauth2"] as const;
export type AuthKind = (typeof authKinds)[number];

/** The first choice of a success rule: a kind, or for every JSON kind the one "JSON value", whose operator tells them apart. */
export const ruleChoices = [
  "status",
  "body_contains",
  "body_not_contains",
  "json",
  "header_equals",
  "response_time_under",
  "resolved_ip",
] as const;
export type RuleChoice = (typeof ruleChoices)[number];

/** How a JSON value is judged. `number =` is offered only to a rule stored with it: beside `=`, which compares any value as text, it reads as the same thing twice. */
export const jsonOperators = [
  "=",
  "matches",
  "one_of",
  "exists",
  ">",
  ">=",
  "<",
  "<=",
  "length",
  "number =",
] as const;
export type JsonOperator = (typeof jsonOperators)[number];

const operatorKinds = {
  exists: "json_exists",
  length: "json_length",
  matches: "json_matches",
  one_of: "json_one_of",
  "=": "json_equals",
} as const satisfies Partial<Record<JsonOperator, Assertion["kind"]>>;

/** The operator of a JSON rule; nothing for a rule of another kind. */
export function jsonOperatorOf(
  row: Pick<AssertionDraft, "comparison" | "kind">
): JsonOperator | undefined {
  if (row.kind === "json_number") {
    return row.comparison === "="
      ? "number ="
      : oneOf(jsonOperators, row.comparison);
  }
  return jsonOperators.find(
    (operator) =>
      operator in operatorKinds &&
      Reflect.get(operatorKinds, operator) === row.kind
  );
}

export function ruleChoiceOf(
  row: Pick<AssertionDraft, "comparison" | "kind">
): RuleChoice {
  return ruleChoices.find((choice) => choice === row.kind) ?? "json";
}

/** What choosing the operator changes in the row. */
function operatorPatch(
  value: string
): Partial<Pick<AssertionDraft, "comparison" | "kind">> | undefined {
  const operator = oneOf(jsonOperators, value);
  switch (operator) {
    case undefined:
      return;
    case "=":
    case "exists":
    case "length":
    case "matches":
    case "one_of":
      return { kind: operatorKinds[operator] };
    case "number =":
      return { comparison: "=", kind: "json_number" };
    default:
      return { comparison: operator, kind: "json_number" };
  }
}

/** What choosing the rule changes in the row: a JSON value starts at `=`, and one already chosen keeps its operator. */
function rulePatch(
  row: AssertionDraft,
  value: string
): Partial<Pick<AssertionDraft, "kind">> | undefined {
  const choice = oneOf(ruleChoices, value);
  if (choice !== "json") {
    return choice && { kind: choice };
  }
  return ruleChoiceOf(row) === "json" ? {} : { kind: "json_equals" };
}

export interface MonitorDraft {
  readonly assertions: readonly AssertionDraft[];
  readonly auth: AuthKind;
  readonly body: string;
  /** The HTTP monitor's CA certificates as typed, PEM; empty trusts the well-known ones. */
  readonly caCertificates: string;
  readonly captureMode: CaptureMode;
  /** The ids of the channels the monitor selects. */
  readonly channels: readonly string[];
  /** The HTTP monitor's client certificate as typed, PEM; empty presents none. */
  readonly clientCertificate: string;
  /** The client key as typed; empty keeps the stored one while a key is stored. */
  readonly clientKey: string;
  /** The client key's passphrase as typed; empty keeps the stored one beside a kept key, and means none beside a typed key. */
  readonly clientPassphrase: string;
  /** How a database monitor's first value compares with the expected one. */
  readonly comparison: Comparison;
  /** How many of its locations must see it down; kept as chosen, posted no higher than the locations ticked. */
  readonly confirmations: number;
  /** A database monitor's connection URL as typed; empty keeps the stored one while the check type is the one it was stored for. */
  readonly connectionUrl: string;
  /** A Docker monitor's container name, as typed or chosen from the daemon's list. */
  readonly container: string;
  /** A heartbeat monitor's cron expression, as typed. */
  readonly cron: string;
  /** The degraded threshold in milliseconds; empty is off. */
  readonly degradedMs: string;
  /** The ids of the monitors it depends on. */
  readonly dependsOn: readonly string[];
  readonly description: string;
  readonly dnsName: string;
  /** A Docker monitor's endpoint: a Unix socket's path or an Engine API's URL. */
  readonly dockerEndpoint: string;
  /** The domain expiry option of an HTTP, TCP or DNS monitor; on by default. */
  readonly domainExpiry: boolean;
  /** An external alert monitor's values that say an alert is open, separated by commas. */
  readonly downValues: string;
  /** The monitor events switched on, in the canonical order. */
  readonly events: readonly MonitorEventKind[];
  /** A heartbeat monitor's "every N", as typed in `everyUnit`. */
  readonly every: string;
  readonly everyUnit: DurationUnit;
  /** What a TCP, UDP or WebSocket reply must contain, and what a DNS or database answer must be; empty accepts any. */
  readonly expected: string;
  /** How many checks in a row must be down, as typed. */
  readonly failureThreshold: string;
  readonly followRedirects: boolean;
  /** A heartbeat monitor's grace period, as typed in `graceUnit`; empty is a fifth of the period. */
  readonly grace: string;
  readonly graceUnit: DurationUnit;
  readonly group: string;
  /** The service a gRPC monitor asks about; empty asks about the server as a whole. */
  readonly grpcService: string;
  readonly headers: readonly HeaderDraft[];
  readonly host: string;
  readonly ignoreTlsErrors: boolean;
  readonly intervalMs: number;
  /** The IP version an HTTP or TCP monitor keeps to; `auto` takes whichever the system prefers. */
  readonly ipVersion: "auto" | `${IpVersion}`;
  /** An external alert monitor's path of the key that tells alerts apart; empty reads every call as one alert. */
  readonly keyPath: string;
  /** Where it is checked from, `main` and probe ids; kept while a check type no probe runs is chosen. */
  readonly locations: readonly string[];
  /** The longest a heartbeat monitor's job may run, as typed in `maxRunUnit`; empty sets no limit. */
  readonly maxRun: string;
  readonly maxRunUnit: DurationUnit;
  /** An external alert monitor's paths of the outage's message, separated by commas. */
  readonly messagePaths: string;
  readonly method: HttpMethod;
  readonly name: string;
  /** The OAuth 2.0 audience as typed; empty sends none. */
  readonly oauthAudience: string;
  /** The OAuth 2.0 client ID as typed. */
  readonly oauthClientId: string;
  /** The OAuth 2.0 client secret as typed; empty keeps the stored one while OAuth 2.0 is stored. */
  readonly oauthClientSecret: string;
  /** How the client authenticates to the token endpoint. */
  readonly oauthMethod: OAuthMethod;
  /** The OAuth 2.0 scope as typed; empty sends none. */
  readonly oauthScope: string;
  /** The OAuth 2.0 token endpoint's address as typed. */
  readonly oauthTokenUrl: string;
  /** Whether the monitor has its own retention; off follows the install default. */
  readonly ownRetention: boolean;
  readonly password: string;
  readonly port: string;
  /** The HTTP monitor's own proxy as typed; empty follows the install's environment. */
  readonly proxy: string;
  /** The proxy's password as typed; empty keeps the stored one while a user name is stored. */
  readonly proxyPassword: string;
  /** The proxy's user name as typed; empty means the proxy asks for none. */
  readonly proxyUser: string;
  /** A database monitor's query or Redis command, as typed; empty runs the default. */
  readonly query: string;
  readonly recordType: DnsRecordType;
  /** Whether a reminder repeats "still down". */
  readonly reminder: boolean;
  /** The reminder's interval, kept while the reminder is off. */
  readonly reminderMs: number;
  /** Whether saving gives the heartbeat or external alert monitor a new URL, retiring the old one. */
  readonly renewHeartbeatUrl: boolean;
  readonly resolver: string;
  /** The response code a DNS monitor expects: `NOERROR` wants a record, which the expected value may narrow. */
  readonly responseCode: "NOERROR" | DnsResponseCode;
  /** The days of the monitor's own retention, kept while the install default is chosen. */
  readonly retentionDays: string;
  readonly retries: string;
  readonly scheduleKind: ScheduleKind;
  /** What a TCP, UDP or WebSocket monitor sends, as typed; empty sends nothing. */
  readonly send: string;
  /** Whether its credentials travel to its probes. */
  readonly shareCredentials: boolean;
  /** The protocol a TCP monitor over TLS asks to upgrade first; none is TLS from the first byte. */
  readonly startTls: StartTlsProtocol | undefined;
  /** An external alert monitor's path of the state in a call's body. */
  readonly statePath: string;
  /** The addresses the stored secrets were typed for, which an empty field keeps while they stay. */
  readonly storedAddresses: Destinations;
  /** The stored auth kind, whose secret an empty field keeps. */
  readonly storedAuth: "basic" | "bearer" | "oauth2" | undefined;
  /** Whether a client key is stored, which an empty field keeps. */
  readonly storedClientKey: boolean;
  /** Whether the proxy has a user name and password stored, whose password an empty field keeps. */
  readonly storedProxyAuth: boolean;
  /** The check type of the monitor whose connection URL is stored, which an empty field keeps for that type alone. */
  readonly storedUrlType: DatabaseCheckType | undefined;
  /** How many checks in a row must succeed before a recovery, as typed. */
  readonly successThreshold: string;
  /** Tags as typed, separated by commas (Latin or Arabic). */
  readonly tags: string;
  readonly timeoutSeconds: string;
  /** Whether a TCP or a gRPC monitor connects over TLS. */
  readonly tls: boolean;
  readonly tlsExpiry: boolean;
  readonly tlsExpiryDays: string;
  readonly token: string;
  /** Whether a TCP monitor over TLS accepts a certificate whatever authority signed it. */
  readonly trustAnyIssuer: boolean;
  readonly type: CheckType;
  /** An external alert monitor's values that say an alert is closed, separated by commas. */
  readonly upValues: string;
  readonly url: string;
  readonly user: string;
  /** The tool whose body the webhook fields were filled for; "other" shows them. */
  readonly webhookTool: WebhookTool;
  readonly wsUrl: string;
}

/** A refusal worded through the catalog, with the values its message names. */
export interface FieldError {
  readonly id: MessageId;
  readonly values?: Readonly<Record<string, number | string>>;
}

/** The first refusal of each field, by the posted input's path joined with dots. */
export type FieldErrors = Readonly<Partial<Record<string, FieldError>>>;

export type DraftParse =
  | { readonly ok: true; readonly input: MonitorInput }
  | { readonly ok: false; readonly errors: FieldErrors };

/** The intervals the form offers, 20 s to 24 h; a stored value outside the list is offered too. */
export const intervalChoicesMs: readonly number[] = [
  20_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000,
  3_600_000, 21_600_000, 43_200_000, 86_400_000,
];

const blankAssertion = {
  codes: "2xx",
  comparison: ">=",
  ms: "",
  name: "",
  path: "",
  pattern: "",
  text: "",
  value: "",
};

/** What the monitor checks; nothing for a new one, or one whose stored settings cannot be read, whose form starts them empty. */
const readableConfig = (monitor: StoredMonitor | undefined) =>
  monitor && isReadable(monitor) ? monitor.config : undefined;

/** A new monitor's draft, which selects the channels that apply to new monitors, or the draft of the monitor to edit with the names of its stored credentials. */
export function draftOf(
  monitor: StoredMonitor | undefined,
  credentials: CredentialsView,
  channels: readonly ChannelChoice[] = []
): MonitorDraft {
  const config = readableConfig(monitor);
  return {
    ...fieldsDraft(monitor),
    ...httpDraft(config?.type === "http" ? config : undefined),
    ...sharedDraft(config),
    ...dnsDraft(config?.type === "dns" ? config : undefined),
    ...databaseDraft(config, credentials),
    ...dockerDraft(config?.type === "docker" ? config : undefined),
    ...credentialsDraft(credentials),
    storedAddresses: destinationsOf(config, credentials.auth),
    ...heartbeatDraft(config?.type === "heartbeat" ? config : undefined),
    ipVersion:
      config && "ipVersion" in config && config.ipVersion
        ? `${config.ipVersion}`
        : "auto",
    ...webhookDraft(config?.type === "webhook" ? config : undefined),
    channels:
      monitor?.channels ??
      channels.filter((each) => each.appliesToNew).map((each) => each.id),
    // On until a monitor that reaches a certificate is saved without it.
    tlsExpiry:
      !(config && hasCertificate(config)) || expiryDaysOf(config) !== undefined,
    type: (monitor && checkTypeOf(monitor)) ?? "http",
    wsUrl: config?.type === "websocket" ? config.url : "",
  };
}

/** A duplicate's draft: every field of the original under a new name, and no credentials, which the operator types again. */
export function copyDraftOf(
  original: StoredMonitor,
  name: string
): MonitorDraft {
  return { ...draftOf(original, noCredentials), name };
}

/** A new heartbeat monitor expects one every hour. */
const newHeartbeatPeriod = { amount: "1", unit: "hours" } as const;

function heartbeatDraft(config: HeartbeatConfig | undefined) {
  const { schedule } = config ?? {};
  const every =
    schedule?.kind === "every"
      ? durationDraft(schedule.everyMs)
      : newHeartbeatPeriod;
  const optional = (ms: number | undefined) =>
    ms === undefined
      ? { amount: "", unit: "minutes" as const }
      : durationDraft(ms);
  const grace = optional(config?.graceMs);
  const maxRun = optional(config?.maxRunMs);
  return {
    cron: schedule?.kind === "cron" ? schedule.expression : "",
    every: every.amount,
    everyUnit: every.unit,
    grace: grace.amount,
    graceUnit: grace.unit,
    maxRun: maxRun.amount,
    maxRunUnit: maxRun.unit,
    renewHeartbeatUrl: false,
    scheduleKind: schedule?.kind ?? "every",
  };
}

/** An external alert monitor's fields as text, under the tool whose preset they equal; a new one starts at Axiom's. */
function webhookDraft(config: WebhookConfig | undefined) {
  if (!config) {
    return { ...webhookPresets.axiom, webhookTool: "axiom" as WebhookTool };
  }
  const fields = {
    downValues: config.downValues.join(", "),
    keyPath: config.keyPath ?? "",
    messagePaths: config.messagePaths.join(", "),
    statePath: config.statePath,
    upValues: config.upValues.join(", "),
  };
  const tool = webhookTools.find(
    (each) =>
      each !== "other" &&
      JSON.stringify(webhookPresets[each]) === JSON.stringify(fields)
  );
  return { ...fields, webhookTool: tool ?? "other" };
}

const unitMs: Readonly<Record<DurationUnit, number>> = {
  days: 86_400_000,
  hours: 3_600_000,
  minutes: 60_000,
  seconds: 1000,
};

/** A duration as the form shows it: the amount in the largest unit that holds it whole. */
export function durationDraft(ms: number): {
  readonly amount: string;
  readonly unit: DurationUnit;
} {
  const unit =
    [...durationUnits].reverse().find((each) => ms % unitMs[each] === 0) ??
    "seconds";
  return { amount: String(ms / unitMs[unit]), unit };
}

/** The reminder intervals the form offers, 5 minutes to 24 hours; a stored value outside the list is offered too. */
export const reminderChoicesMs: readonly number[] = [
  300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000,
  21_600_000, 43_200_000, 86_400_000,
];

/** A monitor's or a channel's draft with the event switched on or off; the list keeps the canonical order. */
export function withEvent<
  Draft extends { readonly events: readonly MonitorEventKind[] },
>(draft: Draft, kind: MonitorEventKind, on: boolean): Draft {
  return {
    ...draft,
    events: monitorEventKinds.filter((each) =>
      each === kind ? on : draft.events.includes(each)
    ),
  };
}

/** The draft with the channel selected or not; the selection keeps the order the channels are listed in. */
export function withChannel(
  draft: MonitorDraft,
  channels: readonly ChannelChoice[],
  id: string,
  selected: boolean
): MonitorDraft {
  const chosen = new Set(draft.channels);
  if (selected) {
    chosen.add(id);
  } else {
    chosen.delete(id);
  }
  return {
    ...draft,
    channels: channels
      .map((each) => each.id)
      .filter((each) => chosen.has(each)),
  };
}

/** The shell line a job runs to send a heartbeat: its retries, half a minute in all, outlast a short restart of Raaqeb, when nothing listens. */
export function curlLine(url: string): string {
  return `curl -fsS -m 10 --retry 5 --retry-connrefused -o /dev/null ${url}`;
}

function fieldsDraft(monitor: StoredMonitor | undefined) {
  return {
    confirmations: monitor?.confirmations ?? 1,
    degradedMs: text(monitor?.degradedMs),
    dependsOn: monitor?.dependsOn ?? [],
    description: monitor?.description ?? "",
    locations: monitor?.locations ?? [mainLocation],
    shareCredentials: monitor?.shareCredentials ?? false,
    events: monitor?.events ?? [...monitorEventKinds],
    failureThreshold: String(monitor?.failureThreshold ?? 1),
    reminder: monitor?.reminderMs !== undefined,
    reminderMs: monitor?.reminderMs ?? reminderDefaultMs,
    group: monitor?.group ?? "",
    intervalMs: monitor?.intervalMs ?? monitorDefaults.intervalMs,
    name: monitor?.name ?? "",
    ownRetention: monitor?.retentionDays !== undefined,
    retentionDays: text(monitor?.retentionDays),
    retries: String(monitor?.retries ?? monitorDefaults.retries),
    successThreshold: String(monitor?.successThreshold ?? 1),
    tags: (monitor?.tags ?? []).join(", "),
    timeoutSeconds: String(
      (monitor?.timeoutMs ?? monitorDefaults.timeoutMs) / 1000
    ),
  };
}

function httpDraft(config: HttpConfig | undefined) {
  return {
    assertions: (config?.assertions ?? defaultAssertions).map(
      (assertion, index) => assertionDraft(assertion, `a${index}`)
    ),
    body: config?.body ?? "",
    caCertificates: config?.caCertificates ?? "",
    captureMode: config?.captureMode ?? "off",
    clientCertificate: config?.clientCertificate ?? "",
    followRedirects: config?.followRedirects ?? true,
    ignoreTlsErrors: config?.ignoreTlsErrors ?? false,
    method: config?.method ?? "GET",
    proxy: config?.proxy ?? "",
    url: config?.url ?? "",
  };
}

/** The fields check types share by name, whichever of them the config has. */
function sharedDraft(
  config:
    | Partial<
        Omit<TcpConfig, "type"> &
          Omit<GrpcConfig, "type"> &
          Pick<MonitorConfig, "type">
      >
    | undefined
) {
  return {
    // Stored only when off (shared/schemas/monitor.ts), so a monitor saved before the option has it on.
    domainExpiry: config?.domainExpiry !== false,
    expected: config?.expected ?? "",
    grpcService: config?.service ?? "",
    host: config?.host ?? "",
    port: text(config?.port),
    send: config?.send ?? "",
    startTls: config?.startTls,
    tls: config?.tls ?? false,
    tlsExpiryDays: String(config?.tlsExpiryDays ?? tlsExpiryDefaultDays),
    trustAnyIssuer: config?.trustAnyIssuer ?? false,
  };
}

function dnsDraft(config: DnsConfig | undefined) {
  return {
    dnsName: config?.name ?? "",
    recordType: config?.recordType ?? "A",
    resolver: config?.resolver ?? "",
    responseCode: config?.responseCode ?? ("NOERROR" as const),
  };
}

/** A database monitor's query and comparison; the connection URL is never read back, only whether one is stored for the monitor's check type. */
function databaseDraft(
  config: MonitorConfig | undefined,
  credentials: CredentialsView
): {
  readonly comparison: Comparison;
  readonly connectionUrl: string;
  readonly query: string;
  readonly storedUrlType: DatabaseCheckType | undefined;
} {
  const database = config && isDatabaseConfig(config) ? config : undefined;
  return {
    comparison: database?.comparison ?? "=",
    connectionUrl: "",
    query: database?.query ?? "",
    storedUrlType: credentials.url ? database?.type : undefined,
  };
}

/** A Docker monitor's endpoint and container; a new one starts at the local socket. */
function dockerDraft(config: DockerConfig | undefined): {
  readonly container: string;
  readonly dockerEndpoint: string;
} {
  return {
    container: config?.container ?? "",
    dockerEndpoint: config?.endpoint ?? dockerSocketPath,
  };
}

/** The stored credentials' names, with every secret field empty. */
function credentialsDraft({
  auth,
  clientKey,
  headers,
  proxyUser,
}: CredentialsView) {
  const kind: AuthKind = auth?.kind ?? "none";
  const oauth = auth?.kind === "oauth2" ? auth : undefined;
  return {
    auth: kind,
    oauthAudience: oauth?.audience ?? "",
    oauthClientId: oauth?.clientId ?? "",
    oauthClientSecret: "",
    oauthMethod: oauth?.method ?? "basic",
    oauthScope: oauth?.scope ?? "",
    oauthTokenUrl: oauth?.tokenUrl ?? "",
    clientKey: "",
    clientPassphrase: "",
    storedClientKey: clientKey === true,
    headers: headerRows(headers),
    password: "",
    proxyPassword: "",
    proxyUser: proxyUser ?? "",
    storedAuth: auth?.kind,
    storedProxyAuth: proxyUser !== undefined,
    token: "",
    user: auth?.kind === "basic" ? auth.user : "",
  };
}

function text(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

function assertionDraft(assertion: Assertion, key: string): AssertionDraft {
  const row = { ...blankAssertion, key, kind: assertion.kind };
  switch (assertion.kind) {
    case "status":
      return { ...row, codes: assertion.codes.join(", ") };
    case "body_contains":
    case "body_not_contains":
      return { ...row, text: assertion.text };
    case "json_equals":
      return { ...row, path: assertion.path, value: assertion.value };
    case "json_matches":
      return { ...row, path: assertion.path, pattern: assertion.pattern };
    case "json_exists":
      return { ...row, path: assertion.path };
    case "json_length":
    case "json_number":
      return {
        ...row,
        comparison: assertion.comparison,
        path: assertion.path,
        value: String(assertion.value),
      };
    case "json_one_of":
      return {
        ...row,
        path: assertion.path,
        value: assertion.values.join(", "),
      };
    case "header_equals":
      return { ...row, name: assertion.name, value: assertion.value };
    case "resolved_ip":
      return { ...row, value: assertion.ranges.join(", ") };
    default:
      return { ...row, ms: String(assertion.ms) };
  }
}

/** A fresh assertion row of the kind, with the new row's key. */
export function newAssertion(
  kind: Assertion["kind"],
  key: string
): AssertionDraft {
  return { ...blankAssertion, key, kind };
}

// A minus sign is part of a number, so a negative one is refused by the range it breaks.
const wholeDigits = /^-?\d+$/;
// A number the form wrote back itself, such as 1e-7, reads too.
const decimal = /^-?\d+(\.\d+)?(e[-+]?\d+)?$/i;
const decimalSeconds = /^-?\d+(\.\d{1,3})?$/;

/** A typed number: nothing when empty, a whole number, or false when it is not one. Arabic-Indic digits count. */
function wholeNumber(typed: string): number | undefined | false {
  const trimmed = normalizeDigits(typed).trim();
  if (trimmed === "") {
    return;
  }
  return wholeDigits.test(trimmed) ? Number(trimmed) : false;
}

/** The ranges a numeric field is worded with, in the form's units. */
const ranges: Readonly<Record<string, { min: number; max: number }>> = {
  "config.port": { max: 65_535, min: 1 },
  "config.tlsExpiryDays": { max: 365, min: 1 },
  degradedMs: { max: timeoutMaxMs, min: 1 },
  failureThreshold: { max: thresholdMax, min: 1 },
  ms: { max: timeoutMaxMs, min: 1 },
  retentionDays: { max: retentionDaysMax, min: retentionDaysMin },
  retries: { max: retriesMax, min: 0 },
  successThreshold: { max: thresholdMax, min: 1 },
  timeoutMs: { max: timeoutMaxMs / 1000, min: timeoutMinMs / 1000 },
};

/** Collects the refusals found before the schema runs: required text and numbers that are not whole. */
class Refusals {
  readonly errors: Record<string, FieldError> = {};

  add(path: string, error: FieldError): void {
    this.errors[path] ??= error;
  }

  /** The text, or a required refusal when it is blank. */
  required(path: string, typed: string): string {
    if (typed.trim() === "") {
      this.add(path, { id: "monitor_error_required" });
    }
    return typed.trim();
  }

  /** The number, nothing when empty and optional, or a refusal. */
  number(path: string, typed: string, required: boolean): number | undefined {
    const value = wholeNumber(typed);
    if (value === false) {
      this.add(path, { id: "monitor_error_whole_number" });
      return;
    }
    if (value === undefined && required) {
      this.add(path, { id: "monitor_error_required" });
    }
    return value;
  }

  /** A whole amount in a unit, as milliseconds; required. */
  duration(
    path: string,
    typed: string,
    unit: DurationUnit
  ): number | undefined {
    const amount = this.number(path, typed, true);
    return amount === undefined ? undefined : amount * unitMs[unit];
  }

  /** A number with or without decimals, in the shape asked for; required. */
  decimal(path: string, typed: string, shape = decimal): number | undefined {
    const written = normalizeDigits(typed).replace("٫", ".").trim();
    if (written === "") {
      this.add(path, { id: "monitor_error_required" });
      return;
    }
    if (!shape.test(written)) {
      this.add(path, { id: "monitor_error_number" });
      return;
    }
    return Number(written);
  }

  /** Seconds typed with up to three decimals (a stored 2500 ms reads as 2.5), as whole milliseconds; required. */
  seconds(path: string, typed: string): number | undefined {
    const seconds = this.decimal(path, typed, decimalSeconds);
    return seconds === undefined ? undefined : Math.round(seconds * 1000);
  }
}

/** What the form posts, or the refusal of every field that does not fit. */
export function inputOf(draft: MonitorDraft): DraftParse {
  const refusals = new Refusals();
  const raw = {
    config: configOf(draft, refusals),
    // Only an HTTP request and a database monitor send credentials; what the other type's fields still hold stays in the draft.
    channels: draft.channels,
    credentials: postedCredentialsOf(draft, refusals),
    dependsOn: draft.dependsOn.length > 0 ? draft.dependsOn : undefined,
    description: optionalText(draft.description),
    events: draft.events,
    group: optionalText(draft.group),
    name: refusals.required("name", draft.name),
    // A reminder repeats the down notification, so it posts only with the down event on.
    reminderMs:
      draft.reminder && draft.events.includes("down")
        ? draft.reminderMs
        : undefined,
    retentionDays: draft.ownRetention
      ? refusals.number("retentionDays", draft.retentionDays, true)
      : undefined,
    tags: tagsOf(draft.tags),
    ...scheduleOf(draft, refusals),
    ...locationsInputOf(draft),
  };
  const parsed = monitorInputSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const [path, error] = refusalOf(issue, draft.type);
      refusals.add(path, error);
    }
  }
  if (Object.keys(refusals.errors).length > 0 || !parsed.success) {
    return { errors: refusals.errors, ok: false };
  }
  return { input: parsed.data, ok: true };
}

/** The fields the server refused by a rule only it can judge, such as a pattern it cannot run. */
export function serverErrorsOf(issues: readonly Issue[] = []): FieldErrors {
  return Object.fromEntries(
    issues.map(({ code, id = ruleMessages[code], path, values }) => [
      path.join("."),
      { id, values },
    ])
  );
}

/** Where the monitor is checked from: nothing beyond the main location for a check type no probe runs, a confirmation count no higher than the locations ticked, and sharing only with a probe to share with. */
function locationsInputOf(draft: MonitorDraft) {
  const locations = checkableByProbe(draft.type)
    ? draft.locations
    : [mainLocation];
  const probes = locations.some((id) => id !== mainLocation);
  const confirmations = Math.min(draft.confirmations, locations.length);
  return {
    confirmations: confirmations > 1 ? confirmations : undefined,
    locations:
      locations.length === 1 && locations[0] === mainLocation
        ? undefined
        : locations,
    shareCredentials: probes && draft.shareCredentials ? true : undefined,
  };
}

/** The draft with a monitor it depends on ticked or left. */
export function withDependency(
  draft: MonitorDraft,
  id: string,
  on: boolean
): MonitorDraft {
  const rest = draft.dependsOn.filter((each) => each !== id);
  return { ...draft, dependsOn: on ? [...rest, id] : rest };
}

/** The draft with a location ticked or left. */
export function withLocation(
  draft: MonitorDraft,
  id: string,
  on: boolean
): MonitorDraft {
  const rest = draft.locations.filter((each) => each !== id);
  return { ...draft, locations: on ? [...rest, id] : rest };
}

/** The draft without a channel, a location or a monitor deleted since it was chosen; one left with no location is checked from the main one, as a stored monitor is. */
export function withoutChoice(draft: MonitorDraft, id: string): MonitorDraft {
  const rest = withLocation(withDependency(draft, id, false), id, false);
  return {
    ...rest,
    channels: draft.channels.filter((each) => each !== id),
    locations: rest.locations.length > 0 ? rest.locations : [mainLocation],
  };
}

/** The check schedule; a heartbeat or external alert monitor has none, so it posts the defaults and no threshold, whatever the hidden fields hold. */
function scheduleOf(draft: MonitorDraft, refusals: Refusals) {
  if (isCalled(draft.type)) {
    return { ...monitorDefaults, degradedMs: undefined };
  }
  // One is the default, which posts nothing.
  const thresholdOf = (field: "failureThreshold" | "successThreshold") => {
    const typed = refusals.number(field, draft[field], true);
    return typed === 1 ? undefined : typed;
  };
  return {
    degradedMs: refusals.number("degradedMs", draft.degradedMs, false),
    failureThreshold: thresholdOf("failureThreshold"),
    intervalMs: draft.intervalMs,
    retries: refusals.number("retries", draft.retries, true),
    successThreshold: thresholdOf("successThreshold"),
    timeoutMs: refusals.seconds("timeoutMs", draft.timeoutSeconds),
  };
}

/** A heartbeat monitor's schedule and grace period, in milliseconds from their units. */
function heartbeatConfigOf(draft: MonitorDraft, refusals: Refusals): unknown {
  const optional = (path: string, typed: string, unit: DurationUnit) =>
    typed.trim() === "" ? undefined : refusals.duration(path, typed, unit);
  const graceMs = optional("config.graceMs", draft.grace, draft.graceUnit);
  const maxRunMs = optional("config.maxRunMs", draft.maxRun, draft.maxRunUnit);
  return {
    ...(graceMs !== undefined && { graceMs }),
    ...(maxRunMs !== undefined && { maxRunMs }),
    schedule:
      draft.scheduleKind === "cron"
        ? {
            expression: refusals.required(
              "config.schedule.expression",
              draft.cron
            ),
            kind: "cron",
          }
        : {
            everyMs: refusals.duration(
              "config.schedule.everyMs",
              draft.every,
              draft.everyUnit
            ),
            kind: "every",
          },
    type: "heartbeat",
  };
}

/** An external alert monitor's paths and values, each list split at its commas. */
function webhookConfigOf(draft: MonitorDraft, refusals: Refusals): unknown {
  return {
    downValues: tagsOf(draft.downValues),
    keyPath: optionalText(draft.keyPath),
    messagePaths: tagsOf(draft.messagePaths),
    statePath: refusals.required("config.statePath", draft.statePath),
    type: "webhook",
    upValues: tagsOf(draft.upValues),
  };
}

/** The host the typed HTTP, TCP or DNS target is in, whose domain registration the monitor reads; nothing for an IP address, a name no registry holds or another check type, whatever the option says. */
export function registrationHostOf(draft: MonitorDraft): string | undefined {
  let host = "";
  if (draft.type === "http") {
    const url = draft.url.trim();
    host = URL.canParse(url) ? new URL(url).hostname : "";
  } else if (draft.type === "tcp") {
    host = draft.host.trim();
  } else if (draft.type === "dns") {
    host = draft.dnsName.trim();
  }
  return host === "" ? undefined : registrableHost(host);
}

/** The option as posted: off is stored, on is the default and posts nothing. */
function domainExpiryOf(draft: MonitorDraft) {
  return draft.domainExpiry ? {} : { domainExpiry: false };
}

/** The days before the certificate's expiry that warn; off posts none. */
function expiryDaysInput(draft: MonitorDraft, refusals: Refusals) {
  return (
    draft.tlsExpiry && {
      tlsExpiryDays: refusals.number(
        "config.tlsExpiryDays",
        draft.tlsExpiryDays,
        true
      ),
    }
  );
}

/** Whether the form as it stands warns before a certificate expires. */
export function warnsOfExpiry(draft: MonitorDraft): boolean {
  return (
    draft.tlsExpiry &&
    (draft.type === "http"
      ? isHttps(draft.url)
      : draft.type === "tcp" && draft.tls)
  );
}

/** When the warning goes for the days typed, with its time in words: for the certificate the server presents once it is known, and until then for one too short for those days. Nothing while no number of days is typed. */
export function expiryHintOf(
  draft: MonitorDraft,
  certificate: CertificateLife | undefined,
  locale: Locale
): { readonly id: MessageId; readonly time: string } | undefined {
  const days = wholeNumber(draft.tlsExpiryDays);
  if (!days || days < 0) {
    return;
  }
  if (!certificate) {
    return {
      id: "monitor_field_tls_expiry_short_hint",
      time: formatUnit(locale, days * 4, "day", "long"),
    };
  }
  return {
    id: "monitor_field_tls_expiry_known_hint",
    time: formatTimeLeft(locale, expiryWarningMs(certificate, days), "long"),
  };
}

/** The life of the certificate read at the monitor's address, while the form still names that address. */
export function knownCertificate(
  certificate: CertificateLife | undefined,
  draft: MonitorDraft,
  start: MonitorDraft
): CertificateLife | undefined {
  return draft.url === start.url &&
    draft.host === start.host &&
    draft.port === start.port
    ? certificate
    : undefined;
}

/** How a TCP monitor connects, as its one choice shows it: without TLS, with TLS from the first byte, or after a protocol's STARTTLS. */
export const tlsChoices = ["none", "direct", ...startTlsProtocols] as const;
export type TlsChoice = (typeof tlsChoices)[number];

export function tlsChoiceOf(draft: MonitorDraft): TlsChoice {
  return draft.tls ? (draft.startTls ?? "direct") : "none";
}

/** The IP version as posted: automatic posts nothing. */
function ipVersionOf(draft: MonitorDraft) {
  return draft.ipVersion === "auto"
    ? {}
    : { ipVersion: Number(draft.ipVersion) };
}

/** Whether the address is https, the only kind with a certificate to warn about. */
export function isHttps(url: string): boolean {
  return url.trim().toLowerCase().startsWith("https://");
}

function optionalText(typed: string): string | undefined {
  return typed.trim() === "" ? undefined : typed.trim();
}

/** The credentials the form posts for its check type: an HTTP request's, a database monitor's URL, or none. */
function postedCredentialsOf(draft: MonitorDraft, refusals: Refusals): unknown {
  if (draft.type === "http") {
    return credentialsOf(draft, refusals);
  }
  if (draft.type === "webhook") {
    // The headers a call must carry, and nothing else of an HTTP request's; one with no value would ask for nothing.
    const headers = headersOf(draft, refusals);
    for (const [index, header] of headers.entries()) {
      if (header.value === "") {
        refusals.add(`credentials.headers.${index}.value`, {
          id: "monitor_error_required",
        });
      }
    }
    return { headers };
  }
  if (!isDatabaseCheckType(draft.type)) {
    return;
  }
  const url = draft.connectionUrl.trim();
  // An empty field keeps the stored URL, but only the one stored for this check type.
  if (url === "" && draft.storedUrlType === draft.type) {
    return;
  }
  return { headers: [], url: refusals.required("credentials.url", url) };
}

/** The host and port of a check that opens a socket. */
function socketOf(draft: MonitorDraft, refusals: Refusals) {
  return {
    host: refusals.required("config.host", draft.host),
    port: refusals.number("config.port", draft.port, true),
  };
}

/** What is sent and what is expected back. What is sent goes as typed: a space at its end is part of it. */
function exchangeOf(draft: MonitorDraft) {
  return {
    expected: optionalText(draft.expected),
    send: draft.send === "" ? undefined : draft.send,
  };
}

function configOf(draft: MonitorDraft, refusals: Refusals): unknown {
  switch (draft.type) {
    case "heartbeat":
      return heartbeatConfigOf(draft, refusals);
    case "webhook":
      return webhookConfigOf(draft, refusals);
    case "postgres":
    case "mysql":
    case "redis":
    case "mongodb":
      return {
        ...(draft.comparison === "="
          ? { expected: optionalText(draft.expected) }
          : {
              comparison: draft.comparison,
              // A number typed in Arabic-Indic digits is posted as the server compares it.
              expected: refusals
                .decimal("config.expected", draft.expected)
                ?.toString(),
            }),
        query: optionalText(draft.query),
        type: draft.type,
      };
    case "docker":
      return {
        container: refusals.required("config.container", draft.container),
        endpoint: refusals.required("config.endpoint", draft.dockerEndpoint),
        type: "docker",
      };
    case "websocket":
      return {
        ...exchangeOf(draft),
        type: "websocket",
        url: refusals.required("config.url", draft.wsUrl),
      };
    case "tcp":
      return {
        ...socketOf(draft, refusals),
        ...exchangeOf(draft),
        ...(draft.tls && {
          startTls: draft.startTls,
          tls: true,
          ...(draft.trustAnyIssuer && { trustAnyIssuer: true }),
          ...expiryDaysInput(draft, refusals),
        }),
        type: "tcp",
        ...domainExpiryOf(draft),
        ...ipVersionOf(draft),
      };
    case "grpc":
      return {
        ...socketOf(draft, refusals),
        service: optionalText(draft.grpcService),
        ...(draft.tls && { tls: true }),
        type: "grpc",
      };
    case "udp":
      if (draft.send === "") {
        refusals.add("config.send", { id: "monitor_error_required" });
      }
      return {
        ...exchangeOf(draft),
        ...socketOf(draft, refusals),
        type: "udp",
      };
    case "dns":
      return {
        ...(draft.responseCode === "NOERROR"
          ? { expected: optionalText(draft.expected) }
          : { responseCode: draft.responseCode }),
        name: refusals.required("config.name", draft.dnsName),
        recordType: draft.recordType,
        resolver: optionalText(draft.resolver),
        type: "dns",
        ...domainExpiryOf(draft),
      };
    default:
      return {
        assertions: draft.assertions.map((row, index) =>
          assertionOf(row, `config.assertions.${index}`, refusals)
        ),
        body: draft.body === "" ? undefined : draft.body,
        captureMode: draft.captureMode,
        followRedirects: draft.followRedirects,
        ignoreTlsErrors: draft.ignoreTlsErrors,
        method: draft.method,
        // PEM text, each posted only when typed.
        ...(draft.caCertificates.trim() !== "" && {
          caCertificates: draft.caCertificates.trim(),
        }),
        ...(draft.clientCertificate.trim() !== "" && {
          clientCertificate: draft.clientCertificate.trim(),
        }),
        ...(draft.proxy.trim() !== "" && { proxy: draft.proxy.trim() }),
        type: "http",
        ...domainExpiryOf(draft),
        ...ipVersionOf(draft),
        url: refusals.required("config.url", draft.url),
        // Off posts no day count at all (absent means off); only an https address has a certificate to read.
        ...(isHttps(draft.url) && expiryDaysInput(draft, refusals)),
      };
  }
}

function assertionOf(
  row: AssertionDraft,
  path: string,
  refusals: Refusals
): unknown {
  const { kind } = row;
  switch (kind) {
    case "status":
      return { codes: listOf(row.codes), kind };
    case "body_contains":
    case "body_not_contains":
      return { kind, text: row.text };
    case "json_equals":
      return { kind, path: row.path.trim(), value: row.value };
    case "json_matches":
      return { kind, path: row.path.trim(), pattern: row.pattern };
    case "json_exists":
      return { kind, path: row.path.trim() };
    case "json_length":
    case "json_number":
      return {
        comparison: row.comparison,
        kind,
        path: row.path.trim(),
        value:
          kind === "json_length"
            ? refusals.number(`${path}.value`, row.value, true)
            : refusals.decimal(`${path}.value`, row.value),
      };
    case "json_one_of":
      return { kind, path: row.path.trim(), values: listOf(row.value) };
    case "header_equals":
      return { kind, name: row.name.trim(), value: row.value };
    case "resolved_ip":
      return { kind, ranges: listOf(row.value) };
    default:
      return { kind, ms: refusals.number(`${path}.ms`, row.ms, true) };
  }
}

/** Which stored secrets an empty field keeps at the addresses typed now. An external alert monitor sends its headers nowhere. */
export function keptIn(draft: MonitorDraft): {
  readonly auth: MonitorDraft["storedAuth"];
  readonly headers: boolean;
  readonly proxyAuth: boolean;
} {
  const { clientSecret, proxy, target } = keptSecrets(draft.storedAddresses, {
    proxy: optionalText(draft.proxy),
    tokenUrl: optionalText(draft.oauthTokenUrl),
    url: optionalText(draft.url),
  });
  const auth = draft.storedAuth === "oauth2" ? clientSecret : target;
  return {
    auth: auth ? draft.storedAuth : undefined,
    headers: target || draft.type === "webhook",
    proxyAuth: proxy && draft.storedProxyAuth,
  };
}

/** A secret one is stored for: the typed text, or nothing where an empty field keeps the stored one, or a refusal. */
function storedSecretOf(
  refusals: Refusals,
  path: string,
  typed: string,
  kept: boolean
): string | undefined {
  if (typed !== "") {
    return typed;
  }
  return kept ? undefined : refusals.required(path, typed);
}

/** The header rows as posted: a stored value left empty is left out where the server keeps it; `missing` is told of each that has to be typed again. */
export function postedHeaders(
  rows: readonly HeaderDraft[],
  kept: boolean,
  missing: (index: number) => void
): HeaderInput[] {
  return rows.map((header, index) => {
    const name = header.name.trim();
    const stored = header.storedName;
    if (stored === undefined || header.value !== "") {
      return { name, value: header.value };
    }
    // The kept value belongs to the stored name and address; another needs it typed again.
    if (!kept || name.toLowerCase() !== stored.toLowerCase()) {
      missing(index);
    }
    return { name, value: undefined };
  });
}

const headersOf = (draft: MonitorDraft, refusals: Refusals) =>
  postedHeaders(draft.headers, keptIn(draft).headers, (index) =>
    refusals.add(`credentials.headers.${index}.value`, {
      id: "monitor_error_required",
    })
  );

/** The credentials the form posts: a stored secret left empty is left out, so the server keeps it, and a stored credential the form no longer has is a null, which clears it. A key and a proxy's sign-in go with their certificate and address. */
function credentialsOf(draft: MonitorDraft, refusals: Refusals): unknown {
  const kept = keptIn(draft).auth !== undefined;
  const secret = (kind: "basic" | "bearer", path: string, typed: string) =>
    draft.storedAuth === kind
      ? storedSecretOf(refusals, path, typed, kept)
      : typed;
  const headers = headersOf(draft, refusals);
  let auth: unknown = draft.storedAuth && null;
  if (draft.auth === "basic") {
    refusals.required("credentials.auth.user", draft.user);
    auth = {
      kind: "basic",
      password: secret("basic", "credentials.auth.password", draft.password),
      user: draft.user,
    };
  } else if (draft.auth === "bearer") {
    const token = secret("bearer", "credentials.auth.token", draft.token);
    auth = { kind: "bearer", token };
  } else if (draft.auth === "oauth2") {
    auth = oauthOf(draft, refusals);
  }
  const proxyAuth = proxyAuthOf(draft, refusals);
  const clientKey = clientKeyOf(draft, refusals);
  return {
    ...(auth !== undefined && { auth }),
    ...(clientKey && { clientKey }),
    headers,
    ...(proxyAuth !== undefined && { proxyAuth }),
  };
}

/** The client key and passphrase, only beside a client certificate; a key left empty is left out when one is stored, so the server keeps it, and refused when none is. A passphrase left empty is left out, which keeps the stored one beside a kept key and means none beside a typed key. */
function clientKeyOf(
  draft: MonitorDraft,
  refusals: Refusals
): { key?: string; passphrase?: string } | undefined {
  if (draft.clientCertificate.trim() === "") {
    return;
  }
  const typed = draft.clientKey.trim() !== "";
  if (!(typed || draft.storedClientKey)) {
    refusals.required("credentials.clientKey.key", draft.clientKey);
  }
  return {
    ...(typed && { key: draft.clientKey.trim() }),
    ...(draft.clientPassphrase !== "" && {
      passphrase: draft.clientPassphrase,
    }),
  };
}

/** The OAuth 2.0 grant: the endpoint, the client ID, the optional scope and audience, the method, and the secret, which a stored one left empty is left out of so the server keeps it. */
function oauthOf(draft: MonitorDraft, refusals: Refusals): unknown {
  const tokenUrl = refusals.required(
    "credentials.auth.tokenUrl",
    draft.oauthTokenUrl
  );
  const clientId = refusals.required(
    "credentials.auth.clientId",
    draft.oauthClientId
  );
  const kept =
    keptIn(draft).auth === "oauth2" && draft.oauthClientSecret === "";
  if (!kept) {
    refusals.required("credentials.auth.clientSecret", draft.oauthClientSecret);
  }
  const scope = draft.oauthScope.trim();
  const audience = draft.oauthAudience.trim();
  return {
    ...(audience !== "" && { audience }),
    clientId,
    ...(!kept && { clientSecret: draft.oauthClientSecret }),
    kind: "oauth2",
    method: draft.oauthMethod,
    ...(scope !== "" && { scope }),
    tokenUrl,
  };
}

/** The proxy's user name and password, only beside a proxy; a stored password left empty is left out, so the server keeps it. */
function proxyAuthOf(
  draft: MonitorDraft,
  refusals: Refusals
): { password: string | undefined; user: string } | null | undefined {
  if (draft.proxy.trim() === "") {
    return;
  }
  if (draft.proxyUser.trim() === "" && draft.proxyPassword === "") {
    return draft.storedProxyAuth ? null : undefined;
  }
  const user = refusals.required("credentials.proxyAuth.user", draft.proxyUser);
  const password = draft.storedProxyAuth
    ? storedSecretOf(
        refusals,
        "credentials.proxyAuth.password",
        draft.proxyPassword,
        keptIn(draft).proxyAuth
      )
    : draft.proxyPassword;
  return { password, user };
}

/** A list of values or of addresses is typed in the row's one value field, so its refusal is put there. */
function listRefusal(
  segments: readonly string[],
  issue: z.core.$ZodIssue
): [string, FieldError] | undefined {
  const list = segments.findIndex(
    (each) => each === "values" || each === "ranges"
  );
  if (segments[0] !== "config" || list < 0) {
    return;
  }
  return [
    [...segments.slice(0, list), "value"].join("."),
    {
      id:
        issue.code === "too_small"
          ? "monitor_error_required"
          : "monitor_error_ip_range",
    },
  ];
}

const webhookLists = ["downValues", "messagePaths", "upValues"] as const;

/** The field a schema issue belongs to and the message that words it. */
function refusalOf(
  issue: z.core.$ZodIssue,
  type: CheckType
): [string, FieldError] {
  const segments = issue.path.map(String);
  // A status set entry is refused on the row's set, a tag on the tags field.
  const codes = segments.indexOf("codes");
  if (codes >= 0) {
    return [
      segments.slice(0, codes + 1).join("."),
      { id: "monitor_error_status_codes" },
    ];
  }
  const listed = listRefusal(segments, issue);
  if (listed) {
    return listed;
  }
  if (segments[0] === "tags" && segments.length > 1) {
    return ["tags", wordingOf(issue, "tags")];
  }
  // One entry of an external alert monitor's list is refused on the list's field.
  if (webhookLists.some((list) => list === segments[1])) {
    const list = segments.slice(0, 2).join(".");
    return [list, wordingOf(issue, list)];
  }
  const path = segments.join(".");
  // The schema's own rule about the URL names the type's schemes; its length is a length.
  if (
    path === "credentials.url" &&
    issue.code === "custom" &&
    isDatabaseCheckType(type)
  ) {
    return [path, { id: connectionUrlRefusals[type] }];
  }
  // A MongoDB command off the read-only list names the rule; a length is a length.
  if (
    path === "config.query" &&
    issue.code === "custom" &&
    type === "mongodb"
  ) {
    return [path, { id: "monitor_error_command_mongodb" }];
  }
  // One message for every refusal of the address: a scheme that is not ws or wss, a user name or a password, a fragment.
  if (path === "config.url" && type === "websocket") {
    return [path, { id: "monitor_error_websocket_url" }];
  }
  if (segments[0] === "locations") {
    return ["locations", { id: "monitor_error_locations_none" }];
  }
  if (path === "shareCredentials") {
    return [path, { id: "monitor_error_share_credentials" }];
  }
  const docker = dockerRefusals[path];
  if (docker?.code === issue.code) {
    return [path, { id: docker.id }];
  }
  const tls =
    tlsRefusals[`${path}:${issue.message}`] ??
    tlsRefusals[`${path}:${issue.code}`];
  if (tls) {
    return [path, { id: tls }];
  }
  return [path, wordingOf(issue, path)];
}

/** A Docker monitor's endpoint and container name, each refused naming its own rule; a length is a length. */
const dockerRefusals: Readonly<
  Partial<Record<string, { code: z.core.$ZodIssue["code"]; id: MessageId }>>
> = {
  "config.container": {
    code: "invalid_format",
    id: "monitor_error_container",
  },
  "config.endpoint": { code: "custom", id: "monitor_error_docker_endpoint" },
};

/** The TLS material's fields, each refused naming its own rule: text that is not PEM, and a certificate on an address that is not https; a length is a length. */
const tlsRefusals: Readonly<Partial<Record<string, MessageId>>> = {
  [`config.caCertificates:${tlsProxyMessage}`]: "monitor_error_tls_proxy",
  [`config.clientCertificate:${tlsProxyMessage}`]: "monitor_error_tls_proxy",
  "config.caCertificates:invalid_format": "monitor_error_pem_certificate",
  "config.clientCertificate:custom": "monitor_error_client_certificate_https",
  "config.clientCertificate:invalid_format": "monitor_error_pem_certificate",
  "credentials.clientKey.key:invalid_format": "monitor_error_pem_key",
};

/** A connection URL another check type reads is refused naming this type's schemes. */
const connectionUrlRefusals: Readonly<Record<DatabaseCheckType, MessageId>> = {
  mysql: "monitor_error_connection_url_mysql",
  postgres: "monitor_error_connection_url_postgres",
  redis: "monitor_error_connection_url_redis",
  mongodb: "monitor_error_connection_url_mongodb",
};

/** The two http addresses of an HTTP monitor: one that is no http or https URL, and one that carries a user name or a password. */
const addressRefusals: Readonly<
  Partial<Record<string, { credentials: MessageId; url: MessageId }>>
> = {
  "config.proxy": {
    credentials: "monitor_error_proxy_credentials",
    url: "monitor_error_proxy",
  },
  "credentials.auth.tokenUrl": {
    credentials: "monitor_error_url_credentials",
    url: "monitor_error_url",
  },
  "config.url": {
    credentials: "monitor_error_url_credentials",
    url: "monitor_error_url",
  },
};

/** The fields refused with one message whatever the issue. */
const wholeFieldRefusals: Readonly<Partial<Record<string, MessageId>>> = {
  "config.graceMs": "monitor_error_grace",
  "config.host": "monitor_error_host",
  "config.maxRunMs": "monitor_error_max_run",
  "config.name": "monitor_error_dns_name",
  "config.resolver": "monitor_error_resolver",
  "config.schedule.everyMs": "monitor_error_period",
};

/** The message for an issue on a field; the path decides what a custom or format refusal means. */
function wordingOf(issue: z.core.$ZodIssue, path: string): FieldError {
  const leaf = path.split(".").at(-1) ?? "";
  const address = addressRefusals[path];
  if (address) {
    return { id: issue.code === "custom" ? address.credentials : address.url };
  }
  const whole = wholeFieldRefusals[path];
  if (whole) {
    return { id: whole };
  }
  if (path === "config.service" && issue.code === "invalid_format") {
    return { id: "monitor_error_grpc_service" };
  }
  if (path === "config.schedule.expression" && issue.code === "custom") {
    return { id: "monitor_error_cron" };
  }
  if (path.startsWith("credentials.headers.") && leaf === "name") {
    return {
      id:
        issue.code === "custom"
          ? "monitor_error_header_duplicate"
          : "monitor_error_header_name",
    };
  }
  if (issue.code === "custom") {
    const custom: Partial<Record<string, MessageId>> = {
      keyPath: "monitor_error_json_path",
      messagePaths: "monitor_error_json_path",
      path: "monitor_error_json_path",
      pattern: "monitor_error_pattern",
      statePath: "monitor_error_json_path",
      token: "monitor_error_token",
      upValues: "monitor_error_state_values",
      user: "monitor_error_user",
      value: "monitor_error_header_value",
    };
    return { id: custom[leaf] ?? "monitor_error_invalid" };
  }
  return sizeOf(issue, ranges[path] ?? ranges[leaf]);
}

/** A size or range refusal: a range for numbers, a limit for text and lists, required for empty text. */
function sizeOf(
  issue: z.core.$ZodIssue,
  range: { min: number; max: number } | undefined
): FieldError {
  if (range && (issue.code === "too_small" || issue.code === "too_big")) {
    return { id: "monitor_error_range", values: { ...range } };
  }
  if (issue.code === "too_big") {
    return {
      id:
        issue.origin === "array"
          ? "monitor_error_too_many"
          : "monitor_error_too_long",
      values: { max: Number(issue.maximum) },
    };
  }
  if (issue.code === "too_small" && issue.origin === "string") {
    return { id: "monitor_error_required" };
  }
  return { id: "monitor_error_invalid" };
}

/** The items of text typed with Latin or Arabic commas: trimmed, empty ones dropped. */
function listOf(typed: string): string[] {
  return typed
    .split(listSeparator)
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

/** The tag names typed, each once. */
export function tagsOf(typed: string): string[] {
  return [...new Set(listOf(typed))];
}

/** The figure for "always" at 60 s. */
const captureDayBytesAtMinute = 5_800_000;

/** What "always" capture costs a day at this interval: about 5.8 MB at 60 s, scaled. */
export function captureBytesPerDay(intervalMs: number): number {
  return Math.round((captureDayBytesAtMinute * 60_000) / intervalMs);
}

export type AssertionState = "passed" | "failed" | "unreached";

/** An assertion as text with its keys in order, so two equal ones read the same whatever order their keys came in. */
function sameText(assertion: Assertion): string {
  return JSON.stringify(
    assertion,
    Object.keys(assertion).sort((a, b) => a.localeCompare(b))
  );
}

/** Each assertion's state in a test: those before the failed one passed, the rest were never evaluated; all passed on a success. */
export function assertionStates(
  assertions: readonly Assertion[],
  test: MonitorTest
): AssertionState[] {
  if (test.result !== "down") {
    return assertions.map(() => "passed");
  }
  const failed = test.failure?.assertion;
  // The evaluator stops at the first failure, so the failed one is the first equal to it.
  const index = failed
    ? assertions.findIndex(
        (assertion) => sameText(assertion) === sameText(failed)
      )
    : -1;
  return assertions.map((_, position) => {
    if (index < 0 || position > index) {
      return "unreached";
    }
    return position === index ? "failed" : "passed";
  });
}

/** The draft's fields a text input edits, by the input's name. */
const textFields = [
  "body",
  "caCertificates",
  "clientCertificate",
  "clientKey",
  "clientPassphrase",
  "connectionUrl",
  "container",
  "cron",
  "degradedMs",
  "description",
  "dnsName",
  "dockerEndpoint",
  "downValues",
  "every",
  "expected",
  "failureThreshold",
  "grace",
  "group",
  "grpcService",
  "host",
  "keyPath",
  "maxRun",
  "messagePaths",
  "name",
  "oauthAudience",
  "oauthClientId",
  "oauthClientSecret",
  "oauthScope",
  "oauthTokenUrl",
  "password",
  "port",
  "proxy",
  "proxyPassword",
  "proxyUser",
  "query",
  "resolver",
  "retentionDays",
  "retries",
  "send",
  "statePath",
  "successThreshold",
  "tags",
  "timeoutSeconds",
  "tlsExpiryDays",
  "token",
  "upValues",
  "url",
  "user",
  "wsUrl",
] as const;

/** The fields an assertion row has beside its kind, across the kinds. */
export const assertionFields = [
  "codes",
  "comparison",
  "ms",
  "name",
  "path",
  "pattern",
  "text",
  "value",
] as const;
const headerFields = ["name", "value"] as const;

/** Narrows a value to one of a list, or nothing. */
function oneOf<T extends string>(
  list: readonly T[],
  value: string | undefined
): T | undefined {
  return list.find((item) => item === value);
}

/** The draft with the field an input names set to what was typed or chosen: `url`, `assertions.1.text`, `headers.0.value`. A name or a choice the form does not have changes nothing. */
export function withField(
  draft: MonitorDraft,
  name: string,
  value: string
): MonitorDraft {
  const [head, position, field] = name.split(".");
  const index = Number(position);
  if (head === "assertions" && field !== undefined) {
    const key = oneOf(assertionFields, field);
    const patchOf = (row: AssertionDraft) => {
      if (field === "kind") {
        return rulePatch(row, value);
      }
      return field === "operator"
        ? operatorPatch(value)
        : key && { [key]: value };
    };
    const chosen = draft.assertions[index];
    const patch = chosen && patchOf(chosen);
    return patch
      ? {
          ...draft,
          assertions: draft.assertions.map((row, at) =>
            at === index ? { ...row, ...patch } : row
          ),
        }
      : draft;
  }
  if (head === "headers" && field !== undefined) {
    return withHeader(draft, index, field, value);
  }
  return withChoice(draft, name, value);
}

function withChoice(
  draft: MonitorDraft,
  name: string,
  value: string
): MonitorDraft {
  const set = <K extends keyof MonitorDraft>(
    key: K,
    chosen: MonitorDraft[K] | undefined
  ): MonitorDraft =>
    chosen === undefined ? draft : { ...draft, [key]: chosen };
  const typed = oneOf(textFields, name);
  if (typed) {
    return set(typed, value);
  }
  switch (name) {
    case "auth":
      return set("auth", oneOf(authKinds, value));
    case "oauthMethod":
      return set("oauthMethod", oneOf(oauthMethods, value));
    case "captureMode":
      return set("captureMode", oneOf(captureModes, value));
    case "everyUnit":
      return set("everyUnit", oneOf(durationUnits, value));
    case "graceUnit":
      return set("graceUnit", oneOf(durationUnits, value));
    case "maxRunUnit":
      return set("maxRunUnit", oneOf(durationUnits, value));
    case "scheduleKind":
      return set("scheduleKind", oneOf(scheduleKinds, value));
    case "webhookTool": {
      // A tool fills its paths and values; "other" keeps what is there, to change.
      const tool = oneOf(webhookTools, value);
      return tool === undefined
        ? draft
        : {
            ...draft,
            ...(tool === "other" ? {} : webhookPresets[tool]),
            webhookTool: tool,
          };
    }
    case "comparison":
      return set("comparison", oneOf(comparisons, value));
    case "intervalMs":
      return set("intervalMs", wholeNumber(value) || undefined);
    case "reminderMs":
      return set("reminderMs", wholeNumber(value) || undefined);
    case "confirmations":
      return set("confirmations", wholeNumber(value) || 1);
    case "ipVersion":
      return set("ipVersion", oneOf(ipVersionChoices, value));
    case "method":
      return set("method", oneOf(httpMethods, value));
    case "recordType":
      return set("recordType", oneOf(dnsRecordTypes, value));
    case "tls": {
      const choice = oneOf(tlsChoices, value);
      if (choice === undefined) {
        return draft;
      }
      if (choice === "none") {
        // What follows from TLS goes with it, or Advanced would name a change it does not show.
        const { startTls, tls, tlsExpiry, tlsExpiryDays, trustAnyIssuer } =
          draftOf(undefined, noCredentials);
        return {
          ...draft,
          startTls,
          tls,
          tlsExpiry,
          tlsExpiryDays,
          trustAnyIssuer,
        };
      }
      return {
        ...draft,
        startTls: oneOf(startTlsProtocols, choice),
        tls: true,
      };
    }
    case "responseCode":
      return set("responseCode", oneOf(responseCodeChoices, value));
    case "type":
      return set("type", oneOf(checkTypes, value));
    default:
      return draft;
  }
}

/**
 * A monitor's stored shape (CONTEXT.md "Monitor"): what
 * the form posts and the list reads. The check-type part is one JSON text
 * column parsed here at the edge, a union on the check type, so
 * adding a field to one type is a schema change and never a migration. The
 * credentials of an HTTP monitor (basic auth, bearer, custom headers) and a
 * database monitor's connection URL are not here: they are one encrypted
 * column beside this one (credentials.ts), posted with the form and never
 * read back into a `Monitor`.
 */

import { z } from "zod";
import { cronVerdict } from "@/shared/domain/cron.ts";
import { withEscapes } from "@/shared/domain/escapes.ts";
import { parseJsonPath } from "@/shared/domain/jsonpath.ts";
import {
  defaultMongoCommand,
  mongoPort,
  mongoUrlFits,
  readOnlyCommandOf,
} from "@/shared/domain/mongodb.ts";
import type { CertificateRecord } from "./certificate.ts";
import type { ChannelChoice } from "./channel.ts";
import type { CaptureHeader, CheckResult } from "./check.ts";
import {
  type CredentialsView,
  connectionUrlMaxLength,
  credentialsInputSchema,
} from "./credentials.ts";
import { type HeartbeatView, heartbeatDurationMaxMs } from "./heartbeat.ts";
import type { Issue } from "./issue.ts";
import type { OverviewDay } from "./overview.ts";
import {
  observedMaxLength,
  type ReasonName,
  type ReasonParams,
} from "./reason.ts";
import { refuse, rule } from "./rule.ts";
import { strict } from "./strict.ts";

export const checkTypes = [
  "http",
  "websocket",
  "tcp",
  "udp",
  "grpc",
  "dns",
  "postgres",
  "mysql",
  "redis",
  "mongodb",
  "docker",
  "heartbeat",
  "webhook",
] as const;
export const checkTypeSchema = z.enum(checkTypes);
export type CheckType = z.infer<typeof checkTypeSchema>;

/** The check types of a database monitor (CONTEXT.md "Database monitor"). */
export const databaseCheckTypes = [
  "postgres",
  "mysql",
  "redis",
  "mongodb",
] as const;
export type DatabaseCheckType = (typeof databaseCheckTypes)[number];

/** Whether the check type is a database monitor's. */
export function isDatabaseCheckType(type: string): type is DatabaseCheckType {
  return databaseCheckTypes.some((each) => each === type);
}

/** The check types whose monitor is called at its unique URL and reaches no target: no "test now", no response time, no probe. */
export function isCalled(type: string): type is "heartbeat" | "webhook" {
  return type === "heartbeat" || type === "webhook";
}

/** The six monitor events (CONTEXT.md "Monitor event"), in the order the form lists them. */
export const monitorEventKinds = [
  "down",
  "recovered",
  "degraded_started",
  "degraded_ended",
  "certificate_expiring",
  "domain_expiring",
] as const;
export type MonitorEventKind = (typeof monitorEventKinds)[number];

/** A choice of monitor events, a monitor's or a channel's, in the canonical order; all six by default. */
export const monitorEventsSchema = z
  .array(z.enum(monitorEventKinds))
  .transform((kinds) =>
    monitorEventKinds.filter((kind) => kinds.includes(kind))
  )
  .default([...monitorEventKinds]);

/** A reminder repeats "still down" no more often than this and no less often than once a day. */
export const reminderMinMs = 5 * 60_000;
export const reminderMaxMs = 86_400_000;
/** A reminder switched on repeats every hour until the operator picks another interval. */
export const reminderDefaultMs = 3_600_000;

/** The schedule limits, in milliseconds. */
export const intervalMinMs = 20_000;
export const intervalMaxMs = 86_400_000;
export const timeoutMinMs = 1000;
export const timeoutMaxMs = 60_000;
export const retriesMax = 10;
export const thresholdMax = 10;
export const monitorDefaults = {
  intervalMs: 60_000,
  retries: 2,
  timeoutMs: 10_000,
} as const;

export const nameMaxLength = 120;
export const descriptionMaxLength = 1000;
export const groupNameMaxLength = 60;
export const tagMaxLength = 40;
export const tagsMax = 20;
/** More channels than any install has; the bound keeps a posted list finite. */
export const channelsMax = 100;

/** A monitor's retention override in days; absent follows the install default. */
export const retentionDaysMin = 1;
export const retentionDaysMax = 3650;
/** The retention an install starts with, and the least an audit entry is kept. */
export const retentionDefaultDays = 90;

/** A name a person typed: trimmed, one line, never empty. */
const label = (max: number) => z.string().trim().min(1).max(max);

/** A Latin or an Arabic comma, between tags and between status codes: the form splits its tags on one, so a tag it saves never holds one. */
export const listSeparator = /[,،]/;

// HTTP. A status set entry is a class (`2xx`), a code (`204`) or
// a range (`200-299`); the check assertions read this grammar.
export const statusSetEntry = /^([1-5]xx|[1-5]\d\d(-[1-5]\d\d)?)$/;
export const httpMethods = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;

/** Whether the text is a regular expression at all; the server refuses one it cannot run (server/checks/pattern.ts). */
function compiles(pattern: string): boolean {
  try {
    return new RegExp(pattern) instanceof RegExp;
  } catch {
    return false;
  }
}

/** How a number, or an array's length, is compared, as an operator writes it: in a JSON assertion and in a database monitor. */
export const comparisons = ["=", "<", "<=", ">", ">="] as const;
export type Comparison = (typeof comparisons)[number];

export const assertionSchema = z.discriminatedUnion("kind", [
  z.object({
    codes: z
      .array(z.string().regex(statusSetEntry, rule("status_codes")))
      .min(1),
    kind: z.literal("status"),
  }),
  z.object({ kind: z.literal("body_contains"), text: z.string().min(1) }),
  z.object({ kind: z.literal("body_not_contains"), text: z.string().min(1) }),
  z.object({
    kind: z.literal("json_equals"),
    path: z.string().min(1),
    value: z.string(),
  }),
  z.object({
    kind: z.literal("json_matches"),
    path: z.string().min(1),
    // A pattern that does not compile would fail every check.
    pattern: z.string().min(1).refine(compiles, rule("regular_expression")),
  }),
  z.object({ kind: z.literal("json_exists"), path: z.string().min(1) }),
  z.object({
    comparison: z.enum(comparisons),
    kind: z.literal("json_length"),
    path: z.string().min(1),
    value: z.int().nonnegative(),
  }),
  z.object({
    comparison: z.enum(comparisons),
    kind: z.literal("json_number"),
    path: z.string().min(1),
    value: z.number(),
  }),
  z.object({
    kind: z.literal("json_one_of"),
    path: z.string().min(1),
    values: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    kind: z.literal("header_equals"),
    name: z.string().min(1),
    value: z.string(),
  }),
  /** The address the request went to, once the name was resolved. */
  z.object({
    kind: z.literal("resolved_ip"),
    ranges: z
      .array(
        z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()], rule("ip_range"))
      )
      .min(1),
  }),
  z.object({
    kind: z.literal("response_time_under"),
    ms: z.int().positive().max(timeoutMaxMs),
  }),
]);
export type Assertion = z.infer<typeof assertionSchema>;

/** Every assertion kind, in the order the form offers them. */
export const assertionKinds = assertionSchema.options.map(
  (option) => option.shape.kind.value
);

/** The kinds that read a JSON path. */
const jsonKinds: readonly string[] = assertionSchema.options
  .filter((option) => "path" in option.shape)
  .map((option) => option.shape.kind.value);

/** The default success rules: status code in 2xx. */
export const defaultAssertions: readonly Assertion[] = [
  { codes: ["2xx"], kind: "status" },
];

const httpProtocol = /^https?$/;

/** A user name, a password, or both: `http://:secret@host/` carries a credential with no name. */
function hasCredentials(url: URL): boolean {
  return url.username !== "" || url.password !== "";
}

/** The IP version a check that resolves a name keeps to; absent takes whichever the system prefers. */
export const ipVersions = [4, 6] as const;
export type IpVersion = (typeof ipVersions)[number];
const ipVersionSchema = z.literal(ipVersions).optional();

/** Stored only when off, so a monitor saved before the option has it on. */
const domainExpirySchema = z.literal(false).optional();

const expiryDays = z
  .int()
  .min(1)
  .max(365)
  .optional()
  .describe(
    "Days before the certificate's expiry that warn, or the last quarter of its life when that is shorter. Left out, nothing warns; the form starts a new monitor at 14."
  );

export const captureModes = ["off", "on_failure", "always"] as const;
export const captureModeSchema = z.enum(captureModes);
export type CaptureMode = z.infer<typeof captureModeSchema>;

/** Room for a proxy's address, as for a connection URL. */
export const proxyUrlMaxLength = 2048;

/** A PEM certificate: the text starts with its armour, whose contents are the server's to read. */
const certificatePattern = /^-----BEGIN CERTIFICATE-----/;

/** Why a custom CA or a client certificate and an https proxy do not go together: Bun checks the proxy with the same CA and hands it the certificate. */
export const tlsProxyMessage = rule("tls_through_https_proxy");
/** Room for a leaf and a few intermediates. */
export const clientCertificateMaxLength = 16_384;
/** Room for a private CA's chain, or a handful of them. */
export const caBundleMaxLength = 65_536;

export const httpConfigSchema = z.object({
  assertions: z
    .array(assertionSchema)
    .min(1)
    .default([...defaultAssertions]),
  // Absent or text: an empty body would read back from the form as absent.
  body: z.string().min(1).max(65_536).optional(),
  /** CA certificates in PEM, which the check trusts in place of the well-known ones; public, so kept in clear. */
  caCertificates: z
    .string()
    .regex(certificatePattern, rule("pem_certificate"))
    .max(caBundleMaxLength)
    .optional(),
  captureMode: captureModeSchema.default("off"),
  /** The client certificate in PEM (the leaf, then any intermediates) the check presents; public, so kept in clear. Its private key is a sealed credential. */
  clientCertificate: z
    .string()
    .regex(certificatePattern, rule("pem_certificate"))
    .max(clientCertificateMaxLength)
    .optional(),
  /** The domain expiry option: absent means on, the default; `false` switches it off. */
  domainExpiry: domainExpirySchema,
  followRedirects: z.boolean().default(true),
  ignoreTlsErrors: z.boolean().default(false),
  ipVersion: ipVersionSchema,
  method: z.enum(httpMethods).default("GET"),
  /** The monitor's own proxy, http or https, which overrides the install's environment (CONTEXT.md "Outbound proxy"); its user name and password are sealed in the credentials, never in this URL. */
  proxy: z
    .url({ error: rule("http_url"), protocol: httpProtocol })
    .max(proxyUrlMaxLength)
    .refine(
      (url) => !(URL.canParse(url) && hasCredentials(new URL(url))),
      rule("url_credentials")
    )
    .optional(),
  tlsExpiryDays: expiryDays,
  type: z.literal("http"),
  // A user name or a password in the URL would be a credential stored in clear; the form takes them as sealed credentials.
  // Zod runs every check even after the format failed, so the parse is guarded.
  // Not `z.httpUrl()`: it wants a domain with a top-level label, which refuses an IP address and localhost.
  url: z
    .url({ error: rule("http_url"), protocol: httpProtocol })
    .refine(
      (url) => !(URL.canParse(url) && hasCredentials(new URL(url))),
      rule("url_credentials")
    ),
});
export type HttpConfig = z.infer<typeof httpConfigSchema>;

/** Room for a subscribe or a sign-in message, or a binary request of 1 KB written in hex. */
export const sendMaxLength = 4096;

/** What a check sends, exactly as written: a space or a line break at its end is part of it. Stored in clear. */
const sendText = z.string().min(1).max(sendMaxLength);

/** What the reply must contain; absent accepts any reply. */
const expectedText = z.string().trim().min(1).max(observedMaxLength);

const byteEscapes =
  "Written as text, where `\\r`, `\\n`, `\\t`, `\\0`, `\\\\` and `\\xHH` stand for one byte each.";
const sendBytes = z
  .string()
  .min(1)
  .overwrite(withEscapes)
  .max(sendMaxLength)
  .describe(byteEscapes);
const expectedBytes = z
  .string()
  .trim()
  .min(1)
  .overwrite(withEscapes)
  .max(observedMaxLength)
  .describe(byteEscapes);

const ipv4 = z.ipv4();
const ipv6 = z.ipv6();

/** Where a check opens its socket, which every type over a host and a port shares. */
const socketShape = {
  /** A host name, an IPv4 address or an IPv6 address without brackets, as the socket takes it. */
  host: z.union([z.hostname(), ipv6], rule("host")),
  port: z.int().min(1).max(65_535),
};

const overTls = z
  .boolean()
  .optional()
  .describe(
    "Whether the connection is TLS, its certificate verified against the well-known CAs; left out, it is plain."
  );

const websocketProtocol = /^wss?$/;

/** A WebSocket monitor's config: the address, the text message the check sends once the connection is open, and the text the first message the server sends must contain. With neither, an open connection is up. */
export const websocketConfigSchema = z.object({
  expected: expectedText.optional(),
  send: sendText.optional(),
  type: z.literal("websocket"),
  // A user name or a password in the address would be a credential stored in clear.
  url: z
    .url({ error: rule("websocket_url"), protocol: websocketProtocol })
    .refine(
      (url) => !(URL.canParse(url) && hasCredentials(new URL(url))),
      rule("url_credentials")
    )
    // A WebSocket address carries no fragment: the platform's client throws on one, even an empty one.
    .refine((url) => !url.includes("#"), rule("websocket_url")),
});
export type WebSocketConfig = z.infer<typeof websocketConfigSchema>;

/** The protocols whose plain connection a check can ask to upgrade to TLS (STARTTLS). */
export const startTlsProtocols = ["smtp", "imap", "ldap"] as const;
export type StartTlsProtocol = (typeof startTlsProtocols)[number];

/** A TCP monitor's config: the host and port, whether the connection is TLS and what is asked of its certificate, what the check sends once connected, and what the first KB of the reply must contain. With nothing sent or expected, an open connection is up. */
export const tcpConfigSchema = z
  .object({
    ...socketShape,
    /** The domain expiry option: absent means on, the default; `false` switches it off. */
    domainExpiry: domainExpirySchema,
    expected: expectedBytes.optional(),
    ipVersion: ipVersionSchema,
    send: sendBytes.optional(),
    startTls: z
      .enum(startTlsProtocols)
      .optional()
      .describe(
        "With `tls`, the protocol that upgrades a plain connection to it (STARTTLS); left out, TLS starts from the first byte."
      ),
    tls: overTls,
    tlsExpiryDays: expiryDays,
    trustAnyIssuer: z
      .boolean()
      .optional()
      .describe(
        "With `tls`, takes a certificate whoever signed it and whatever name it carries, as a private CA's; its dates are judged all the same."
      ),
    type: z.literal("tcp"),
  })
  .refine((config) => config.tls || !config.startTls, {
    message: rule("starttls_needs_tls"),
    path: ["startTls"],
  });
export type TcpConfig = z.infer<typeof tcpConfigSchema>;

/** A UDP monitor's config: the datagram the check sends to the host and port, and what the first datagram that comes back must contain. */
export const udpConfigSchema = z.object({
  ...socketShape,
  expected: expectedBytes.optional(),
  send: sendBytes,
  type: z.literal("udp"),
});
export type UdpConfig = z.infer<typeof udpConfigSchema>;

/** A gRPC service name as a `.proto` file writes it, `package.Service`. */
const grpcServiceName = /^[\w.]+$/;
/** Longer than any service name, and short enough for a one-byte length in the request. */
export const grpcServiceMaxLength = 120;

/**
 * A gRPC monitor's config: the host and port asked `grpc.health.v1.Health/Check`
 * (the gRPC health checking protocol), over TLS or in plain HTTP/2, and the
 * service whose health is asked for.
 */
export const grpcConfigSchema = z.object({
  ...socketShape,
  /** The service the server is asked about; absent asks about the server as a whole. */
  service: z
    .string()
    .trim()
    .regex(grpcServiceName, rule("grpc_service"))
    .max(grpcServiceMaxLength)
    .optional(),
  tls: overTls,
  type: z.literal("grpc"),
});
export type GrpcConfig = z.infer<typeof grpcConfigSchema>;

const withPort = /^(?:\[(?<v6>[^\]]+)\]|(?<v4>[\d.]+)):(?<port>\d{1,5})$/;

/** Where an IP address, `192.0.2.53:5353` or `[2001:db8::1]:53` is reached, on DNS's own port when it names none; nothing for any other text, a host name among them. */
export function addressEndpoint(
  text: string
): { readonly host: string; readonly port: number } | undefined {
  if (ipv4.safeParse(text).success || ipv6.safeParse(text).success) {
    return { host: text, port: 53 };
  }
  const match = withPort.exec(text)?.groups;
  if (!match) {
    return;
  }
  const port = Number(match.port);
  const host =
    match.v6 === undefined
      ? ipv4.safeParse(match.v4)
      : ipv6.safeParse(match.v6);
  return host.success && port >= 1 && port <= 65_535
    ? { host: host.data, port }
    : undefined;
}

/** What `setServers` accepts. */
export const isResolverAddress = (text: string): boolean =>
  addressEndpoint(text) !== undefined;

export const dnsRecordTypes = [
  "A",
  "AAAA",
  "CNAME",
  "MX",
  "TXT",
  "NS",
] as const;
export type DnsRecordType = (typeof dnsRecordTypes)[number];
// Zod's hostname rule with `_` in the label alphabet: a record under `_dmarc` or `selector._domainkey` is a name to query, not a host (RFC 2181 section 11). A hyphen still cannot start or end a label.
const dnsLabel = String.raw`\w(?:[\w-]{0,61}\w)?`;
const dnsName = new RegExp(
  String.raw`^(?=.{1,253}\.?$)${dnsLabel}(?:\.${dnsLabel})*\.?$`
);

/** The response codes a DNS monitor may expect in place of an answer. */
export const dnsResponseCodes = ["NXDOMAIN", "SERVFAIL"] as const;
export type DnsResponseCode = (typeof dnsResponseCodes)[number];

export const dnsConfigSchema = z
  .object({
    /** The domain expiry option: absent means on, the default; `false` switches it off. */
    domainExpiry: domainExpirySchema,
    expected: z.string().trim().min(1).optional(),
    name: z.string().regex(dnsName, rule("dns_name")),
    recordType: z.enum(dnsRecordTypes).default("A"),
    /** A resolver address as `node:dns` takes it; absent means the system's resolver. */
    resolver: z
      .string()
      .trim()
      .min(1)
      .refine(isResolverAddress, rule("resolver_address"))
      .optional(),
    /** The response code the resolver must answer, which holds no value to expect; absent wants a record. */
    responseCode: z.enum(dnsResponseCodes).optional(),
    type: z.literal("dns"),
  })
  .superRefine((config, context) => {
    if (config.expected && config.responseCode) {
      refuse(context, "expected_with_response_code", ["expected"]);
    }
  });
export type DnsConfig = z.infer<typeof dnsConfigSchema>;

/** A heartbeat monitor's "every N" runs from the shortest interval to 30 days; a longer schedule is a cron expression. */
export const heartbeatPeriodMaxMs = 30 * 86_400_000;
export const cronMaxLength = 120;

/** "Every N" or a cron expression in Bun's grammar, read in the install time zone. */
export const heartbeatScheduleSchema = z.discriminatedUnion("kind", [
  z.object({
    everyMs: z.int().min(intervalMinMs).max(heartbeatPeriodMaxMs),
    kind: z.literal("every"),
  }),
  z.object({
    expression: z
      .string()
      .trim()
      .min(1)
      .max(cronMaxLength)
      .refine(
        (text) => cronVerdict(text) !== "unreadable",
        rule("cron_expression")
      )
      .refine(
        (text) => cronVerdict(text) !== "never",
        rule("schedule_never_fires")
      ),
    kind: z.literal("cron"),
  }),
]);
export type HeartbeatSchedule = z.infer<typeof heartbeatScheduleSchema>;

export const heartbeatConfigSchema = z.object({
  /** Absent means a fifth of the period (CONTEXT.md "Grace period"). */
  graceMs: z.int().positive().max(heartbeatPeriodMaxMs).optional(),
  /** The longest a run may take; absent sets no limit on one that ended, and a started one has the grace period. */
  maxRunMs: z.int().positive().max(heartbeatDurationMaxMs).optional(),
  schedule: heartbeatScheduleSchema,
  type: z.literal("heartbeat"),
});
export type HeartbeatConfig = z.infer<typeof heartbeatConfigSchema>;

export const bodyPathMaxLength = 200;
export const stateValueMaxLength = 100;
export const stateValuesMax = 10;
export const messagePathsMax = 3;

/** A JSON path into a call's body, in the grammar the JSON assertions read. */
const bodyPath = z
  .string()
  .trim()
  .min(1)
  .max(bodyPathMaxLength)
  .refine((path) => parseJsonPath(path) !== undefined, rule("json_path"));

/** The values at the state path that mean one state, compared without regard to case. */
const stateValues = z
  .array(z.string().trim().min(1).max(stateValueMaxLength))
  .min(1)
  .max(stateValuesMax);

/**
 * An external alert monitor's config (CONTEXT.md "External alert monitor"): the path of the alert's state in a
 * call's body, the values that mean open and closed, the paths of the outage's message, and the
 * path of the key that tells alerts apart. The headers a call must carry are credentials.
 */
export const webhookConfigSchema = z
  .object({
    /** The values that say the alert is open: the monitor goes down. */
    downValues: stateValues,
    /** Absent reads every call as the monitor's one alert. */
    keyPath: bodyPath.optional(),
    messagePaths: z.array(bodyPath).max(messagePathsMax).default([]),
    statePath: bodyPath,
    type: z.literal("webhook"),
    /** The values that say the alert is closed. */
    upValues: stateValues,
  })
  .refine(
    ({ downValues, upValues }) => {
      const down = new Set(downValues.map((value) => value.toLowerCase()));
      return upValues.every((value) => !down.has(value.toLowerCase()));
    },
    { message: rule("state_in_both_lists"), path: ["upValues"] }
  );
export type WebhookConfig = z.infer<typeof webhookConfigSchema>;

/** The schemes a connection URL may start with, by check type; Bun's drivers read each. */
export const connectionUrlSchemes: Readonly<
  Record<DatabaseCheckType, readonly string[]>
> = {
  mysql: ["mysql:", "mariadb:"],
  postgres: ["postgres:", "postgresql:"],
  redis: ["redis:", "rediss:"],
  mongodb: ["mongodb:", "mongodb+srv:"],
};

/** The port a connection URL without one reaches, by check type. */
export const databasePorts: Readonly<Record<DatabaseCheckType, number>> = {
  mysql: 3306,
  postgres: 5432,
  redis: 6379,
  mongodb: mongoPort,
};

export const queryMaxLength = 4000;

/** What a database monitor without a query runs. */
export const defaultQueries: Readonly<Record<DatabaseCheckType, string>> = {
  mysql: "SELECT 1",
  postgres: "SELECT 1",
  redis: "PING",
  mongodb: defaultMongoCommand,
};

/** Whether a connection URL fits the check type: one of its schemes, and a host to reach. */
export function connectionUrlFits(
  type: DatabaseCheckType,
  url: string
): boolean {
  if (type === "mongodb") {
    return mongoUrlFits(url);
  }
  if (!URL.canParse(url)) {
    return false;
  }
  // A URL without a host would leave the driver to fill it from the environment, which names Raaqeb's own database.
  const { hostname, pathname, protocol, searchParams } = new URL(url);
  return (
    connectionUrlSchemes[type].includes(protocol) &&
    hostname !== "" &&
    // Bun's SQL driver reads a percent-escaped host as a Unix socket's path; a host reached over TCP has none.
    !hostname.includes("%") &&
    [...searchParams].every(
      ([key, value]) =>
        !hostKeys[type]?.includes(key.toLowerCase()) ||
        (key.toLowerCase() === "sslrootcert" && value === "system")
    ) &&
    // Bun's Redis client takes a database number or none, and refuses a name before connecting.
    (type !== "redis" || redisDatabase.test(pathname))
  );
}

const redisDatabase = /^\/?\d*$/;

/** The query keys Bun's SQL driver (1.5.0) reads as a Unix socket or a file on the install's own host, or as another host or port than the URL's; `sslrootcert=system` names the system's CAs. */
const hostKeys: Partial<Record<DatabaseCheckType, readonly string[]>> = {
  mysql: ["path", "socket"],
  postgres: [
    "host",
    "path",
    "port",
    "socket",
    "sslcert",
    "sslkey",
    "sslrootcert",
  ],
};

/**
 * A database monitor's config: the query and the expected value,
 * both optional. The connection URL is a credential and is not here; the
 * address is what the monitors module writes from it, its host and port
 * alone, so the list can name what the check reaches.
 */
const databaseConfigShape = {
  /** `host:port` of the connection URL, written by the server, never posted by the form. */
  address: z.string().min(1).max(connectionUrlMaxLength).optional(),
  comparison: z
    .enum(comparisons)
    .optional()
    .describe(
      "How the first value of the answer compares with `expected`: `=`, the default, as the same text, and the others as numbers."
    ),
  /** What the first value the query answers is compared with; absent accepts any answer. */
  expected: expectedText.optional(),
  /** SQL, a Redis command and its arguments, or a MongoDB command as JSON; absent runs `SELECT 1`, `PING` or `{"ping": 1}`. */
  query: z.string().trim().min(1).max(queryMaxLength).optional(),
};

/** A comparison by size needs a number to compare with. */
function refuseLimit(
  {
    comparison = "=",
    expected,
  }: { comparison?: Comparison; expected?: string },
  context: z.core.$RefinementCtx
): void {
  if (comparison !== "=" && !Number.isFinite(Number(expected))) {
    refuse(context, "number", ["expected"]);
  }
}

export const postgresConfigSchema = z
  .object({ ...databaseConfigShape, type: z.literal("postgres") })
  .superRefine(refuseLimit);
export const mysqlConfigSchema = z
  .object({ ...databaseConfigShape, type: z.literal("mysql") })
  .superRefine(refuseLimit);
export const redisConfigSchema = z
  .object({ ...databaseConfigShape, type: z.literal("redis") })
  .superRefine(refuseLimit);
/** A MongoDB monitor's command is one that only reads, wherever the config comes from: the form, the API or an import. */
export const mongodbConfigSchema = z
  .object({
    ...databaseConfigShape,
    query: databaseConfigShape.query.refine(
      (query) => query === undefined || readOnlyCommandOf(query) !== undefined,
      rule("mongodb_command")
    ),
    type: z.literal("mongodb"),
  })
  .superRefine(refuseLimit);
export type DatabaseConfig =
  | z.infer<typeof postgresConfigSchema>
  | z.infer<typeof mysqlConfigSchema>
  | z.infer<typeof redisConfigSchema>
  | z.infer<typeof mongodbConfigSchema>;

/** Where a Docker monitor reaches the daemon when the form says nothing else. */
export const dockerSocketPath = "/var/run/docker.sock";
export const dockerEndpointMaxLength = 2048;
/** Docker's own rule for a container name, its leading slash left out. */
export const containerNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;
export const containerNameMaxLength = 255;

/** A Unix socket's absolute path, or the http or https URL of a Docker Engine API with no credentials, query or fragment. */
export function isDockerEndpoint(text: string): boolean {
  if (isSocketPath(text)) {
    return true;
  }
  // An empty query or fragment parses as none, yet the request is built from the text.
  const url = queryOrFragment.test(text) ? null : URL.parse(text);
  return (
    url !== null &&
    httpProtocol.test(url.protocol.slice(0, -1)) &&
    url.hostname !== "" &&
    !hasCredentials(url) &&
    url.search === "" &&
    url.hash === ""
  );
}

const queryOrFragment = /[?#]/;

/** Whether the endpoint is a Unix socket's path rather than a URL. */
export function isSocketPath(endpoint: string): boolean {
  return endpoint.startsWith("/");
}

const dockerEndpointSchema = z
  .string()
  .trim()
  .min(1)
  .max(dockerEndpointMaxLength)
  .refine(isDockerEndpoint, rule("docker_endpoint"));

/**
 * A Docker monitor's config (CONTEXT.md "Container monitor"): the
 * daemon's endpoint and the container's name, which survives a recreate as
 * compose does it, where an id does not.
 */
export const dockerConfigSchema = z.object({
  container: z
    .string()
    .trim()
    .max(containerNameMaxLength)
    .regex(containerNamePattern, rule("container_name")),
  endpoint: dockerEndpointSchema,
  type: z.literal("docker"),
});
export type DockerConfig = z.infer<typeof dockerConfigSchema>;

/** As a probe reads it: an install newer than the probe may name a part this build does not know. */
export const assignedConfigSchema = z.discriminatedUnion("type", [
  httpConfigSchema,
  websocketConfigSchema,
  tcpConfigSchema,
  udpConfigSchema,
  grpcConfigSchema,
  dnsConfigSchema,
  postgresConfigSchema,
  mysqlConfigSchema,
  redisConfigSchema,
  mongodbConfigSchema,
  dockerConfigSchema,
  heartbeatConfigSchema,
  webhookConfigSchema,
]);
/** Strict for a stored row and an import too: with a part dropped, a check would be weaker than the one saved. */
export const monitorConfigSchema = strict(assignedConfigSchema);
export type MonitorConfig = z.infer<typeof monitorConfigSchema>;

/** Stands in for the config of a monitor whose stored settings this version cannot read: it is not checked, and every other monitor is. */
export interface UnreadableConfig {
  /** The check type it was saved with; nothing when this version has no such type. */
  readonly checkType?: CheckType | undefined;
  /** The first part that cannot be read. */
  readonly issue: Pick<Issue, "code" | "path" | "values">;
  readonly type: "unreadable";
}

/** Whether the config is a database monitor's. */
export function isDatabaseConfig(
  config: MonitorConfig
): config is DatabaseConfig {
  return isDatabaseCheckType(config.type);
}

/** The id of the main location among a monitor's locations (CONTEXT.md "Main location"); a probe's id is a UUIDv7 and never this. */
export const mainLocation = "main";
/** More probes than any install runs; the bound keeps a monitor's location list finite. */
export const probesMax = 20;
/** A monitor's locations: the main one and every probe. */
export const locationsMax = probesMax + 1;

/** The check types a probe runs: not Docker, whose daemon is the install's host, and not heartbeat or webhook, whose calls the install receives. */
export const probeCheckTypes = [
  "http",
  "websocket",
  "tcp",
  "udp",
  "grpc",
  "dns",
  "postgres",
  "mysql",
  "redis",
  "mongodb",
] as const satisfies readonly CheckType[];

export function checkableByProbe(type: CheckType): boolean {
  return probeCheckTypes.some((each) => each === type);
}

/** A monitor names this many monitors it depends on, more than any one service stands behind. */
export const dependenciesMax = 20;

/** A monitor's stored fields: everything the form posts but its credentials. */
export const monitorFieldsSchema = z.object({
  /** The ids of the notification channels the monitor selects; a channel deleted since is skipped on save. */
  channels: z.array(z.string().min(1)).max(channelsMax).default([]),
  config: monitorConfigSchema,
  /** How many of its locations must see it down (CONTEXT.md "Confirmation count"); absent is one. */
  confirmations: z.int().min(1).max(locationsMax).optional(),
  /** The ids of the monitors it depends on (CONTEXT.md "Dependency"); one deleted since, or the monitor itself, is skipped on save. Absent or empty is none. */
  dependsOn: z
    .array(z.string().min(1))
    .max(dependenciesMax)
    .refine((ids) => new Set(ids).size === ids.length, rule("duplicate"))
    .optional()
    .describe(
      "The ids of the monitors this one depends on. While one of them is down, this monitor is still checked and sends no notification; still down at its next check after they recover, it notifies then. Monitors that depend on each other in a cycle hold nothing."
    ),
  /** A response time; never above the longest timeout, so it fits a 32-bit column on Postgres. */
  degradedMs: z.int().positive().max(timeoutMaxMs).optional(),
  description: z.string().trim().max(descriptionMaxLength).optional(),
  /** The monitor events that notify the selected channels. The degraded pair and the two expiring events notify only where they can happen (shared/domain/events.ts). */
  events: monitorEventsSchema,
  failureThreshold: z
    .int()
    .min(1)
    .max(thresholdMax)
    .optional()
    .describe(
      "How many checks in a row must be down before the down notification goes; absent is one. As many slow ones, two at least, before the degraded one. The state, outages and uptime follow every check. Refused for a heartbeat or external alert monitor."
    ),
  group: label(groupNameMaxLength).optional(),
  intervalMs: z
    .int()
    .min(intervalMinMs)
    .max(intervalMaxMs)
    .describe(
      "How often the check runs, in milliseconds. A heartbeat monitor is judged by its schedule's windows instead: send the default, 60000. An external alert monitor records its state this often."
    ),
  name: label(nameMaxLength),
  /** Absent follows the install default. */
  retentionDays: z.int().min(retentionDaysMin).max(retentionDaysMax).optional(),
  /** Where it is checked from (CONTEXT.md "Location"), the main location first; absent is the main location alone. */
  locations: z
    .array(z.string().min(1))
    .min(1)
    .max(locationsMax)
    .refine((ids) => new Set(ids).size === ids.length, rule("duplicate"))
    .optional(),
  /** How often a reminder repeats "still down" while the monitor stays down; absent means off. */
  reminderMs: z.int().min(reminderMinMs).max(reminderMaxMs).optional(),
  retries: z
    .int()
    .min(0)
    .max(retriesMax)
    .describe(
      "How many times one check tries again before it is down. A heartbeat or external alert monitor has no check to repeat: send the default, 2."
    ),
  /** Whether its sealed credentials travel to its probes; absent never. */
  shareCredentials: z.boolean().optional(),
  successThreshold: z
    .int()
    .min(1)
    .max(thresholdMax)
    .optional()
    .describe(
      "How many checks in a row must succeed before the recovered notification goes, once a down one went; absent is one. As many that are not slow, two at least, end a degraded one. Refused for a heartbeat or external alert monitor."
    ),
  tags: z.array(label(tagMaxLength)).max(tagsMax).default([]),
  timeoutMs: z
    .int()
    .min(timeoutMinMs)
    .max(timeoutMaxMs)
    .describe(
      "How long one attempt may take, in milliseconds. A heartbeat or external alert monitor has no check to time out: send the default, 10000."
    ),
});
export type MonitorFields = z.infer<typeof monitorFieldsSchema>;

/** Whether a part of the input, and all it sits in, passed its own rules. A rule over several fields asks before it reads a value: a refused one is whatever was sent, an object that throws when read as text included. */
type Passed = (...path: (number | string)[]) => boolean;

function passedIn(issues: readonly z.core.$ZodRawIssue[]): Passed {
  const refused = new Set(issues.map((issue) => (issue.path ?? []).join(".")));
  return (...path) =>
    !(
      refused.has("") ||
      path.some((_, at) => refused.has(path.slice(0, at + 1).join(".")))
    );
}

/** The rules over several fields run beside the other fields' refusals, so a form shows them at once, unless the check type itself was refused: each reads it. */
const refuseBesideOtherFields = {
  when: (payload: { readonly issues: readonly z.core.$ZodRawIssue[] }) =>
    passedIn(payload.issues)("config", "type"),
};

/** The rules of an HTTP monitor's TLS material: a CA or certificate does not go through an https proxy (Bun has no TLS option of its own for a proxy: the CA would verify the proxy and the certificate would be presented to it), a key is a certificate's, and a certificate is presented over https. */
function refineTls(
  input: {
    readonly config: MonitorConfig;
    readonly credentials?: { readonly clientKey?: unknown } | undefined;
  },
  context: z.RefinementCtx,
  passed: Passed
): void {
  const { config, credentials } = input;
  if (
    config.type === "http" &&
    config.proxy !== undefined &&
    passed("config", "proxy") &&
    URL.canParse(config.proxy) &&
    new URL(config.proxy).protocol === "https:"
  ) {
    for (const field of ["caCertificates", "clientCertificate"] as const) {
      if (config[field] !== undefined) {
        refuse(context, tlsProxyMessage, ["config", field]);
      }
    }
  }
  if (
    typeof credentials?.clientKey === "object" &&
    credentials.clientKey !== null &&
    !(config.type === "http" && config.clientCertificate !== undefined)
  ) {
    refuse(context, "key_needs_certificate", ["credentials", "clientKey"]);
  }
  if (
    config.type === "http" &&
    config.clientCertificate !== undefined &&
    passed("config", "url") &&
    URL.canParse(config.url) &&
    new URL(config.url).protocol !== "https:"
  ) {
    refuse(context, "certificate_needs_https", ["config", "clientCertificate"]);
  }
}

/** The rules of an external alert monitor's credentials, whose only secret is the headers a call must carry: an auth saved and never asked for would read as a secret the caller needs, and a header with no value would ask for nothing. */
function refineWebhook(
  credentials: z.infer<typeof credentialsInputSchema> | undefined,
  context: z.RefinementCtx,
  passed: Passed
): void {
  if (credentials?.auth) {
    refuse(context, "headers_in_place_of_auth", ["credentials", "auth"]);
  }
  if (!passed("credentials", "headers")) {
    return;
  }
  for (const [index, header] of (credentials?.headers ?? []).entries()) {
    const at = ["credentials", "headers", index, "value"];
    if (passed(...at) && header.value === "") {
      refuse(context, "required", at);
    }
  }
}

/**
 * What create and edit post: the fields and the credentials. A JSON path the
 * check cannot read is refused here, not in the stored config, so a monitor
 * saved before the rule still reads and is refused on its next save.
 */
const monitorInput = monitorFieldsSchema
  .extend({ credentials: credentialsInputSchema.optional() })
  .superRefine((input, context) => {
    const { config, credentials } = input;
    const passed = passedIn(context.issues);
    // A URL the posted check type cannot read is refused on its field; one left out keeps the stored URL, which the server checks.
    if (
      isDatabaseCheckType(config.type) &&
      typeof credentials?.url === "string" &&
      passed("credentials", "url") &&
      !connectionUrlFits(config.type, credentials.url)
    ) {
      refuse(context, "connection_url", ["credentials", "url"]);
    }
    refineTls(input, context, passed);
    // A proxy's user name and password go with a proxy that is there to ask for them.
    if (
      credentials?.proxyAuth &&
      !(config.type === "http" && config.proxy !== undefined)
    ) {
      refuse(context, "sign_in_needs_proxy", ["credentials", "proxyAuth"]);
    }
    refuseLocations(input, context, passed);
    refuseThresholds(input, context, passed);
    if (config.type === "webhook") {
      refineWebhook(credentials, context, passed);
    }
    if (config.type !== "http" || !passed("config", "assertions")) {
      return;
    }
    for (const [index, assertion] of config.assertions.entries()) {
      const at = ["config", "assertions", index] as const;
      if (
        passed(...at, "kind") &&
        passed(...at, "path") &&
        jsonKinds.includes(assertion.kind) &&
        "path" in assertion &&
        parseJsonPath(assertion.path) === undefined
      ) {
        refuse(context, "json_path", [...at, "path"]);
      }
    }
  }, refuseBesideOtherFields);
/** Dropped, a misspelled `channels` would alert no one, and a misspelled `password` keep the old one. */
export const monitorInputSchema = strict(monitorInput);
export type MonitorInput = z.infer<typeof monitorInputSchema>;

/** A monitor's locations as they are checked: the stored list, or the main location alone. */
export function locationsOf(
  monitor: Pick<MonitorFields, "locations">
): readonly string[] {
  return monitor.locations ?? [mainLocation];
}

/** Whether the monitor is checked from probes alone: the install reads their results and asks the target nothing. */
export function probesOnly(monitor: Pick<MonitorFields, "locations">): boolean {
  return !locationsOf(monitor).includes(mainLocation);
}

/** A called monitor's state is what its caller says, which no threshold delays. */
function refuseThresholds(
  input: Pick<
    MonitorFields,
    "config" | "failureThreshold" | "successThreshold"
  >,
  context: z.core.$RefinementCtx,
  passed: Passed
): void {
  for (const field of ["failureThreshold", "successThreshold"] as const) {
    if (
      isCalled(input.config.type) &&
      passed(field) &&
      (input[field] ?? 1) !== 1
    ) {
      refuse(context, "check_type_without_thresholds", [field]);
    }
  }
}

/** The locations' rules: a probe checks only the check types it can, a database monitor only with its credentials shared, and a monitor needs no more confirmations than it has locations. */
function refuseLocations(
  input: Pick<
    MonitorFields,
    "config" | "confirmations" | "locations" | "shareCredentials"
  >,
  context: z.core.$RefinementCtx,
  passed: Passed
): void {
  if (!passed("locations")) {
    return;
  }
  const locations = input.locations ?? [mainLocation];
  const probes = locations.some((id) => id !== mainLocation);
  if (probes && !checkableByProbe(input.config.type)) {
    refuse(context, "check_type_on_probe", ["locations"]);
  }
  if (
    probes &&
    isDatabaseCheckType(input.config.type) &&
    passed("shareCredentials") &&
    !input.shareCredentials
  ) {
    refuse(context, "credentials_not_shared", ["shareCredentials"]);
  }
  if (
    passed("confirmations") &&
    (input.confirmations ?? 1) > locations.length
  ) {
    refuse(context, "confirmations_over_locations", ["confirmations"]);
  }
}

/** The source whose file manages a monitor, and the monitor's key in it. */
export interface ManagedBy {
  readonly key: string;
  readonly source: string;
}
/** The longest silence between two checks that is still observed time, and until when it held for the monitor. */
export const gapLimitSchema = z.object({
  limitMs: z.number().int().positive(),
  until: z.number().int(),
});
export type GapLimit = z.infer<typeof gapLimitSchema>;

/** A monitor keeps this many of its past gap limits: 50 days of an interval changed twice a day, and at most 5 KB. Checks older than the oldest kept are judged by it. */
export const pastGapLimitsKept = 100;

/** A monitor as the list and the detail read it. */
export interface Monitor extends MonitorFields {
  readonly createdAt: number;
  readonly id: string;
  /** The file that manages it, and its key there (CONTEXT.md "Managed monitor"); nothing for one made by hand. */
  readonly managed?: ManagedBy | undefined;
  /** The gap limits it had before its present one, oldest first; nothing when they never changed. */
  readonly pastGapLimits?: readonly GapLimit[];
  readonly paused: boolean;
  /** When it was paused; nothing while it runs. A component whose linked monitors are all paused keeps the status the ones paused last derive. */
  readonly pausedAt?: number;
  /** When its pause ends by itself; nothing while it runs, and for a pause with no end. */
  readonly resumeAt?: number;
  /** The URL, `host:port`, name or container the check reaches; a heartbeat or external alert monitor has none. */
  readonly target: string | undefined;
  readonly updatedAt: number;
}

/** A monitor as storage answers it: one whose stored settings cannot be read has everything but what it checks. */
export type StoredMonitor =
  | Monitor
  | (Omit<Monitor, "config"> & { readonly config: UnreadableConfig });

export const isReadable = (monitor: StoredMonitor): monitor is Monitor =>
  monitor.config.type !== "unreadable";

/** The check type it was saved with; nothing when this version has no such type. */
export const checkTypeOf = ({
  config,
}: Pick<StoredMonitor, "config">): CheckType | undefined =>
  config.type === "unreadable" ? config.checkType : config.type;

/** A monitor as the command palette offers it: what the search reads, and its id for the detail page. */
export type MonitorChoice = Pick<Monitor, "id" | "name" | "target">;

export type MonitorChoicesResult =
  | { readonly ok: true; readonly monitors: readonly MonitorChoice[] }
  | { readonly ok: false; readonly reason: "unavailable" };

/** A search text from the address; the router reads `?q=6379` as a number, so a number is taken as its text. */
const searchText = z
  .preprocess(
    (value) => (typeof value === "number" ? String(value) : value),
    z.string().trim().min(1).optional()
  )
  .catch(undefined);

/** The list's search parameters (`/admin/monitors?q=&group=&tag=`); an absent one means no filter. */
export const monitorListSearchSchema = z.object({
  group: searchText,
  q: searchText,
  tag: searchText,
});
export type MonitorListSearch = z.infer<typeof monitorListSearchSchema>;

/** As many ids as the list shows: a select-all on a large install is one call. */
export const monitorIdsSchema = z.object({
  ids: z.array(z.string().min(1)).min(1),
});
export type MonitorIdsInput = z.infer<typeof monitorIdsSchema>;

/** The lengths a pause is offered with beside no end. */
export const pauseChoicesMs: readonly number[] = [
  30 * 60_000,
  60 * 60_000,
  4 * 60 * 60_000,
  24 * 60 * 60_000,
];

/** With no length, until it is resumed. Dropped, a misspelled length would leave it paused for good. */
export const monitorPauseSchema = strict(
  z.object({
    durationMs: z
      .int()
      .min(60_000)
      .max(30 * 24 * 60 * 60_000)
      .optional(),
  })
);

/** Monitors to pause; with no `input` until they are resumed. */
export const monitorPauseInputSchema = monitorIdsSchema.extend({
  input: monitorPauseSchema.optional(),
});

/** A tag the selection bar adds: as the form saves one, with no comma. */
export const addedTagSchema = label(tagMaxLength).refine(
  (name) => !listSeparator.test(name)
);

/** What the selection bar changes on every selected monitor; a monitor that already has it, or lacks what is removed, is left as it is. */
export const monitorChangeSchema = z.discriminatedUnion("kind", [
  z.object({ channel: z.string().min(1), kind: z.literal("add_channel") }),
  z.object({ channel: z.string().min(1), kind: z.literal("remove_channel") }),
  /** No group takes the monitors out of theirs. */
  z.object({
    /** Refuses the whole change when one of the monitors does not exist; absent, that one is skipped, as in a selection another operator deleted from. */
    existing: z.literal(true).optional(),
    group: label(groupNameMaxLength).optional(),
    kind: z.literal("set_group"),
  }),
  z.object({ kind: z.literal("add_tag"), tag: addedTagSchema }),
  z.object({ kind: z.literal("remove_tag"), tag: label(tagMaxLength) }),
]);
export type MonitorChange = z.infer<typeof monitorChangeSchema>;

/** A group to end, by its name: its monitors leave it. */
export const groupNameSchema = z.object({ group: label(groupNameMaxLength) });

export const monitorChangeInputSchema = monitorIdsSchema.extend({
  change: monitorChangeSchema,
});
export type MonitorChangeInput = z.infer<typeof monitorChangeInputSchema>;

export const monitorEditSchema = z.object({
  id: z.string().min(1),
  input: monitorInputSchema,
  /** A heartbeat or external alert monitor gets a new token on this save; the old URL stops working. */
  renewHeartbeatUrl: z.boolean().optional(),
});
export type MonitorEditInput = z.infer<typeof monitorEditSchema>;

/** Why a monitor write did not happen. */
export type MonitorRefusal =
  | "invalid"
  /** A file manages one of them: it changes there, or once released. */
  | "managed"
  /** No monitor has that id. */
  | "not_found"
  /** No database is open, or it did not answer. */
  | "unavailable";

/** Why a monitor save or "test now" did not happen: any refusal, or a TLS credential the server cannot use. */
export type MonitorSaveRefusal =
  | MonitorRefusal
  /** The client certificate, its key or its passphrase cannot be used: not PEM, a key that is not the certificate's, a passphrase that does not open it, or a certificate with no key. */
  | "client_certificate"
  /** The CA certificates are not PEM certificates. */
  | "ca_certificates";

/** What the form reads beside the monitor: the names it may suggest and the install default it shows. */
export interface MonitorFormOptions {
  /** Every channel, in creation order; a new monitor starts with those that apply to new monitors. */
  readonly channels: readonly ChannelChoice[];
  readonly groups: readonly string[];
  /** Every other monitor, in creation order, which this one may depend on. */
  readonly monitors: readonly MonitorChoice[];
  /** Every probe a monitor may be checked from, in the order they were made. */
  readonly probes: readonly { readonly id: string; readonly name: string }[];
  /** The install-wide retention a monitor without an override follows. */
  readonly retentionDefaultDays: number;
  readonly tags: readonly string[];
}

/** The monitor a duplicate starts from: its fields and whether it has credentials, never them. */
export interface MonitorOriginal {
  /** Whether it has credentials, which the operator types again. */
  readonly hadCredentials: boolean;
  readonly monitor: StoredMonitor;
}

/** The form's read: a monitor to edit, or none for a new one, with the names of its stored credentials. */
export type MonitorFormResult =
  | {
      readonly ok: true;
      /** When the certificate a stored monitor's server presented last is valid; none before it was read. */
      readonly certificate:
        | Pick<CertificateRecord, "validFrom" | "validTo">
        | undefined;
      readonly credentials: CredentialsView;
      /** Whether the install key cannot open the stored credentials, which then read as none. */
      readonly credentialsUnreadable: boolean;
      /** A stored heartbeat or external alert monitor's URL and latest calls; none for a new monitor or another check type. */
      readonly heartbeat: HeartbeatView | undefined;
      readonly monitor: StoredMonitor | undefined;
      readonly options: MonitorFormOptions;
      /** The monitor a new one duplicates; none for an edit, a blank form, or an original that no longer exists. */
      readonly original: MonitorOriginal | undefined;
    }
  | { readonly ok: false; readonly reason: "not_found" | "unavailable" };

export const monitorFormReadSchema = z.object({
  /** The monitor a new one duplicates; an edit's `id` wins. */
  copy: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
});

/** The new-monitor form's search parameters: `?copy=<id>` starts it from that monitor. */
export const newMonitorSearchSchema = z.object({
  copy: z.string().min(1).optional().catch(undefined),
});

/** What "test now" posts: the form as it stands, and the monitor it edits so a kept secret can be read. */
export const monitorTestSchema = z.object({
  id: z.string().min(1).optional(),
  input: monitorInputSchema,
});

/** One check the form ran and nothing recorded: what the scheduler would have stored, and what the response showed. */
export interface MonitorTest {
  /** The address a TCP check connected to; never stored. */
  readonly address?: string | undefined;
  /** The first value a database check's query answered, as text cut as an observed value is; never stored. */
  readonly answer?: string | undefined;
  readonly bytes: number;
  /** Set on a down check: the failure detail's content. */
  readonly failure:
    | {
        readonly assertion: Assertion | undefined;
        readonly error: string | undefined;
        readonly params: ReasonParams;
      }
    | undefined;
  readonly reason: ReasonName;
  /** The records a DNS check's resolver answered, each as one line of text; never stored. */
  readonly records?: readonly string[] | undefined;
  /** An HTTP response as a capture keeps it: headers redacted, the first 4 KB of the body as text. */
  readonly response:
    | {
        readonly body: string;
        readonly headers: readonly CaptureHeader[];
      }
    | undefined;
  readonly responseMs: number | undefined;
  readonly result: CheckResult;
  readonly statusCode: number | undefined;
}

/** What the form's container list posts: the endpoint the form holds. */
export const containerListSchema = z.object({ endpoint: dockerEndpointSchema });

/** One container the daemon lists, as the form offers it: its name first, then its state and image as Docker words them. */
export interface ContainerChoice {
  readonly image: string;
  readonly name: string;
  readonly state: string;
}

/** The daemon's containers by name, or why they could not be listed, as a check's reason would say it. */
export type ContainerListResult =
  | { readonly ok: true; readonly containers: readonly ContainerChoice[] }
  | {
      readonly ok: false;
      readonly error: string | undefined;
      readonly params: ReasonParams;
      readonly reason: ReasonName;
    };

/** A refused save or test: `invalid` names the parts a rule of the server's own refused, when one did. */
interface MonitorSaveRefused {
  readonly issues?: readonly Issue[];
  readonly ok: false;
  readonly reason: MonitorSaveRefusal;
}

export type MonitorTestResult =
  | {
      readonly ok: true;
      readonly test: MonitorTest;
      /** Where the test went, for the audit log. */
      readonly tested: string | undefined;
    }
  | MonitorSaveRefused;

/** `id` names the monitor a file manages. */
export type MonitorSaveResult =
  | { readonly ok: true; readonly monitor: Monitor }
  | (MonitorSaveRefused & { readonly id?: string });

/** A bulk action's answer: how many monitors it reached. A change names a channel that does not exist as not found, and so a monitor when asked to, and a tag one of the monitors has no room for as tags full. */
export type MonitorBulkResult =
  | { readonly ok: true; readonly count: number }
  | {
      /** The first of the monitors a file manages. */
      readonly id?: string;
      readonly ok: false;
      readonly reason: MonitorRefusal | "tags_full";
    };

/** The current state of each monitor that has a check, by id (CONTEXT.md "Monitor": up, degraded or down while active). */
export type MonitorStates = Readonly<Record<string, CheckResult>>;

/** The getting-started checklist's lines, each whether its thing exists. */
export interface GettingStarted {
  /** A monitor has a channel that takes Down. */
  readonly channel: boolean;
  /** A component is linked to at least one monitor. */
  readonly link: boolean;
  /** A monitor exists. */
  readonly monitor: boolean;
  /** A status page is published. */
  readonly published: boolean;
}

export type MonitorListResult =
  | {
      /** The monitors with an open outage nobody acknowledged, each with when that outage started, which the item menu offers to acknowledge. */
      readonly acknowledgeable: Readonly<Record<string, number>>;
      /** Every channel, in creation order, for the selection bar's channel actions. */
      readonly channels: readonly ChannelChoice[];
      /** The monitors a maintenance window in progress covers now, which notify nothing. */
      readonly covered: readonly string[];
      /** The getting-started checklist above the list; none once the operator dismissed it or every line is done. */
      readonly gettingStarted: GettingStarted | undefined;
      /** The heartbeat monitors with no check yet that have heard a heartbeat: their first window is open. */
      readonly heard: readonly string[];
      readonly ok: true;
      /** Each monitor's last 14 UTC days for its bar, by id; none when a part of them could not be read. */
      readonly days: Readonly<Record<string, readonly OverviewDay[]>>;
      readonly monitors: readonly StoredMonitor[];
      readonly states: MonitorStates;
      /** The monitors that tell no one when they go down: none of their channels takes Down. */
      readonly tellsNoOne: readonly string[];
      /** The monitors checked from probes alone whose latest check is past its bound: no location has a recent result, so they have no state. */
      readonly unknown: readonly string[];
    }
  | { readonly ok: false; readonly reason: "unavailable" }
  /** A stored monitor's config no longer fits this version's schema; `id` names it. */
  | { readonly ok: false; readonly reason: "corrupt"; readonly id: string };

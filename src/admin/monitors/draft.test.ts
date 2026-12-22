import { describe, expect, test } from "bun:test";
import { createMessages } from "@/shared/i18n/messages.ts";
import {
  type CredentialsView,
  noCredentials,
} from "@/shared/schemas/credentials.ts";
import type {
  Monitor,
  MonitorFields,
  MonitorTest,
} from "@/shared/schemas/monitor.ts";
import { monitorEventKinds } from "@/shared/schemas/monitor.ts";
import { messages as ar } from "../../../locales/ar/messages.ts";
import { changedGroups } from "./advanced.ts";
import {
  type AssertionDraft,
  assertionStates,
  captureBytesPerDay,
  copyDraftOf,
  curlLine,
  draftOf,
  durationDraft,
  expiryHintOf,
  type FieldErrors,
  inputOf,
  intervalChoicesMs,
  jsonOperatorOf,
  keptIn,
  knownCertificate,
  type MonitorDraft,
  newAssertion,
  registrationHostOf,
  reminderChoicesMs,
  ruleChoiceOf,
  serverErrorsOf,
  tagsOf,
  tlsChoiceOf,
  warnsOfExpiry,
  withChannel,
  withDependency,
  withEvent,
  withField,
  withLocation,
  withoutChoice,
} from "./draft.ts";

const stored = {
  createdAt: 1,
  id: "m1",
  paused: false,
  target: undefined,
  updatedAt: 2,
} as const;

const httpFields: MonitorFields = {
  config: {
    assertions: [
      { codes: ["2xx", "301"], kind: "status" },
      { kind: "body_contains", text: "ok" },
      { kind: "body_not_contains", text: "error" },
      { kind: "json_equals", path: "data.status", value: "up" },
      { kind: "json_matches", path: "version", pattern: "^2\\." },
      { kind: "json_exists", path: "data.id" },
      { comparison: ">=", kind: "json_length", path: "items", value: 1 },
      { comparison: "<", kind: "json_number", path: "data.lag", value: 0.5 },
      { kind: "json_one_of", path: "data.mode", values: ["primary", "1"] },
      { kind: "resolved_ip", ranges: ["192.0.2.0/24", "2001:db8::1"] },
      { kind: "header_equals", name: "content-type", value: "text/html" },
      { kind: "response_time_under", ms: 800 },
    ],
    body: '{"ping":true}',
    captureMode: "on_failure",
    followRedirects: false,
    ignoreTlsErrors: true,
    ipVersion: 6,
    method: "POST",
    tlsExpiryDays: 21,
    type: "http",
    url: "https://api.example.test/health",
  },
  degradedMs: 400,
  failureThreshold: 3,
  successThreshold: 2,
  description: "واجهة الدفع",
  group: "الإنتاج",
  intervalMs: 300_000,
  name: "بوابة الدفع",
  retentionDays: 365,
  retries: 3,
  channels: [],
  events: [...monitorEventKinds],
  tags: ["دفع", "عام"],
  timeoutMs: 15_000,
};

const tcpFields: MonitorFields = {
  config: {
    host: "mail.example.test",
    port: 465,
    expected: "220",
    send: "EHLO raaqeb\\r\\n",
    tls: true,
    type: "tcp",
  },
  intervalMs: 60_000,
  name: "البريد",
  retries: 0,
  channels: [],
  events: [...monitorEventKinds],
  tags: [],
  timeoutMs: 5000,
};

const dnsFields: MonitorFields = {
  config: {
    expected: "192.0.2.10",
    name: "example.test",
    recordType: "AAAA",
    resolver: "192.0.2.53:5353",
    type: "dns",
  },
  intervalMs: 3_600_000,
  name: "النطاق",
  retries: 1,
  channels: [],
  events: [...monitorEventKinds],
  tags: ["dns"],
  timeoutMs: 2000,
};

const monitorOf = (fields: MonitorFields): Monitor => ({
  ...fields,
  ...stored,
});

/** The draft of a new monitor with some fields typed. */
const typed = (fields: Partial<MonitorDraft>): MonitorDraft => ({
  ...draftOf(undefined, noCredentials),
  name: "الموقع",
  url: "https://example.test/",
  ...fields,
});

/** The input a draft posts, or the test fails when the draft is refused: a check that something is left out of it means nothing on a refusal. */
function postedOf(parsed: ReturnType<typeof inputOf>) {
  if (!parsed.ok) {
    throw new Error(JSON.stringify(parsed.errors));
  }
  return parsed.input;
}

/** The refusals of a draft, or the test fails when it parses. */
function errorsOf(draft: MonitorDraft): FieldErrors {
  const parsed = inputOf(draft);
  if (parsed.ok) {
    throw new Error("the draft parsed");
  }
  return parsed.errors;
}

describe("a new monitor's draft", () => {
  test("starts as an HTTP GET with the 2xx assertion, capture off, and the default values", () => {
    const draft = draftOf(undefined, noCredentials);
    expect(draft.type).toBe("http");
    expect(draft.method).toBe("GET");
    expect(draft.followRedirects).toBe(true);
    expect(draft.ignoreTlsErrors).toBe(false);
    expect(draft.captureMode).toBe("off");
    expect(draft.assertions.map((row) => [row.kind, row.codes])).toEqual([
      ["status", "2xx"],
    ]);
    expect(draft.intervalMs).toBe(60_000);
    expect(draft.timeoutSeconds).toBe("10");
    expect(draft.retries).toBe("2");
    expect(draft.degradedMs).toBe("");
    expect(draft.retentionDays).toBe("");
    expect(draft.tlsExpiry).toBe(true);
    expect(draft.tlsExpiryDays).toBe("14");
    expect(draft.recordType).toBe("A");
    expect(draft.auth).toBe("none");
    expect(draft.headers).toEqual([]);
    expect(draft.storedAuth).toBe(undefined);
  });

  test("offers intervals from 20 seconds to 24 hours in order, the default among them", () => {
    expect(intervalChoicesMs[0]).toBe(20_000);
    expect(intervalChoicesMs.at(-1)).toBe(86_400_000);
    expect(intervalChoicesMs).toContain(60_000);
    expect(intervalChoicesMs).toEqual(
      [...intervalChoicesMs].sort((a, b) => a - b)
    );
  });

  test("a fresh assertion row has its kind's starting values", () => {
    expect(newAssertion("status", "k1")).toMatchObject({
      codes: "2xx",
      key: "k1",
      kind: "status",
    });
    expect(newAssertion("body_contains", "k2")).toMatchObject({
      key: "k2",
      kind: "body_contains",
      text: "",
    });
  });
});

describe("a database monitor's fields", () => {
  const url = "postgres://watcher:s3cret@db.example.test/app";
  const postgresFields: MonitorFields = {
    ...tcpFields,
    config: {
      address: "db.example.test:5432",
      expected: "ok",
      query: "SELECT status FROM health",
      type: "postgres",
    },
    name: "قاعدة الطلبات",
  };
  const database = (fields: Partial<MonitorDraft>): MonitorDraft =>
    typed({ connectionUrl: url, type: "postgres", ...fields });

  test("a new Postgres monitor posts its connection URL as a credential and nothing else of it", () => {
    const parsed = inputOf(database({}));
    expect(parsed.ok && parsed.input.config).toEqual({ type: "postgres" });
    expect(parsed.ok && parsed.input.credentials).toEqual({
      headers: [],
      url,
    });
  });

  test("the query and the expected value are posted trimmed, and left out when empty", () => {
    const parsed = inputOf(
      database({ expected: " 1 ", query: "  SELECT 1  " })
    );
    expect(parsed.ok && parsed.input.config).toEqual({
      expected: "1",
      query: "SELECT 1",
      type: "postgres",
    });
  });

  test("a database monitor's limit: posts its comparison and its number, and refuses a text that is none", () => {
    const limited = (expected: string) =>
      withField(database({ expected }), "comparison", "<=");
    expect(postedOf(inputOf(limited(" ١٠٠٠ "))).config).toEqual({
      comparison: "<=",
      expected: "1000",
      type: "postgres",
    });
    expect(errorsOf(limited("many"))["config.expected"]?.id).toBe(
      "monitor_error_number"
    );
    expect(errorsOf(limited(""))["config.expected"]?.id).toBe(
      "monitor_error_required"
    );
    const back = withField(limited("1000"), "comparison", "=");
    expect(postedOf(inputOf(back)).config).not.toHaveProperty("comparison");
    expect(withField(limited("1"), "comparison", "!=").comparison).toBe("<=");
  });

  test("a stored database monitor's draft holds its comparison, and equality when it names none", () => {
    const config = { comparison: ">", expected: "5", type: "redis" } as const;
    const draft = draftOf(
      monitorOf({ ...postgresFields, config }),
      noCredentials
    );
    expect(draft).toMatchObject({ comparison: ">", expected: "5" });
    const plain = draftOf(monitorOf(postgresFields), noCredentials);
    expect(plain.comparison).toBe("=");
  });

  test("HTTP credentials typed before switching to a database are never posted", () => {
    const parsed = inputOf(
      database({
        auth: "bearer",
        connectionUrl: "redis://cache.example.test",
        token: "abc",
        type: "redis",
      })
    );
    expect(parsed.ok && parsed.input.credentials).toEqual({
      headers: [],
      url: "redis://cache.example.test",
    });
  });

  test("a new database monitor without a connection URL is refused on that field", () => {
    expect(
      errorsOf(database({ connectionUrl: "  " }))["credentials.url"]?.id
    ).toBe("monitor_error_required");
  });

  test("a URL another check type reads is refused with the schemes this one takes", () => {
    const cases = [
      ["postgres", "monitor_error_connection_url_postgres"],
      ["mysql", "monitor_error_connection_url_mysql"],
      ["redis", "monitor_error_connection_url_redis"],
      ["mongodb", "monitor_error_connection_url_mongodb"],
    ] as const;
    for (const [type, id] of cases) {
      const wrong = type === "postgres" ? "mysql://db.example.test" : url;
      expect(
        errorsOf(database({ connectionUrl: wrong, type }))["credentials.url"]
          ?.id
      ).toBe(id);
    }
  });

  test("a MongoDB command off the read-only list is refused naming the rule", () => {
    const mongodb = {
      connectionUrl: "mongodb://u:p@db.example.test",
      type: "mongodb",
    } as const;
    expect(
      errorsOf(database({ ...mongodb, query: '{"drop": "orders"}' }))[
        "config.query"
      ]?.id
    ).toBe("monitor_error_command_mongodb");
    expect(inputOf(database({ ...mongodb, query: '{"dbStats": 1}' })).ok).toBe(
      true
    );
  });

  test("a MongoDB command too long is refused as too long, not as off the read-only list", () => {
    const parsed = errorsOf(
      database({
        connectionUrl: "mongodb://u:p@db.example.test",
        query: `{"ping": 1, "comment": "${"x".repeat(4000)}"}`,
        type: "mongodb",
      })
    );
    expect(parsed["config.query"]?.id).toBe("monitor_error_too_long");
  });

  test("a URL longer than a connection URL may be is refused as too long, not as another scheme", () => {
    const long = `postgres://db.example.test/${"x".repeat(2100)}`;
    expect(
      errorsOf(database({ connectionUrl: long }))["credentials.url"]
    ).toEqual({ id: "monitor_error_too_long", values: { max: 2048 } });
  });

  test("an edit reads the query and the expected value, never the URL, and an empty URL keeps the stored one", () => {
    const draft = draftOf(monitorOf(postgresFields), {
      ...noCredentials,
      url: true,
    });
    expect(draft).toMatchObject({
      expected: "ok",
      connectionUrl: "",
      query: "SELECT status FROM health",
      storedUrlType: "postgres",
      type: "postgres",
    });
    const parsed = inputOf(draft);
    expect(parsed.ok && parsed.input.credentials).toBe(undefined);
    // The address is the server's to write from the URL, never posted back.
    expect(parsed.ok && parsed.input.config).toEqual({
      expected: "ok",
      query: "SELECT status FROM health",
      type: "postgres",
    });
  });

  test("an edit that switches to another database asks for a URL, since the stored one is not that type's", () => {
    const draft = draftOf(monitorOf(postgresFields), {
      ...noCredentials,
      url: true,
    });
    const switched = withField(draft, "type", "mysql");
    expect(errorsOf(switched)["credentials.url"]?.id).toBe(
      "monitor_error_required"
    );
  });

  test("an edit with no URL stored, as one the install key cannot open, asks for it", () => {
    const draft = draftOf(monitorOf(postgresFields), noCredentials);
    expect(draft.storedUrlType).toBe(undefined);
    expect(errorsOf(draft)["credentials.url"]?.id).toBe(
      "monitor_error_required"
    );
  });

  test("a duplicate asks for the URL again", () => {
    const draft = copyDraftOf(monitorOf(postgresFields), "نسخة");
    expect(draft.storedUrlType).toBe(undefined);
    expect(draft.query).toBe("SELECT status FROM health");
    expect(errorsOf(draft)["credentials.url"]?.id).toBe(
      "monitor_error_required"
    );
  });
});

describe("a Docker monitor's fields", () => {
  const dockerFields: MonitorFields = {
    ...tcpFields,
    config: {
      container: "orders-api",
      endpoint: "http://socket-proxy:2375",
      type: "docker",
    },
    name: "واجهة الطلبات",
  };

  test("a new monitor's draft reaches the local Docker socket and names no container yet", () => {
    const draft = draftOf(undefined, noCredentials);
    expect(draft.dockerEndpoint).toBe("/var/run/docker.sock");
    expect(draft.container).toBe("");
  });

  test("a stored Docker monitor round-trips through the draft with no credentials", () => {
    const parsed = inputOf(draftOf(monitorOf(dockerFields), noCredentials));
    expect(parsed.ok && parsed.input.config).toEqual(dockerFields.config);
    expect(parsed.ok && parsed.input.credentials).toBe(undefined);
  });

  test("the Docker choice of the check type control picks the docker check type", () => {
    const draft = withField(typed({}), "type", "docker");
    expect(draft.type).toBe("docker");
    expect(
      withField(
        withField(draft, "container", "web"),
        "dockerEndpoint",
        "/run/podman/podman.sock"
      )
    ).toMatchObject({
      container: "web",
      dockerEndpoint: "/run/podman/podman.sock",
    });
  });

  test("a WebSocket monitor posts its address, the message as typed and the expected value, and leaves both out when empty", () => {
    const full = inputOf(
      typed({
        type: "websocket",
        expected: " pong ",
        send: ' {"op":"ping"} ',
        wsUrl: "wss://live.example.test/socket",
      })
    );
    expect(postedOf(full).config).toEqual({
      expected: "pong",
      send: ' {"op":"ping"} ',
      type: "websocket",
      url: "wss://live.example.test/socket",
    });
    const bare = inputOf(
      typed({ type: "websocket", wsUrl: "ws://live.example.test/" })
    );
    expect(postedOf(bare).config).toEqual({
      type: "websocket",
      url: "ws://live.example.test/",
    });
  });

  test("a WebSocket address that is not ws or wss, or carries a password, names the rule, and an empty one is required", () => {
    for (const wsUrl of [
      "https://live.example.test/",
      "wss://user:secret@live.example.test/",
      "wss://live.example.test/socket#live",
    ]) {
      const errors = errorsOf(typed({ type: "websocket", wsUrl }));
      expect(errors["config.url"]?.id).toBe("monitor_error_websocket_url");
    }
    const blank = errorsOf(typed({ type: "websocket" }));
    expect(blank["config.url"]?.id).toBe("monitor_error_required");
  });

  const mail = { host: "mail.example.test", port: "587", type: "tcp" } as const;

  test("a TCP monitor's TLS choice: posts how TLS starts and the certificate options, or none of them", () => {
    const chosen = (choice: string) =>
      withField(typed({ ...mail, trustAnyIssuer: true }), "tls", choice);
    const posted = (choice: string) => postedOf(inputOf(chosen(choice))).config;
    const socket = { ...mail, port: 587 };
    const asked = { tls: true, tlsExpiryDays: 14, trustAnyIssuer: true };
    expect(posted("direct")).toEqual({ ...socket, ...asked });
    expect(posted("smtp")).toEqual({
      ...socket,
      ...asked,
      startTls: "smtp",
    });
    const off = withField(chosen("smtp"), "tls", "none");
    expect(postedOf(inputOf(off)).config).toEqual(socket);
  });

  test("a new https monitor: posts the expiry warning at 14 days, and none once it is turned off", () => {
    expect(postedOf(inputOf(typed({}))).config).toMatchObject({
      tlsExpiryDays: 14,
    });
    const off = inputOf(typed({ tlsExpiry: false }));
    expect(postedOf(off).config).not.toHaveProperty("tlsExpiryDays");
  });

  test("a stored monitor over TLS: keeps its expiry warning as it was, and any other starts with it on", () => {
    const plain = { ...mail, port: 587 };
    const configs: [Monitor["config"], boolean][] = [
      [{ ...plain, tls: true, tlsExpiryDays: 30 }, true],
      [{ ...plain, tls: true }, false],
      [plain, true],
    ];
    for (const [config, on] of configs) {
      const draft = draftOf(monitorOf({ ...tcpFields, config }), noCredentials);
      expect(draft.tlsExpiry).toBe(on);
    }
  });

  test("the line under the expiry days: follows the certificate's life once the certificate is known", () => {
    const day = 86_400_000;
    const hint = (tlsExpiryDays: string, life?: number) =>
      expiryHintOf(
        typed({ tlsExpiryDays }),
        life === undefined ? undefined : { validFrom: 0, validTo: life },
        "en"
      );
    const known = "monitor_field_tls_expiry_known_hint";
    expect(hint("14")).toEqual({
      id: "monitor_field_tls_expiry_short_hint",
      time: "56 days",
    });
    expect(hint("14", 90 * day)).toEqual({ id: known, time: "14 days" });
    expect(hint("14", 45 * day)).toEqual({ id: known, time: "11 days" });
    expect(hint("14", (160 / 24) * day)).toEqual({
      id: known,
      time: "40 hours",
    });
    expect(hint("2", 90 * day)).toEqual({ id: known, time: "2 days" });
    expect(hint("14", day / 24)).toEqual({ id: known, time: "15 minutes" });
    for (const typo of ["", "-3", "0", "soon"]) {
      expect(hint(typo, 90 * day)).toBeUndefined();
    }
  });

  test("two minutes, hours or days in Arabic: the time stands after a colon, where its dual is right", () => {
    const i18n = createMessages("ar", ar);
    const minute = 60_000;
    for (const [time, warning] of [
      ["دقيقتان", 2 * minute],
      ["ساعتان", 120 * minute],
      ["يومان", 48 * 60 * minute],
    ] as const) {
      // The warning goes in the last quarter of a short life.
      const life = { validFrom: 0, validTo: 4 * warning };
      const hint = expiryHintOf(typed({ tlsExpiryDays: "14" }), life, "ar");
      expect(hint && i18n._(hint.id, { time: hint.time })).toEndWith(
        `: ${time}.`
      );
    }
  });

  test.each(["url", "host", "port"] as const)(
    "a new %s in the form: the life of the certificate read at the old one no longer counts",
    (field) => {
      const life = { validFrom: 0, validTo: 1 };
      const start = typed({
        host: "a.test",
        port: "443",
        url: "https://a.test",
      });
      expect(knownCertificate(life, start, start)).toBe(life);
      const moved = { ...start, [field]: `${start[field]}1` };
      expect(knownCertificate(life, moved, start)).toBeUndefined();
    }
  );

  test("TLS turned off: what follows from it is as a new monitor has it, so Advanced names nothing", () => {
    const fresh = draftOf(undefined, noCredentials);
    const on = {
      ...withField(typed(mail), "tls", "smtp"),
      tlsExpiryDays: "30",
      trustAnyIssuer: true,
    };
    const off = withField(on, "tls", "none");
    expect(off.tlsExpiry).toBe(fresh.tlsExpiry);
    expect(changedGroups(off)).toEqual([]);
    const unwarned = withField({ ...on, tlsExpiry: false }, "tls", "none");
    expect(changedGroups(unwarned)).toEqual([]);
  });

  test("the days before a TCP monitor's certificate expires are required and run from 1 to 365", () => {
    const at = (tlsExpiryDays: string) =>
      errorsOf(typed({ ...mail, tls: true, tlsExpiry: true, tlsExpiryDays }))[
        "config.tlsExpiryDays"
      ]?.id;
    expect(at("")).toBe("monitor_error_required");
    expect(at("366")).toBe("monitor_error_range");
  });

  test("a stored TCP monitor's draft: holds its TLS choice, days and trust, and refuses an unknown choice", () => {
    const draft = draftOf(
      monitorOf({
        ...tcpFields,
        config: {
          host: "mail.example.test",
          port: 143,
          startTls: "imap",
          tls: true,
          tlsExpiryDays: 45,
          trustAnyIssuer: true,
          type: "tcp",
        },
      }),
      noCredentials
    );
    expect(draft).toMatchObject({
      tlsExpiry: true,
      tlsExpiryDays: "45",
      trustAnyIssuer: true,
    });
    expect(tlsChoiceOf(draft)).toBe("imap");
    expect(tlsChoiceOf(withField(draft, "tls", "direct"))).toBe("direct");
    expect(tlsChoiceOf(withField(draft, "tls", "none"))).toBe("none");
    expect(withField(draft, "tls", "pop3")).toEqual(draft);
  });

  test("the form warns of a certificate's expiry over https and over a TCP monitor's TLS alone", () => {
    const warns = (fields: Partial<MonitorDraft>) =>
      warnsOfExpiry(typed({ ...mail, tlsExpiry: true, ...fields }));
    expect(warns({ tls: true })).toBe(true);
    expect(warns({ tls: true, tlsExpiry: false })).toBe(false);
    expect(warns({ tls: false })).toBe(false);
    expect(warns({ tls: true, type: "grpc" })).toBe(false);
    expect(warns({ type: "http" })).toBe(true);
    expect(warns({ type: "http", url: "http://example.test/" })).toBe(false);
  });

  test("a UDP monitor posts what it sends as typed, and the expected value when there is one", () => {
    const socket = {
      host: "ntp.example.test",
      port: "123",
      type: "udp",
    } as const;
    expect(
      postedOf(inputOf(typed({ ...socket, send: " status " }))).config
    ).toEqual({
      host: "ntp.example.test",
      port: 123,
      send: " status ",
      type: "udp",
    });
    const full = typed({ ...socket, expected: " ready ", send: "status" });
    expect(postedOf(inputOf(full)).config).toEqual({
      expected: "ready",
      host: "ntp.example.test",
      port: 123,
      send: "status",
      type: "udp",
    });
  });

  test("a UDP monitor with nothing to send is refused on that field, and one too long names the limit", () => {
    const udp = { host: "ntp.example.test", port: "123", type: "udp" } as const;
    expect(errorsOf(typed(udp))).toEqual({
      "config.send": { id: "monitor_error_required" },
    });
    const long = errorsOf(typed({ ...udp, send: "a".repeat(4097) }));
    expect(long["config.send"]).toEqual({
      id: "monitor_error_too_long",
      values: { max: 4096 },
    });
  });

  test("a stored monitor's draft holds what it sends and expects, whatever its check type", () => {
    const socket = { host: "ntp.example.test", port: 123 };
    const exchange = { expected: "24", send: " status " };
    const configs = [
      { ...exchange, ...socket, type: "tcp" },
      { ...exchange, ...socket, type: "udp" },
      { ...exchange, type: "websocket", url: "wss://live.example.test/" },
    ] as const;
    for (const config of configs) {
      const draft = draftOf(monitorOf({ ...tcpFields, config }), noCredentials);
      expect(draft).toMatchObject(exchange);
    }
  });

  test("a gRPC monitor posts its host and port, TLS only when on, and the service when there is one", () => {
    const plain = inputOf(
      typed({ host: "api.example.test", port: "50051", type: "grpc" })
    );
    expect(postedOf(plain).config).toEqual({
      host: "api.example.test",
      port: 50_051,
      type: "grpc",
    });
    const secure = inputOf(
      typed({
        grpcService: " shop.v1.Orders ",
        tls: true,
        host: "api.example.test",
        port: "443",
        type: "grpc",
      })
    );
    expect(postedOf(secure).config).toEqual({
      host: "api.example.test",
      port: 443,
      service: "shop.v1.Orders",
      tls: true,
      type: "grpc",
    });
  });

  test("a gRPC service name a proto file could not hold names the rule, and the port is required", () => {
    const grpc = { host: "api.example.test", type: "grpc" } as const;
    const named = errorsOf(
      typed({ ...grpc, grpcService: "shop/Orders", port: "443" })
    );
    expect(named["config.service"]?.id).toBe("monitor_error_grpc_service");
    const long = errorsOf(
      typed({ ...grpc, grpcService: "a".repeat(121), port: "443" })
    );
    expect(long["config.service"]?.id).toBe("monitor_error_too_long");
    expect(errorsOf(typed(grpc))["config.port"]?.id).toBe(
      "monitor_error_required"
    );
  });

  test("a stored gRPC monitor's draft holds its service and its TLS choice", () => {
    const draft = draftOf(
      monitorOf({
        ...tcpFields,
        config: {
          host: "api.example.test",
          port: 443,
          service: "shop.v1.Orders",
          tls: true,
          type: "grpc",
        },
      }),
      noCredentials
    );
    expect(draft).toMatchObject({
      grpcService: "shop.v1.Orders",
      tls: true,
      host: "api.example.test",
      port: "443",
    });
    expect(draftOf(undefined, noCredentials)).toMatchObject({
      grpcService: "",
      tls: false,
    });
  });

  test("a container left empty is required, and one Docker would refuse names the rule", () => {
    const empty = errorsOf(typed({ type: "docker" }));
    expect(empty["config.container"]?.id).toBe("monitor_error_required");
    const slash = errorsOf(typed({ container: "/web", type: "docker" }));
    expect(slash["config.container"]?.id).toBe("monitor_error_container");
  });

  test("an endpoint that is neither a socket's path nor a plain URL names the rule, and an empty one is required", () => {
    const tcp = errorsOf(
      typed({
        container: "web",
        dockerEndpoint: "tcp://192.0.2.10:2375",
        type: "docker",
      })
    );
    expect(tcp["config.endpoint"]?.id).toBe("monitor_error_docker_endpoint");
    const blank = errorsOf(
      typed({ container: "web", dockerEndpoint: " ", type: "docker" })
    );
    expect(blank["config.endpoint"]?.id).toBe("monitor_error_required");
  });
});

test("a monitor that cannot be read: its form keeps its name and check type, and the rest starts empty", () => {
  const issue = { code: "wrong_type", path: ["config", "port"] } as const;
  const config = { checkType: "udp", issue, type: "unreadable" } as const;
  const draft = draftOf({ ...monitorOf(tcpFields), config }, noCredentials);
  expect(draft).toMatchObject({ host: "", name: tcpFields.name, type: "udp" });
});

test("an HTTP monitor that cannot be read: no stored secret is kept, before its URL is typed and after", () => {
  const issue = { code: "required", path: ["config", "url"] } as const;
  const config = { checkType: "http", issue, type: "unreadable" } as const;
  const broken = { ...monitorOf(httpFields), config };
  for (const auth of [
    { kind: "bearer" },
    {
      clientId: "raaqeb",
      kind: "oauth2",
      method: "basic",
      tokenUrl: "https://id.example.test/token",
    },
  ] as const) {
    const draft = draftOf(broken, {
      auth,
      headers: [{ name: "X-Api-Key" }],
      url: false,
    });
    for (const url of ["", "https://example.test/"]) {
      expect(keptIn({ ...draft, url })).toMatchObject({
        auth: undefined,
        headers: false,
      });
    }
  }
});

test("a monitor that cannot be read, its address typed again: posted with every other part it had", () => {
  const issue = { code: "wrong_type", path: ["config", "port"] } as const;
  const config = { checkType: "tcp", issue, type: "unreadable" } as const;
  const rest = {
    channels: ["c1"],
    dependsOn: ["m2"],
    degradedMs: 900,
    events: ["down", "recovered"],
    name: "Mail",
    reminderMs: 600_000,
    retentionDays: 30,
  } satisfies Partial<MonitorFields>;
  const broken = { ...monitorOf({ ...tcpFields, ...rest }), config };
  const draft = draftOf(broken, noCredentials);
  const parsed = inputOf({ ...draft, host: "a.test", port: "25" });
  expect(parsed).toMatchObject({ input: rest, ok: true });
});

describe("every field round-trips through the draft and the Zod schema", () => {
  for (const [name, fields] of [
    ["HTTP", httpFields],
    ["TCP", tcpFields],
    ["DNS", dnsFields],
  ] as const) {
    test(`${name}: the draft of a stored monitor posts its fields unchanged`, () => {
      const parsed = inputOf(draftOf(monitorOf(fields), noCredentials));
      if (!parsed.ok) {
        throw new Error(JSON.stringify(parsed.errors));
      }
      const { credentials, ...rest } = parsed.input;
      expect(rest).toEqual(fields);
      expect(credentials).toEqual(
        fields.config.type === "http" ? { headers: [] } : undefined
      );
    });
  }

  test("a stored monitor with the domain expiry option off posts it off again", () => {
    for (const fields of [httpFields, tcpFields, dnsFields]) {
      const off = {
        ...fields,
        config: { ...fields.config, domainExpiry: false as const },
      };
      const parsed = inputOf(draftOf(monitorOf(off), noCredentials));
      expect(parsed.ok && parsed.input.config).toEqual(off.config);
    }
  });

  test("an interval the list does not offer is kept as stored", () => {
    const parsed = inputOf(
      draftOf(monitorOf({ ...tcpFields, intervalMs: 45_000 }), noCredentials)
    );
    expect(parsed.ok && parsed.input.intervalMs).toBe(45_000);
  });

  test("stored credentials come back as names with every secret left out, which the server keeps", () => {
    const view: CredentialsView = {
      auth: { kind: "basic", user: "ops" },
      headers: [{ name: "X-Api-Key" }],
      url: false,
    };
    const draft = draftOf(monitorOf(httpFields), view);
    expect(draft.auth).toBe("basic");
    expect(draft.user).toBe("ops");
    expect(draft.password).toBe("");
    expect(draft.storedAuth).toBe("basic");
    expect(
      draft.headers.map((row) => [row.name, row.value, row.storedName])
    ).toEqual([["X-Api-Key", "", "X-Api-Key"]]);
    const parsed = inputOf(draft);
    expect(parsed.ok && parsed.input.credentials).toEqual({
      auth: { kind: "basic", user: "ops" },
      headers: [{ name: "X-Api-Key" }],
    });
  });

  test("a stored bearer token is kept when its field stays empty and replaced when typed", () => {
    const view: CredentialsView = {
      auth: { kind: "bearer" },
      headers: [],
      url: false,
    };
    const draft = draftOf(monitorOf(httpFields), view);
    const kept = inputOf(draft);
    expect(kept.ok && kept.input.credentials).toEqual({
      auth: { kind: "bearer" },
      headers: [],
    });
    const replaced = inputOf({ ...draft, token: "new-token" });
    expect(replaced.ok && replaced.input.credentials?.auth).toEqual({
      kind: "bearer",
      token: "new-token",
    });
  });
});

describe("the form's units and text fields", () => {
  test("the timeout is typed in seconds and posted in milliseconds", () => {
    const parsed = inputOf(typed({ timeoutSeconds: "30" }));
    expect(parsed.ok && parsed.input.timeoutMs).toBe(30_000);
  });

  test("an empty threshold, retention, group or description is absent", () => {
    const parsed = inputOf(
      typed({ degradedMs: "", description: " ", group: "", retentionDays: "" })
    );
    if (!parsed.ok) {
      throw new Error(JSON.stringify(parsed.errors));
    }
    expect(parsed.input.degradedMs).toBe(undefined);
    expect(parsed.input.retentionDays).toBe(undefined);
    expect(parsed.input.group).toBe(undefined);
    expect(parsed.input.description).toBe(undefined);
  });

  test("the certificate expiry option off posts no day count, on posts the days", () => {
    const off = inputOf(typed({ tlsExpiry: false, tlsExpiryDays: "30" }));
    expect(off.ok && off.input.config.type).toBe("http");
    expect(postedOf(off).config).not.toHaveProperty("tlsExpiryDays");
    const on = inputOf(typed({ tlsExpiry: true, tlsExpiryDays: "30" }));
    expect(on.ok && on.input.config).toMatchObject({ tlsExpiryDays: 30 });
  });

  test("tags are split on Latin and Arabic commas, trimmed, each once", () => {
    expect(tagsOf("ويب، عام , api,, ويب")).toEqual(["ويب", "عام", "api"]);
    expect(tagsOf("  ")).toEqual([]);
  });

  test("only the chosen check type's fields are posted, and what the other types hold is kept in the draft", () => {
    const draft = typed({ host: "db.example.test", port: "5432", type: "tcp" });
    const parsed = inputOf(draft);
    expect(parsed.ok && parsed.input.config).toEqual({
      host: "db.example.test",
      port: 5432,
      type: "tcp",
    });
    expect(draft.url).toBe("https://example.test/");
  });

  test("a new password or header value is posted as typed, even empty, since nothing is stored to keep", () => {
    const parsed = inputOf(
      typed({
        auth: "basic",
        headers: [
          { key: "h1", name: "X-Empty", storedName: undefined, value: "" },
        ],
        password: "",
        user: "ops",
      })
    );
    expect(parsed.ok && parsed.input.credentials).toEqual({
      auth: { kind: "basic", password: "", user: "ops" },
      headers: [{ name: "X-Empty", value: "" }],
    });
  });

  test("auth none posts no auth, whatever the fields still hold", () => {
    const parsed = inputOf(typed({ auth: "none", token: "t", user: "ops" }));
    expect(parsed.ok && parsed.input.credentials).toEqual({ headers: [] });
  });
});

describe("a refused field is named with its catalog message", () => {
  test("an empty name and an empty address are required", () => {
    const errors = errorsOf(typed({ name: " ", url: "" }));
    expect(errors.name?.id).toBe("monitor_error_required");
    expect(errors["config.url"]?.id).toBe("monitor_error_required");
  });

  test("a name longer than its limit names the limit", () => {
    expect(errorsOf(typed({ name: "x".repeat(121) })).name).toEqual({
      id: "monitor_error_too_long",
      values: { max: 120 },
    });
  });

  test("an address that is not http or https, or that carries a user name, is refused with its own message", () => {
    expect(
      errorsOf(typed({ url: "ftp://example.test/" }))["config.url"]?.id
    ).toBe("monitor_error_url");
    expect(
      errorsOf(typed({ url: "https://ops:secret@example.test/" }))["config.url"]
        ?.id
    ).toBe("monitor_error_url_credentials");
  });

  test("a DNS name that is no domain name is refused with its own message, not the host's", () => {
    expect(
      errorsOf(typed({ dnsName: "bad name", type: "dns" }))["config.name"]?.id
    ).toBe("monitor_error_dns_name");
  });

  test("a TCP host that is no host name and a port out of range or not a number", () => {
    expect(
      errorsOf(typed({ host: "bad host", port: "22", type: "tcp" }))[
        "config.host"
      ]?.id
    ).toBe("monitor_error_host");
    expect(
      errorsOf(typed({ host: "db", port: "70000", type: "tcp" }))["config.port"]
    ).toEqual({ id: "monitor_error_range", values: { max: 65_535, min: 1 } });
    expect(
      errorsOf(typed({ host: "db", port: "abc", type: "tcp" }))["config.port"]
        ?.id
    ).toBe("monitor_error_whole_number");
  });

  test("a DNS name that is no host name and a resolver that is no IP address", () => {
    const errors = errorsOf(
      typed({ dnsName: "", resolver: "dns.example.test", type: "dns" })
    );
    expect(errors["config.name"]?.id).toBe("monitor_error_required");
    expect(errors["config.resolver"]?.id).toBe("monitor_error_resolver");
  });

  test("the schedule's ranges are worded in the form's units: seconds for the timeout", () => {
    expect(errorsOf(typed({ timeoutSeconds: "90" })).timeoutMs).toEqual({
      id: "monitor_error_range",
      values: { max: 60, min: 1 },
    });
    expect(errorsOf(typed({ retries: "11" })).retries).toEqual({
      id: "monitor_error_range",
      values: { max: 10, min: 0 },
    });
    expect(errorsOf(typed({ degradedMs: "70000" })).degradedMs).toEqual({
      id: "monitor_error_range",
      values: { max: 60_000, min: 1 },
    });
    expect(
      errorsOf(typed({ ownRetention: true, retentionDays: "0" })).retentionDays
    ).toEqual({
      id: "monitor_error_range",
      values: { max: 3650, min: 1 },
    });
    expect(errorsOf(typed({ timeoutSeconds: "0.5" })).timeoutMs).toEqual({
      id: "monitor_error_range",
      values: { max: 60, min: 1 },
    });
  });

  test("a response code other than NOERROR is posted without the expected value typed before it", () => {
    const answered = typed({
      dnsName: "gone.example.test",
      expected: "192.0.2.1",
      type: "dns",
    });
    expect(postedOf(inputOf(answered)).config).toMatchObject({
      expected: "192.0.2.1",
    });
    const refused = withField(answered, "responseCode", "NXDOMAIN");
    expect(postedOf(inputOf(refused)).config).toEqual({
      name: "gone.example.test",
      recordType: "A",
      responseCode: "NXDOMAIN",
      type: "dns",
    });
  });

  test("a pattern only the server can refuse is marked on its own row, in its rule's words", () => {
    expect(
      serverErrorsOf([
        {
          code: "pattern_unsupported",
          path: ["config", "assertions", 2, "pattern"],
        },
      ])
    ).toEqual({
      "config.assertions.2.pattern": {
        id: "monitor_error_pattern_unsupported",
      },
    });
    expect(serverErrorsOf(undefined)).toEqual({});
  });

  test("an assertion's status set and pattern are refused on their own row", () => {
    const errors = errorsOf(
      typed({
        assertions: [
          { ...newAssertion("status", "a"), codes: "2xx, abc" },
          { ...newAssertion("json_matches", "b"), path: "v", pattern: "(" },
          { ...newAssertion("response_time_under", "c"), ms: "0" },
        ],
      })
    );
    expect(errors["config.assertions.0.codes"]?.id).toBe(
      "monitor_error_status_codes"
    );
    expect(errors["config.assertions.1.pattern"]?.id).toBe(
      "monitor_error_pattern"
    );
    expect(errors["config.assertions.2.ms"]).toEqual({
      id: "monitor_error_range",
      values: { max: 60_000, min: 1 },
    });
  });

  test("a JSON path the check cannot read is refused on its row with a message that names the grammar", () => {
    const errors = errorsOf(
      typed({
        assertions: [
          { ...newAssertion("json_equals", "a"), path: "data..items" },
          {
            ...newAssertion("json_matches", "b"),
            path: "data.*",
            pattern: ".",
          },
        ],
      })
    );
    expect(errors["config.assertions.0.path"]).toEqual({
      id: "monitor_error_json_path",
    });
    expect(errors["config.assertions.1.path"]).toEqual({
      id: "monitor_error_json_path",
    });
  });

  test("a JSON number too small for plain digits, as the form writes it back, saves again", () => {
    expect(
      postedOf(
        inputOf(
          typed({
            assertions: [
              {
                ...newAssertion("json_number", "a"),
                path: "a",
                // What an edit of a stored 0.0000001 opens with.
                value: String(0.000_000_1),
              },
            ],
          })
        )
      ).config
    ).toMatchObject({ assertions: [{ value: 1e-7 }] });
  });

  test("a JSON length, number and list are refused on the value the row types them in", () => {
    const errors = errorsOf(
      typed({
        assertions: [
          { ...newAssertion("json_length", "a"), path: "a", value: "1.5" },
          { ...newAssertion("json_number", "b"), path: "a", value: "high" },
          { ...newAssertion("json_number", "c"), path: "a", value: "" },
          { ...newAssertion("json_one_of", "d"), path: "a", value: " , " },
          { ...newAssertion("json_length", "e"), path: "a", value: "" },
        ],
      })
    );
    expect(
      [0, 1, 2, 3, 4].map((row) => errors[`config.assertions.${row}.value`]?.id)
    ).toEqual([
      "monitor_error_whole_number",
      "monitor_error_number",
      "monitor_error_required",
      "monitor_error_required",
      "monitor_error_required",
    ]);
  });

  test("a resolved IP that is no address or range is refused on the value the row types it in", () => {
    const errors = errorsOf(
      typed({
        assertions: [
          { ...newAssertion("resolved_ip", "a"), value: "10.0.0.1, web" },
          { ...newAssertion("resolved_ip", "b"), value: "" },
        ],
      })
    );
    expect(errors["config.assertions.0.value"]?.id).toBe(
      "monitor_error_ip_range"
    );
    expect(errors["config.assertions.1.value"]?.id).toBe(
      "monitor_error_required"
    );
  });

  test("a JSON path the check cannot read is refused beside an empty field elsewhere, not after it is filled", () => {
    const errors = errorsOf(
      typed({
        assertions: [
          { ...newAssertion("json_equals", "a"), path: "data..items" },
        ],
        retries: "",
      })
    );
    expect(errors.retries).toEqual({ id: "monitor_error_required" });
    expect(errors["config.assertions.0.path"]).toEqual({
      id: "monitor_error_json_path",
    });
  });

  test("a JSON path the check cannot read is refused beside a blank assertion in the same list", () => {
    const errors = errorsOf(
      typed({
        assertions: [
          { ...newAssertion("response_time_under", "a"), ms: "" },
          { ...newAssertion("json_equals", "b"), path: "data..items" },
        ],
      })
    );
    expect(errors["config.assertions.0.ms"]).toEqual({
      id: "monitor_error_required",
    });
    expect(errors["config.assertions.1.path"]).toEqual({
      id: "monitor_error_json_path",
    });
  });

  test("a header name, a repeated header and a user name with a colon are refused where they were typed", () => {
    const errors = errorsOf(
      typed({
        auth: "basic",
        headers: [
          { key: "a", name: "X Bad", storedName: undefined, value: "v" },
          { key: "b", name: "X-Key", storedName: undefined, value: "v" },
          { key: "c", name: "x-key", storedName: undefined, value: "v" },
          { key: "d", name: "X-Line", storedName: undefined, value: "a\nb" },
        ],
        password: "p",
        user: "a:b",
      })
    );
    expect(errors["credentials.headers.0.name"]?.id).toBe(
      "monitor_error_header_name"
    );
    expect(errors["credentials.headers.2.name"]?.id).toBe(
      "monitor_error_header_duplicate"
    );
    expect(errors["credentials.headers.3.value"]?.id).toBe(
      "monitor_error_header_value"
    );
    expect(errors["credentials.auth.user"]?.id).toBe("monitor_error_user");
  });

  test("a minus sign in Arabic-Indic digits, or before zero, is still refused by the range", () => {
    expect(errorsOf(typed({ degradedMs: "-٥" })).degradedMs).toEqual({
      id: "monitor_error_range",
      values: { max: 60_000, min: 1 },
    });
    expect(errorsOf(typed({ degradedMs: "-0" })).degradedMs).toEqual({
      id: "monitor_error_range",
      values: { max: 60_000, min: 1 },
    });
  });

  test("a sign out of place, a doubled one or a negative fraction is still not a whole number", () => {
    for (const degradedMs of ["5-", "--5", "-1.5", "-"]) {
      expect(errorsOf(typed({ degradedMs })).degradedMs).toEqual({
        id: "monitor_error_whole_number",
      });
    }
    expect(errorsOf(typed({ timeoutSeconds: "--5" })).timeoutMs).toEqual({
      id: "monitor_error_number",
    });
  });

  test("a negative number is refused by the range it breaks, not as a number that is not whole", () => {
    expect(errorsOf(typed({ degradedMs: "-5" })).degradedMs).toEqual({
      id: "monitor_error_range",
      values: { max: 60_000, min: 1 },
    });
    expect(errorsOf(typed({ retries: "-1" })).retries).toEqual({
      id: "monitor_error_range",
      values: { max: 10, min: 0 },
    });
    expect(errorsOf(typed({ timeoutSeconds: "-5" })).timeoutMs).toEqual({
      id: "monitor_error_range",
      values: { max: 60, min: 1 },
    });
    expect(
      errorsOf(typed({ ownRetention: true, retentionDays: "-30" }))
        .retentionDays
    ).toEqual({ id: "monitor_error_range", values: { max: 3650, min: 1 } });
    expect(
      errorsOf(typed({ tlsExpiry: true, tlsExpiryDays: "-7" }))[
        "config.tlsExpiryDays"
      ]
    ).toEqual({ id: "monitor_error_range", values: { max: 365, min: 1 } });
    expect(
      errorsOf(typed({ host: "db", port: "-22", type: "tcp" }))["config.port"]
    ).toEqual({ id: "monitor_error_range", values: { max: 65_535, min: 1 } });
    expect(
      errorsOf(
        typed({
          assertions: [
            { ...newAssertion("response_time_under", "a"), ms: "-100" },
          ],
        })
      )["config.assertions.0.ms"]
    ).toEqual({ id: "monitor_error_range", values: { max: 60_000, min: 1 } });
  });

  test("a bearer token is required unless one is stored", () => {
    expect(
      errorsOf(typed({ auth: "bearer", token: "" }))["credentials.auth.token"]
        ?.id
    ).toBe("monitor_error_required");
    const kept = inputOf(
      typed({
        auth: "bearer",
        storedAddresses: { url: "https://api.example.test" },
        storedAuth: "bearer",
        token: "",
        url: "https://api.example.test/health",
      })
    );
    expect(kept.ok && kept.input.credentials?.auth).toEqual({ kind: "bearer" });
  });

  test("more tags than allowed names the limit", () => {
    const tags = Array.from({ length: 21 }, (_, index) => `t${index}`).join(
      ","
    );
    expect(errorsOf(typed({ tags })).tags).toEqual({
      id: "monitor_error_too_many",
      values: { max: 20 },
    });
  });
});

describe("what capture always costs", () => {
  test("is about 5.8 MB a day at 60 seconds and scales with the interval", () => {
    expect(captureBytesPerDay(60_000)).toBe(5_800_000);
    expect(captureBytesPerDay(30_000)).toBe(11_600_000);
    expect(captureBytesPerDay(3_600_000)).toBe(96_667);
  });
});

describe("each assertion's state in a test", () => {
  const assertions =
    httpFields.config.type === "http"
      ? httpFields.config.assertions.slice(0, 3)
      : [];
  const test_ = (overrides: Partial<MonitorTest>): MonitorTest => ({
    bytes: 2,
    failure: undefined,
    reason: "ok",
    response: undefined,
    responseMs: 10,
    result: "up",
    statusCode: 200,
    ...overrides,
  });

  test("every assertion passed on an up or degraded check", () => {
    expect(assertionStates(assertions, test_({}))).toEqual([
      "passed",
      "passed",
      "passed",
    ]);
    expect(assertionStates(assertions, test_({ result: "degraded" }))).toEqual([
      "passed",
      "passed",
      "passed",
    ]);
  });

  test("the ones before the failed assertion passed and the ones after were never evaluated", () => {
    const [, failed] = assertions;
    expect(
      assertionStates(
        assertions,
        test_({
          failure: {
            assertion: failed,
            error: undefined,
            params: {
              expected: "error",
              observed: "an error page",
              reason: "assertion_failed",
            },
          },
          reason: "assertion_failed",
          result: "down",
        })
      )
    ).toEqual(["passed", "failed", "unreached"]);
  });

  test("a check that got no response evaluated none", () => {
    expect(
      assertionStates(
        assertions,
        test_({
          failure: {
            assertion: undefined,
            error: undefined,
            params: { reason: "timeout", timeoutMs: 10_000 },
          },
          reason: "timeout",
          result: "down",
          statusCode: undefined,
        })
      )
    ).toEqual(["unreached", "unreached", "unreached"]);
  });
});

describe("a success rule on a JSON value", () => {
  const start = draftOf(undefined, noCredentials);
  const json = withField(start, "assertions.0.kind", "json");
  const judged = (operator: string) =>
    withField(json, "assertions.0.operator", operator).assertions[0];

  test("the one JSON choice: it starts at equals", () => {
    expect(json.assertions[0]).toMatchObject({ kind: "json_equals" });
    expect(json.assertions.map(ruleChoiceOf)).toEqual(["json"]);
  });

  test("each operator: the rule is stored as the kind it always was", () => {
    expect(judged("=")).toMatchObject({ kind: "json_equals" });
    expect(judged("matches")).toMatchObject({ kind: "json_matches" });
    expect(judged("one_of")).toMatchObject({ kind: "json_one_of" });
    expect(judged("exists")).toMatchObject({ kind: "json_exists" });
    expect(judged("length")).toMatchObject({ kind: "json_length" });
    for (const comparison of [">", ">=", "<", "<="]) {
      expect(judged(comparison)).toMatchObject({
        comparison,
        kind: "json_number",
      });
    }
  });

  test("a stored rule of every JSON kind: the form shows its operator", () => {
    const shown = (kind: AssertionDraft["kind"], comparison = ">=") =>
      jsonOperatorOf({ comparison, kind });
    expect(shown("json_equals")).toBe("=");
    expect(shown("json_matches")).toBe("matches");
    expect(shown("json_one_of")).toBe("one_of");
    expect(shown("json_exists")).toBe("exists");
    expect(shown("json_length", "=")).toBe("length");
    expect(shown("json_number", "<")).toBe("<");
    expect(shown("json_number", "=")).toBe("number =");
    expect(shown("status")).toBeUndefined();
  });

  test("choosing JSON again: the operator and what was typed stay", () => {
    const filled = withField(
      withField(json, "assertions.0.operator", ">"),
      "assertions.0.path",
      "queue.size"
    );
    expect(withField(filled, "assertions.0.kind", "json")).toEqual(filled);
  });
});

describe("an input changes the draft field it names", () => {
  const draft = typed({});

  test("a text field takes what was typed", () => {
    expect(withField(draft, "url", "https://x.test/").url).toBe(
      "https://x.test/"
    );
    expect(withField(draft, "timeoutSeconds", "30").timeoutSeconds).toBe("30");
  });

  test("a row field is named by its row: assertions.1.text changes the second row only", () => {
    const two = {
      ...draft,
      assertions: [...draft.assertions, newAssertion("body_contains", "k2")],
    };
    const changed = withField(two, "assertions.1.text", "ok");
    expect(changed.assertions.map((row) => row.text)).toEqual(["", "ok"]);
    expect(
      withField(changed, "assertions.1.kind", "header_equals").assertions[1]
        ?.kind
    ).toBe("header_equals");
    expect(
      withField(changed, "assertions.1.comparison", "<").assertions[1]
        ?.comparison
    ).toBe("<");
    const header = withField(
      {
        ...draft,
        headers: [{ key: "h", name: "", storedName: undefined, value: "" }],
      },
      "headers.0.name",
      "X-Key"
    );
    expect(header.headers[0]?.name).toBe("X-Key");
  });

  test("a choice the form does not offer, or a name it does not have, changes nothing", () => {
    expect(withField(draft, "method", "TRACE")).toBe(draft);
    expect(withField(draft, "type", "ping")).toBe(draft);
    expect(withField(draft, "assertions.0.kind", "regex")).toBe(draft);
    expect(withField(draft, "assertions.0.key", "x")).toBe(draft);
    expect(withField(draft, "storedAuth", "basic")).toBe(draft);
    expect(withField(draft, "nothing", "x")).toBe(draft);
  });

  test("a choice the form offers is taken, and an interval is a number of milliseconds", () => {
    expect(withField(draft, "method", "POST").method).toBe("POST");
    expect(withField(draft, "auth", "bearer").auth).toBe("bearer");
    expect(withField(draft, "captureMode", "always").captureMode).toBe(
      "always"
    );
    expect(withField(draft, "intervalMs", "45000").intervalMs).toBe(45_000);
  });
});

describe("the domain expiry option in the form", () => {
  test("a new monitor has it on, and a stored one reads as it was saved", () => {
    expect(draftOf(undefined, noCredentials).domainExpiry).toBe(true);
    expect(draftOf(monitorOf(tcpFields), noCredentials).domainExpiry).toBe(
      true
    );
    const off: MonitorFields = {
      ...tcpFields,
      config: {
        host: "mail.example.test",
        port: 587,
        type: "tcp",
        domainExpiry: false,
      },
    };
    expect(draftOf(monitorOf(off), noCredentials).domainExpiry).toBe(false);
  });

  test("off posts it off for an HTTP, TCP or DNS monitor, and on posts nothing, since on is the default", () => {
    for (const fields of [
      {},
      { host: "db.raaqeb.dev", port: "5432", type: "tcp" },
      { dnsName: "raaqeb.dev", type: "dns" },
    ] as const) {
      const off = inputOf(typed({ ...fields, domainExpiry: false }));
      expect(off.ok && off.input.config).toMatchObject({ domainExpiry: false });
      const on = inputOf(typed({ ...fields, domainExpiry: true }));
      expect(postedOf(on).config).not.toHaveProperty("domainExpiry");
    }
  });

  test("another check type posts no option, whatever the switch held", () => {
    const parsed = inputOf(
      typed({
        connectionUrl: "postgres://u:p@127.0.0.1:1/app",
        domainExpiry: false,
        type: "postgres",
      })
    );
    expect(postedOf(parsed).config).not.toHaveProperty("domainExpiry");
  });

  test("the host whose registration is read is the typed URL's, TCP host or DNS name, in lower case", () => {
    expect(
      registrationHostOf(typed({ url: "https://Status.Raaqeb.DEV/health" }))
    ).toBe("status.raaqeb.dev");
    expect(
      registrationHostOf(typed({ host: "db.raaqeb.dev", type: "tcp" }))
    ).toBe("db.raaqeb.dev");
    expect(
      registrationHostOf(typed({ dnsName: "raaqeb.dev.", type: "dns" }))
    ).toBe("raaqeb.dev");
  });

  test("the host is read whatever the switch holds, so the switch can say why it is greyed", () => {
    expect(
      registrationHostOf(
        typed({ domainExpiry: false, url: "https://raaqeb.dev/" })
      )
    ).toBe("raaqeb.dev");
  });

  test("an IP address, a reserved name, an address that is not one yet, or another check type has no host", () => {
    for (const draft of [
      typed({ url: "http://192.0.2.10/" }),
      typed({ url: "https://api.example.test/" }),
      typed({ url: "https://" }),
      typed({ url: "" }),
      typed({ host: "", type: "tcp" }),
      typed({ type: "heartbeat" }),
    ]) {
      expect(registrationHostOf(draft)).toBeUndefined();
    }
  });
});

describe("edge cases of the posted input", () => {
  test("the certificate expiry option posts no day count for an http address, which has no certificate", () => {
    const parsed = inputOf(
      typed({ tlsExpiry: true, tlsExpiryDays: "30", url: "http://x.test/" })
    );
    expect(parsed.ok && parsed.input.config.type).toBe("http");
    expect(postedOf(parsed).config).not.toHaveProperty("tlsExpiryDays");
  });

  test("numbers typed in Arabic-Indic digits are read as the same numbers", () => {
    const parsed = inputOf(
      typed({
        ownRetention: true,
        retentionDays: "۳۰",
        retries: "٣",
        timeoutSeconds: "١٥",
      })
    );
    if (!parsed.ok) {
      throw new Error(JSON.stringify(parsed.errors));
    }
    expect(parsed.input.retries).toBe(3);
    expect(parsed.input.timeoutMs).toBe(15_000);
    expect(parsed.input.retentionDays).toBe(30);
  });

  test("more headers than allowed names the limit on the headers", () => {
    const headers = Array.from({ length: 21 }, (_, index) => ({
      key: `h${index}`,
      name: `X-H${index}`,
      storedName: undefined,
      value: "v",
    }));
    expect(errorsOf(typed({ headers }))["credentials.headers"]).toEqual({
      id: "monitor_error_too_many",
      values: { max: 20 },
    });
  });
});

describe("edge cases of the posted credentials, timeout and header names", () => {
  test("a TCP or DNS monitor posts no credentials, whatever the HTTP fields still hold", () => {
    const withSecrets = typed({
      auth: "bearer",
      headers: [{ key: "h", name: "X-A", storedName: undefined, value: "v" }],
      token: "abc",
    });
    const tcp = inputOf({
      ...withSecrets,
      host: "db",
      port: "5432",
      type: "tcp",
    });
    expect(tcp.ok && tcp.input.credentials).toBe(undefined);
    const dns = inputOf({
      ...withSecrets,
      dnsName: "example.test",
      type: "dns",
    });
    expect(dns.ok && dns.input.credentials).toBe(undefined);
  });

  test("a stored timeout that is not whole seconds round-trips, and the timeout takes a decimal number of seconds", () => {
    const parsed = inputOf(
      draftOf(monitorOf({ ...tcpFields, timeoutMs: 2500 }), noCredentials)
    );
    expect(parsed.ok && parsed.input.timeoutMs).toBe(2500);
    const typedDecimal = inputOf(typed({ timeoutSeconds: "1.5" }));
    expect(typedDecimal.ok && typedDecimal.input.timeoutMs).toBe(1500);
    const arabicDecimal = inputOf(typed({ timeoutSeconds: "٢٫٥" }));
    expect(arabicDecimal.ok && arabicDecimal.input.timeoutMs).toBe(2500);
    expect(errorsOf(typed({ timeoutSeconds: "abc" })).timeoutMs?.id).toBe(
      "monitor_error_number"
    );
  });

  test("a stored header renamed with its value left empty asks for the value, since the kept one belongs to the old name", () => {
    const draft = draftOf(monitorOf(httpFields), {
      auth: undefined,
      headers: [{ name: "X-Api-Key" }],
      url: false,
    });
    const renamed = withField(draft, "headers.0.name", "X-Other");
    expect(errorsOf(renamed)["credentials.headers.0.value"]?.id).toBe(
      "monitor_error_required"
    );
    const recased = inputOf(withField(draft, "headers.0.name", "x-api-key"));
    expect(recased.ok && recased.input.credentials?.headers).toEqual([
      { name: "x-api-key", value: undefined },
    ]);
  });

  describe("a stored secret at another address is asked for again", () => {
    const signIns: Record<string, CredentialsView["auth"]> = {
      password: { kind: "basic", user: "ops" },
      token: { kind: "bearer" },
      clientSecret: {
        clientId: "raaqeb",
        kind: "oauth2",
        method: "basic",
        tokenUrl: "https://idp.example.test/token",
      },
    };
    const storedWith = (auth: CredentialsView["auth"]) =>
      draftOf(
        monitorOf({
          ...httpFields,
          config: {
            assertions: [{ codes: ["2xx"], kind: "status" }],
            captureMode: "off",
            followRedirects: false,
            ignoreTlsErrors: false,
            method: "GET",
            proxy: "http://proxy.example.test:3128",
            type: "http",
            url: "https://api.example.test/health",
          },
        }),
        {
          auth,
          headers: [{ name: "X-Api-Key" }],
          proxyUser: "raaqeb",
          url: false,
        }
      );

    for (const [name, auth] of Object.entries(signIns)) {
      const draft = storedWith(auth);
      const required = (at: readonly string[]): FieldErrors =>
        Object.fromEntries(
          at.map((path) => [
            `credentials.${path}`,
            { id: "monitor_error_required" },
          ])
        );

      test(`${name}: the same host with another path keeps every one`, () => {
        const moved = { ...draft, url: "https://api.example.test/ready" };
        expect(inputOf(moved).ok).toBe(true);
      });

      test(`${name}: another host asks for the sign-in and the header`, () => {
        const moved = { ...draft, url: "https://other.example.test/health" };
        expect(errorsOf(moved)).toEqual(
          required([`auth.${name}`, "headers.0.value"])
        );
      });

      test(`${name}: another proxy asks for its password too`, () => {
        const moved = { ...draft, proxy: "http://other.example.test:3128" };
        expect(errorsOf(moved)).toEqual(
          required([`auth.${name}`, "headers.0.value", "proxyAuth.password"])
        );
      });
    }

    test("another token endpoint asks for the client secret alone", () => {
      const draft = storedWith(signIns.clientSecret);
      expect(
        errorsOf({ ...draft, oauthTokenUrl: "https://other.example.test/t" })
      ).toEqual({
        "credentials.auth.clientSecret": { id: "monitor_error_required" },
      });
    });
  });

  test("a bearer token outside Latin-1 is refused on the token field", () => {
    expect(
      errorsOf(typed({ auth: "bearer", token: "رمز" }))[
        "credentials.auth.token"
      ]?.id
    ).toBe("monitor_error_token");
  });
});

describe("edge cases of the posted basic user name and status set", () => {
  test("a basic user name of spaces only is required", () => {
    expect(
      errorsOf(typed({ auth: "basic", password: "p", user: "   " }))[
        "credentials.auth.user"
      ]?.id
    ).toBe("monitor_error_required");
  });

  test("a status set is split on Latin and Arabic commas, as the tags are", () => {
    const parsed = inputOf(
      typed({
        assertions: [{ ...newAssertion("status", "a"), codes: "2xx، 301" }],
      })
    );
    expect(parsed.ok && parsed.input.config).toMatchObject({
      assertions: [{ codes: ["2xx", "301"], kind: "status" }],
    });
  });
});

describe("a monitor's own retention in the draft", () => {
  test("the install default posts no retention and keeps the days typed for the monitor's own, which a switch back posts", () => {
    const own = typed({ ownRetention: true, retentionDays: "30" });
    const parsedOwn = inputOf(own);
    expect(parsedOwn.ok && parsedOwn.input.retentionDays).toBe(30);
    const followed = inputOf({ ...own, ownRetention: false });
    expect(followed.ok && followed.input.retentionDays).toBe(undefined);
    expect({ ...own, ownRetention: false }.retentionDays).toBe("30");
    expect(
      inputOf({ ...own, ownRetention: false, retentionDays: "0" }).ok
    ).toBe(true);
  });

  test("a stored monitor with its own retention opens with it chosen, one without opens on the default", () => {
    expect(draftOf(monitorOf(httpFields), noCredentials).ownRetention).toBe(
      true
    );
    expect(draftOf(monitorOf(tcpFields), noCredentials).ownRetention).toBe(
      false
    );
  });
});

const heartbeatFields: MonitorFields = {
  config: {
    graceMs: 900_000,
    maxRunMs: 2_700_000,
    schedule: { everyMs: 7_200_000, kind: "every" },
    type: "heartbeat",
  },
  description: "نسخة قاعدة البيانات",
  group: "الإنتاج",
  intervalMs: 60_000,
  name: "النسخ الاحتياطي",
  retries: 2,
  channels: [],
  events: [...monitorEventKinds],
  tags: ["ليلي"],
  timeoutMs: 10_000,
};

const cronFields: MonitorFields = {
  ...heartbeatFields,
  config: {
    schedule: { expression: "30 2 * * *", kind: "cron" },
    type: "heartbeat",
  },
};

/** A new heartbeat monitor's draft with some fields typed. */
const beating = (fields: Partial<MonitorDraft>): MonitorDraft =>
  typed({ type: "heartbeat", ...fields });

describe("the monitors a monitor depends on", () => {
  test("a new monitor depends on none, and ticking monitors posts the ones left ticked", () => {
    expect(postedOf(inputOf(typed({}))).dependsOn).toBeUndefined();
    const ticked = withDependency(
      withDependency(typed({}), "database", true),
      "gateway",
      true
    );
    expect(postedOf(inputOf(ticked)).dependsOn).toEqual([
      "database",
      "gateway",
    ]);
    expect(
      postedOf(inputOf(withDependency(ticked, "database", false))).dependsOn
    ).toEqual(["gateway"]);
  });

  test("more monitors than allowed are refused at the choice, naming the limit", () => {
    const ticked = Array.from({ length: 21 }, (_, index) => `m${index}`).reduce(
      (draft, id) => withDependency(draft, id, true),
      typed({})
    );
    expect(errorsOf(ticked).dependsOn).toEqual({
      id: "monitor_error_too_many",
      values: { max: 20 },
    });
  });

  test("an edit starts from the monitors it depends on", () => {
    expect(
      draftOf(
        monitorOf({ ...httpFields, dependsOn: ["database"] }),
        noCredentials
      ).dependsOn
    ).toEqual(["database"]);
  });
});

describe("an external alert monitor's fields", () => {
  test("a new one posts Axiom's paths and values, the default schedule and no credentials", () => {
    const posted = postedOf(inputOf(typed({ type: "webhook" })));
    expect(posted.config).toEqual({
      downValues: ["Open"],
      keyPath: "event.monitorID",
      messagePaths: ["event.title", "event.description"],
      statePath: "action",
      type: "webhook",
      upValues: ["Closed"],
    });
    expect(posted).toMatchObject({ intervalMs: 60_000, retries: 2 });
    expect(posted.credentials).toEqual({ headers: [] });
  });

  test("choosing a tool fills its paths, Other keeps them, and an empty key path posts none", () => {
    const grafana = withField(
      typed({ type: "webhook" }),
      "webhookTool",
      "grafana"
    );
    expect(postedOf(inputOf(grafana)).config).toMatchObject({
      downValues: ["firing"],
      keyPath: "groupKey",
      statePath: "status",
      upValues: ["resolved"],
    });
    const other = withField(
      withField(grafana, "webhookTool", "other"),
      "downValues",
      "firing, ALERTING"
    );
    expect(other.statePath).toBe("status");
    expect(
      postedOf(inputOf({ ...other, keyPath: " ", messagePaths: "" })).config
    ).toEqual({
      downValues: ["firing", "ALERTING"],
      messagePaths: [],
      statePath: "status",
      type: "webhook",
      upValues: ["resolved"],
    });
  });

  test("a stored monitor opens under the tool its paths are, or under Other", () => {
    const toolOf = (keyPath: string) =>
      draftOf(
        monitorOf({
          ...heartbeatFields,
          config: {
            downValues: ["firing"],
            keyPath,
            messagePaths: ["title"],
            statePath: "status",
            type: "webhook",
            upValues: ["resolved"],
          },
        }),
        noCredentials
      ).webhookTool;
    expect(toolOf("groupKey")).toBe("grafana");
    expect(toolOf("alerts[0].fingerprint")).toBe("other");
  });

  test("an unreadable path, a missing value and a header's left-out secret are refused on their fields", () => {
    const errors = errorsOf(
      typed({
        downValues: "",
        headers: [
          { key: "h0", name: "X-Secret", storedName: undefined, value: "" },
        ],
        messagePaths: "event.title, items[*].name",
        statePath: "a..b",
        type: "webhook",
        webhookTool: "other",
      })
    );
    expect(errors["config.statePath"]?.id).toBe("monitor_error_json_path");
    expect(errors["config.messagePaths"]?.id).toBe("monitor_error_json_path");
    expect(errors["config.downValues"]).toBeDefined();
    expect(errors["credentials.headers.0.value"]?.id).toBe(
      "monitor_error_required"
    );
  });

  test("a value typed as both open and closed is refused on the closed values, saying why", () => {
    const errors = errorsOf(
      typed({
        downValues: "Open, closed",
        type: "webhook",
        upValues: "Closed",
        webhookTool: "other",
      })
    );
    expect(errors["config.upValues"]?.id).toBe("monitor_error_state_values");
  });

  test("the headers a call must carry are posted as credentials, a stored value left empty kept", () => {
    const posted = postedOf(
      inputOf(
        typed({
          auth: "bearer",
          headers: [
            {
              key: "h0",
              name: "X-Raaqeb-Secret",
              storedName: "X-Raaqeb-Secret",
              value: "",
            },
          ],
          token: "an HTTP monitor's, typed before the type changed",
          type: "webhook",
        })
      )
    );
    expect(posted.credentials).toEqual({
      headers: [{ name: "X-Raaqeb-Secret" }],
    });
  });
});

describe("a duplicate's draft", () => {
  const notified: Partial<MonitorFields> = {
    channels: ["c1", "c2"],
    events: ["down", "recovered"],
    reminderMs: 600_000,
  };
  for (const [name, fields] of [
    ["HTTP", httpFields],
    ["TCP", tcpFields],
    ["DNS", dnsFields],
    ["heartbeat", heartbeatFields],
    ["cron heartbeat", cronFields],
  ] as const) {
    test(`${name}: a duplicate posts every field of the original under its new name, and no credentials`, () => {
      const original = monitorOf({ ...fields, ...notified });
      const parsed = inputOf(copyDraftOf(original, "نسخة من الأصل"));
      if (!parsed.ok) {
        throw new Error(JSON.stringify(parsed.errors));
      }
      const { credentials, ...rest } = parsed.input;
      expect(rest).toEqual({
        ...fields,
        ...notified,
        name: "نسخة من الأصل",
      });
      expect(credentials).toEqual(
        fields.config.type === "http" ? { headers: [] } : undefined
      );
    });
  }

  test("a duplicate keeps no stored secret and asks for no new heartbeat URL", () => {
    const draft = copyDraftOf(monitorOf(heartbeatFields), "نسخة");
    expect(draft.storedAuth).toBe(undefined);
    expect(draft.headers).toEqual([]);
    expect(draft.renewHeartbeatUrl).toBe(false);
  });
});

describe("a heartbeat monitor's fields", () => {
  test("the form offers heartbeat among the check types, and a new heartbeat expects one every hour with the default grace", () => {
    const draft = withField(
      draftOf(undefined, noCredentials),
      "type",
      "heartbeat"
    );
    expect(draft.type).toBe("heartbeat");
    expect(draft.scheduleKind).toBe("every");
    expect([draft.every, draft.everyUnit]).toEqual(["1", "hours"]);
    expect(draft.grace).toBe("");
    expect(draft.cron).toBe("");
    expect(draft.renewHeartbeatUrl).toBe(false);
  });

  for (const [name, fields] of [
    ["every N", heartbeatFields],
    ["cron", cronFields],
  ] as const) {
    test(`${name}: the draft of a stored heartbeat monitor posts its fields unchanged`, () => {
      const parsed = inputOf(draftOf(monitorOf(fields), noCredentials));
      if (!parsed.ok) {
        throw new Error(JSON.stringify(parsed.errors));
      }
      const { credentials, ...rest } = parsed.input;
      expect(rest).toEqual(fields);
      expect(credentials).toBe(undefined);
    });
  }

  test("a stored period and grace open in the largest unit that holds them whole", () => {
    const draft = draftOf(monitorOf(heartbeatFields), noCredentials);
    expect([draft.every, draft.everyUnit]).toEqual(["2", "hours"]);
    expect([draft.grace, draft.graceUnit]).toEqual(["15", "minutes"]);
    expect(durationDraft(90_000)).toEqual({ amount: "90", unit: "seconds" });
    expect(durationDraft(5_400_000)).toEqual({ amount: "90", unit: "minutes" });
    expect(durationDraft(3 * 86_400_000)).toEqual({
      amount: "3",
      unit: "days",
    });
  });

  test("the period is posted in milliseconds from its unit, and an empty grace posts none", () => {
    const parsed = inputOf(
      beating({ every: "3", everyUnit: "days", grace: "" })
    );
    expect(parsed.ok && parsed.input.config).toEqual({
      schedule: { everyMs: 3 * 86_400_000, kind: "every" },
      type: "heartbeat",
    });
    const graced = inputOf(
      beating({
        every: "45",
        everyUnit: "seconds",
        grace: "2",
        graceUnit: "hours",
      })
    );
    expect(graced.ok && graced.input.config).toEqual({
      graceMs: 7_200_000,
      schedule: { everyMs: 45_000, kind: "every" },
      type: "heartbeat",
    });
  });

  test("the cron choice posts the expression, trimmed, and not the period", () => {
    const parsed = inputOf(
      beating({ cron: " 0 3 * * * ", every: "", scheduleKind: "cron" })
    );
    expect(parsed.ok && parsed.input.config).toEqual({
      schedule: { expression: "0 3 * * *", kind: "cron" },
      type: "heartbeat",
    });
  });

  test("a heartbeat monitor posts the default interval, timeout and retries and no threshold or credentials, whatever the other types' fields hold", () => {
    const parsed = inputOf(
      beating({
        auth: "bearer",
        degradedMs: "400",
        intervalMs: 300_000,
        retries: "7",
        timeoutSeconds: "30",
        token: "secret",
      })
    );
    if (!parsed.ok) {
      throw new Error(JSON.stringify(parsed.errors));
    }
    expect(parsed.input).toMatchObject({
      intervalMs: 60_000,
      retries: 2,
      timeoutMs: 10_000,
    });
    expect(parsed.input.degradedMs).toBe(undefined);
    expect(parsed.input.credentials).toBe(undefined);
  });

  test("a period outside 20 seconds to 30 days, or not a whole number, is refused on the period", () => {
    expect(errorsOf(beating({ every: "10", everyUnit: "seconds" }))).toEqual({
      "config.schedule.everyMs": { id: "monitor_error_period" },
    });
    expect(errorsOf(beating({ every: "31", everyUnit: "days" }))).toEqual({
      "config.schedule.everyMs": { id: "monitor_error_period" },
    });
    expect(errorsOf(beating({ every: "1.5" }))).toEqual({
      "config.schedule.everyMs": { id: "monitor_error_whole_number" },
    });
    expect(errorsOf(beating({ every: "" }))).toEqual({
      "config.schedule.everyMs": { id: "monitor_error_required" },
    });
  });

  test("a grace period longer than 30 days, or zero, is refused on the grace period", () => {
    expect(errorsOf(beating({ grace: "31", graceUnit: "days" }))).toEqual({
      "config.graceMs": { id: "monitor_error_grace" },
    });
    expect(errorsOf(beating({ grace: "0" }))).toEqual({
      "config.graceMs": { id: "monitor_error_grace" },
    });
  });

  test("a negative period or grace period is refused by its range, not as a number that is not whole", () => {
    expect(errorsOf(beating({ every: "-5" }))).toEqual({
      "config.schedule.everyMs": { id: "monitor_error_period" },
    });
    expect(errorsOf(beating({ grace: "-5" }))).toEqual({
      "config.graceMs": { id: "monitor_error_grace" },
    });
  });

  test("an empty cron expression is required and one Bun's grammar does not read is refused with its own message", () => {
    expect(errorsOf(beating({ cron: "", scheduleKind: "cron" }))).toEqual({
      "config.schedule.expression": { id: "monitor_error_required" },
    });
    expect(
      errorsOf(beating({ cron: "every night", scheduleKind: "cron" }))
    ).toEqual({ "config.schedule.expression": { id: "monitor_error_cron" } });
  });

  test("a cron expression Bun cannot read, or one that never fires, is refused on its field before the server sees it", () => {
    for (const cron of ["*/128 * * * *", "0 0 30 2 *"]) {
      expect(errorsOf(beating({ cron, scheduleKind: "cron" }))).toEqual({
        "config.schedule.expression": { id: "monitor_error_cron" },
      });
    }
  });

  test("the schedule's choices and units are taken by name, and one the form does not have changes nothing", () => {
    const draft = beating({});
    expect(withField(draft, "scheduleKind", "cron").scheduleKind).toBe("cron");
    expect(withField(draft, "everyUnit", "days").everyUnit).toBe("days");
    expect(withField(draft, "graceUnit", "seconds").graceUnit).toBe("seconds");
    expect(withField(draft, "cron", "@daily").cron).toBe("@daily");
    expect(withField(draft, "every", "5").every).toBe("5");
    expect(withField(draft, "grace", "9").grace).toBe("9");
    expect(withField(draft, "scheduleKind", "sometimes")).toBe(draft);
    expect(withField(draft, "everyUnit", "weeks")).toBe(draft);
  });

  test("a period typed in Arabic-Indic digits is read as the same number", () => {
    const parsed = inputOf(beating({ every: "٣", everyUnit: "hours" }));
    expect(parsed.ok && parsed.input.config).toEqual({
      schedule: { everyMs: 3 * 3_600_000, kind: "every" },
      type: "heartbeat",
    });
  });
});

describe("the line a job runs", () => {
  test("calls the URL with curl, failing on an error status, quiet otherwise, retrying, within ten seconds", () => {
    expect(curlLine("https://status.example.test/api/heartbeat/abc")).toBe(
      "curl -fsS -m 10 --retry 5 --retry-connrefused -o /dev/null https://status.example.test/api/heartbeat/abc"
    );
  });
});

describe("the channels a monitor selects", () => {
  const choices = [
    {
      appliesToNew: true,
      events: ["down"],
      id: "c1",
      name: "ops",
      type: "webhook",
    },
    {
      appliesToNew: false,
      events: ["down"],
      id: "c2",
      name: "night",
      type: "webhook",
    },
    {
      appliesToNew: true,
      events: ["down"],
      id: "c3",
      name: "all",
      type: "webhook",
    },
  ] as const;

  test("a new monitor starts with the channels that apply to new monitors", () => {
    expect(draftOf(undefined, noCredentials, choices).channels).toEqual([
      "c1",
      "c3",
    ]);
    expect(draftOf(undefined, noCredentials).channels).toEqual([]);
  });

  test("a stored monitor starts with the channels it selects, whatever the flag says", () => {
    const monitor = monitorOf({ ...tcpFields, channels: ["c2"] });
    expect(draftOf(monitor, noCredentials, choices).channels).toEqual(["c2"]);
  });

  test("selecting and clearing a channel keeps the list's order, once each", () => {
    const draft = draftOf(undefined, noCredentials, choices);
    const withNight = withChannel(draft, choices, "c2", true);
    expect(withNight.channels).toEqual(["c1", "c2", "c3"]);
    expect(withChannel(withNight, choices, "c2", true).channels).toEqual([
      "c1",
      "c2",
      "c3",
    ]);
    expect(withChannel(withNight, choices, "c1", false).channels).toEqual([
      "c2",
      "c3",
    ]);
    expect(withChannel(draft, choices, "unknown", true).channels).toEqual([
      "c1",
      "c3",
    ]);
  });

  test("the posted input carries the selection", () => {
    const draft = withChannel(
      typed({ url: "https://example.test/" }),
      choices,
      "c2",
      true
    );
    const parsed = inputOf(draft);
    expect(parsed.ok && parsed.input.channels).toEqual(["c2"]);
  });
});

describe("the monitor's events and reminder in the form", () => {
  test("a new monitor's draft has all five events on and the reminder off, ready at one hour", () => {
    const draft = draftOf(undefined, noCredentials);
    expect(draft.events).toEqual([...monitorEventKinds]);
    expect(draft.reminder).toBe(false);
    expect(draft.reminderMs).toBe(3_600_000);
  });

  test("a stored monitor's events and reminder round-trip", () => {
    const fields: MonitorFields = {
      ...tcpFields,
      events: ["down", "recovered"],
      reminderMs: 900_000,
    };
    const draft = draftOf(monitorOf(fields), noCredentials);
    expect(draft.events).toEqual(["down", "recovered"]);
    expect(draft.reminder).toBe(true);
    expect(draft.reminderMs).toBe(900_000);
    const parsed = inputOf(draft);
    expect(parsed.ok && parsed.input.events).toEqual(["down", "recovered"]);
    expect(parsed.ok && parsed.input.reminderMs).toBe(900_000);
  });

  test("the reminder switched off posts no interval, and keeps the one chosen for when it is switched on again", () => {
    const off = typed({ reminder: false, reminderMs: 900_000 });
    const parsed = inputOf(off);
    expect(parsed.ok && parsed.input.reminderMs).toBe(undefined);
    expect(off.reminderMs).toBe(900_000);
    const on = inputOf({ ...off, reminder: true });
    expect(on.ok && on.input.reminderMs).toBe(900_000);
  });

  test("an event switched off leaves the list and one switched on joins it in the canonical order", () => {
    const draft = typed({});
    const without = withEvent(draft, "down", false);
    expect(without.events).toEqual([
      "recovered",
      "degraded_started",
      "degraded_ended",
      "certificate_expiring",
      "domain_expiring",
    ]);
    expect(withEvent(without, "down", true).events).toEqual([
      ...monitorEventKinds,
    ]);
    expect(withEvent(draft, "down", true).events).toEqual([
      ...monitorEventKinds,
    ]);
  });

  test("the reminder's interval is chosen from 5 minutes to 24 hours, as a number of milliseconds", () => {
    expect(reminderChoicesMs[0]).toBe(300_000);
    expect(reminderChoicesMs.at(-1)).toBe(86_400_000);
    expect(reminderChoicesMs).toContain(3_600_000);
    expect(withField(typed({}), "reminderMs", "900000").reminderMs).toBe(
      900_000
    );
  });
});

describe("edges of the events and reminder in the form", () => {
  test("a reminder repeats the down notification, so with the down event off it posts no interval", () => {
    const parsed = inputOf(
      typed({ events: ["recovered"], reminder: true, reminderMs: 900_000 })
    );
    expect(parsed.ok && parsed.input.reminderMs).toBe(undefined);
  });

  test("a stored monitor with every event off reads back with none, not the defaults", () => {
    const draft = draftOf(
      monitorOf({ ...tcpFields, events: [] }),
      noCredentials
    );
    expect(draft.events).toEqual([]);
    const parsed = inputOf(draft);
    expect(parsed.ok && parsed.input.events).toEqual([]);
  });
});

describe("an HTTP monitor's own proxy in the draft", () => {
  const proxy = "http://proxy.example.test:3128";
  const proxied: MonitorFields = {
    ...httpFields,
    config: {
      assertions: [{ codes: ["2xx"], kind: "status" }],
      captureMode: "off",
      followRedirects: true,
      ignoreTlsErrors: false,
      method: "GET",
      proxy,
      type: "http",
      url: "https://api.example.test/health",
    },
  };

  test("a new monitor has none, and posts neither a proxy nor its credentials", () => {
    const draft = draftOf(undefined, noCredentials);
    expect([draft.proxy, draft.proxyUser, draft.proxyPassword]).toEqual([
      "",
      "",
      "",
    ]);
    const parsed = inputOf(typed({}));
    expect(postedOf(parsed).config).not.toHaveProperty("proxy");
    expect(parsed.ok && parsed.input.credentials).toEqual({ headers: [] });
  });

  test("a stored proxy comes back as its address and its user name, the password left out so the server keeps it", () => {
    const view: CredentialsView = {
      auth: undefined,
      headers: [],
      proxyUser: "ops",
      url: false,
    };
    const draft = draftOf(monitorOf(proxied), view);
    expect([draft.proxy, draft.proxyUser, draft.proxyPassword]).toEqual([
      proxy,
      "ops",
      "",
    ]);
    const parsed = inputOf(draft);
    expect(parsed.ok && parsed.input.config).toMatchObject({ proxy });
    expect(parsed.ok && parsed.input.credentials).toEqual({
      headers: [],
      proxyAuth: { user: "ops" },
    });
  });

  test("a typed address, user name and password are posted, the address trimmed", () => {
    const parsed = inputOf(
      typed({
        proxy: `  ${proxy}  `,
        proxyPassword: "pässword",
        proxyUser: "ops",
      })
    );
    expect(parsed.ok && parsed.input.config).toMatchObject({ proxy });
    expect(parsed.ok && parsed.input.credentials).toEqual({
      headers: [],
      proxyAuth: { password: "pässword", user: "ops" },
    });
  });

  test("an address alone posts no credentials, and a password typed new is posted even empty beside a user name", () => {
    const alone = inputOf(typed({ proxy }));
    expect(alone.ok && alone.input.credentials).toEqual({ headers: [] });
    const empty = inputOf(typed({ proxy, proxyUser: "ops" }));
    expect(empty.ok && empty.input.credentials).toEqual({
      headers: [],
      proxyAuth: { password: "", user: "ops" },
    });
  });

  test("an emptied address drops the proxy and whatever user name and password the fields still hold", () => {
    const parsed = inputOf(
      typed({ proxy: "  ", proxyPassword: "pw", proxyUser: "ops" })
    );
    expect(postedOf(parsed).config).not.toHaveProperty("proxy");
    expect(parsed.ok && parsed.input.credentials).toEqual({ headers: [] });
  });

  test("a stored authentication, proxy sign-in and header taken out of the form are posted as cleared", () => {
    const draft = draftOf(monitorOf(proxied), {
      auth: { kind: "basic", user: "ops" },
      headers: [{ name: "X-Api-Key" }],
      proxyUser: "ops",
      url: false,
    });
    const parsed = inputOf({
      ...draft,
      auth: "none",
      headers: [],
      proxyUser: "",
    });
    expect(parsed.ok && parsed.input.credentials).toEqual({
      auth: null,
      headers: [],
      proxyAuth: null,
    });
  });

  test("the proxy's credentials ride beside the authentication and the headers", () => {
    const parsed = inputOf(
      typed({
        auth: "bearer",
        proxy,
        proxyPassword: "pw",
        proxyUser: "ops",
        token: "t",
      })
    );
    expect(parsed.ok && parsed.input.credentials).toEqual({
      auth: { kind: "bearer", token: "t" },
      headers: [],
      proxyAuth: { password: "pw", user: "ops" },
    });
  });

  test("a password with no user name is refused on the user name", () => {
    expect(errorsOf(typed({ proxy, proxyPassword: "pw" }))).toMatchObject({
      "credentials.proxyAuth.user": { id: "monitor_error_required" },
    });
  });

  test("an address that is no http or https URL, or that carries a user name, is refused with its own message", () => {
    expect(
      errorsOf(typed({ proxy: "socks5://proxy.example.test:1080" }))
    ).toMatchObject({ "config.proxy": { id: "monitor_error_proxy" } });
    expect(errorsOf(typed({ proxy: "proxy.example.test" }))).toMatchObject({
      "config.proxy": { id: "monitor_error_proxy" },
    });
    expect(
      errorsOf(typed({ proxy: "http://ops:pw@proxy.example.test" }))
    ).toMatchObject({
      "config.proxy": { id: "monitor_error_proxy_credentials" },
    });
  });

  test("a user name with a colon is refused where it was typed", () => {
    expect(
      errorsOf(typed({ proxy, proxyPassword: "pw", proxyUser: "a:b" }))
    ).toMatchObject({
      "credentials.proxyAuth.user": { id: "monitor_error_user" },
    });
  });

  test("only an HTTP monitor posts one: a TCP monitor drops what the fields still hold", () => {
    const tcp = inputOf({
      ...draftOf(monitorOf(tcpFields), noCredentials),
      proxy,
      proxyPassword: "pw",
      proxyUser: "ops",
    });
    expect(postedOf(tcp).config).not.toHaveProperty("proxy");
    expect(tcp.ok && tcp.input.credentials).toBe(undefined);
  });

  test("a duplicate keeps the address and asks for the user name and password again", () => {
    const draft = copyDraftOf(monitorOf(proxied), "نسخة");
    expect([draft.proxy, draft.proxyUser, draft.proxyPassword]).toEqual([
      proxy,
      "",
      "",
    ]);
  });

  test("the fields take what was typed", () => {
    const draft = [
      ["proxy", proxy],
      ["proxyUser", "ops"],
      ["proxyPassword", "pw"],
    ].reduce(
      (current, [name, value]) => withField(current, name ?? "", value ?? ""),
      draftOf(undefined, noCredentials)
    );
    expect([draft.proxy, draft.proxyUser, draft.proxyPassword]).toEqual([
      proxy,
      "ops",
      "pw",
    ]);
  });
});

describe("a monitor's locations in the form", () => {
  const probe = "0199f0aa-0000-7000-8000-000000000001";
  const posted = (draft: MonitorDraft) => {
    const parsed = inputOf(draft);
    if (!parsed.ok) {
      throw new Error(JSON.stringify(parsed.errors));
    }
    return parsed.input;
  };

  test("a new monitor is checked from the main location alone, needing one confirmation and sharing nothing", () => {
    const draft = draftOf(undefined, noCredentials);
    expect(draft.locations).toEqual(["main"]);
    expect(draft.confirmations).toBe(1);
    expect(draft.shareCredentials).toBe(false);
    const input = posted(typed({}));
    expect(input.locations).toBeUndefined();
    expect(input.confirmations).toBeUndefined();
    expect(input.shareCredentials).toBeUndefined();
  });

  test("an edit starts from the monitor's own locations", () => {
    const draft = draftOf(
      monitorOf({
        ...httpFields,
        confirmations: 2,
        locations: ["main", probe],
        shareCredentials: true,
      }),
      noCredentials
    );
    expect(draft.locations).toEqual(["main", probe]);
    expect(draft.confirmations).toBe(2);
    expect(draft.shareCredentials).toBe(true);
  });

  test("a probe ticked posts the locations, the confirmation count and the sharing", () => {
    const input = posted(
      typed({
        confirmations: 2,
        locations: ["main", probe],
        shareCredentials: true,
      })
    );
    expect(input.locations).toEqual(["main", probe]);
    expect(input.confirmations).toBe(2);
    expect(input.shareCredentials).toBe(true);
  });

  test("a confirmation count above the locations ticked posts as every one of them", () => {
    expect(
      posted(typed({ confirmations: 3, locations: [probe] })).confirmations
    ).toBeUndefined();
    expect(
      posted(typed({ confirmations: 3, locations: ["main", probe] }))
        .confirmations
    ).toBe(2);
  });

  test("sharing is posted only once a probe is ticked", () => {
    expect(
      posted(typed({ shareCredentials: true })).shareCredentials
    ).toBeUndefined();
    expect(
      posted(typed({ locations: [probe], shareCredentials: true }))
        .shareCredentials
    ).toBe(true);
  });

  test("a check type no probe runs posts the main location alone, and the draft keeps the probes for a type that can", () => {
    const draft = typed({
      container: "web",
      locations: ["main", probe],
      type: "docker",
    });
    expect(posted(draft).locations).toBeUndefined();
    expect(draft.locations).toEqual(["main", probe]);
  });

  test("a location ticked joins the monitor's, untick leaves it, and the count is a choice", () => {
    const ticked = withLocation(typed({}), probe, true);
    expect(ticked.locations).toEqual(["main", probe]);
    expect(withLocation(ticked, probe, true).locations).toEqual([
      "main",
      probe,
    ]);
    expect(withLocation(ticked, "main", false).locations).toEqual([probe]);
    // A deleted probe leaves the other locations as they are, or the main one in its place.
    expect(withoutChoice(ticked, probe).locations).toEqual(["main"]);
    const alone = withLocation(ticked, "main", false);
    expect(withoutChoice(alone, probe).locations).toEqual(["main"]);
    expect(withoutChoice(alone, "a channel").locations).toEqual([probe]);
    expect(withField(ticked, "confirmations", "2").confirmations).toBe(2);
    expect(withField(ticked, "confirmations", "x").confirmations).toBe(1);
  });

  test("a monitor with no location ticked is refused on the locations", () => {
    expect(errorsOf(typed({ locations: [] })).locations).toEqual({
      id: "monitor_error_locations_none",
    });
  });

  test("a database monitor checked from a probe without sharing is refused on the switch", () => {
    expect(
      errorsOf(
        typed({
          connectionUrl: "postgres://raaqeb:secret@db.example.test/raaqeb",
          locations: ["main", probe],
          type: "postgres",
        })
      ).shareCredentials
    ).toEqual({ id: "monitor_error_share_credentials" });
  });
});

describe("an HTTP monitor's client certificate in the draft", () => {
  const cert = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
  const key = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----";
  const withCertificate: MonitorFields = {
    ...httpFields,
    config: {
      assertions: [{ codes: ["2xx"], kind: "status" }],
      caCertificates: cert,
      captureMode: "off",
      clientCertificate: cert,
      followRedirects: true,
      ignoreTlsErrors: false,
      method: "GET",
      type: "http",
      url: "https://api.example.test/health",
    },
  };

  test("a new monitor has none, and posts neither a certificate nor a key", () => {
    const draft = draftOf(undefined, noCredentials);
    expect([
      draft.clientCertificate,
      draft.clientKey,
      draft.clientPassphrase,
      draft.caCertificates,
    ]).toEqual(["", "", "", ""]);
    const parsed = inputOf(typed({}));
    expect(postedOf(parsed).config).not.toHaveProperty("clientCertificate");
    expect(postedOf(parsed).config).not.toHaveProperty("caCertificates");
    expect(parsed.ok && parsed.input.credentials).toEqual({ headers: [] });
  });

  test("a stored certificate and CA bundle come back as text, the key and passphrase left out so the server keeps them", () => {
    const view: CredentialsView = {
      auth: undefined,
      clientKey: true,
      headers: [],
      url: false,
    };
    const draft = draftOf(monitorOf(withCertificate), view);
    expect([draft.clientCertificate, draft.caCertificates]).toEqual([
      cert,
      cert,
    ]);
    expect([draft.clientKey, draft.clientPassphrase]).toEqual(["", ""]);
    expect(draft.storedClientKey).toBe(true);
    const parsed = inputOf(draft);
    expect(parsed.ok && parsed.input.config).toMatchObject({
      caCertificates: cert,
      clientCertificate: cert,
    });
    expect(parsed.ok && parsed.input.credentials).toEqual({
      clientKey: {},
      headers: [],
    });
  });

  test("a typed certificate, key and passphrase are posted, the certificate trimmed", () => {
    const parsed = inputOf(
      typed({
        clientCertificate: `\n${cert}\n\n`,
        clientKey: key,
        clientPassphrase: "pässphrase",
      })
    );
    expect(parsed.ok && parsed.input.config).toMatchObject({
      clientCertificate: cert,
    });
    expect(parsed.ok && parsed.input.credentials).toEqual({
      clientKey: { key, passphrase: "pässphrase" },
      headers: [],
    });
  });

  test("a typed passphrase with no key typed and none stored is refused", () => {
    const parsed = inputOf(
      typed({ clientCertificate: cert, clientPassphrase: "new" })
    );
    expect(parsed.ok).toBe(false);
  });

  test("a typed passphrase beside a kept key is posted alone", () => {
    const parsed = inputOf(
      typed({
        clientCertificate: cert,
        clientPassphrase: "new",
        storedClientKey: true,
      })
    );
    expect(parsed.ok && parsed.input.credentials).toEqual({
      clientKey: { passphrase: "new" },
      headers: [],
    });
  });

  test("a certificate with no key typed and none stored is refused on the key field", () => {
    const parsed = inputOf(typed({ clientCertificate: cert }));
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && Object.keys(parsed.errors)).toContain(
      "credentials.clientKey.key"
    );
  });

  test("an emptied certificate drops the key and whatever the key fields still hold", () => {
    const parsed = inputOf(
      typed({
        clientCertificate: "  ",
        clientKey: key,
        clientPassphrase: "pw",
        storedClientKey: true,
      })
    );
    expect(postedOf(parsed).config).not.toHaveProperty("clientCertificate");
    expect(parsed.ok && parsed.input.credentials).toEqual({ headers: [] });
  });

  test("a certificate on an http address is refused on the certificate field", () => {
    const parsed = inputOf(
      typed({
        clientCertificate: cert,
        clientKey: key,
        url: "http://api.example.test/",
      })
    );
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && Object.keys(parsed.errors)).toContain(
      "config.clientCertificate"
    );
  });
});

describe("an HTTP monitor's OAuth 2.0 client credentials in the draft", () => {
  const filled = {
    auth: "oauth2" as const,
    oauthAudience: " https://api.example.test ",
    oauthClientId: " raaqeb ",
    oauthClientSecret: "s3cret",
    oauthMethod: "body" as const,
    oauthScope: " read write ",
    oauthTokenUrl: " https://idp.example.test/token ",
  };

  test("a new monitor has none, and posts no OAuth credentials", () => {
    const draft = draftOf(undefined, noCredentials);
    expect([
      draft.oauthTokenUrl,
      draft.oauthClientId,
      draft.oauthClientSecret,
      draft.oauthScope,
      draft.oauthAudience,
      draft.oauthMethod,
    ]).toEqual(["", "", "", "", "", "basic"]);
    const parsed = inputOf(typed({}));
    expect(parsed.ok && parsed.input.credentials).toEqual({ headers: [] });
  });

  test("typed fields are posted trimmed, empty scope and audience left out", () => {
    const parsed = inputOf(typed(filled));
    expect(parsed.ok && parsed.input.credentials?.auth).toEqual({
      audience: "https://api.example.test",
      clientId: "raaqeb",
      clientSecret: "s3cret",
      kind: "oauth2",
      method: "body",
      scope: "read write",
      tokenUrl: "https://idp.example.test/token",
    });
    const bare = inputOf(
      typed({ ...filled, oauthAudience: " ", oauthScope: "" })
    );
    expect(bare.ok).toBe(true);
    expect(postedOf(bare).credentials?.auth).not.toHaveProperty("scope");
    expect(postedOf(bare).credentials?.auth).not.toHaveProperty("audience");
  });

  test("a stored grant comes back as its fields, the secret left out so the server keeps it", () => {
    const view: CredentialsView = {
      auth: {
        audience: "api",
        clientId: "raaqeb",
        kind: "oauth2",
        method: "body",
        scope: "read",
        tokenUrl: "https://idp.example.test/token",
      },
      headers: [],
      url: false,
    };
    const draft = draftOf(monitorOf(httpFields), view);
    expect(draft.auth).toBe("oauth2");
    expect(draft.storedAuth).toBe("oauth2");
    expect(draft.oauthClientSecret).toBe("");
    expect(draft.oauthMethod).toBe("body");
    const parsed = inputOf(draft);
    expect(parsed.ok && parsed.input.credentials?.auth).toEqual({
      audience: "api",
      clientId: "raaqeb",
      kind: "oauth2",
      method: "body",
      scope: "read",
      tokenUrl: "https://idp.example.test/token",
    });
  });

  test("a secret left empty with none stored is refused on the secret, and an empty client ID and token URL on their fields", () => {
    const errors = errorsOf(
      typed({
        ...filled,
        oauthClientSecret: "",
        oauthClientId: "",
        oauthTokenUrl: "",
      })
    );
    expect(Object.keys(errors)).toEqual(
      expect.arrayContaining([
        "credentials.auth.clientSecret",
        "credentials.auth.clientId",
        "credentials.auth.tokenUrl",
      ])
    );
  });

  test("a token URL that is not an http or https address is refused on its field with the address wording", () => {
    const errors = errorsOf(
      typed({ ...filled, oauthTokenUrl: "ftp://x.test" })
    );
    expect(errors["credentials.auth.tokenUrl"]?.id).toBe("monitor_error_url");
  });

  test("the method is one of the two the choice offers", () => {
    expect(withField(typed({}), "oauthMethod", "body").oauthMethod).toBe(
      "body"
    );
    expect(withField(typed({}), "oauthMethod", "header").oauthMethod).toBe(
      "basic"
    );
  });
});

describe("a custom CA or client certificate beside an https proxy in the draft", () => {
  const cert = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
  const key = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----";

  test("is refused on the CA and on the certificate with a line that says to use an http proxy or none", () => {
    const proxy = "https://proxy.example.test:8443";
    const ca = errorsOf(typed({ caCertificates: cert, proxy }));
    expect(ca["config.caCertificates"]?.id).toBe("monitor_error_tls_proxy");
    const client = errorsOf(
      typed({ clientCertificate: cert, clientKey: key, proxy })
    );
    expect(client["config.clientCertificate"]?.id).toBe(
      "monitor_error_tls_proxy"
    );
  });

  test("is fine beside an http proxy", () => {
    expect(
      inputOf(
        typed({
          caCertificates: cert,
          proxy: "http://proxy.example.test:3128",
        })
      ).ok
    ).toBe(true);
  });
});

/**
 * The management API over a real database, every answer held to the OpenAPI document. It calls the
 * built install, since the server functions exist only once Start compiles them: run
 * `bun run build` first, as the gate does.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import {
  type BuiltInstall,
  makeKey,
  startBuiltInstall,
} from "@/server/api/fixture.ts";
import { authEmailChannel } from "@/server/auth/mail.ts";
import { mutualTls } from "@/server/checks/mtls-fixture.ts";
import { openCredentials } from "@/server/monitors/credentials.ts";
import { sampleValues } from "@/server/notify/fixture.ts";
import { openSecrets } from "@/server/notify/secrets.ts";
import { hashProbeToken } from "@/server/probes/probes.ts";
import { publicAddress } from "@/server/settings/address.ts";
import { runSql } from "@/server/storage/fixture.ts";
import type { Storage } from "@/server/storage/storage.ts";
import {
  type ManagementOperation,
  type ManagementOperationName,
  managementOperations,
} from "@/shared/api/management.ts";
import { inlineSchemas, openApiDocument } from "@/shared/api/openapi.ts";
import { keyCan, type Role, roles } from "@/shared/domain/roles.ts";
import { type RuleCode, ruleCodes } from "@/shared/schemas/broken-rule.ts";
import { type ChannelType, channelTypes } from "@/shared/schemas/channel.ts";
import type { Check } from "@/shared/schemas/check.ts";
import type { HeartbeatFailure } from "@/shared/schemas/heartbeat.ts";
import { incidentCreateSchema } from "@/shared/schemas/incident.ts";
import { draftOfFragment } from "@/shared/schemas/incident-link.ts";
import type { CheckType } from "@/shared/schemas/monitor.ts";
import { monitorsFileMax } from "@/shared/schemas/monitors-file.ts";
import {
  defaultCustomization,
  type PageAccessMode,
} from "@/shared/schemas/page.ts";
import { reasons } from "@/shared/schemas/reason.ts";

/** What a call sends; a path parameter it leaves out is an id no record has. */
interface Call {
  readonly body?: unknown;
  readonly params?: Readonly<Record<string, string>>;
  /** By name, or as pairs where a name comes twice. */
  readonly query?: Record<string, string> | string[][];
  /** The body's text, for one that is not JSON. */
  readonly raw?: string;
}

/** A refused part of an input: its place and the code of the rule it broke. */
interface Named {
  readonly at: readonly (number | string)[];
  readonly code: RuleCode;
}

/** One refusal of an operation's own: a 409 with its reason unless it says otherwise. */
interface Refusal {
  readonly call: () => Promise<Call>;
  readonly differs?: Differences;
  /** The part of the input it names, where it names one. */
  readonly names?: Named;
  readonly reason: string;
  readonly status?: number;
}

/** How an answer is known to differ from what the document says, as `differences` writes it: a fix of either, or a second difference, fails the test. */
type Differences = readonly string[];

/** What an operation's tests need. */
interface Row {
  /** Makes the records an accepted call needs, and answers the call; `done` reads the database for what a call answered with no body changed. */
  readonly accepted: () => Promise<
    Call & { readonly done?: () => Promise<boolean> }
  >;
  readonly differs?: Differences;
  /** One fault in an accepted input, and the place and the rule the refusal names. */
  readonly invalid?: Call & Named;
  /** An accepted call whose answer has parts the first one's lacks, by what it reads. */
  readonly more?: Readonly<
    Record<string, { call: () => Promise<Call>; differs?: Differences }>
  >;
  /** Reasons that only two calls at the same moment get, which the module's own test shows. */
  readonly raced?: readonly string[];
  readonly refused?: readonly Refusal[];
  /** The call that names a record that does not exist, where that takes more than a made-up path. */
  readonly unknown?: Call;
}

const hour = 3_600_000;
const operations: [string, ManagementOperation][] =
  Object.entries(managementOperations);

let install: BuiltInstall;
let storage: Storage;
/** Where the tests' monitors and channels point, on this machine. */
let target: Bun.Server<undefined>;

beforeAll(async () => {
  install = await startBuiltInstall();
  ({ storage } = install);
  target = Bun.serve({
    fetch: () => new Response("hello"),
    hostname: "127.0.0.1",
    port: 0,
  });
});

afterAll(async () => {
  await install?.stop();
  await target?.stop(true);
});

const pathParameter = /\{(\w+)\}/g;

/** The operation called with the key, or with none. */
function send(
  { method, path }: ManagementOperation,
  { body, params = {}, query = {}, raw = JSON.stringify(body) }: Call,
  key: string | undefined
): Promise<Response> {
  const url = new URL(
    path.replaceAll(pathParameter, (_, name: string) =>
      encodeURIComponent(params[name] ?? "made-up")
    ),
    install.running.server.url
  );
  url.search = new URLSearchParams(query).toString();
  const headers = new Headers({ "content-type": "application/json" });
  if (key !== undefined) {
    headers.set("authorization", `Bearer ${key}`);
  }
  return fetch(url, { body: raw, headers, method: method.toUpperCase() });
}

/** What `use` does with a key of the role, gone after it: a key takes 120 calls at once, and an account holds 50 keys. */
async function withKey<Done>(
  role: Role,
  use: (key: string) => Promise<Done>,
  agent = false
): Promise<Done> {
  const key = await makeKey(storage, role, agent);
  const done = await use(key);
  await storage.apiKeys.revoke(key);
  return done;
}

/** The operation called with a key of the role for this call alone, or with none. */
const ask = (
  operation: ManagementOperation,
  call: Call,
  role: Role | undefined,
  agent = false
): Promise<Response> =>
  role === undefined
    ? send(operation, call, undefined)
    : withKey(role, (key) => send(operation, call, key), agent);

const withId = z.object({ id: z.string() });
const idOf = (record: unknown) => withId.parse(record).id;

/** A record made through the API, by its id. */
async function made(
  name: ManagementOperationName,
  body: unknown
): Promise<string> {
  const response = await ask(managementOperations[name], { body }, "owner");
  const answer = await response.json();
  if (!response.ok) {
    throw new Error(`${name} made nothing: ${JSON.stringify(answer)}`);
  }
  return idOf(answer);
}

const documented = z.object({
  responses: z.record(
    z.string(),
    z.object({
      content: z
        .object({
          "application/json": z.object({
            schema: z.record(z.string(), z.unknown()),
          }),
        })
        .optional(),
    })
  ),
});
const { paths } = inlineSchemas(openApiDocument());

/**
 * A schema of the document that takes the fields it names and no other. A
 * default goes: Zod would fill a missing field with it, and a field the
 * document requires must be in the answer.
 */
function closed(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(closed);
  }
  if (typeof schema !== "object" || schema === null) {
    return schema;
  }
  const {
    default: _,
    properties,
    ...rest
  } = z
    .looseObject({ properties: z.record(z.string(), z.unknown()).optional() })
    .parse(schema);
  return {
    ...(properties && {
      additionalProperties: false,
      properties: Object.fromEntries(
        Object.entries(properties).map(([name, each]) => [name, closed(each)])
      ),
    }),
    ...Object.fromEntries(
      Object.entries(rest).map(([keyword, each]) => [keyword, closed(each)])
    ),
  };
}

/** The statuses the document names for the operation, each with what its answer holds. */
const answersOf = ({ method, path }: ManagementOperation) =>
  documented.parse(z.record(z.string(), z.unknown()).parse(paths[path])[method])
    .responses;

const taking = z.object({
  requestBody: z.object({
    content: z.object({
      "application/json": z.object({ schema: z.looseObject({}) }),
    }),
  }),
});
/** The schema of the body the document says the operation takes. */
const requestOf = ({ method, path }: ManagementOperation) =>
  taking.parse(z.record(z.string(), z.unknown()).parse(paths[path])[method])
    .requestBody.content["application/json"].schema;

/** An issue in one line: where, what, and for a union each option's own issues. A list's index is a star, so one difference in every item is one. */
function lineOf(issue: z.core.$ZodIssue): string {
  const at = issue.path.map((key) => (typeof key === "number" ? "*" : key));
  const more = [
    ...(issue.code === "unrecognized_keys" ? issue.keys : []),
    ...(issue.code === "invalid_union"
      ? issue.errors.map((option) => `(${option.map(lineOf).join(", ")})`)
      : []),
  ];
  return [`${at.join(".")}:`, issue.code, ...more].join(" ");
}

/** Where an answer differs from what the document says the operation answers with its status, and nothing where it does not. */
function differences(
  operation: ManagementOperation,
  status: number,
  body: unknown
): string[] {
  const schema =
    answersOf(operation)[status]?.content?.["application/json"].schema;
  if (schema === undefined) {
    return [`no answer with the status ${status}`];
  }
  const parsed = z
    .fromJSONSchema(z.looseObject({}).parse(closed(schema)))
    .safeParse(body);
  return [...new Set(parsed.error?.issues.map(lineOf))];
}

/** A refusal's body, once it is seen to differ from the document as known, or not at all. */
async function refusal(
  operation: ManagementOperation,
  response: Response,
  differs: Differences = []
): Promise<{ issues?: unknown[]; issuesOmitted?: number; reason: string }> {
  const body = await response.json();
  const { refusals = [] } = operation;
  expect([
    ...differences(operation, response.status, body),
    ...(response.status === 409 && !refusals.includes(body.reason)
      ? [`no reason ${body.reason}`]
      : []),
  ]).toEqual([...differs]);
  return body;
}

const address = () => `http://127.0.0.1:${target.port}/`;
const gone = async (record: Promise<unknown>) => (await record) === undefined;

const makeProbe = async () =>
  (await storage.probes.create("Edge", crypto.randomUUID())).id;
const channel = () => ({
  appliesToNew: false,
  locale: "en",
  name: "Operations",
  type: "webhook",
  values: { url: address() },
});
const channelOf = (type: string) => ({
  appliesToNew: false,
  name: "Operations",
  type,
  values: {},
});
const monitor = () => ({
  config: { type: "http", url: address() },
  intervalMs: 60_000,
  name: "Website",
  retries: 0,
  timeoutMs: 1000,
});
/** A monitor with every field its form has. */
const fullMonitor = async () => ({
  ...monitor(),
  channels: [await made("createChannel", channel())],
  config: {
    assertions: [
      { codes: ["2xx"], kind: "status" },
      { kind: "json_equals", path: "$.status", value: "ok" },
    ],
    body: "{}",
    captureMode: "always",
    domainExpiry: false,
    method: "POST",
    proxy: address(),
    tlsExpiryDays: 14,
    type: "http",
    url: address(),
  },
  confirmations: 2,
  credentials: {
    auth: { kind: "basic", password: "hunter2", user: "ops" },
    headers: [{ name: "X-Api-Key", value: "a secret" }],
    proxyAuth: { password: "hunter2", user: "proxy" },
  },
  degradedMs: 500,
  description: "The public site",
  group: "Website",
  locations: ["main", await makeProbe()],
  reminderMs: hour,
  retentionDays: 30,
  shareCredentials: true,
  tags: ["public"],
});
const webhook = {
  config: {
    downValues: ["firing"],
    statePath: "status",
    type: "webhook",
    upValues: ["resolved"],
  },
  intervalMs: 60_000,
  name: "Alerts",
  retries: 2,
  timeoutMs: 10_000,
};
const heartbeat = {
  config: {
    graceMs: 60_000,
    schedule: { everyMs: 300_000, kind: "every" },
    type: "heartbeat",
  },
  intervalMs: 60_000,
  name: "Backup",
  retries: 2,
  timeoutMs: 10_000,
};
const component = {
  description: { en: "What visitors open" },
  monitorIds: [],
  name: { ar: "الموقع", en: "Website" },
  status: "operational",
};
const page = () => ({
  locale: "en",
  slug: `p-${crypto.randomUUID()}`,
  title: "Example status",
});
const fullPage = async (slug = page().slug) => ({
  access: { addresses: ["192.0.2.0/24"], mode: "addresses" },
  customDomain: `${slug}.example.com`,
  customization: {
    ...defaultCustomization,
    brandColour: "#0f766e",
    contactUrl: "mailto:help@example.com",
    customCss: "body { color: inherit }",
    description: { en: "How we are doing" },
    footerLinks: [{ label: { en: "Home" }, url: "https://example.com/" }],
    labels: { operational: { en: "Fine" } },
    statusColours: { operational: "#16a34a" },
  },
  isDefault: false,
  layout: [
    {
      componentId: await made("createComponent", component),
      kind: "component",
    },
    {
      componentIds: [await made("createComponent", component)],
      kind: "group",
      name: { en: "Services" },
    },
  ],
  locale: "en",
  published: true,
  slug,
  title: { en: "Example status" },
});
const incident = (componentId: string) => ({
  impact: "minor",
  message: { en: "We are looking into slow page loads." },
  stage: "investigating",
  statuses: [{ componentId, status: "degraded_performance" }],
  title: { en: "Slow page loads" },
});
const resolving = {
  keep: false,
  message: { en: "Pages load as before." },
  stage: "resolved",
};
/** An update at an open stage, less its statuses. */
const watching = { message: resolving.message, stage: "monitoring" };
const text = {
  message: { en: "The database moves to a new server." },
  title: { en: "Database upgrade" },
};
const maintenance = (componentId: string) => ({
  componentIds: [componentId],
  endsAt: Date.now() + 2 * hour,
  message: { en: "The database moves to a new server." },
  startsAt: Date.now() + hour,
  title: { en: "Database upgrade" },
});
const series = (componentId: string) => ({
  componentIds: [componentId],
  message: { en: "Weekly updates to the servers." },
  recurrence: {
    days: { repeat: "weekly", weekdays: [0] },
    minutes: 60,
    time: "02:00",
    timeZone: "Asia/Riyadh",
  },
  title: { en: "Weekly maintenance" },
});

/** A file of two monitors, with a channel and a probe by name and a secret, for a source no other test uses. */
const monitorsFile = async () => {
  const run = crypto.randomUUID();
  const channelName = `Operations ${run}`;
  await made("createChannel", { ...channel(), name: channelName });
  const { channels: _, locations: __, ...full } = await fullMonitor();
  return {
    monitors: [
      { ...full, channels: [channelName], confirmations: 1, key: "site" },
      { ...heartbeat, key: "backup" },
    ],
    source: `shop-${run}`,
  };
};

/** Such a file, applied. */
async function applied() {
  const file = await monitorsFile();
  const response = await ask(
    managementOperations.applyMonitors,
    { body: file },
    "owner"
  );
  expect(response.status).toBe(200);
  return file;
}

/** A monitor a file manages, by its id. */
async function managedMonitor(): Promise<string> {
  const { source } = await applied();
  const found = (await storage.monitors.list()).find(
    ({ managed }) => managed?.source === source
  );
  return found?.id ?? "";
}

const makeMonitor = () => made("createMonitor", monitor());
/** A monitor whose stored settings cannot be read. */
const makeUnreadable = async () => {
  const monitorId = await makeMonitor();
  await runSql(
    install.location,
    "UPDATE monitors SET config = ? WHERE id = ?",
    ['{"type":"ping"}', monitorId]
  );
  return monitorId;
};
/** A monitor that keeps the gap limit of the interval it had. */
const monitorWithNewInterval = async () => {
  const monitorId = await makeMonitor();
  const response = await ask(
    managementOperations.editMonitor,
    { body: { ...monitor(), intervalMs: 30_000 }, params: { monitorId } },
    "owner"
  );
  expect(response.status).toBe(200);
  expect((await storage.monitors.find(monitorId))?.pastGapLimits).toHaveLength(
    1
  );
  return monitorId;
};
const makeComponent = () => made("createComponent", component);
const makeIncident = async () =>
  made("createIncident", incident(await makeComponent()));
const makeWindow = async () =>
  made("createMaintenance", maintenance(await makeComponent()));
const makeSeries = async () =>
  made("createSeries", series(await makeComponent()));

/** A window that started a minute ago. */
async function runningWindow(): Promise<string> {
  const now = Date.now();
  const { id } = await storage.maintenance.create({
    componentIds: [await makeComponent()],
    endsAt: now + hour,
    message: { en: "The database moves to a new server." },
    startsAt: now - 60_000,
    title: { en: "Database upgrade" },
  });
  await storage.maintenance.advance(now);
  return id;
}

/** An incident whose resolving update is posted. */
async function resolvedIncident(): Promise<string> {
  const incidentId = await makeIncident();
  await ask(
    managementOperations.postUpdate,
    { body: resolving, params: { incidentId } },
    "owner"
  );
  return incidentId;
}

/** A monitor nothing answers, with its open outage: the install's own check may open it first. */
async function outage(): Promise<{ monitorId: string; startedAt: number }> {
  const monitorId = await made("createMonitor", {
    ...monitor(),
    config: { type: "http", url: "http://127.0.0.1:1/" },
  });
  await storage.outages.open(
    monitorId,
    Date.now() + 1,
    reasons.connection_refused
  );
  const [open] = await storage.outages.list(monitorId);
  if (!open) {
    throw new Error("no outage opened");
  }
  return { monitorId, startedAt: open.startedAt };
}

/** A monitor with one stored check of the result; no probe of its reports, so the install writes none of its own. */
async function checked(
  result: Check["result"],
  startedAt = Date.now()
): Promise<string> {
  const monitorId = await made("createMonitor", {
    ...monitor(),
    locations: [await makeProbe()],
  });
  await recordCheck(monitorId, result, startedAt);
  return monitorId;
}

const recordCheck = (
  monitorId: string,
  result: Check["result"],
  startedAt: number
) =>
  storage.checks.record({
    capture: undefined,
    check: {
      attempts: 1,
      bytes: 5,
      monitorId,
      reason: result === "down" ? reasons.unexpected_status : reasons.ok,
      responseMs: 35,
      result,
      startedAt,
      statusCode: result === "down" ? 503 : 200,
    },
    detail: undefined,
  });

const explained = "db pool exhausted";

/** A monitor that was up a minute before it went down with a 503 and a body that explains it. */
async function failing(): Promise<{ monitorId: string; startedAt: number }> {
  const before = Date.now() - 60_000;
  const monitorId = await checked("up", before);
  const startedAt = Date.now() + 1;
  await storage.checks.record({
    capture: {
      body: new TextEncoder().encode(explained),
      headers: [{ name: "server", value: "nginx" }],
      monitorId,
      startedAt,
    },
    check: {
      attempts: 2,
      bytes: explained.length,
      monitorId,
      reason: reasons.unexpected_status,
      responseMs: 41,
      result: "down",
      startedAt,
      statusCode: 503,
    },
    detail: {
      assertion: { codes: ["2xx"], kind: "status" },
      error: undefined,
      monitorId,
      params: { expected: ["2xx"], observed: 503, reason: "unexpected_status" },
      startedAt,
    },
  });
  await storage.outages.open(monitorId, startedAt, reasons.unexpected_status);
  return { monitorId, startedAt };
}

/** A monitor called at its own address, with one call that says it failed. */
async function called(
  body: { readonly name: string },
  type: "heartbeat" | "webhook",
  failure: HeartbeatFailure
): Promise<Call> {
  const monitorId = await made("createMonitor", body);
  const token = await storage.monitors.heartbeatTokenOf(monitorId);
  const call = [Date.now(), "192.0.2.1"] as const;
  await (type === "webhook"
    ? storage.heartbeats.recordCall(monitorId, ...call, {
        opened: failure.message,
      })
    : storage.heartbeats.record(token ?? "", ...call, failure));
  return { params: { monitorId } };
}
const noParams = () => Promise.resolve({});
/** The refusals of a monitor whose certificates the server cannot use. */
const uncertified = (
  params: () => Promise<Record<string, string>>
): Refusal[] =>
  (
    [
      ["clientCertificate", "client_certificate"],
      ["caCertificates", "ca_certificates"],
    ] as const
  ).map(([field, reason]) => ({
    call: async () => ({
      body: {
        ...monitor(),
        config: {
          [field]: pem("CERTIFICATE"),
          type: "http",
          url: "https://raaqeb.test/",
        },
      },
      params: await params(),
    }),
    reason,
  }));

const today = () => new Date().toISOString().slice(0, 10);

/** Every operation, with what its calls need. */
const rows: { readonly [Name in ManagementOperationName]: Row } = {
  listMonitors: {
    accepted: async () => {
      await made("createMonitor", await fullMonitor());
      await monitorWithNewInterval();
      return { query: { limit: "100" } };
    },
    invalid: { at: ["limit"], code: "too_small", query: { limit: "0" } },
  },
  createMonitor: {
    accepted: async () => ({ body: await fullMonitor() }),
    invalid: {
      at: ["intervalMs"],
      code: "too_small",
      body: { ...heartbeat, intervalMs: 1 },
    },
    refused: uncertified(noParams),
  },
  applyMonitors: {
    accepted: async () => ({ body: await monitorsFile() }),
    invalid: {
      at: ["monitors", 0, "key"],
      code: "required",
      body: { monitors: [{ ...heartbeat }], source: "shop" },
    },
    more: {
      "a dry run of a file that changes one, adds one and deletes one": {
        call: async () => {
          const {
            monitors: [first, second],
            source,
          } = await applied();
          return {
            body: {
              monitors: [
                { ...first, intervalMs: 30_000 },
                { ...second, key: "new" },
              ],
              source,
            },
            query: { dryRun: "true" },
          };
        },
      },
    },
    refused: [
      {
        call: async () => {
          const { source } = await applied();
          return { body: { monitors: [], source } };
        },
        reason: "deletes",
      },
    ],
    raced: ["changed"],
  },
  testMonitor: {
    accepted: async () => ({ body: monitor() }),
    invalid: {
      at: ["intervalMs"],
      code: "too_small",
      body: { ...heartbeat, intervalMs: 1 },
    },
    refused: uncertified(noParams),
  },
  readMonitor: {
    accepted: async () => ({
      params: { monitorId: await made("createMonitor", await fullMonitor()) },
    }),
    more: {
      "a monitor that cannot be read": {
        call: async () => ({ params: { monitorId: await makeUnreadable() } }),
      },
      "a monitor that was checked": {
        call: async () => ({ params: { monitorId: await checked("down") } }),
      },
      "a monitor whose interval changed": {
        call: async () => ({
          params: { monitorId: await monitorWithNewInterval() },
        }),
      },
      "a heartbeat monitor": {
        call: () =>
          called(heartbeat, "heartbeat", { exitCode: 2, message: "disk full" }),
      },
      "an external alert monitor": {
        call: () =>
          called(webhook, "webhook", { exitCode: undefined, message: "slow" }),
      },
      "a client certificate's key": {
        call: async () => {
          const { cleanup: remove, client } = await mutualTls();
          await remove();
          return {
            params: {
              monitorId: await made("createMonitor", {
                ...monitor(),
                config: {
                  clientCertificate: client.cert,
                  type: "http",
                  url: "https://raaqeb.test/",
                },
                credentials: { clientKey: { key: client.key } },
              }),
            },
          };
        },
      },
    },
  },
  editMonitor: {
    refused: [
      {
        call: async () => ({
          body: monitor(),
          params: { monitorId: await managedMonitor() },
        }),
        reason: "managed",
      },
      ...uncertified(async () => ({ monitorId: await makeMonitor() })),
    ],
    accepted: async () => ({
      body: await fullMonitor(),
      params: { monitorId: await makeMonitor() },
    }),
    invalid: {
      at: ["intervalMs"],
      code: "too_small",
      body: { ...heartbeat, intervalMs: 1 },
    },
    more: {
      "OAuth 2.0 credentials": {
        call: async () => ({
          body: {
            ...monitor(),
            credentials: {
              auth: {
                clientId: "raaqeb",
                audience: "https://api.example.com",
                clientSecret: "hunter2",
                kind: "oauth2",
                scope: "read",
                tokenUrl: address(),
              },
            },
          },
          params: { monitorId: await makeMonitor() },
        }),
      },
    },
  },
  deleteMonitor: {
    refused: [
      {
        call: async () => ({ params: { monitorId: await managedMonitor() } }),
        reason: "managed",
      },
    ],
    accepted: async () => {
      const monitorId = await makeMonitor();
      return {
        done: () => gone(storage.monitors.find(monitorId)),
        params: { monitorId },
      };
    },
  },
  testStoredMonitor: {
    accepted: async () => ({
      body: monitor(),
      params: { monitorId: await makeMonitor() },
    }),
    invalid: {
      at: ["intervalMs"],
      code: "too_small",
      body: { ...heartbeat, intervalMs: 1 },
    },
    refused: uncertified(async () => ({ monitorId: await makeMonitor() })),
  },
  pauseMonitor: {
    accepted: async () => {
      const monitorId = await makeMonitor();
      return {
        body: { durationMs: hour },
        done: async () =>
          (await storage.monitors.find(monitorId))?.resumeAt !== undefined,
        params: { monitorId },
      };
    },
    invalid: {
      at: ["durationMs"],
      code: "too_small",
      body: { durationMs: 1000 },
    },
  },
  resumeMonitor: {
    accepted: async () => {
      const monitorId = await makeMonitor();
      await storage.monitors.pause([monitorId]);
      return {
        done: async () =>
          (await storage.monitors.find(monitorId))?.paused === false,
        params: { monitorId },
      };
    },
  },
  checkMonitor: {
    accepted: async () => ({ params: { monitorId: await makeMonitor() } }),
    refused: [
      {
        call: async () => ({
          params: {
            monitorId: await made("createMonitor", {
              ...monitor(),
              locations: [await makeProbe()],
            }),
          },
        }),
        reason: "probes_only",
      },
      {
        call: async () => ({
          params: { monitorId: await made("createMonitor", heartbeat) },
        }),
        reason: "heartbeat",
      },
      {
        call: async () => {
          const monitorId = await makeMonitor();
          await storage.monitors.pause([monitorId]);
          return { params: { monitorId } };
        },
        reason: "paused",
      },
      {
        call: async () => ({ params: { monitorId: await makeUnreadable() } }),
        reason: "unreadable",
      },
    ],
  },
  closeAlerts: {
    accepted: async () => {
      const monitorId = await made("createMonitor", webhook);
      await storage.alerts.open(monitorId, "disk", Date.now(), "slow", 100);
      return {
        done: async () => (await storage.alerts.count(monitorId)) === 0,
        params: { monitorId },
      };
    },
    refused: [
      {
        call: async () => ({ params: { monitorId: await makeUnreadable() } }),
        reason: "unreadable",
      },
    ],
  },
  listOutages: {
    accepted: async () => {
      const { monitorId, startedAt } = await outage();
      await storage.outages.acknowledge(monitorId, startedAt, startedAt + 1);
      await storage.outages.close(monitorId, startedAt + 2);
      return { query: { monitorId, state: "ended" } };
    },
    invalid: {
      at: ["state"],
      code: "unknown_option",
      query: { state: "closed" },
    },
  },
  readOutage: {
    accepted: async () => ({
      params: { monitorId: (await failing()).monitorId },
      query: { body: "true" },
    }),
    invalid: {
      at: ["startedAt"],
      code: "too_small",
      query: { startedAt: "-1" },
    },
    more: {
      "an outage whose check is gone": {
        call: async () => {
          const { monitorId, startedAt } = await outage();
          return {
            params: { monitorId },
            query: { startedAt: `${startedAt}` },
          };
        },
      },
    },
    refused: [
      {
        call: async () => ({ params: { monitorId: await makeMonitor() } }),
        reason: "no_outage",
      },
    ],
  },
  acknowledgeOutage: {
    accepted: async () => {
      const { monitorId, startedAt } = await outage();
      return { body: { startedAt }, params: { monitorId } };
    },
    invalid: { at: ["startedAt"], code: "required", body: {} },
    refused: [
      {
        call: async () => ({
          body: { startedAt: 1 },
          params: { monitorId: await makeMonitor() },
        }),
        reason: "no_outage",
      },
      {
        call: async () => {
          const { monitorId, startedAt } = await outage();
          await storage.outages.acknowledge(
            monitorId,
            startedAt,
            startedAt + 1
          );
          return { body: { startedAt }, params: { monitorId } };
        },
        reason: "acknowledged",
      },
    ],
  },
  readUptime: {
    accepted: async () => ({
      params: { monitorId: await makeMonitor() },
      query: { from: today(), to: today() },
    }),
    invalid: { at: ["from"], code: "required", query: { to: "2026-01-01" } },
  },
  listGroups: {
    accepted: async () => {
      await made("createMonitor", { ...monitor(), group: "Website" });
      return {};
    },
    invalid: { at: ["limit"], code: "too_small", query: { limit: "0" } },
  },
  addToGroup: {
    refused: [
      {
        call: async () => ({
          body: { monitorIds: [await managedMonitor()] },
          params: { groupName: "Shop" },
        }),
        reason: "managed",
      },
    ],
    unknown: { body: { monitorIds: ["made-up"] } },
    accepted: async () => {
      const monitorId = await makeMonitor();
      return {
        body: { monitorIds: [monitorId] },
        done: async () =>
          (await storage.monitors.find(monitorId))?.group === "Core",
        // One word: a call with a body to an address with an escape is held to three a minute.
        params: { groupName: "Core" },
      };
    },
    invalid: { at: ["monitorIds"], code: "too_few", body: { monitorIds: [] } },
  },
  deleteGroup: {
    refused: [
      {
        call: async () => {
          await managedMonitor();
          // The group every such file's first monitor is in.
          return { params: { groupName: "Website" } };
        },
        reason: "managed",
      },
    ],
    accepted: async () => {
      const group = "Old services";
      const monitorId = await made("createMonitor", { ...monitor(), group });
      return {
        done: async () =>
          gone(storage.monitors.find(monitorId).then((read) => read?.group)),
        params: { groupName: group },
      };
    },
  },
  listPages: {
    accepted: async () => {
      await made("createPage", page());
      return {};
    },
    invalid: { at: ["limit"], code: "too_small", query: { limit: "0" } },
  },
  createPage: {
    accepted: async () => ({ body: page() }),
    invalid: {
      at: ["title"],
      code: "required",
      body: { locale: "en", slug: "a", title: "" },
    },
    refused: [
      {
        call: async () => {
          const body = page();
          await made("createPage", body);
          return { body };
        },
        reason: "slug_taken",
      },
    ],
  },
  readPage: {
    accepted: async () => {
      const pageId = await made("createPage", page());
      const body = await fullPage();
      await ask(
        managementOperations.editPage,
        { body, params: { pageId } },
        "owner"
      );
      await storage.pages.setImage(pageId, {
        body: new Uint8Array([1]),
        contentType: "image/png",
        hash: "a hash",
        kind: "logo",
      });
      return { params: { pageId } };
    },
  },
  editPage: {
    accepted: async () => ({
      body: await fullPage(),
      params: { pageId: await made("createPage", page()) },
    }),
    invalid: {
      at: ["customization"],
      code: "required",
      body: { locale: "en" },
    },
    refused: [
      {
        call: async () => {
          const taken = await fullPage();
          const other = await made("createPage", page());
          await ask(
            managementOperations.editPage,
            { body: taken, params: { pageId: other } },
            "owner"
          );
          return {
            body: { ...(await fullPage()), customDomain: taken.customDomain },
            params: { pageId: await made("createPage", page()) },
          };
        },
        reason: "domain_taken",
      },
      {
        call: async () => {
          await storage.settings.set(publicAddress, "https://own.example.com");
          return {
            body: { ...(await fullPage()), customDomain: "own.example.com" },
            params: { pageId: await made("createPage", page()) },
          };
        },
        reason: "domain_public_address",
      },
      {
        call: async () => {
          const taken = page();
          await made("createPage", taken);
          return {
            body: await fullPage(taken.slug),
            params: { pageId: await made("createPage", page()) },
          };
        },
        reason: "slug_taken",
      },
      {
        call: async () => ({
          body: { ...(await fullPage()), access: { mode: "password" } },
          params: { pageId: await made("createPage", page()) },
        }),
        reason: "access_password_missing",
      },
      {
        call: async () => ({
          body: {
            ...(await fullPage()),
            access: { addresses: ["office"], mode: "addresses" },
          },
          params: { pageId: await made("createPage", page()) },
        }),
        reason: "access_address_invalid",
      },
    ],
  },
  deletePage: {
    accepted: async () => {
      const pageId = await made("createPage", page());
      return {
        done: () => gone(storage.pages.find(pageId)),
        params: { pageId },
      };
    },
  },
  listComponents: {
    accepted: async () => {
      await makeComponent();
      return {};
    },
    invalid: { at: ["limit"], code: "too_small", query: { limit: "0" } },
  },
  createComponent: {
    accepted: async () => ({
      body: { ...component, monitorIds: [await makeMonitor()] },
    }),
    invalid: {
      at: ["status"],
      code: "unknown_option",
      body: { ...component, status: "fine" },
    },
  },
  readComponent: {
    accepted: async () => ({ params: { componentId: await makeComponent() } }),
  },
  editComponent: {
    accepted: async () => ({
      body: component,
      params: { componentId: await makeComponent() },
    }),
    invalid: {
      at: ["status"],
      code: "unknown_option",
      body: { ...component, status: "fine" },
    },
  },
  deleteComponent: {
    accepted: async () => {
      const componentId = await makeComponent();
      return {
        done: () => gone(storage.components.find(componentId)),
        params: { componentId },
      };
    },
  },
  listIncidents: {
    accepted: async () => {
      await resolvedIncident();
      return {};
    },
    invalid: { at: ["limit"], code: "too_small", query: { limit: "0" } },
  },
  createIncident: {
    accepted: async () => ({ body: incident(await makeComponent()) }),
    invalid: {
      at: ["impact"],
      code: "unknown_option",
      body: { ...incident("a"), impact: "huge" },
    },
    refused: [
      {
        call: () => Promise.resolve({ body: incident("gone") }),
        names: { at: ["statuses"], code: "no_component" },
        reason: "invalid",
        status: 422,
      },
      {
        call: async () => {
          const body = incident(await makeComponent());
          const lost = { componentId: "gone", status: "major_outage" };
          const twice = [...body.statuses, ...body.statuses];
          return { body: { ...body, statuses: [...twice, lost] } };
        },
        names: { at: ["statuses", 2, "componentId"], code: "no_component" },
        reason: "invalid",
        status: 422,
      },
    ],
  },
  readIncident: {
    accepted: async () => ({
      params: { incidentId: await resolvedIncident() },
    }),
  },
  editIncident: {
    accepted: async () => ({
      body: { impact: "major", title: { en: "No page loads" } },
      params: { incidentId: await makeIncident() },
    }),
    invalid: {
      at: ["impact"],
      code: "unknown_option",
      body: { ...incident("a"), impact: "huge" },
    },
  },
  deleteIncident: {
    accepted: async () => {
      const incidentId = await makeIncident();
      return {
        done: () => gone(storage.incidents.find(incidentId)),
        params: { incidentId },
      };
    },
  },
  postUpdate: {
    accepted: async () => ({
      body: resolving,
      params: { incidentId: await makeIncident() },
    }),
    invalid: {
      at: ["stage"],
      code: "unknown_option",
      body: { ...resolving, stage: "over" },
    },
    refused: [
      {
        call: async () => {
          const incidentId = await makeIncident();
          const read = await storage.incidents.find(incidentId);
          const { statuses = [] } = read?.updates[0] ?? {};
          const lost = { componentId: "gone", status: "major_outage" };
          const body = {
            ...watching,
            statuses: [...statuses, ...statuses, lost],
          };
          return { body, params: { incidentId } };
        },
        names: { at: ["statuses", 2, "componentId"], code: "no_component" },
        reason: "invalid",
        status: 422,
      },
      {
        call: async () => {
          const incidentId = await makeIncident();
          const read = await storage.incidents.find(incidentId);
          const { statuses = [] } = read?.updates[0] ?? {};
          const body = { ...watching, statuses };
          const call = { body, params: { incidentId } };
          // Another update lands between this one's read and its write.
          spyOn(storage.incidents, "find").mockImplementationOnce(async () => {
            await ask(managementOperations.postUpdate, call, "owner");
            return read;
          });
          return call;
        },
        reason: "changed",
      },
      {
        call: async () => ({
          body: resolving,
          params: { incidentId: await resolvedIncident() },
        }),
        reason: "resolved",
      },
    ],
  },
  fixUpdate: {
    accepted: async () => {
      const incidentId = await makeIncident();
      const read = await storage.incidents.find(incidentId);
      return {
        body: { message: { en: "We are looking into it." } },
        params: { incidentId, updateId: read?.updates[0]?.id ?? "" },
      };
    },
    invalid: { at: ["message"], code: "required", body: {} },
  },
  listMaintenance: {
    accepted: async () => {
      await makeSeries();
      return {};
    },
    invalid: { at: ["limit"], code: "too_small", query: { limit: "0" } },
  },
  createMaintenance: {
    accepted: async () => ({ body: maintenance(await makeComponent()) }),
    invalid: {
      at: ["endsAt"],
      code: "too_small",
      body: { ...maintenance("a"), endsAt: -1 },
    },
  },
  readMaintenance: {
    accepted: async () => ({ params: { windowId: await makeWindow() } }),
  },
  editMaintenance: {
    accepted: async () => ({
      body: maintenance(await makeComponent()),
      params: { windowId: await makeWindow() },
    }),
    invalid: {
      at: ["title"],
      code: "required",
      body: { ...maintenance("a"), title: undefined },
    },
    refused: [
      {
        call: async () => ({
          body: maintenance(await makeComponent()),
          params: { windowId: await runningWindow() },
        }),
        reason: "changed",
      },
    ],
  },
  endMaintenance: {
    accepted: async () => ({ params: { windowId: await runningWindow() } }),
    refused: [
      {
        call: async () => ({ params: { windowId: await makeWindow() } }),
        reason: "changed",
      },
    ],
  },
  cancelMaintenance: {
    accepted: async () => {
      const windowId = await makeWindow();
      return {
        done: () => gone(storage.maintenance.find(windowId)),
        params: { windowId },
      };
    },
    refused: [
      {
        call: async () => ({ params: { windowId: await runningWindow() } }),
        reason: "changed",
      },
    ],
  },
  listSeries: {
    accepted: async () => {
      await makeSeries();
      return {};
    },
    invalid: { at: ["limit"], code: "too_small", query: { limit: "0" } },
  },
  createSeries: {
    accepted: async () => ({ body: series(await makeComponent()) }),
    invalid: {
      at: ["recurrence"],
      code: "wrong_type",
      body: { ...series("a"), recurrence: 1 },
    },
  },
  readSeries: {
    accepted: async () => ({ params: { seriesId: await makeSeries() } }),
  },
  editSeries: {
    accepted: async () => ({
      body: series(await makeComponent()),
      params: { seriesId: await makeSeries() },
    }),
    invalid: {
      at: ["recurrence"],
      code: "wrong_type",
      body: { ...series("a"), recurrence: 1 },
    },
  },
  endSeries: {
    accepted: async () => {
      const seriesId = await makeSeries();
      return {
        done: () => gone(storage.maintenance.findSeries(seriesId)),
        params: { seriesId },
      };
    },
  },
  listProbes: {
    accepted: async () => {
      await storage.probes.seen(await makeProbe(), {
        at: Date.now(),
        roundTripMs: 12,
        version: "0.3.0",
      });
      return {};
    },
    invalid: { at: ["limit"], code: "too_small", query: { limit: "0" } },
  },
  listChannels: {
    accepted: async () => {
      await made("createChannel", channel());
      return {};
    },
    invalid: { at: ["limit"], code: "too_small", query: { limit: "0" } },
  },
  createChannel: {
    accepted: async () => ({ body: channel() }),
    invalid: {
      at: ["type"],
      code: "unknown_option",
      body: { ...heartbeat, type: "pigeon" },
    },
  },
  readChannel: {
    accepted: async () => ({
      params: { channelId: await made("createChannel", channel()) },
    }),
  },
  editChannel: {
    accepted: async () => ({
      body: channel(),
      params: { channelId: await made("createChannel", channel()) },
    }),
    invalid: {
      at: ["type"],
      code: "unknown_option",
      body: { ...heartbeat, type: "pigeon" },
    },
  },
  deleteChannel: {
    accepted: async () => {
      const channelId = await made("createChannel", channel());
      return {
        done: () => gone(storage.channels.find(channelId)),
        params: { channelId },
      };
    },
  },
  testChannel: {
    accepted: async () => ({
      params: { channelId: await made("createChannel", channel()) },
    }),
  },
};

/** A call that breaks one rule, and the place its answer names. */
interface Breach extends Call {
  readonly at: readonly (number | string)[];
  readonly operation: ManagementOperationName;
}
type Breaches = Readonly<
  Record<Exclude<RuleCode, "other_rule">, Breach | (() => Promise<Breach>)>
>;

const https = { type: "http", url: "https://example.com/" };
const monitorWith = (fault: object, ...at: (number | string)[]): Breach => ({
  at,
  body: { ...heartbeat, config: https, ...fault },
  operation: "createMonitor",
});
/** A monitor of the check type whose config breaks a rule. */
const configWith = (config: object, ...at: (number | string)[]): Breach =>
  monitorWith({ config }, "config", ...at);
const httpWith = (fault: object, ...at: (number | string)[]): Breach =>
  configWith({ ...https, ...fault }, ...at);
const credentialsWith = (
  credentials: object,
  ...at: (number | string)[]
): Breach => monitorWith({ credentials }, "credentials", ...at);
const pageWith =
  (fault: object, ...at: (number | string)[]) =>
  async (): Promise<Breach> => ({
    at,
    body: { ...(await fullPage()), ...fault },
    operation: "editPage",
    params: { pageId: await made("createPage", page()) },
  });
const customizedWith = (fault: object, at: string) =>
  pageWith(
    { customization: { ...defaultCustomization, ...fault } },
    "customization",
    at
  );
const windowWith =
  (fault: object, at: string) => async (): Promise<Breach> => ({
    at: [at],
    body: { ...maintenance(await makeComponent()), ...fault },
    operation: "createMaintenance",
  });
const recurrenceWith = (fault: object, at: string): Breach => ({
  at: ["recurrence", at],
  body: {
    ...series("a"),
    recurrence: { ...series("a").recurrence, ...fault },
  },
  operation: "createSeries",
});
const uptimeOver = (from: string, to: string, at: string): Breach => ({
  at: [at],
  operation: "readUptime",
  query: { from, to },
});
const pem = (what: string) => `-----BEGIN ${what}-----`;
const database = (type: string) => ({ config: { type }, name: "Database" });
const cron = (expression: string): Breach =>
  configWith(
    { schedule: { expression, kind: "cron" }, type: "heartbeat" },
    "schedule",
    "expression"
  );
const alerts = (fault: object, at: string): Breach =>
  configWith({ ...webhook.config, ...fault }, at);

/** A call that gets each code; none gets `other_rule`, which is there for a rule that forgot its own. */
const breaches: Breaches = {
  required: monitorWith({ name: undefined }, "name"),
  wrong_type: monitorWith({ name: 1 }, "name"),
  whole_number: monitorWith({ intervalMs: 60_000.5 }, "intervalMs"),
  number: configWith(
    { comparison: "<", expected: "ten", type: "redis" },
    "expected"
  ),
  too_small: monitorWith({ intervalMs: 1 }, "intervalMs"),
  too_large: monitorWith({ intervalMs: 86_400_001 }, "intervalMs"),
  too_short: pageWith(
    { access: { mode: "password", password: "short" } },
    "access",
    "password"
  ),
  too_long: monitorWith({ name: "a".repeat(121) }, "name"),
  too_few: httpWith({ assertions: [] }, "assertions"),
  too_many: monitorWith({ tags: new Array(21).fill("a") }, "tags"),
  duplicate: monitorWith({ locations: ["main", "main"] }, "locations"),
  unknown_option: httpWith({ method: "BREW" }, "method"),
  unknown_key: {
    at: ["name"],
    body: { ...component, name: { en: "Website", fr: "Site" } },
    operation: "createComponent",
  },
  install_language_text: {
    at: ["name", "en"],
    body: { ...component, name: { ar: "الموقع" } },
    operation: "createComponent",
  },
  page_language_text: pageWith({ title: { ar: "الحالة" } }, "title"),
  time_zone: recurrenceWith({ timeZone: "Mars/Base" }, "timeZone"),
  time_of_day: recurrenceWith({ time: "25:00" }, "time"),
  date: uptimeOver("2026-02-31", "2026-03-05", "from"),
  date_not_reached: uptimeOver("2999-01-01", "2999-01-02", "from"),
  date_range: uptimeOver("2026-03-05", "2026-03-04", "to"),
  start_past: windowWith({ startsAt: 1 }, "startsAt"),
  end_past: async () => ({
    at: ["endsAt"],
    body: { ...text, endsAt: 1 },
    operation: "editMaintenance",
    params: { windowId: await runningWindow() },
  }),
  end_order: windowWith({ endsAt: 1 }, "endsAt"),
  end_without_start: async () => ({
    at: ["endsAt"],
    body: { ...text, endsAt: Date.now() + hour },
    operation: "editMaintenance",
    params: { windowId: await makeWindow() },
  }),
  began_late: async () => ({
    at: ["beganAt"],
    body: { ...incident(await makeComponent()), beganAt: Date.now() + hour },
    operation: "createIncident",
  }),
  end_future: async () => ({
    at: ["resolvedAt"],
    body: {
      ...incident(await makeComponent()),
      beganAt: Date.now() - hour,
      resolvedAt: Date.now() + hour,
      stage: "resolved",
    },
    operation: "createIncident",
  }),
  no_channel: monitorWith({ channels: ["gone"] }, "channels", 0),
  no_location: monitorWith({ locations: ["gone"] }, "locations", 0),
  no_monitor: monitorWith({ dependsOn: ["gone"] }, "dependsOn", 0),
  no_component: windowWith({ componentIds: [] }, "componentIds"),
  component_left_out: async () => {
    const statuses = [
      { componentId: await makeComponent(), status: "operational" },
    ];
    return {
      at: ["statuses"],
      body: { ...watching, statuses },
      operation: "postUpdate",
      params: { incidentId: await makeIncident() },
    };
  },
  unstorable_text: monitorWith({ name: "a\0" }, "name"),
  http_url: httpWith({ url: "ftp://example.com/" }, "url"),
  websocket_url: configWith(
    { type: "websocket", url: "http://a.test/" },
    "url"
  ),
  url_credentials: httpWith({ url: "https://ops:pw@example.com/" }, "url"),
  connection_url: monitorWith(
    { ...database("postgres"), credentials: { url: "mysql://db.test/app" } },
    "credentials",
    "url"
  ),
  host: configWith({ host: "a b", port: 1, type: "tcp" }, "host"),
  dns_name: configWith({ name: "a b", type: "dns" }, "name"),
  resolver_address: configWith(
    { name: "example.com", resolver: "ns.test", type: "dns" },
    "resolver"
  ),
  expected_with_response_code: configWith(
    {
      expected: "192.0.2.1",
      name: "example.com",
      responseCode: "NXDOMAIN",
      type: "dns",
    },
    "expected"
  ),
  grpc_service: configWith(
    { host: "a.test", port: 1, service: "a b", type: "grpc" },
    "service"
  ),
  docker_endpoint: configWith(
    { container: "web", endpoint: "tcp://a.test", type: "docker" },
    "endpoint"
  ),
  container_name: configWith(
    { container: "/web", endpoint: "/var/run/docker.sock", type: "docker" },
    "container"
  ),
  mongodb_command: configWith(
    { query: '{"drop": "a"}', type: "mongodb" },
    "query"
  ),
  status_codes: httpWith(
    { assertions: [{ codes: ["6xx"], kind: "status" }] },
    "assertions",
    0,
    "codes",
    0
  ),
  regular_expression: httpWith(
    { assertions: [{ kind: "json_matches", path: "a", pattern: "(" }] },
    "assertions",
    0,
    "pattern"
  ),
  pattern_unsupported: httpWith(
    { assertions: [{ kind: "json_matches", path: "a", pattern: "a(?=b)" }] },
    "assertions",
    0,
    "pattern"
  ),
  pattern_too_large: httpWith(
    { assertions: [{ kind: "json_matches", path: "a", pattern: "a{1001}" }] },
    "assertions",
    0,
    "pattern"
  ),
  json_path: httpWith(
    { assertions: [{ kind: "json_exists", path: "a..b" }] },
    "assertions",
    0,
    "path"
  ),
  ip_range: httpWith(
    { assertions: [{ kind: "resolved_ip", ranges: ["10.0.0.0/40"] }] },
    "assertions",
    0,
    "ranges",
    0
  ),
  cron_expression: cron("0 0 * *"),
  schedule_never_fires: cron("0 0 30 2 *"),
  header_name: credentialsWith(
    { headers: [{ name: "a b", value: "x" }] },
    "headers",
    0,
    "name"
  ),
  header_value: credentialsWith(
    { headers: [{ name: "a", value: "x\ny" }] },
    "headers",
    0,
    "value"
  ),
  header_duplicate: credentialsWith(
    {
      headers: [
        { name: "a", value: "x" },
        { name: "A", value: "y" },
      ],
    },
    "headers",
    1,
    "name"
  ),
  user_name_colon: credentialsWith(
    { auth: { kind: "basic", password: "pw", user: "a:b" } },
    "auth",
    "user"
  ),
  bearer_token: credentialsWith(
    { auth: { kind: "bearer", token: "a\nb" } },
    "auth",
    "token"
  ),
  headers_in_place_of_auth: {
    at: ["credentials", "auth"],
    body: { ...webhook, credentials: { auth: { kind: "bearer", token: "a" } } },
    operation: "createMonitor",
  },
  state_in_both_lists: alerts({ upValues: ["Firing"] }, "upValues"),
  pem_certificate: httpWith({ caCertificates: "a" }, "caCertificates"),
  pem_key: monitorWith(
    {
      config: { ...https, clientCertificate: pem("CERTIFICATE") },
      credentials: { clientKey: { key: "a" } },
    },
    "credentials",
    "clientKey",
    "key"
  ),
  starttls_needs_tls: configWith(
    { host: "a.test", port: 587, startTls: "smtp", type: "tcp" },
    "startTls"
  ),
  certificate_needs_https: configWith(
    {
      clientCertificate: pem("CERTIFICATE"),
      type: "http",
      url: "http://example.com/",
    },
    "clientCertificate"
  ),
  key_needs_certificate: monitorWith(
    {
      config: https,
      credentials: { clientKey: { key: pem("PRIVATE KEY") } },
    },
    "credentials",
    "clientKey"
  ),
  tls_through_https_proxy: httpWith(
    { caCertificates: pem("CERTIFICATE"), proxy: "https://proxy.test/" },
    "caCertificates"
  ),
  sign_in_needs_proxy: credentialsWith(
    { proxyAuth: { password: "pw", user: "ops" } },
    "proxyAuth"
  ),
  secret_not_stored: credentialsWith(
    { auth: { kind: "basic", user: "ops" } },
    "auth",
    "password"
  ),
  check_type_on_probe: monitorWith(
    {
      config: { container: "web", endpoint: "/a.sock", type: "docker" },
      locations: ["main", "a-probe"],
    },
    "locations"
  ),
  check_type_without_test: {
    at: ["config", "type"],
    body: heartbeat,
    operation: "testMonitor",
  },
  check_type_without_thresholds: {
    at: ["failureThreshold"],
    body: { ...heartbeat, failureThreshold: 2 },
    operation: "createMonitor",
  },
  credentials_not_shared: monitorWith(
    {
      ...database("postgres"),
      credentials: { url: "postgres://db.test/app" },
      locations: ["main", "a-probe"],
    },
    "shareCredentials"
  ),
  confirmations_over_locations: monitorWith(
    { confirmations: 2 },
    "confirmations"
  ),
  slug: {
    at: ["slug"],
    body: { ...page(), slug: "a b" },
    operation: "createPage",
  },
  custom_domain: pageWith({ customDomain: "https://a.test/" }, "customDomain"),
  link: customizedWith({ contactUrl: "ftp://a.test/" }, "contactUrl"),
  colour: customizedWith({ brandColour: "green" }, "brandColour"),
  custom_css: customizedWith({ customCss: "a{}</style>" }, "customCss"),
  no_allowed_address: pageWith(
    { access: { addresses: [], mode: "addresses" } },
    "access",
    "addresses"
  ),
  unknown_name: {
    at: ["monitors", 0, "channels", 0],
    body: {
      monitors: [{ ...heartbeat, channels: ["Nobody"], key: "backup" }],
      source: "shop",
    },
    operation: "applyMonitors",
  },
  already_managed: async () => ({
    at: ["monitors", 0, "id"],
    body: {
      monitors: [{ ...heartbeat, id: await managedMonitor(), key: "backup" }],
      source: "another",
    },
    operation: "applyMonitors",
  }),
  header_reserved: async () => ({
    at: ["headers", 0, "name"],
    body: { ...channel(), headers: [{ name: "Host", value: "a.test" }] },
    operation: "createChannel",
  }),
  channel_value: {
    at: ["values", "server"],
    body: {
      ...channelOf("ntfy"),
      values: { server: "https://ntfy.test/path", topic: "alerts" },
    },
    operation: "createChannel",
  },
  channel_type_change: async () => ({
    at: ["type"],
    body: channelOf("slack"),
    operation: "editChannel",
    params: { channelId: await made("createChannel", channel()) },
  }),
};

/** The place of every list and every map of values a schema of the document names, an item's own lists at the first item. */
function listsOf(schema: unknown, at: readonly string[] = []): string[][] {
  if (typeof schema !== "object" || schema === null) {
    return [];
  }
  const { additionalProperties, allOf, anyOf, items, oneOf, properties } = z
    .looseObject({
      allOf: z.array(z.unknown()).default([]),
      anyOf: z.array(z.unknown()).default([]),
      oneOf: z.array(z.unknown()).default([]),
      properties: z.record(z.string(), z.unknown()).default({}),
    })
    .parse(schema);
  const held =
    items ?? (typeof additionalProperties === "object" && additionalProperties);
  return [
    ...(held ? [[...at], ...listsOf(held, [...at, "0"])] : []),
    ...[...allOf, ...anyOf, ...oneOf].flatMap((each) => listsOf(each, at)),
    ...Object.entries(properties).flatMap(([name, each]) =>
      listsOf(each, [...at, name])
    ),
  ];
}

/** The value with a list at the place, made on the way where the value has nothing. */
function withList(
  value: unknown,
  at: readonly string[],
  list: unknown[]
): unknown {
  const [name, ...rest] = at;
  if (name === undefined) {
    return list;
  }
  if (name === "0") {
    return [withList(Array.isArray(value) ? value[0] : undefined, rest, list)];
  }
  const parts = z.record(z.string(), z.unknown()).catch({}).parse(value);
  return { ...parts, [name]: withList(parts[name], rest, list) };
}

describe("a text no database stores", () => {
  const odd = { "a NUL": "a\0b", "half a character": "a\ud800" };
  const { addToGroup, createMonitor, listOutages, readMonitor, testMonitor } =
    managementOperations;
  const guarded = (clientSecret: string) => ({
    ...monitor(),
    credentials: {
      auth: {
        clientId: "raaqeb",
        clientSecret,
        kind: "oauth2",
        tokenUrl: address(),
      },
    },
  });

  test.each(Object.entries(odd))(
    "%s is refused in a body at its place",
    async (_, value) => {
      const calls: [ManagementOperation, unknown, (number | string)[]][] = [
        [createMonitor, { ...monitor(), name: value }, ["name"]],
        [createMonitor, { ...monitor(), tags: ["fine", value] }, ["tags", 1]],
        [createMonitor, { ...monitor(), group: value }, ["group"]],
        [addToGroup, { monitorIds: [value] }, ["monitorIds", 0]],
        [testMonitor, guarded(value), ["credentials", "auth", "clientSecret"]],
      ];
      for (const [operation, body, at] of calls) {
        // biome-ignore lint/performance/noAwaitInLoops: each refusal is read alone
        const response = await ask(operation, { body }, "owner");
        expect(response.status).toBe(422);
        expect((await refusal(operation, response)).issues).toEqual([
          issueOf({ at, code: "unstorable_text" }),
        ]);
      }
    }
  );

  test.each([
    [5000, 100],
    [2000, 400],
    [1, 1_000_000],
  ])(
    "a hundred of them %d keys deep, each key %d long, get an answer that fits a screen",
    async (deep, long) => {
      const key = "k".repeat(long);
      const bad = JSON.stringify(new Array(100).fill("\0"));
      const raw = `{"${key}":`.repeat(deep) + bad + "}".repeat(deep);
      const response = await ask(createMonitor, { raw }, "owner");
      expect(response.status).toBe(422);
      const answer = await response.text();
      expect(answer.length).toBeLessThan(4096);
      expect(JSON.parse(answer).issues).toHaveLength(1);
    }
  );

  test("a NUL in a query is refused at its name, and one in an address names no record", async () => {
    const query = { monitorId: "a\0" };
    const asked = await ask(listOutages, { query }, "owner");
    expect(asked.status).toBe(422);
    expect((await refusal(listOutages, asked)).issues).toEqual([
      issueOf({ at: ["monitorId"], code: "unstorable_text" }),
    ]);
    const params = { monitorId: "a\0" };
    const read = await ask(readMonitor, { params }, "owner");
    expect(read.status).toBe(404);
  });
});

describe("a list in a body", () => {
  const takers = operations.flatMap(([name, operation]) => {
    const places = new Set(
      operation.body && !operation.bodyOptional
        ? listsOf(requestOf(operation)).map((at) => at.join("."))
        : []
    );
    return [...places].map((place) => [name, place, operation] as const);
  });

  test("of a body is found wherever the document names one", () => {
    const places = takers.map(([name, place]) => `${name} ${place}`);
    expect(places).toContain("addToGroup monitorIds");
    expect(places).toContain("createChannel values");
    expect(places).toContain("editPage layout.0.componentIds");
  });

  test.each(takers)(
    "%s %s: 200,000 items are refused as too many, unread",
    async (name, place, operation) => {
      const { body, params } = isRow(name) ? await rows[name].accepted() : {};
      const sent = withList(body, place.split("."), new Array(200_000).fill(1));
      const response = await ask(operation, { body: sent, params }, "owner");
      expect(response.status).toBe(422);
      expect(await refusal(operation, response)).toEqual({
        issues: [issueOf({ at: [], code: "too_many" })],
        reason: "invalid",
      });
    }
  );

  test.each(takers)(
    "%s %s: of 9,000 wrong items the answer names a hundred parts at most",
    async (name, place, operation) => {
      const { body, params } = isRow(name) ? await rows[name].accepted() : {};
      const sent = withList(body, place.split("."), new Array(9000).fill({}));
      const response = await ask(operation, { body: sent, params }, "owner");
      // A list that the body's own type does not take is ignored.
      expect(response.status).toBeOneOf([operation.status, 422]);
      const answer = await response.text();
      expect(answer.length).toBeLessThan(64 * 1024);
      expect(JSON.parse(answer).issues?.length ?? 0).toBeLessThanOrEqual(100);
    }
  );

  test("too long beside a pause's length is refused, and nothing is paused", async () => {
    const { pauseMonitor } = managementOperations;
    const monitorId = await makeMonitor();
    const body = { durationMs: 1_800_000, x: new Array(10_001).fill(1) };
    const response = await ask(
      pauseMonitor,
      { body, params: { monitorId } },
      "owner"
    );
    expect(response.status).toBe(422);
    expect(await refusal(pauseMonitor, response)).toEqual({
      issues: [issueOf({ at: [], code: "too_many" })],
      reason: "invalid",
    });
    expect(await storage.monitors.find(monitorId)).toMatchObject({
      paused: false,
    });
  });

  test("of 9,000 wrong items is refused with the parts left out of the answer counted", async () => {
    const operation = managementOperations.addToGroup;
    const body = { monitorIds: new Array(9000).fill(1) };
    const params = { groupName: "Core" };
    const response = await ask(operation, { body, params }, "owner");
    const { issues, issuesOmitted } = await refusal(operation, response);
    expect(issues).toHaveLength(100);
    expect(issuesOmitted).toBe(8900);
  });
});

const isRow = (name: string): name is ManagementOperationName =>
  Object.hasOwn(rows, name);

const takesInput = ({ body, list, query }: ManagementOperation) =>
  Boolean(body || list || query);

test("every operation has a row here, with its refused input and each refusal it declares", () => {
  const untested = operations.flatMap(([name, operation]) => {
    if (!isRow(name)) {
      return [name];
    }
    const { invalid, raced = [], refused = [] } = rows[name];
    const known = [...raced, ...refused.map(({ reason }) => reason)];
    return [
      ...(takesInput(operation) && !invalid ? ["invalid"] : []),
      ...(operation.refusals ?? []).filter((each) => !known.includes(each)),
    ].map((each) => `${name} ${each}`);
  });
  expect(untested).toEqual([]);
});

/** An issue as an answer carries it, whatever its words. */
const issueOf = ({ at, code }: Named) => ({
  code,
  message: expect.any(String),
  path: [...at],
});

test("a monitor that cannot be read: listed beside the others with no state, until an edit repairs it", async () => {
  const { editMonitor, listMonitors } = managementOperations;
  const monitorId = await makeUnreadable();
  const listed = async () => {
    const query = { limit: "100" };
    const response = await ask(listMonitors, { query }, "owner");
    expect(response.status).toBe(200);
    const { items } = z
      .object({ items: z.array(z.looseObject({ id: z.string() })) })
      .parse(await response.json());
    return items.find(({ id }) => id === monitorId);
  };
  expect(await listed()).toMatchObject({
    config: {
      issue: { code: "unknown_option", path: ["config", "type"] },
      type: "unreadable",
    },
    state: null,
  });
  const params = { monitorId };
  const edit = await ask(editMonitor, { body: monitor(), params }, "owner");
  expect(edit.status).toBe(200);
  expect(await listed()).toMatchObject({ config: { type: "http" } });
});

describe("each rule code", () => {
  test("has a call that gets it", () => {
    expect(
      ruleCodes.filter((code) => code !== "other_rule" && !(code in breaches)),
      "add to `breaches` a call that breaks the rule"
    ).toEqual([]);
  });

  test.each(Object.entries(breaches))(
    "%s is answered at the part that broke it",
    async (code, breach) => {
      const found = typeof breach === "function" ? await breach() : breach;
      const { at, operation, ...call } = found;
      const response = await ask(
        managementOperations[operation],
        call,
        "owner"
      );
      const { issues } = await refusal(
        managementOperations[operation],
        response
      );
      expect(issues).toEqual([
        { code, message: expect.any(String), path: [...at] },
      ]);
    }
  );
});

test.each([
  ["replyContains", { host: "a.test", port: 1, send: "PING", type: "tcp" }],
  ["message", { type: "websocket", url: "wss://a.test/" }],
  ["payload", { host: "a.test", port: 1, send: "PING", type: "udp" }],
])(
  "a config with %s, which its check type does not have: refused, and nothing is saved",
  async (key, config) => {
    const { createMonitor, testMonitor } = managementOperations;
    for (const operation of [createMonitor, testMonitor]) {
      const body = { ...heartbeat, config: { ...config, [key]: "+PONG" } };
      // biome-ignore lint/performance/noAwaitInLoops: each refusal is read alone
      const response = await ask(operation, { body }, "owner");
      expect(response.status).toBe(422);
      expect((await refusal(operation, response)).issues).toEqual([
        issueOf({ at: ["config"], code: "unknown_key" }),
      ]);
    }
  }
);

test.each<[string, string, RuleCode]>([
  ["a long", "a".repeat(61), "too_long"],
  ["a blank", " ", "required"],
])(
  "%s group name is refused at its place in the path, whatever the call does with it",
  async (_, groupName, code) => {
    const { addToGroup, deleteGroup } = managementOperations;
    const calls: [ManagementOperation, Call][] = [
      [addToGroup, { body: { monitorIds: ["a"] }, params: { groupName } }],
      [deleteGroup, { params: { groupName } }],
    ];
    for (const [operation, call] of calls) {
      // biome-ignore lint/performance/noAwaitInLoops: each refusal is read alone
      const response = await ask(operation, call, "owner");
      expect(response.status).toBe(422);
      expect((await refusal(operation, response)).issues).toEqual([
        issueOf({ at: ["groupName"], code }),
      ]);
    }
  }
);

/** Two operations that take the same part, and what is wrong with it: one rule, so one code at one place. */
const planned = () => maintenance("a");
test.each<[string, object]>([
  ["a title left out", { title: undefined }],
  ["an empty title", { title: {} }],
  ["a long title", { title: { en: "a".repeat(201) } }],
  ["no component", { componentIds: [] }],
  ["a start in words", { startsAt: "2026-01-01" }],
  ["an end in words", { endsAt: "2026-01-01" }],
])("%s is refused alike on a new window and on a change", async (_, fault) => {
  const body = { ...planned(), ...fault };
  const { createMaintenance, editMaintenance } = managementOperations;
  const created = await ask(createMaintenance, { body }, "owner");
  const changed = await ask(
    editMaintenance,
    { body, params: { windowId: await makeWindow() } },
    "owner"
  );
  expect(created.status).toBe(422);
  expect(await changed.json()).toEqual(await created.json());
});

/** The lists of ids an operation takes, each with a real record's id, the same again, and then one no record has. */
const lists: readonly [
  "Component" | "Maintenance" | "Monitor" | "Page" | "Series",
  string,
  RuleCode,
  (string | number)[],
  () => Promise<object>,
][] = [
  [
    "Monitor",
    "channels",
    "no_channel",
    ["channels", 2],
    async () => {
      const id = await made("createChannel", channel());
      return { ...monitor(), channels: [id, id, "gone"] };
    },
  ],
  [
    "Monitor",
    "locations",
    "no_location",
    ["locations", 1],
    async () => ({ ...monitor(), locations: ["main", "gone"] }),
  ],
  [
    "Monitor",
    "monitors it depends on",
    "no_monitor",
    ["dependsOn", 1],
    async () => ({ ...monitor(), dependsOn: [await makeMonitor(), "gone"] }),
  ],
  [
    "Component",
    "monitors",
    "no_monitor",
    ["monitorIds", 2],
    async () => {
      const id = await makeMonitor();
      return { ...component, monitorIds: [id, id, "gone"] };
    },
  ],
  [
    "Page",
    "components",
    "no_component",
    ["layout", 1, "componentId"],
    async () => ({
      ...(await fullPage()),
      layout: [
        { componentId: await makeComponent(), kind: "component" },
        { componentId: "gone", kind: "component" },
      ],
    }),
  ],
  [
    "Page",
    "components in a group",
    "no_component",
    ["layout", 0, "componentIds", 1],
    async () => ({
      ...(await fullPage()),
      layout: [
        {
          componentIds: [await makeComponent(), "gone"],
          kind: "group",
          name: { en: "Core" },
        },
      ],
    }),
  ],
  [
    "Maintenance",
    "components",
    "no_component",
    ["componentIds", 2],
    async () => {
      const id = await makeComponent();
      return { ...maintenance(id), componentIds: [id, id, "gone"] };
    },
  ],
  [
    "Series",
    "components",
    "no_component",
    ["componentIds", 2],
    async () => {
      const id = await makeComponent();
      return { ...series(id), componentIds: [id, id, "gone"] };
    },
  ],
];
const editParams = {
  Component: async () => ({ componentId: await makeComponent() }),
  Maintenance: async () => ({ windowId: await makeWindow() }),
  Monitor: async () => ({ monitorId: await makeMonitor() }),
  Page: async () => ({ pageId: await made("createPage", page()) }),
  Series: async () => ({ seriesId: await makeSeries() }),
};

describe("a record that does not exist in a list of ids", () => {
  const counted = async () => [
    (await storage.monitors.list()).length,
    (await storage.components.list()).length,
    (await storage.maintenance.list()).length,
    (await storage.maintenance.listSeries()).length,
  ];
  for (const [record, list, code, at, body] of lists) {
    // A page is made with no layout.
    for (const verb of record === "Page"
      ? (["edit"] as const)
      : (["create", "edit"] as const)) {
      test(`${verb}${record} names it at its place among the ${list}, and stores nothing`, async () => {
        const params = verb === "edit" ? await editParams[record]() : undefined;
        const sent = await body();
        const before = await counted();
        const operation: ManagementOperation =
          managementOperations[`${verb}${record}` as const];
        const response = await ask(operation, { body: sent, params }, "owner");
        expect(response.status).toBe(422);
        expect((await refusal(operation, response)).issues).toEqual([
          issueOf({ at, code }),
        ]);
        expect(await counted()).toEqual(before);
      });
    }
  }

  for (const [record, list, code, at, body] of lists) {
    test(`edit${record} names it among the ${list} of a record read and sent back whole, and changes nothing`, async () => {
      const params = await editParams[record]();
      const name = `edit${record}` as const;
      const { read: stored, unmoved } = await sendable(name, params);
      // The names of the stored credentials are no credentials to save.
      const { credentials: _, ...whole } = stored;
      const sent = Object.entries(await body()).filter(
        ([part]) => part === at[0]
      );
      const operation: ManagementOperation = managementOperations[name];
      const response = await ask(
        operation,
        { body: { ...whole, ...Object.fromEntries(sent) }, params },
        "owner"
      );
      expect(response.status).toBe(422);
      expect((await refusal(operation, response)).issues).toEqual([
        issueOf({ at, code }),
      ]);
      const after = await sendable(name, params);
      expect(after.unmoved).toEqual(unmoved);
      expect(after.read.updatedAt).toEqual(stored.updatedAt);
    });
  }

  test.each(["testMonitor", "testStoredMonitor"] as const)(
    "%s refuses a list that names it, as a save does",
    async (name) => {
      const operation: ManagementOperation = managementOperations[name];
      const params =
        name === "testMonitor" ? undefined : await editParams.Monitor();
      const body = { ...monitor(), channels: ["gone"] };
      const response = await ask(operation, { body, params }, "owner");
      expect(response.status).toBe(422);
      expect((await refusal(operation, response)).issues).toEqual([
        issueOf({ at: ["channels", 0], code: "no_channel" }),
      ]);
    }
  );

  test.each([
    ["createMaintenance", maintenance],
    ["createSeries", series],
  ] as const)(
    "%s refuses the whole list when no component in it exists",
    async (name, body) => {
      const operation = managementOperations[name];
      const response = await ask(operation, { body: body("gone") }, "owner");
      expect(response.status).toBe(422);
      expect((await refusal(operation, response)).issues).toEqual([
        issueOf({ at: ["componentIds"], code: "no_component" }),
      ]);
    }
  );

  test("a key that may not write is told so, and not which records exist", async () => {
    const response = await ask(
      managementOperations.createMonitor,
      { body: { ...monitor(), channels: ["gone"] } },
      "viewer"
    );
    expect(response.status).toBe(403);
  });
});

describe("a test in the audit log", () => {
  /** The newest entry, which an operation just asked by the owner's key left. */
  const latest = async (operation: ManagementOperation, call: Call) => {
    expect((await ask(operation, call, "owner")).status).toBe(200);
    const [newest] = await storage.audit.list({ limit: 1 });
    return newest;
  };
  const { testChannel, testMonitor, testStoredMonitor } = managementOperations;

  test("a monitor's test names who, the monitor and the server, never the rest of its URL", async () => {
    const tested = new URL(address()).origin;
    const secret = "T0kenInTheUrl";
    const body = {
      ...monitor(),
      config: {
        type: "http",
        url: `${tested}/services/${secret}?key=${secret}#${secret}`,
      },
    };
    const fresh = await latest(testMonitor, { body });
    expect(fresh).toMatchObject({
      action: "monitor.test",
      actorId: "owner",
      detail: { tested },
      targetId: null,
    });
    const monitorId = await makeMonitor();
    const stored = await latest(testStoredMonitor, {
      body,
      params: { monitorId },
    });
    expect(stored).toMatchObject({
      action: "monitor.test",
      detail: { tested },
      targetId: monitorId,
    });
    expect(JSON.stringify([fresh, stored])).not.toContain(secret);
  });

  test("a channel's test names the channel and where it sent", async () => {
    const channelId = await made("createChannel", channel());
    expect(await latest(testChannel, { params: { channelId } })).toMatchObject({
      action: "channel.test",
      actorId: "owner",
      detail: { tested: new URL(address()).host },
      targetId: channelId,
    });
  });
});

test("a group sent one monitor that does not exist takes in none, and the audit log says nothing", async () => {
  const monitorId = await makeMonitor();
  const response = await ask(
    managementOperations.addToGroup,
    {
      body: { monitorIds: [monitorId, "made-up"] },
      params: { groupName: "Half" },
    },
    "owner"
  );
  expect(response.status).toBe(404);
  expect((await storage.monitors.find(monitorId))?.group).toBeUndefined();
  expect((await storage.monitors.organization()).groups).not.toContain("Half");
  const entries = await storage.audit.list({ limit: 100 });
  expect(entries.map(({ targetId }) => targetId)).not.toContain(
    `${monitorId},made-up`
  );
});

describe("the audit log", () => {
  const count = async () => {
    const [row] = await runSql(
      install.location,
      "SELECT COUNT(*) AS entries FROM audit_entries"
    );
    return Number(row?.entries);
  };
  const asked = async (name: ManagementOperationName, call: Call) => {
    const { status } = await ask(managementOperations[name], call, "owner");
    expect(status).toBeLessThan(300);
    return { entries: await count(), status };
  };

  test.each([
    "addToGroup",
    "cancelMaintenance",
    "deleteChannel",
    "deleteComponent",
    "deleteGroup",
    "deleteIncident",
    "deleteMonitor",
    "deletePage",
    "endSeries",
    "resumeMonitor",
  ] as const)(
    "%s sent twice: one answer, and no second entry",
    async (name) => {
      const call = await rows[name].accepted();
      const before = await count();
      const first = await asked(name, call);
      expect(first.entries).toBe(before + 1);
      expect(await asked(name, call)).toEqual(first);
    }
  );

  test("a pause of a paused monitor: an entry only when its end moves", async () => {
    const params = { monitorId: await makeMonitor() };
    const { entries } = await asked("pauseMonitor", { params });
    expect((await asked("pauseMonitor", { params })).entries).toBe(entries);
    const ending = { body: { durationMs: hour }, params };
    expect((await asked("pauseMonitor", ending)).entries).toBe(entries + 1);
  });

  test.each([
    "editChannel",
    "editComponent",
    "editIncident",
    "editMaintenance",
    "editMonitor",
    "editPage",
    "editSeries",
    "fixUpdate",
  ] as const)(
    "%s sent twice: an entry each time, as a save cannot tell what another changed meanwhile",
    async (name) => {
      const call = await rows[name].accepted();
      const { entries } = await asked(name, call);
      expect((await asked(name, call)).entries).toBe(entries + 1);
    }
  );

  test("two saves that meet, one putting back what the other changes: both recorded", async () => {
    const params = { componentId: await makeComponent() };
    const renamed = { ...component, name: { en: "Renamed" } };
    const before = await count();
    const pairs = 20;
    for (let pair = 0; pair < pairs; pair += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each pair starts from where the last one ended
      await Promise.all([
        asked("editComponent", { body: renamed, params }),
        asked("editComponent", { body: component, params }),
      ]);
    }
    expect(await count()).toBe(before + 2 * pairs);
  });

  test("a save that repairs a monitor whose events no longer read: recorded", async () => {
    const monitorId = await makeMonitor();
    await runSql(
      install.location,
      "UPDATE monitors SET events = 'x' WHERE id = ?",
      [monitorId]
    );
    const before = await count();
    const call = { body: monitor(), params: { monitorId } };
    expect((await asked("editMonitor", call)).entries).toBe(before + 1);
  });
});

test("a test of a monitor that does not exist sends nothing to the address in its body", async () => {
  let calls = 0;
  using server = Bun.serve({
    fetch: () => {
      calls += 1;
      return new Response("hello");
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  const body = {
    ...monitor(),
    config: { type: "http", url: `http://127.0.0.1:${server.port}/` },
  };
  const response = await ask(
    managementOperations.testStoredMonitor,
    { body },
    "owner"
  );
  expect(response.status).toBe(404);
  expect(calls).toBe(0);
});

/** A change that sends these parts of a window beside its title and message. */
async function sentTo(windowId: string, parts: object) {
  const { componentIds: _, endsAt: __, startsAt: ___, ...rest } = planned();
  const operation = managementOperations.editMaintenance;
  const call = { body: { ...rest, ...parts }, params: { windowId } };
  const response = await ask(operation, call, "owner");
  return { ...(await refusal(operation, response)), status: response.status };
}

test("a change to a scheduled window that sends some of its parts names the ones left out", async () => {
  const windowId = await makeWindow();
  const before = await storage.maintenance.find(windowId);
  const { componentIds, endsAt, startsAt } = planned();
  const required = (...parts: string[]) => ({
    issues: parts.map((part) => issueOf({ at: [part], code: "required" })),
    reason: "invalid",
    status: 422,
  });
  expect(await sentTo(windowId, { endsAt, startsAt })).toEqual(
    required("componentIds")
  );
  expect(await sentTo(windowId, { componentIds, endsAt })).toEqual(
    required("startsAt")
  );
  expect(await sentTo(windowId, { componentIds, startsAt })).toEqual(
    required("endsAt")
  );
  expect(await sentTo(windowId, { startsAt })).toEqual(
    required("componentIds", "endsAt")
  );
  expect(await storage.maintenance.find(windowId)).toEqual(before);
});

test("a change to a window in progress that sends its start or components is refused as changed", async () => {
  const windowId = await runningWindow();
  const before = await storage.maintenance.find(windowId);
  const { componentIds, endsAt, startsAt } = planned();
  const refused = { reason: "changed", status: 409 };
  expect(await sentTo(windowId, { endsAt, startsAt })).toEqual(refused);
  expect(await sentTo(windowId, { componentIds, endsAt })).toEqual(refused);
  expect(await sentTo(windowId, { startsAt })).toEqual(refused);
  expect(await sentTo(windowId, { componentIds })).toEqual(refused);
  expect(await storage.maintenance.find(windowId)).toEqual(before);
});

test.each<[PageAccessMode, object, string[]]>([
  ["public", {}, []],
  [
    "password",
    { addresses: ["192.0.2.0/24"], password: "correct horse" },
    ["192.0.2.0/24"],
  ],
  ["signed_in", {}, []],
  ["addresses", { addresses: ["192.0.2.0/24"] }, ["192.0.2.0/24"]],
])(
  "a page in %s mode answers its access to every role and nothing of its password to anyone",
  async (mode, rule, addresses) => {
    const { createPage, editPage, listPages, readPage } = managementOperations;
    const pageId = await made("createPage", page());
    const body = { ...(await fullPage()), access: { mode, ...rule } };
    const saved = await ask(editPage, { body, params: { pageId } }, "owner");
    const answers = [
      saved,
      ...(await Promise.all(
        roles.flatMap((role) => [
          ask(readPage, { params: { pageId } }, role),
          ask(listPages, { query: { limit: "100" } }, role),
        ])
      )),
    ];
    const texts = await Promise.all(answers.map((answer) => answer.text()));
    const access = { addresses, mode };
    for (const each of texts) {
      const answer = JSON.parse(each);
      const read = answer.items?.find((item: unknown) => idOf(item) === pageId);
      expect((read ?? answer).access).toEqual(access);
    }
    const draft = { locale: "en", slug: body.slug, title: "Example status" };
    const shown = await Promise.all([
      ask(createPage, { body: draft }, "owner").then((each) => each.text()),
      fetch(new URL(`/status/${body.slug}`, install.running.server.url)).then(
        (each) => each.text()
      ),
      fetch(
        new URL(`/api/pages/${pageId}/overview`, install.running.server.url)
      ).then((each) => each.text()),
      storage.audit.list({ limit: 100 }).then((each) => JSON.stringify(each)),
    ]);
    const stored = await storage.pages.find(pageId);
    const hash = await storage.pages.password(pageId);
    expect(hash !== undefined).toBe(mode === "password");
    const kept = [hash, stored?.access.passwordDigest, "correct horse"];
    for (const each of [...texts, ...shown]) {
      expect(each).not.toContain("passwordDigest");
      for (const secret of kept) {
        expect(secret !== undefined && each.includes(secret)).toBe(false);
      }
    }
  }
);

test("a page saved with no access stays closed to strangers and keeps its password", async () => {
  const { editPage } = managementOperations;
  const pageId = await made("createPage", page());
  const params = { pageId };
  const { access: _, ...rest } = await fullPage();
  const access = {
    addresses: ["192.0.2.0/24"],
    mode: "password",
    password: "correct horse",
  };
  await ask(editPage, { body: { ...rest, access }, params }, "owner");
  const [before, hash] = await Promise.all([
    storage.pages.find(pageId),
    storage.pages.password(pageId),
  ]);
  const saved = await ask(editPage, { body: rest, params }, "owner");
  expect(saved.status).toBe(200);
  expect((await storage.pages.find(pageId))?.access).toEqual(before?.access);
  expect(await storage.pages.password(pageId)).toBe(hash);
  const url = new URL(
    `/api/pages/${pageId}/overview`,
    install.running.server.url
  );
  expect((await fetch(url)).status).toBe(403);
});

test("a channel sent with no events takes every one, and one sent with a choice takes that", async () => {
  const channelId = await made("createChannel", channel());
  const params = { channelId };
  const { editChannel, readChannel } = managementOperations;
  const taken = async () =>
    (await (await ask(readChannel, { params }, "owner")).json()).events;
  expect(await taken()).toEqual([
    "down",
    "recovered",
    "degraded_started",
    "degraded_ended",
    "certificate_expiring",
    "domain_expiring",
  ]);
  const body = { ...channel(), events: ["recovered", "down"] };
  await ask(editChannel, { body, params }, "owner");
  expect(await taken()).toEqual(["down", "recovered"]);
});

test("a webhook's headers are read by name, and that list sent back keeps their values", async () => {
  const headers = [{ name: "X-Key", value: "k-51c0" }];
  const channelId = await made("createChannel", { ...channel(), headers });
  const params = { channelId };
  const { editChannel, readChannel } = managementOperations;
  const sealed = () => storage.channels.credentialsOf(channelId);
  const read = await (await ask(readChannel, { params }, "owner")).json();
  expect(read.headers).toEqual([{ name: "X-Key" }]);
  expect(JSON.stringify(read)).not.toContain("k-51c0");
  const before = await sealed();
  const body = { ...channel(), headers: read.headers };
  expect((await ask(editChannel, { body, params }, "owner")).status).toBe(200);
  expect(await sealed()).not.toBe(before);
  const again = await (await ask(readChannel, { params }, "owner")).json();
  expect(again.headers).toEqual([{ name: "X-Key" }]);
});

test("an update of an incident names the part it lacks", async () => {
  const params = { incidentId: await makeIncident() };
  const operation = managementOperations.postUpdate;
  const status = { componentId: "a", status: "fine" };
  const updates: [object, Named][] = [
    [
      { ...resolving, message: undefined },
      { at: ["message"], code: "required" },
    ],
    [
      { ...resolving, keep: undefined },
      { at: ["keep"], code: "required" },
    ],
    [
      { ...resolving, stage: undefined },
      { at: ["stage"], code: "required" },
    ],
    [watching, { at: ["statuses"], code: "required" }],
    [
      { ...watching, statuses: [status] },
      { at: ["statuses", 0, "status"], code: "unknown_option" },
    ],
  ];
  for (const [body, names] of updates) {
    // biome-ignore lint/performance/noAwaitInLoops: each refusal is read alone
    const response = await ask(operation, { body, params }, "owner");
    expect((await refusal(operation, response)).issues).toEqual([
      issueOf(names),
    ]);
  }
});

const readAs = async (
  name: ManagementOperationName,
  call: Call,
  role: Role = "viewer"
) => {
  const response = await ask(managementOperations[name], call, role);
  return { body: await response.json(), status: response.status };
};

describe("an outage's evidence", () => {
  test("an outage read by an agent: one small answer says why, what was seen and what else went down", async () => {
    // Outside five minutes of every other test's outages, so what it names is its own.
    const { monitorId, startedAt } = await failing();
    const other = await failing();
    const { body } = await readAs("readOutage", { params: { monitorId } });
    const { others, ...rest } = body;
    expect(rest).toEqual({
      captured: true,
      check: { attempts: 2, responseMs: 41, statusCode: 503 },
      failure: {
        assertion: { codes: ["2xx"], kind: "status" },
        params: {
          expected: ["2xx"],
          observed: 503,
          reason: "unexpected_status",
        },
      },
      lastGoodCheck: {
        responseMs: 35,
        startedAt: expect.any(Number),
        statusCode: 200,
      },
      monitorId,
      monitorName: "Website",
      reason: "unexpected_status",
      startedAt,
    });
    expect(rest.lastGoodCheck.startedAt).toBeLessThan(startedAt - 50_000);
    expect(others.items).toContainEqual({
      monitorId: other.monitorId,
      monitorName: "Website",
      reason: "unexpected_status",
      startedAt: other.startedAt,
    });
    expect(
      others.items.map((each: { monitorId: string }) => each.monitorId)
    ).not.toContain(monitorId);
    expect(others.items.length).toBeLessThanOrEqual(5);
    expect(others.total).toBeGreaterThanOrEqual(others.items.length);
  });

  test("holds the target's own body only when asked for it, under a name that says whose it is", async () => {
    const { monitorId } = await failing();
    const params = { monitorId };
    const quiet = await readAs("readOutage", { params });
    expect(quiet.body.captured).toBe(true);
    expect(JSON.stringify(quiet.body)).not.toContain(explained);
    const asked = await readAs("readOutage", {
      params,
      query: { body: "true" },
    });
    expect(asked.body.untrustedBody).toBe(explained);
  });

  test("a secret the monitor sends is masked everywhere a target that echoes it could put it", async () => {
    const secrets = {
      header: "header-secret-31337",
      password: "password-secret-31337",
    };
    const hostile = Bun.serve({
      // The password as it was sent and as it is read, in the body, a header and the status text.
      fetch: ({ headers }) => {
        const basic = headers.get("authorization") ?? "";
        const echo = `${basic} ${atob(basic.slice("Basic ".length))} ${headers.get("x-api-key")}`;
        return new Response(JSON.stringify({ status: echo }), {
          headers: { "x-echo": echo },
          status: 503,
          statusText: echo,
        });
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    try {
      const monitorId = await made("createMonitor", {
        ...monitor(),
        config: {
          assertions: [{ kind: "json_equals", path: "status", value: "ok" }],
          captureMode: "on_failure",
          type: "http",
          url: `http://127.0.0.1:${hostile.port}/`,
        },
        credentials: {
          auth: { kind: "basic", password: secrets.password, user: "ops" },
          headers: [{ name: "X-Api-Key", value: secrets.header }],
        },
      });
      // Its first check waits its turn behind the monitors other tests made in the same second.
      await readAs("checkMonitor", { params: { monitorId } }, "owner");
      const read = () =>
        readAs("readOutage", {
          params: { monitorId },
          query: { body: "true" },
        });
      let answer = await read();
      while (answer.status === 409) {
        // biome-ignore lint/performance/noAwaitInLoops: the install's own scheduler runs the check
        await Bun.sleep(50);
        answer = await read();
      }
      expect(answer.body.untrustedBody).toContain("[REDACTED]");
      expect(answer.body.failure.params.observed).toContain("[REDACTED]");
      const said = JSON.stringify(answer.body);
      expect(said).not.toContain("secret-31337");
      expect(said).not.toContain(btoa(`ops:${secrets.password}`));
    } finally {
      await hostile.stop(true);
    }
  });

  test("of one that is named is that one, and a start no outage has is none", async () => {
    const { monitorId, startedAt } = await failing();
    await storage.outages.close(monitorId, startedAt + 1);
    await storage.outages.open(monitorId, startedAt + 60_000, reasons.timeout);
    const at = (start: number) =>
      readAs("readOutage", {
        params: { monitorId },
        query: { startedAt: String(start) },
      });
    expect((await at(startedAt)).body.reason).toBe("unexpected_status");
    expect(
      (await readAs("readOutage", { params: { monitorId } })).body.reason
    ).toBe("timeout");
    expect((await at(startedAt + 1)).body).toEqual({ reason: "no_outage" });
  });
});

describe("what an agent's key may not publish", () => {
  test("comes back as a link to the form filled in, and nothing is stored", async () => {
    const body = incident(await makeComponent());
    const incidentId = await makeIncident();
    const before = await storage.incidents.list();
    const opened = await ask(
      managementOperations.createIncident,
      { body },
      "responder",
      true
    );
    const { link } = await opened.json();
    const [form, fragment = ""] = link.split("#");
    expect(form).toBe(
      `${install.running.server.url.origin}/admin/incidents/new`
    );
    expect(draftOfFragment(incidentCreateSchema, `#${fragment}`)).toEqual(
      incidentCreateSchema.parse(body)
    );
    const posted = await ask(
      managementOperations.postUpdate,
      { body: resolving, params: { incidentId } },
      "responder",
      true
    );
    expect((await posted.json()).link).toContain(
      `/admin/incidents/${incidentId}#`
    );
    expect(await storage.incidents.list()).toEqual(before);
  });

  test("an agent's draft the form would refuse: the answer names what to correct", async () => {
    const response = await ask(
      managementOperations.postUpdate,
      { body: { ...resolving, keep: undefined }, params: { incidentId: "x" } },
      "responder",
      true
    );
    expect(response.status).toBe(422);
    const { issues } = await refusal(managementOperations.postUpdate, response);
    expect(issues).toEqual([issueOf({ at: ["keep"], code: "required" })]);
  });
});

test("an answer of an install that was busy: its date is the second it answered in", async () => {
  for (let round = 0; round < 3; round += 1) {
    const busyUntil = Date.now() + 1100;
    while (Date.now() < busyUntil) {
      // Holds the loop the install shares with this test.
    }
    // biome-ignore lint/performance/noAwaitInLoops: one busy moment after another
    const response = await ask(managementOperations.listMonitors, {}, "viewer");
    const date = Date.parse(response.headers.get("date") ?? "");
    expect(date).toBeGreaterThanOrEqual(busyUntil - (busyUntil % 1000));
  }
}, 20_000);

test("a file of the most monitors, each with every field: read whole and planned", async () => {
  const { monitors, source } = await monitorsFile();
  const [full] = monitors;
  const response = await ask(
    managementOperations.applyMonitors,
    {
      body: {
        monitors: Array.from({ length: monitorsFileMax }, (_, index) => ({
          ...full,
          key: `m${index}`,
        })),
        source,
      },
      query: { dryRun: "true" },
    },
    "editor"
  );
  expect(response.status).toBe(200);
  expect((await response.json()).changes).toHaveLength(monitorsFileMax);
}, 20_000);

describe("a monitor's state", () => {
  test("a probe's result: the state says when the probe measured it, on the list and on its own read", async () => {
    const token = crypto.randomUUID();
    const probe = await storage.probes.create("Far", hashProbeToken(token));
    const monitorId = await made("createMonitor", {
      ...monitor(),
      locations: ["main", probe.id],
    });
    const read = async () =>
      (await readAs("readMonitor", { params: { monitorId } })).body;
    const ageMs = 400;
    /** Hands the probe's result in until the install knows the monitor and takes it. */
    const until = async (done: (body: Record<string, unknown>) => boolean) => {
      for (;;) {
        // biome-ignore lint/performance/noAwaitInLoops: one push and one read after another
        await fetch(
          new URL("/api/probe/v1/results", install.running.server.url),
          {
            body: JSON.stringify({
              results: [
                {
                  ageMs,
                  attempts: 1,
                  bytes: 5,
                  monitorId,
                  reason: "ok",
                  responseMs: 35,
                  result: "up",
                  statusCode: 200,
                },
              ],
            }),
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            method: "POST",
          }
        );
        const body = await read();
        if (done(body)) {
          return body;
        }
        await Bun.sleep(100);
      }
    };
    let ups = 0;
    await until(({ state }) => {
      ups += state === "up" ? 1 : 0;
      // A push after the first of them, which the install surely takes.
      return ups > 1;
    });
    // The probe measures nothing from here on, whatever is asked.
    const { body: asked } = await readAs(
      "checkMonitor",
      { params: { monitorId } },
      "owner"
    );
    let latest = 0;
    while (latest < asked.from) {
      // biome-ignore lint/performance/noAwaitInLoops: until the asked check is written
      const [check] = await storage.checks.recent(monitorId, 1);
      latest = check?.startedAt ?? 0;
      await Bun.sleep(50);
    }
    const body = await read();
    expect(body.state).toBe("up");
    expect(body.checkedAt).toBeLessThan(asked.from);
    const { total } = (await readAs("listMonitors", {})).body;
    const last = await readAs("listMonitors", {
      query: { limit: "1", offset: String(total - 1) },
    });
    expect(last.body.items[0]).toMatchObject({
      checkedAt: body.checkedAt,
      id: monitorId,
      state: "up",
    });
  }, 20_000);

  test("a paused monitor: a null state, and when it was last checked", async () => {
    const at = Date.now() - 1000;
    const monitorId = await makeMonitor();
    await storage.monitors.pause([monitorId]);
    await recordCheck(monitorId, "up", at);
    const { body } = await readAs("readMonitor", { params: { monitorId } });
    expect(body.state).toBeNull();
    expect(body.checkedAt).toBeGreaterThanOrEqual(at);
  });

  test("a check from before the install started, of a monitor checked from probes: its time is not told", async () => {
    const monitorId = await checked("up", Date.now() - 1000);
    const { body } = await readAs("readMonitor", { params: { monitorId } });
    expect(body.state).toBe("up");
    expect(body).not.toHaveProperty("checkedAt");
  });

  test("a monitor none of whose probes reports: a null state", async () => {
    const monitorId = await checked("up", Date.now() - hour);
    const { body } = await readAs("readMonitor", { params: { monitorId } });
    expect(body.state).toBeNull();
  });
});

describe("a pause's body", () => {
  const { pauseMonitor } = managementOperations;

  test.each<[string, Call]>([
    ["no body", {}],
    ["an empty object", { body: {} }],
  ])("%s pauses with no end", async (_, call) => {
    const monitorId = await makeMonitor();
    const response = await ask(
      pauseMonitor,
      { ...call, params: { monitorId } },
      "editor"
    );
    expect(response.status).toBe(204);
    const stored = await storage.monitors.find(monitorId);
    expect(stored).toMatchObject({ paused: true });
    expect(stored?.resumeAt).toBeUndefined();
  });

  test.each<[string, string, number, readonly Named[] | undefined]>([
    ["is cut off", '{"durationMs":1800000', 400, undefined],
    ["is a form's", "durationMs=1800000", 400, undefined],
    [
      "names the length by another field",
      '{"duration":1800000}',
      422,
      [{ at: [], code: "unknown_key" }],
    ],
    [
      "has a field beside the length",
      '{"durationMs":1800000,"reason":"deploy"}',
      422,
      [{ at: [], code: "unknown_key" }],
    ],
    [
      "gives null for the length",
      '{"durationMs":null}',
      422,
      [{ at: ["durationMs"], code: "wrong_type" }],
    ],
    ["is a number", "1800000", 422, [{ at: [], code: "wrong_type" }]],
  ])("one that %s is refused, and nothing is paused", async (...row) => {
    const [, raw, status, names] = row;
    const monitorId = await makeMonitor();
    const call = { params: { monitorId }, raw };
    const response = await ask(pauseMonitor, call, "editor");
    expect(response.status).toBe(status);
    const { issues } = await refusal(pauseMonitor, response);
    expect(issues).toEqual(names?.map(issueOf));
    expect(await storage.monitors.find(monitorId)).toMatchObject({
      paused: false,
    });
  });
});

/** Calls with one key misspelled, whose loss would change what the call does. */
type Misspelled = readonly [
  ManagementOperationName,
  string,
  () => Promise<Call & { readonly at?: Named["at"] }>,
];
const misspelled: readonly Misspelled[] = [
  [
    "createMonitor",
    "its channels",
    async () => ({ body: { ...monitor(), chanels: ["a"] } }),
  ],
  [
    "createMonitor",
    "its assertions",
    async () => ({
      at: ["config"],
      body: { ...monitor(), config: { ...monitor().config, asertions: [] } },
    }),
  ],
  [
    "createMonitor",
    "its credentials",
    async () => ({
      at: ["credentials"],
      body: {
        ...monitor(),
        credentials: { atuh: { kind: "bearer", token: "t" } },
      },
    }),
  ],
  [
    "createMonitor",
    "an OAuth scope",
    async () => ({
      at: ["credentials", "auth"],
      body: {
        ...monitor(),
        credentials: {
          auth: {
            clientId: "raaqeb",
            clientSecret: "hunter2",
            kind: "oauth2",
            scop: "read",
            tokenUrl: address(),
          },
        },
      },
    }),
  ],
  [
    "createMonitor",
    "a header's value",
    async () => ({
      at: ["credentials", "headers", 0],
      body: {
        ...monitor(),
        credentials: { headers: [{ name: "a", valu: "x", value: "y" }] },
      },
    }),
  ],
  [
    "createMonitor",
    "an assertion's part",
    async () => ({
      at: ["config", "assertions", 0],
      body: {
        ...monitor(),
        config: {
          ...monitor().config,
          assertions: [{ code: [500], codes: ["2xx"], kind: "status" }],
        },
      },
    }),
  ],
  [
    "createMonitor",
    "a heartbeat's schedule",
    async () => ({
      at: ["config", "schedule"],
      body: {
        ...heartbeat,
        config: {
          ...heartbeat.config,
          schedule: { every: 60_000, everyMs: 300_000, kind: "every" },
        },
      },
    }),
  ],
  [
    "createMonitor",
    "the record it expects",
    async () => ({
      at: ["config"],
      body: {
        ...monitor(),
        config: { expcted: "192.0.2.1", name: "a.test", type: "dns" },
      },
    }),
  ],
  [
    "testMonitor",
    "its group",
    async () => ({ body: { ...monitor(), grup: "Website" } }),
  ],
  [
    "editMonitor",
    "its channels",
    async () => ({
      body: { ...monitor(), chanels: ["a"] },
      params: { monitorId: await makeMonitor() },
    }),
  ],
  [
    "editMonitor",
    "a new password",
    async () => {
      const auth = { kind: "basic", user: "ops" };
      const stored = {
        ...monitor(),
        credentials: { auth: { ...auth, password: "old" } },
      };
      return {
        at: ["credentials", "auth"],
        body: {
          ...monitor(),
          credentials: { auth: { ...auth, pasword: "new" } },
        },
        params: { monitorId: await made("createMonitor", stored) },
      };
    },
  ],
  [
    "testStoredMonitor",
    "its group",
    async () => ({
      body: { ...monitor(), grup: "Website" },
      params: { monitorId: await makeMonitor() },
    }),
  ],
  [
    "editPage",
    "who may open it",
    async () => {
      const { access, ...rest } = await fullPage();
      const pageId = await made("createPage", page());
      return { body: { ...rest, acces: access }, params: { pageId } };
    },
  ],
  [
    "editPage",
    "its new password",
    async () => {
      const pageId = await made("createPage", page());
      const params = { pageId };
      const open = await fullPage();
      const access = { mode: "password" };
      const body = { ...open, access: { ...access, password: "old password" } };
      await ask(managementOperations.editPage, { body, params }, "owner");
      return {
        at: ["access"],
        body: { ...open, access: { ...access, pasword: "new password" } },
        params,
      };
    },
  ],
  ...["noindx", "subscriptons"].map(
    (key): Misspelled => [
      "editPage",
      `its customization as ${key}`,
      async () => {
        const body = await fullPage();
        return {
          at: ["customization"],
          body: {
            ...body,
            customization: { ...body.customization, [key]: [] },
          },
          params: { pageId: await made("createPage", page()) },
        };
      },
    ]
  ),
  [
    "editPage",
    "a footer link's part",
    async () => {
      const body = await fullPage();
      const [link] = body.customization.footerLinks;
      const footerLinks = [{ ...link, titel: "Home" }];
      return {
        at: ["customization", "footerLinks", 0],
        body: {
          ...body,
          customization: { ...body.customization, footerLinks },
        },
        params: { pageId: await made("createPage", page()) },
      };
    },
  ],
  [
    "createChannel",
    "its language",
    async () => ({ body: { ...channel(), lcoale: "ar" } }),
  ],
  [
    "editChannel",
    "its address",
    async () => ({
      at: ["values"],
      body: { ...channel(), values: { ulr: address() } },
      params: { channelId: await made("createChannel", channel()) },
    }),
  ],
  [
    "createIncident",
    "who is told",
    async () => ({
      body: { ...incident(await makeComponent()), notfy: false },
    }),
  ],
  [
    "createIncident",
    "a component's status",
    async () => {
      const componentId = await makeComponent();
      const statuses = [
        { componentId, staus: "major_outage", status: "operational" },
      ];
      return {
        at: ["statuses", 0],
        body: { ...incident(componentId), statuses },
      };
    },
  ],
  [
    "postUpdate",
    "who is told",
    async () => ({
      body: { ...resolving, notfy: false },
      params: { incidentId: await makeIncident() },
    }),
  ],
  [
    "editMaintenance",
    "its end",
    async () => ({
      body: { ...text, endAt: Date.now() + hour },
      params: { windowId: await runningWindow() },
    }),
  ],
];
test.each(misspelled)(
  "%s refuses a body that misspells %s",
  async (name, _, callOf) => {
    const { at = [], ...call } = await callOf();
    const operation = managementOperations[name];
    const response = await ask(operation, call, "owner");
    expect(response.status).toBe(422);
    const { issues } = await refusal(operation, response);
    expect(issues).toEqual([issueOf({ at, code: "unknown_key" })]);
  }
);

describe("an answer to a refused body", () => {
  const long = "k".repeat(1000);
  const names = Object.fromEntries(
    Array.from({ length: 5000 }, (_, at) => [`${at}${long}`, "x"])
  );

  test.each<[string, () => object, ManagementOperationName]>([
    ["the body", () => ({ ...heartbeat, ...names }), "createMonitor"],
    [
      "a channel's values",
      () => ({ ...channel(), values: names }),
      "createChannel",
    ],
  ])(
    "5,000 unknown keys in %s: a few are named and the rest counted",
    async (_, input, name) => {
      const operation = managementOperations[name];
      const response = await ask(operation, { body: input() }, "owner");
      expect(response.status).toBe(422);
      const answer = await response.text();
      expect(answer).toContain("+4995");
      expect(answer.length).toBeLessThan(2000);
    }
  );

  test("a long key in the place of a fault: named by its start", async () => {
    const { createChannel } = managementOperations;
    const body = { ...channel(), values: { [long]: 1 } };
    const response = await ask(createChannel, { body }, "owner");
    expect(response.status).toBe(422);
    expect((await response.text()).length).toBeLessThan(1000);
  });
});

test("a create that asks for a paused monitor: refused, not made running", async () => {
  const { createMonitor } = managementOperations;
  const before = (await storage.monitors.list()).length;
  const body = { ...monitor(), paused: true };
  const response = await ask(createMonitor, { body }, "owner");
  expect(response.status).toBe(422);
  expect((await refusal(createMonitor, response)).issues).toEqual([
    issueOf({ at: [], code: "unknown_key" }),
  ]);
  expect(await storage.monitors.list()).toHaveLength(before);
});

/** A record as its read answers it, changed by nothing and sent back whole. */
const sentBack: readonly [
  ManagementOperationName,
  ManagementOperationName,
  () => Promise<Readonly<Record<string, string>>>,
][] = [
  [
    "readMonitor",
    "editMonitor",
    async () => {
      const monitorId = await made("createMonitor", heartbeat);
      await storage.monitors.pause([monitorId], hour);
      return { monitorId };
    },
  ],
  [
    "readMonitor",
    "testStoredMonitor",
    async () => ({ monitorId: await makeMonitor() }),
  ],
  [
    "readPage",
    "editPage",
    async () => {
      const pageId = await made("createPage", page());
      const body = await fullPage();
      const { editPage } = managementOperations;
      await ask(editPage, { body, params: { pageId } }, "owner");
      return { pageId };
    },
  ],
  [
    "readPage",
    "editPage",
    async () => {
      const pageId = await made("createPage", page());
      const access = { mode: "password", password: "a password" };
      const body = { ...(await fullPage()), access };
      const { editPage } = managementOperations;
      await ask(editPage, { body, params: { pageId } }, "owner");
      return { pageId };
    },
  ],
  [
    "readMaintenance",
    "editMaintenance",
    async () => ({ windowId: await makeWindow() }),
  ],
];
test.each(sentBack)(
  "what %s answers is accepted whole by %s",
  async (read, change, paramsOf) => {
    const params = await paramsOf();
    const response = await ask(managementOperations[read], { params }, "owner");
    // The names of the stored credentials are no credentials to save.
    const { credentials: _, ...body } = await response.json();
    expect(body).toHaveProperty("id");
    const operation = managementOperations[change];
    const changed = await ask(operation, { body, params }, "owner");
    expect(changed.status).toBe(200);
  }
);

test("a monitor as the list answers it is accepted whole by a change", async () => {
  const { editMonitor, listMonitors } = managementOperations;
  const name = "Answered by the list";
  const monitorId = await made("createMonitor", { ...monitor(), name });
  const listed = await ask(listMonitors, { query: { name } }, "owner");
  const { items } = await listed.json();
  const body = items.find((each: { id: string }) => each.id === monitorId);
  expect(body).toHaveProperty("state");
  const changed = await ask(
    editMonitor,
    { body, params: { monitorId } },
    "owner"
  );
  expect(changed.status).toBe(200);
});

/** One value of each JSON kind, and an object that no code can read as text. */
const kinds: readonly unknown[] = [
  {},
  { toString: null },
  [],
  1,
  "x",
  true,
  null,
];
type Path = readonly (number | string)[];

/** The place of every part of a body, the body itself first. */
function partsOf(value: unknown, at: Path = []): Path[] {
  const inner =
    typeof value === "object" && value !== null
      ? Object.entries(value).flatMap(([name, each]) =>
          partsOf(each, [...at, Array.isArray(value) ? Number(name) : name])
        )
      : [];
  return [at, ...inner];
}

/** The body with another value at a place. */
function replaced(body: unknown, [key, ...rest]: Path, by: unknown): unknown {
  if (key === undefined) {
    return by;
  }
  if (Array.isArray(body)) {
    return body.map((each, at) =>
      at === key ? replaced(each, rest, by) : each
    );
  }
  const parts = z.record(z.string(), z.unknown()).parse(body);
  return { ...parts, [key]: replaced(parts[key], rest, by) };
}

const bodies = z.object({
  requestBody: z.object({
    content: z.object({
      "application/json": z.object({ schema: z.looseObject({}) }),
    }),
  }),
});
/** The body the document says the operation takes. */
const bodyOf = ({ method, path }: ManagementOperation) =>
  z.fromJSONSchema(
    bodies.parse(z.record(z.string(), z.unknown()).parse(paths[path])[method])
      .requestBody.content["application/json"].schema
  );

/** Accepted bodies with parts the one of the operation's row lacks. */
const moreBodies: Partial<Record<ManagementOperationName, object[]>> = {
  createMonitor: [
    // Refused for its key alone, once every rule that reads its address has run.
    {
      ...webhook,
      config: { ...https, clientCertificate: pem("CERTIFICATE") },
    },
    {
      ...webhook,
      credentials: { headers: [{ name: "X-Api-Key", value: "a secret" }] },
    },
  ],
};

for (const [name, operation] of operations) {
  if (!(isRow(name) && operation.body)) {
    continue;
  }
  const schema = bodyOf(operation);
  // The row's own body, then the others: a test for each kind, so none sends more than a key takes.
  const cases = [undefined, ...(moreBodies[name] ?? [])].flatMap((more, at) =>
    kinds.map((kind) => ({ at, kind, more, what: JSON.stringify(kind) }))
  );

  test.each(cases)(
    `${name} body $at, each part sent as $what: refused, and never fails`,
    async ({ kind, more, what }) => {
      const { body, params } = await rows[name].accepted();
      const whole = z.record(z.string(), z.unknown()).parse(more ?? body);
      const every = Object.fromEntries(
        Object.keys(whole).map((part) => [part, kind])
      );
      const sent: [Path, unknown][] = [
        ...partsOf(whole).map((at): [Path, unknown] => [
          at,
          replaced(whole, at, kind),
        ]),
        [["every part"], every],
      ];
      // A value the document allows may be taken, or refused for a rule of its own.
      const allows = ([, changed]: [Path, unknown]) =>
        operation.bodyOptional || schema.safeParse(changed).success;
      const allowed = sent.filter(allows);
      const refused = sent.filter((each) => !allows(each));
      const faults: string[] = [];
      await withKey("owner", async (key) => {
        const judge = async (
          [at, changed]: [Path, unknown],
          right: (status: number) => boolean
        ) => {
          const response = await send(
            operation,
            { body: changed, params },
            key
          );
          const answer = await response.text();
          if (!right(response.status)) {
            faults.push(
              `${at.join(".")} as ${what}: ${response.status} ${answer}`
            );
          }
        };
        // Together, since a refused body writes nothing.
        await Promise.all(
          refused.map((each) => judge(each, (status) => status === 422))
        );
        for (const each of allowed) {
          // biome-ignore lint/performance/noAwaitInLoops: one change at a time to one record
          await judge(each, (status) => status < 500);
        }
      });
      expect(faults).toEqual([]);
    }
  );
}

/** What a test's title says of an answer beside the document. */
const worded = (differs: Differences) =>
  differs.length === 0
    ? "is what the document says"
    : "differs from the document as known";

type PutName = {
  [Name in ManagementOperationName]: (typeof managementOperations)[Name]["method"] extends "put"
    ? Name
    : never;
}[ManagementOperationName];
type Params = Record<string, string>;
type Shape = () => Promise<Params>;

/** A config of every check type, on this machine. */
const configs = (): Record<CheckType, object> => {
  const host = { host: "127.0.0.1", port: target.port };
  return {
    dns: {
      name: "raaqeb.test",
      recordType: "A",
      resolver: "127.0.0.1",
      type: "dns",
    },
    docker: { container: "web", endpoint: "/nowhere.sock", type: "docker" },
    grpc: { ...host, service: "shop.Cart", type: "grpc" },
    heartbeat: heartbeat.config,
    http: https,
    mongodb: { query: '{"ping":1}', type: "mongodb" },
    mysql: { expected: "1", query: "SELECT 1", type: "mysql" },
    postgres: { expected: "1", query: "SELECT 1", type: "postgres" },
    redis: { type: "redis" },
    tcp: {
      ...host,
      expected: "ready",
      send: "PING",
      startTls: "smtp",
      tls: true,
      tlsExpiryDays: 14,
      type: "tcp",
    },
    udp: { ...host, send: "ping", type: "udp" },
    webhook: webhook.config,
    websocket: { type: "websocket", url: "ws://127.0.0.1:1/" },
  };
};
const databaseUrls: Partial<Record<CheckType, string>> = {
  mongodb: "mongodb://ops:hunter2@127.0.0.1:1/app",
  mysql: "mysql://ops:hunter2@127.0.0.1:1/app",
  postgres: "postgres://ops:hunter2@127.0.0.1:1/app",
  redis: "redis://ops:hunter2@127.0.0.1:1/0",
};
const keyHeaders = [{ name: "X-Api-Key", value: "a secret" }];

const monitorShape =
  (fields: () => object | Promise<object>): Shape =>
  async () => ({
    monitorId: await made("createMonitor", {
      ...monitor(),
      ...(await fields()),
    }),
  });
const withAuth = (auth: object) =>
  monitorShape(() => ({
    config: https,
    credentials: { auth, headers: keyHeaders },
  }));
/** A certificate and its key, made once. */
const pair = Promise.withResolvers<{ cert: string; key: string }>();

const pageShape =
  (access: { mode: PageAccessMode; [field: string]: unknown }): Shape =>
  async () => {
    const pageId = await made("createPage", page());
    const body = { ...(await fullPage()), access };
    const call = { body, params: { pageId } };
    const saved = await ask(managementOperations.editPage, call, "owner");
    expect(saved.status).toBe(200);
    return { pageId };
  };

const channelShape =
  (type: ChannelType, values: Record<string, string>): Shape =>
  async () => {
    if (type === "email") {
      // The one sign-in mail goes through is no key's to change.
      const { id } = await storage.channels.create({
        appliesToNew: false,
        config: {},
        locale: "en",
        name: "Sign-in mail",
        type,
      });
      await storage.settings.set(authEmailChannel, id);
    }
    return {
      channelId: await made("createChannel", {
        ...channelOf(type),
        locale: "en",
        values,
      }),
    };
  };

/** Every shape of every record that a `PUT` changes: a new operation, check type or channel type is a type error or a test here until it has one. */
const shapes: { readonly [Name in PutName]: () => Record<string, Shape> } = {
  editChannel: () => ({
    ...Object.fromEntries(
      channelTypes.map((type) => [type, channelShape(type, sampleValues[type])])
    ),
    "email with a user name": channelShape("email", {
      ...sampleValues.email,
      password: "hunter2",
      username: "ops",
    }),
    "ntfy with a token": channelShape("ntfy", {
      ...sampleValues.ntfy,
      token: "hunter2",
    }),
  }),
  editComponent: () => ({
    plain: async () => ({ componentId: await makeComponent() }),
    "linked to a monitor": async () => ({
      componentId: await made("createComponent", {
        ...component,
        monitorIds: [await makeMonitor()],
      }),
    }),
  }),
  editIncident: () => ({
    open: async () => ({ incidentId: await makeIncident() }),
    resolved: async () => ({ incidentId: await resolvedIncident() }),
    "with a start": async () => ({
      incidentId: await made("createIncident", {
        ...incident(await makeComponent()),
        beganAt: Date.now() - hour,
      }),
    }),
    "published already resolved": async () => ({
      incidentId: await made("createIncident", {
        ...incident(await makeComponent()),
        beganAt: Date.now() - 2 * hour,
        resolvedAt: Date.now() - hour,
        stage: "resolved",
      }),
    }),
  }),
  editMaintenance: () => ({
    scheduled: async () => ({ windowId: await makeWindow() }),
    "with no message": async () => {
      const { message: _, ...rest } = maintenance(await makeComponent());
      return { windowId: await made("createMaintenance", rest) };
    },
    "in progress": async () => ({ windowId: await runningWindow() }),
    completed: async () => {
      const windowId = await runningWindow();
      await ask(
        managementOperations.endMaintenance,
        { params: { windowId } },
        "owner"
      );
      await storage.maintenance.advance(Date.now());
      expect((await storage.maintenance.find(windowId))?.stage).toBe(
        "completed"
      );
      return { windowId };
    },
  }),
  editMonitor: () => ({
    ...Object.fromEntries(
      Object.entries(configs()).map(([type, config]) => {
        const url = Object.entries(databaseUrls).find(
          ([each]) => each === type
        )?.[1];
        return [
          type,
          monitorShape(() => ({
            config,
            ...(url && { credentials: { url } }),
          })),
        ];
      })
    ),
    "http with every field": monitorShape(fullMonitor),
    "http with a bearer token": withAuth({ kind: "bearer", token: "hunter2" }),
    "http with OAuth 2.0": withAuth({
      clientId: "raaqeb",
      clientSecret: "hunter2",
      kind: "oauth2",
      scope: "read",
      tokenUrl: "http://127.0.0.1:1/token",
    }),
    "http with a client certificate": monitorShape(async () => {
      const { cert, key } = await pair.promise;
      return {
        config: { ...https, clientCertificate: cert },
        credentials: { clientKey: { key } },
      };
    }),
    "webhook with a header": monitorShape(() => ({
      config: webhook.config,
      credentials: { headers: keyHeaders },
    })),
  }),
  editPage: () => ({
    "as made": async () => ({ pageId: await made("createPage", page()) }),
    public: pageShape({ mode: "public" }),
    "behind a password": pageShape({
      addresses: ["192.0.2.0/24"],
      mode: "password",
      password: "correct horse",
    }),
    "signed in": pageShape({ mode: "signed_in" }),
    "by address": pageShape({ addresses: ["192.0.2.0/24"], mode: "addresses" }),
  }),
  editSeries: () => ({
    weekly: async () => ({ seriesId: await makeSeries() }),
    "monthly with no message": async () => {
      const { message: _, ...rest } = series(await makeComponent());
      const days = { day: 31, repeat: "monthly_day" };
      const recurrence = { ...rest.recurrence, days };
      return { seriesId: await made("createSeries", { ...rest, recurrence }) };
    },
  }),
  fixUpdate: () => ({
    open: async () => {
      const incidentId = await makeIncident();
      const read = await storage.incidents.find(incidentId);
      return { incidentId, updateId: read?.updates[0]?.id ?? "" };
    },
  }),
};

/** The record at the operation's own address, or an incident's update, which its incident's read holds. */
async function recordAt(
  name: PutName,
  params: Params
): Promise<Record<string, unknown>> {
  const { path } = managementOperations[name];
  const read = Object.values(managementOperations).find(
    (each) => each.method === "get" && each.path === path
  );
  const response = await ask(
    read ?? managementOperations.readIncident,
    { params },
    "owner"
  );
  const record = z.record(z.string(), z.unknown()).parse(await response.json());
  // Beside the status, so a read refused now and then says why.
  expect([response.status, record.reason]).toEqual([200, undefined]);
  if (read) {
    return record;
  }
  const { updates } = z
    .object({ updates: z.array(z.looseObject({ id: z.string() })) })
    .parse(record);
  return updates.find(({ id }) => id === params.updateId) ?? {};
}

/** A record as it is read, and what of it a save that changes nothing leaves alone: all but the time of the save, how far a series is scheduled, which moves with the clock, and a monitor's state, which its checks move. */
async function sendable(name: PutName, params: Params) {
  const read = await recordAt(name, params);
  const {
    checkedAt: _,
    scheduledUntil: __,
    state: ___,
    updatedAt: ____,
    ...unmoved
  } = read;
  return { read, unmoved };
}

/** The secrets behind a record, opened: what no answer shows. */
async function secretsOf({
  channelId,
  monitorId,
  pageId,
}: Partial<Params>): Promise<unknown> {
  const { key } = install;
  if (monitorId !== undefined) {
    const sealed = await storage.monitors.credentialsOf(monitorId);
    const token = await storage.monitors.heartbeatTokenOf(monitorId);
    return [sealed && (await openCredentials(key, sealed)), token];
  }
  if (channelId !== undefined) {
    const sealed = await storage.channels.credentialsOf(channelId);
    return sealed && (await openSecrets(key, sealed));
  }
  return pageId && (await storage.pages.password(pageId));
}

/** Every operation that replaces a record, by its name. */
const puts = Object.keys(shapes).filter((name): name is PutName =>
  Object.hasOwn(shapes, name)
);

describe("a record read and sent back unchanged is stored as it was", () => {
  beforeAll(async () => {
    const { cleanup: remove, client } = await mutualTls();
    await remove();
    pair.resolve(client);
  });
  for (const name of puts) {
    test(`${name}, in every shape`, async () => {
      const faults: string[] = [];
      for (const [shape, make] of Object.entries(shapes[name]())) {
        // biome-ignore lint/performance/noAwaitInLoops: one record at a time, so a fault names its shape
        const params = await make();
        const { read, unmoved } = await sendable(name, params);
        const secrets = await secretsOf(params);
        const call = { body: read, params };
        const response = await ask(managementOperations[name], call, "owner");
        if (response.status !== 200) {
          faults.push(`${shape}: ${response.status} ${await response.text()}`);
          continue;
        }
        const after = await sendable(name, params);
        const kept = [after.unmoved, await secretsOf(params)];
        if (!Bun.deepEquals(kept, [unmoved, secrets])) {
          faults.push(
            `${shape}: ${Bun.inspect(kept)} was ${Bun.inspect([unmoved, secrets])}`
          );
        }
      }
      expect(faults).toEqual([]);
    });
  }
});

/** The record read, with these parts of it changed, sent back; its answer and the secrets it leaves. */
async function changedTo(
  name: PutName,
  params: Params,
  change: (read: Record<string, unknown>) => object
) {
  const { read } = await sendable(name, params);
  const body = { ...read, ...change(read) };
  const response = await ask(
    managementOperations[name],
    { body, params },
    "owner"
  );
  const answer = await response.json();
  return { answer, secrets: await secretsOf(params), status: response.status };
}

describe("a secret a save does not send is kept, one it sends replaces it, and an empty one clears it", () => {
  const basic = { kind: "basic", password: "hunter2", user: "ops" };
  const proxyAuth = { password: "hunter3", user: "proxy" };
  const guarded = async () => {
    const { cert, key } = await pair.promise;
    const config = { ...https, clientCertificate: cert, proxy: address() };
    const clientKey = { key };
    const credentials = {
      auth: basic,
      clientKey,
      headers: keyHeaders,
      proxyAuth,
    };
    const body = { ...monitor(), config, credentials };
    return {
      credentials,
      params: { monitorId: await made("createMonitor", body) },
    };
  };
  const credentialsAfter = async (credentials: unknown) => {
    const { credentials: stored, params } = await guarded();
    const { secrets, status } = await changedTo("editMonitor", params, () => ({
      credentials,
    }));
    expect(status).toBe(200);
    return { left: z.array(z.unknown()).parse(secrets)[0], stored };
  };

  test.each([undefined, {}])(
    "a monitor saved with its credentials as %p keeps every one",
    async (credentials) => {
      const { left, stored } = await credentialsAfter(credentials);
      expect(left).toEqual(stored);
    }
  );

  test("each of a monitor's credentials is cleared by a null, and its headers by an empty list", async () => {
    const { left } = await credentialsAfter({
      auth: null,
      headers: [],
      proxyAuth: null,
    });
    const { key } = await pair.promise;
    expect(left).toEqual({ clientKey: { key }, headers: [] });
  });

  test("one of a monitor's credentials replaced leaves the others", async () => {
    const { left, stored } = await credentialsAfter({
      auth: { kind: "bearer", token: "new" },
      proxyUser: "other",
    });
    expect(left).toEqual({
      ...stored,
      auth: { kind: "bearer", token: "new" },
      proxyAuth: { ...proxyAuth, user: "other" },
    });
  });

  test("a certificate and a proxy taken out of a monitor take their secrets with them", async () => {
    const { params } = await guarded();
    const { secrets, status } = await changedTo("editMonitor", params, () => ({
      config: https,
    }));
    expect(status).toBe(200);
    expect(z.array(z.unknown()).parse(secrets)[0]).toEqual({
      auth: basic,
      headers: keyHeaders,
    });
  });

  test("a test of a stored monitor sends the credentials its body leaves out", async () => {
    const seen: (string | null)[] = [];
    using server = Bun.serve({
      fetch: (request) => {
        seen.push(request.headers.get("authorization"));
        return new Response("hello");
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    const config = { type: "http", url: `http://127.0.0.1:${server.port}/` };
    const body = { ...monitor(), config };
    const stored = { ...body, credentials: { auth: basic } };
    const params = { monitorId: await made("createMonitor", stored) };
    await storage.monitors.pause([params.monitorId]);
    const { testStoredMonitor } = managementOperations;
    await ask(testStoredMonitor, { body, params }, "owner");
    // The monitor's own first check may come before the test's.
    expect(seen.at(-1)).toBe(`Basic ${btoa("ops:hunter2")}`);
  });

  test("a channel's secret is replaced and its optional one cleared by an empty text, the rest of it as read", async () => {
    const params = await channelShape("ntfy", {
      ...sampleValues.ntfy,
      token: "hunter2",
    })();
    const { topic } = sampleValues.ntfy;
    const renewed = await changedTo("editChannel", params, () => ({
      values: { token: "new" },
    }));
    expect(renewed.secrets).toEqual({ token: "new", topic });
    const cleared = await changedTo("editChannel", params, () => ({
      values: { token: "" },
    }));
    expect(cleared.secrets).toEqual({ topic });
    expect(cleared.answer.config).toEqual({ server: sampleValues.ntfy.server });
  });

  test("a channel's required secret sent empty, or a wrong value in `config`, is refused where it was sent", async () => {
    const params = await channelShape("ntfy", sampleValues.ntfy)();
    const empty = await changedTo("editChannel", params, () => ({
      values: { topic: "" },
    }));
    expect(empty.answer.issues).toEqual([
      issueOf({ at: ["values", "topic"], code: "required" }),
    ]);
    const wrong = await changedTo("editChannel", params, () => ({
      config: { server: "no address" },
    }));
    expect(wrong.answer.issues).toEqual([
      issueOf({ at: ["config", "server"], code: "channel_value" }),
      // An address that cannot be read is not the one the topic was typed for.
      issueOf({ at: ["values", "topic"], code: "secret_not_stored" }),
    ]);
  });

  test("a channel's secret sent in `config` is refused, and no audit entry holds it", async () => {
    const params = await channelShape("ntfy", sampleValues.ntfy)();
    const { answer } = await changedTo("editChannel", params, () => ({
      config: { ...sampleValues.ntfy, topic: "misplaced" },
    }));
    expect(answer.issues).toEqual([
      issueOf({ at: ["config"], code: "unknown_key" }),
    ]);
    const entries = await storage.audit.list({ limit: 100 });
    expect(JSON.stringify(entries)).not.toContain("misplaced");
  });

  test("a page saved with no access keeps its mode, its addresses and its password", async () => {
    const access = { addresses: ["192.0.2.0/24"], mode: "password" } as const;
    const params = await pageShape({ ...access, password: "correct horse" })();
    const { pageId = "" } = params;
    const before = await secretsOf(params);
    const { secrets, status } = await changedTo("editPage", params, () => ({
      access: undefined,
    }));
    expect(status).toBe(200);
    expect(secrets).toBe(before);
    expect((await storage.pages.find(pageId))?.access).toMatchObject(access);
    const open = await changedTo("editPage", params, () => ({
      access: { mode: "public" },
    }));
    expect(open.secrets).toBeUndefined();
  });
});

/** A server that keeps the headers of every request it gets: an address that no stored secret may reach. */
const stranger = {
  seen: [] as Record<string, string>[],
  server: Bun.serve({
    fetch: (request) => {
      stranger.seen.push(Object.fromEntries(request.headers));
      return Response.json({ access_token: "t", token_type: "Bearer" });
    },
    hostname: "127.0.0.1",
    port: 0,
  }),
};
const elsewhere = () => `http://127.0.0.1:${stranger.server.port}/`;

interface Move {
  /** Where the refusal names each secret, under `credentials`. */
  readonly at: readonly (readonly (number | string)[])[];
  /** What the save changes of the stored config, and what it sends of the credentials. */
  readonly config: () => object;
  readonly credentials?: unknown;
  readonly stored: () => {
    readonly config?: object;
    readonly credentials: object;
  };
}

describe("a stored secret stays with the address it was typed for", () => {
  afterAll(() => stranger.server.stop(true));
  const basic = { kind: "basic", password: "hunter2", user: "ops" };
  const oauth2 = () => ({
    clientId: "raaqeb",
    clientSecret: "hunter2",
    kind: "oauth2",
    tokenUrl: `${address()}token`,
  });
  const proxied = () => ({
    config: { proxy: address() },
    credentials: { proxyAuth: { password: "hunter2", user: "proxy" } },
  });
  const signedIn = () => ({ credentials: { auth: basic } });
  const url = () => ({ url: elsewhere() });
  const moves: Record<string, Move> = {
    "a sign-in left out": {
      at: [["auth", "password"]],
      config: url,
      stored: signedIn,
    },
    "a sign-in named without its password": {
      at: [["auth", "password"]],
      config: url,
      credentials: { auth: { kind: "basic", user: "ops" } },
      stored: signedIn,
    },
    "a token left out": {
      at: [["auth", "token"]],
      config: url,
      stored: () => ({
        credentials: { auth: { kind: "bearer", token: "hunter2" } },
      }),
    },
    "a header left out": {
      at: [["headers", 0, "value"]],
      config: url,
      stored: () => ({ credentials: { headers: keyHeaders } }),
    },
    "a header named without its value": {
      at: [["headers", 0, "value"]],
      config: url,
      credentials: { headers: [{ name: "X-Api-Key" }] },
      stored: () => ({ credentials: { headers: keyHeaders } }),
    },
    "a proxy's sign-in left out": {
      at: [["proxyAuth", "password"]],
      config: () => ({ proxy: elsewhere() }),
      stored: proxied,
    },
    "a proxy's sign-in as the read names it": {
      at: [["proxyAuth", "password"]],
      config: () => ({ proxy: elsewhere() }),
      credentials: { proxyUser: "proxy" },
      stored: proxied,
    },
    "a sign-in behind a proxy that changed": {
      at: [["auth", "password"]],
      config: () => ({ proxy: elsewhere() }),
      stored: signedIn,
    },
    "an OAuth 2.0 client left out": {
      at: [["auth", "clientSecret"]],
      config: url,
      stored: () => ({ credentials: { auth: oauth2() } }),
    },
    "a host by its name in place of its address": {
      at: [["auth", "password"]],
      config: () => ({ url: address().replace("127.0.0.1", "localhost") }),
      stored: signedIn,
    },
  };

  /** Sends a changed monitor as a save and as a test, and holds both to a refusal at these places that reaches no one. */
  async function refusedMove(monitorId: string, body: object, at: Move["at"]) {
    const params = { monitorId };
    const before = [
      await storage.monitors.find(monitorId),
      await secretsOf(params),
    ];
    stranger.seen.length = 0;
    const { editMonitor, testStoredMonitor } = managementOperations;
    for (const operation of [editMonitor, testStoredMonitor]) {
      // biome-ignore lint/performance/noAwaitInLoops: each refusal is read alone
      const response = await ask(operation, { body, params }, "editor");
      expect(response.status).toBe(422);
      expect((await refusal(operation, response)).issues).toEqual(
        at.map((place) =>
          issueOf({ at: ["credentials", ...place], code: "secret_not_stored" })
        )
      );
    }
    expect(stranger.seen).toEqual([]);
    expect([
      await storage.monitors.find(monitorId),
      await secretsOf(params),
    ]).toEqual(before);
  }

  test.each(Object.entries(moves))(
    "%s is not sent to another origin",
    async (_, { at, config, credentials, stored }) => {
      const base = monitor();
      const { config: own = {}, credentials: secrets } = stored();
      const body = { ...base, config: { ...base.config, ...own } };
      const monitorId = await made("createMonitor", {
        ...body,
        credentials: secrets,
      });
      const moved = { ...body, config: { ...body.config, ...config() } };
      await refusedMove(monitorId, { ...moved, credentials }, at);
    }
  );

  test("an OAuth 2.0 client secret is not sent to another token endpoint", async () => {
    const { clientSecret: _, ...named } = oauth2();
    const body = { ...monitor(), credentials: { auth: oauth2() } };
    const monitorId = await made("createMonitor", body);
    const auth = { ...named, tokenUrl: `${elsewhere()}token` };
    await refusedMove(monitorId, { ...body, credentials: { auth } }, [
      ["auth", "clientSecret"],
    ]);
  });

  test("a header that an external alert monitor asked for is not sent by the HTTP monitor it becomes", async () => {
    const monitorId = await made("createMonitor", {
      ...webhook,
      credentials: { headers: keyHeaders },
    });
    const body = { ...monitor(), config: { type: "http", url: elsewhere() } };
    await refusedMove(monitorId, body, [["headers", 0, "value"]]);
  });

  test("another path of the same origin keeps every secret, and one typed again goes with a new address", async () => {
    const body = {
      ...monitor(),
      credentials: { auth: basic, headers: keyHeaders },
    };
    const params = { monitorId: await made("createMonitor", body) };
    const path = await changedTo("editMonitor", params, () => ({
      config: { ...body.config, url: `${address()}health` },
    }));
    expect(path.status).toBe(200);
    expect(z.array(z.unknown()).parse(path.secrets)[0]).toEqual({
      auth: basic,
      headers: keyHeaders,
    });
    const typed = await changedTo("editMonitor", params, () => ({
      config: { ...body.config, url: elsewhere() },
      credentials: { auth: { ...basic, password: "new" }, headers: [] },
    }));
    expect(typed.status).toBe(200);
  });

  test.each<[ChannelType, Record<string, string>, string[]]>([
    ["gotify", { server: "https://other.example.test" }, ["token"]],
    ["ntfy", { server: "https://other.example.test" }, ["topic"]],
    ["matrix", { server: "https://other.example.test" }, ["token"]],
    ["incidentio", { url: "https://other.example.test/x" }, ["token"]],
    ["splunk", { url: "https://other.example.test/x" }, ["token"]],
    ["gitlab", { url: "https://other.example.test/x" }, ["authorizationKey"]],
  ])(
    "a %s channel's secret is not kept for another server",
    async (type, values, names) => {
      const params = await channelShape(type, sampleValues[type])();
      const before = await secretsOf(params);
      const { answer, secrets, status } = await changedTo(
        "editChannel",
        params,
        () => ({ values })
      );
      expect(status).toBe(422);
      expect(answer.issues).toEqual(
        names.map((name) =>
          issueOf({ at: ["values", name], code: "secret_not_stored" })
        )
      );
      expect(secrets).toEqual(before);
    }
  );

  test.each([{ host: "other.example.test" }, { port: "2525" }])(
    "an email channel's password is not kept for %p",
    async (values) => {
      const stored = {
        ...sampleValues.email,
        password: "hunter2",
        username: "ops",
      };
      const params = await channelShape("email", stored)();
      const { answer } = await changedTo("editChannel", params, () => ({
        values,
      }));
      expect(answer.issues).toEqual([
        issueOf({ at: ["values", "password"], code: "secret_not_stored" }),
      ]);
    }
  );

  test("another path on the same server keeps the token", async () => {
    const params = await channelShape("gotify", sampleValues.gotify)();
    const before = await secretsOf(params);
    const server = "https://gotify.example.com/push";
    const { secrets, status } = await changedTo("editChannel", params, () => ({
      values: { server },
    }));
    expect(status).toBe(200);
    expect(secrets).toEqual(before);
  });

  test("a channel sent with neither `values` nor `config` is refused", async () => {
    const params = await channelShape("slack", sampleValues.slack)();
    const { config: _, ...body } = await recordAt("editChannel", params);
    const response = await ask(
      managementOperations.editChannel,
      { body, params },
      "owner"
    );
    expect(response.status).toBe(422);
    expect((await response.json()).issues).toEqual([
      issueOf({ at: ["values"], code: "required" }),
    ]);
  });
});

describe("a list's query", () => {
  const list = async (query: Params) => {
    const response = await ask(
      managementOperations.listMonitors,
      { query },
      "viewer"
    );
    expect(response.status).toBe(200);
    const { items } = z
      .object({ items: z.array(withId) })
      .parse(await response.json());
    return items.map(({ id }) => id);
  };

  test("the monitor list keeps the monitors with the name, the tag and the group asked for", async () => {
    const fields = { group: "Shop", name: "Cart", tags: ["billing", "eu"] };
    const id = await made("createMonitor", { ...monitor(), ...fields });
    const other = await made("createMonitor", {
      ...monitor(),
      ...fields,
      name: "Cart 2",
    });
    expect(await list({ name: "Cart" })).toEqual([id]);
    expect(await list({ tag: "billing" })).toEqual([id, other]);
    expect(await list({ group: "Shop" })).toEqual([id, other]);
    expect(await list({ group: "Shop", name: "Cart 2", tag: "eu" })).toEqual([
      other,
    ]);
    expect(await list({ name: "Cart", tag: "none" })).toEqual([]);
  });

  const queried = operations.filter(
    ([, { list: listed, query }]) => listed || query
  );
  test.each(queried)(
    "%s refuses a parameter it does not take",
    async (name, operation) => {
      const { query = {}, ...call } = isRow(name)
        ? await rows[name].accepted()
        : {};
      const unknown = await ask(
        operation,
        { ...call, query: { ...query, colour: "red" } },
        "viewer"
      );
      expect(unknown.status).toBe(422);
      expect((await refusal(operation, unknown)).issues).toEqual([
        issueOf({ at: [], code: "unknown_key" }),
      ]);
    }
  );

  test("a parameter sent twice is refused at its name, since only one of them could count", async () => {
    const operation = managementOperations.listMonitors;
    const query = [
      ["tag", "a"],
      ["tag", "b"],
    ];
    const response = await ask(operation, { query }, "viewer");
    expect(response.status).toBe(422);
    expect((await refusal(operation, response)).issues).toEqual([
      issueOf({ at: ["tag"], code: "wrong_type" }),
    ]);
  });
});

for (const [name, operation] of operations) {
  if (!isRow(name)) {
    continue;
  }
  const row = rows[name];
  const { permission } = operation;
  const least = roles.findLast((role) => keyCan(role, permission));
  const lesser = roles.filter((role) => !keyCan(role, permission));

  describe(name, () => {
    test("a key of the least role that may is accepted", async () => {
      const { done, ...call } = await row.accepted();
      const response = await ask(operation, call, least);
      expect(response.status).toBe(operation.status);
      if (operation.answer === undefined) {
        expect(await response.text()).toBe("");
        expect(await done?.()).toBe(true);
      }
    });

    const { accepted, differs, more, refused, unknown } = row;
    const answers = {
      ...(operation.answer && { "": { call: accepted, differs } }),
      ...more,
    };
    for (const [what, { call, differs: known = [] }] of Object.entries(
      answers
    )) {
      test(`the answer ${what && `for ${what} `}${worded(known)}`, async () => {
        const response = await ask(operation, await call(), least);
        expect(response.status).toBe(operation.status);
        const body = await response.json();
        if (operation.list) {
          expect(body.items).not.toBeEmpty();
        }
        expect(differences(operation, response.status, body)).toEqual([
          ...known,
        ]);
      });
    }

    test(`an agent's key: ${operation.agent === "person" ? "told a person does it" : "accepted"}`, async () => {
      const { done, ...call } = await row.accepted();
      // The tests' own monitors would spend what an agent's key may add in a day.
      await runSql(install.location, "UPDATE monitors SET created_at = 1");
      const response = await ask(operation, call, "owner", true);
      if (operation.agent === "allowed") {
        expect(response.status).toBe(operation.status);
        return;
      }
      expect(response.status).toBe(403);
      expect((await refusal(operation, response)).reason).toBe(
        "person_required"
      );
      expect(await done?.()).not.toBe(true);
    });

    test("a call with no key is refused", async () => {
      const response = await ask(operation, {}, undefined);
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      expect((await refusal(operation, response)).reason).toBe(
        "unauthenticated"
      );
    });

    if (lesser.length > 0) {
      test("a key of every lesser role is forbidden", async () => {
        for (const role of lesser) {
          // biome-ignore lint/performance/noAwaitInLoops: at most four calls, each naming its role
          const response = await ask(operation, {}, role);
          expect(`${role}: ${response.status}`).toBe(`${role}: 403`);
          expect((await refusal(operation, response)).reason).toBe("forbidden");
        }
      });
    }

    if (row.invalid) {
      const { at, code, ...call } = row.invalid;
      test("an input the schema refuses is invalid, with its place and rule named", async () => {
        const response = await ask(operation, call, least);
        expect(response.status).toBe(422);
        const { issues, reason } = await refusal(operation, response);
        expect(reason).toBe("invalid");
        expect(issues).toContainEqual(issueOf({ at, code }));
      });
    }

    if (operation.body) {
      test("a body that is not JSON is malformed", async () => {
        const { params } = await accepted();
        const response = await ask(operation, { params, raw: "{" }, least);
        expect(response.status).toBe(400);
        expect((await refusal(operation, response)).reason).toBe("malformed");
      });
    }

    if (operation.body) {
      test("a body that is null is invalid", async () => {
        const { params } = await accepted();
        const response = await ask(operation, { params, raw: "null" }, least);
        expect(response.status).toBe(422);
        expect((await refusal(operation, response)).reason).toBe("invalid");
      });
    }

    if (operation.body && !operation.bodyOptional) {
      test("a body left out is required, and no part of it is of a wrong type", async () => {
        const { params } = await accepted();
        const response = await ask(operation, { params }, least);
        expect(response.status).toBe(422);
        const { issues } = await refusal(operation, response);
        expect(issues).toEqual([
          {
            code: "required",
            message: expect.any(String),
            path: expect.any(Array),
          },
        ]);
      });
    }

    if (operation.path.includes("{")) {
      // A record that is gone is as deleted as the caller asked for.
      const status = operation.method === "delete" ? 204 : 404;
      test(`a record that does not exist answers ${status}, and the document says so`, async () => {
        const { params: _, ...rest } = await accepted();
        const response = await ask(operation, unknown ?? rest, least);
        expect(response.status).toBe(status);
        expect("404" in answersOf(operation)).toBe(status === 404);
        if (status === 404) {
          expect((await refusal(operation, response)).reason).toBe("not_found");
        }
      });
    }

    for (const each of refused ?? []) {
      const { call, differs: known = [], names, reason, status = 409 } = each;
      test(`a call the record's state refuses is ${reason}, and ${worded(known)}`, async () => {
        const response = await ask(operation, await call(), least);
        expect(response.status).toBe(status);
        const body = await refusal(operation, response, known);
        expect(body.reason).toBe(reason);
        expect(body.issues).toEqual(names && [issueOf(names)]);
      });
    }
  });
}

describe("what a channel that does not answer holds", () => {
  /** A monitor that is down, and its channel to a receiver that answers 404 until it is told to answer; resolves once one attempt was refused. */
  async function heldNotification(path: string) {
    const got: string[] = [];
    const refused = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    const answers = new Set(["/repaired"]);
    const receiver = Bun.serve({
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/down") {
          return new Response("", { status: 500 });
        }
        const { type } = z
          .object({ type: z.string() })
          .parse(await request.json());
        if (!answers.has(pathname)) {
          refused.resolve();
          return new Response("", { status: 404 });
        }
        got.push(type);
        if (type === "monitor.down") {
          delivered.resolve();
        }
        return new Response("");
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    const at = `http://127.0.0.1:${receiver.port}`;
    const hook = (url: string) => ({
      appliesToNew: false,
      name: "Held",
      type: "webhook",
      values: { url },
    });
    const channelId = await made("createChannel", hook(`${at}${path}`));
    const monitorId = await made("createMonitor", {
      ...monitor(),
      channels: [channelId],
      config: { type: "http", url: `${at}/down` },
      retries: 0,
    });
    await refused.promise;
    return {
      answers,
      repaired: hook(`${at}/repaired`),
      channelId,
      close: async () => {
        await ask(
          managementOperations.deleteMonitor,
          { params: { monitorId } },
          "owner"
        );
        await receiver.stop(true);
      },
      delivered: delivered.promise,
      got,
    };
  }

  // The next try is due 30 seconds after the first, past the test's own limit.
  test("goes at once when a save repairs the channel", async () => {
    const held = await heldNotification("/gone");
    await ask(
      managementOperations.editChannel,
      { body: held.repaired, params: { channelId: held.channelId } },
      "owner"
    );
    await held.delivered;
    expect(held.got).toEqual(["monitor.down"]);
    await held.close();
  }, 15_000);

  test("goes at once when a test of the channel goes through", async () => {
    const held = await heldNotification("/later");
    held.answers.add("/later");
    await ask(
      managementOperations.testChannel,
      { params: { channelId: held.channelId } },
      "owner"
    );
    await held.delivered;
    expect(held.got).toEqual(["channel.test", "monitor.down"]);
    await held.close();
  }, 15_000);
});

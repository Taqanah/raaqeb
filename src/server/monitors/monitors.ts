/**
 * The monitors module (CONTEXT.md "Monitor"): what the admin's
 * server functions call to create, edit, pause, resume and delete monitors,
 * to read the list and the form, and to run "test now". Every function
 * answers a result and never throws. Every write advances the
 * change counter: a monitor's name and paused state reach the public pages
 * through its components, and one rule is simpler than a list of
 * which writes count. Credentials are sealed here with the install key
 * before they reach the repository.
 */

import type { InstallKey } from "@/server/boot/installkey.ts";
import { patternsIn } from "@/server/checks/assertions.ts";
import { maskCredentialText } from "@/server/checks/capture.ts";
import { certificateTarget } from "@/server/checks/certificate.ts";
import {
  caCertificatesReadable,
  readClientCertificate,
} from "@/server/checks/client-certificate.ts";
import { answerText, secretsOf } from "@/server/checks/database.ts";
import { cutReply, textOf } from "@/server/checks/exchange.ts";
import { scheduleFires } from "@/server/checks/heartbeat.ts";
import type { LiveIo } from "@/server/checks/io.ts";
import { compilePatterns } from "@/server/checks/pattern.ts";
import { runCheck } from "@/server/checks/run.ts";
import { shownMessage } from "@/server/checks/websocket.ts";
import { noRecentResult } from "@/server/scheduler/locations.ts";
import type { LocationRequests } from "@/server/scheduler/scheduler.ts";
import { readPublicAddress } from "@/server/settings/address.ts";
import { readClock, readSetting } from "@/server/settings/clock.ts";
import { gettingStartedClosed } from "@/server/settings/getting-started.ts";
import { readRetentionDays } from "@/server/settings/retention.ts";
import { coveredMonitors } from "@/server/status/maintenance.ts";
import { ChannelShapeError } from "@/server/storage/channels.ts";
import { CheckShapeError } from "@/server/storage/checks.ts";
import { ComponentShapeError } from "@/server/storage/components.ts";
import { MaintenanceShapeError } from "@/server/storage/maintenance.ts";
import { ManagedMonitorError, type Stale } from "@/server/storage/monitors.ts";
import { OutageShapeError } from "@/server/storage/outages.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { unchangedIf } from "@/shared/domain/audit.ts";
import { connectionAddress, targetOf } from "@/shared/domain/monitors.ts";
import { registrationHost } from "@/shared/domain/registrations.ts";
import { can, type Role } from "@/shared/domain/roles.ts";
import {
  destinationsOf,
  type KeptSecrets,
  keptSecrets,
} from "@/shared/domain/secrets.ts";
import type { ChannelChoice } from "@/shared/schemas/channel.ts";
import type { CheckOutcome, CheckResult } from "@/shared/schemas/check.ts";
import type { Component } from "@/shared/schemas/component.ts";
import {
  type Credentials,
  noCredentials,
} from "@/shared/schemas/credentials.ts";
import {
  type HeartbeatView,
  heartbeatsShown,
  heartbeatUrl,
} from "@/shared/schemas/heartbeat.ts";
import { type Invalid, invalidAt } from "@/shared/schemas/issue.ts";
import type {
  MaintenanceWindow,
  WindowCover,
} from "@/shared/schemas/maintenance.ts";
import {
  checkTypeOf,
  connectionUrlFits,
  type GettingStarted,
  isCalled,
  isDatabaseCheckType,
  isDatabaseConfig,
  isSocketPath,
  type Monitor,
  type MonitorBulkResult,
  type MonitorChange,
  type MonitorChoicesResult,
  type MonitorConfig,
  type MonitorFields,
  type MonitorFormResult,
  type MonitorInput,
  type MonitorListResult,
  type MonitorOriginal,
  type MonitorSaveResult,
  type MonitorTest,
  type MonitorTestResult,
  mainLocation,
  type StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import { observedMaxLength, reasonName } from "@/shared/schemas/reason.ts";
import type { SaveResult } from "@/shared/schemas/settings.ts";
import { webhookUrl } from "@/shared/schemas/webhook.ts";
import {
  allKept,
  credentialsView,
  isEmpty,
  keptSignIns,
  mergeCredentials,
  openCredentials,
  sealCredentials,
} from "./credentials.ts";
import { dayView, readMonitorDays } from "./days.ts";

export type MonitorStorage = Pick<
  Storage,
  | "alerts"
  | "bump"
  | "certificates"
  | "channels"
  | "checks"
  | "components"
  | "heartbeats"
  | "maintenance"
  | "monitors"
  | "outages"
  | "pages"
  | "probes"
  | "registrations"
  | "settings"
>;

const unavailable = { ok: false, reason: "unavailable" } as const;
const notFound = { ok: false, reason: "not_found" } as const;
const neverFires = invalidAt({
  code: "schedule_never_fires",
  path: ["config", "schedule"],
});

/** The stored secrets a save may keep, `before` being the config they were typed for. */
function keptFor(
  { config, credentials }: MonitorInput,
  stored: Credentials | undefined,
  before: MonitorConfig | undefined
): KeptSecrets {
  const auth =
    credentials?.auth === undefined ? stored?.auth : credentials.auth;
  return keptSecrets(
    destinationsOf(before, stored?.auth),
    destinationsOf(config, auth)
  );
}

/** The credentials the input's check type stores, or a refusal naming each secret that has to be sent. */
export function credentialsFor(
  input: MonitorInput,
  stored?: Credentials,
  before?: MonitorConfig
): Credentials | Invalid {
  const { config, credentials = {} } = input;
  const { type } = config;
  if (isDatabaseCheckType(type)) {
    const url =
      typeof credentials.url === "string" ? credentials.url : stored?.url;
    return url !== undefined && connectionUrlFits(type, url)
      ? { headers: [], url }
      : invalidAt({
          code: url === undefined ? "required" : "connection_url",
          path: ["credentials", "url"],
        });
  }
  if (type === "webhook") {
    // Only the headers a call must carry.
    return mergeCredentials(
      { headers: credentials.headers },
      stored && { headers: stored.headers },
      allKept
    );
  }
  if (config.type !== "http") {
    return { headers: [] };
  }
  // A key is its certificate's and a sign-in its proxy's, so each goes with it.
  return mergeCredentials(
    {
      ...credentials,
      ...(config.clientCertificate === undefined && { clientKey: null }),
      ...(config.proxy === undefined && { proxyAuth: null }),
    },
    stored,
    keptFor(input, stored, before)
  );
}

/** The fields to store: a database monitor's address is written from its connection URL, whatever the form posted. */
export function storedFields(
  input: MonitorInput,
  credentials: Credentials
): MonitorFields {
  const { credentials: _, ...fields } = input;
  const { config } = fields;
  const { url } = credentials;
  if (!isDatabaseConfig(config) || url === undefined) {
    return fields;
  }
  return {
    ...fields,
    config: { ...config, address: connectionAddress(config.type, url) },
  };
}

/** How many days each monitor's bar shows in the list. */
const listBarDays = 14;

export async function listMonitors(
  storage: MonitorStorage,
  now: number
): Promise<MonitorListResult> {
  try {
    const [monitors, latest, reach, channels, ongoing, closed, tellsNoOne] =
      await Promise.all([
        storage.monitors.list(),
        storage.checks.latest(),
        readReach(storage),
        channelChoices(storage).catch(noneUnreadable),
        storage.outages.ongoing().catch(noneUnreadable),
        readSetting(storage, gettingStartedClosed, false),
        storage.monitors.tellingNoOne(),
      ]);
    const covered = coveredMonitors(reach.windows, reach.components);
    // The state is the latest check's result; a monitor with no check yet has none, nor one no location has a recent result for.
    const states: Record<string, CheckResult> = {};
    const unknown: string[] = [];
    const byId = new Map(monitors.map((monitor) => [monitor.id, monitor]));
    for (const check of latest) {
      const monitor = byId.get(check.monitorId);
      if (monitor && noRecentResult(monitor, check.startedAt, now)) {
        unknown.push(check.monitorId);
      } else {
        states[check.monitorId] = check.result;
      }
    }
    // A heartbeat monitor's first check comes when its window closes, up to a day and its grace after a heartbeat: one read, only for those still waiting.
    const waiting = monitors
      .filter(
        (monitor) =>
          monitor.config.type === "heartbeat" && !(monitor.id in states)
      )
      .map((monitor) => monitor.id);
    const [heard, days, published] = await Promise.all([
      storage.heartbeats.latest(waiting),
      readMonitorDays(storage, monitors, { days: listBarDays, now }),
      // The checklist's one read of its own rides with the second batch, and a closed checklist skips it; a failed read leaves its line open and the list whole.
      closed ? true : storage.pages.anyPublished().catch(() => false),
    ]);
    const gettingStarted = closed
      ? undefined
      : stillOpen({
          channel: monitors.length > tellsNoOne.length,
          link: reach.components.some(
            (component) => component.monitorIds.length > 0
          ),
          monitor: monitors.length > 0,
          published,
        });
    if (!(closed || gettingStarted)) {
      // Every step done closes the checklist for good, written once; a failed write leaves the list whole and the next read tries again.
      await storage.settings
        .set(gettingStartedClosed, true)
        .catch(() => undefined);
    }
    return {
      acknowledgeable: Object.fromEntries(
        ongoing
          .filter((outage) => outage.acknowledgedAt === undefined)
          .map((outage) => [outage.monitorId, outage.startedAt])
      ),
      channels,
      days: Object.fromEntries(
        [...days].map(([id, each]) => [id, each.map(dayView)])
      ),
      covered: monitors
        .filter((monitor) => covered.has(monitor.id))
        .map((monitor) => monitor.id),
      gettingStarted,
      heard: [...heard.keys()],
      monitors,
      ok: true,
      unknown,
      states,
      tellsNoOne,
    };
  } catch (error) {
    // The one failure that is not the database's: a row this version cannot read, named so the operator can act on it.
    if (error instanceof CheckShapeError) {
      return { id: error.monitorId, ok: false, reason: "corrupt" };
    }
    return unavailable;
  }
}

/** A monitor with its latest check's result and when that was measured. */
type MonitorWithState = StoredMonitor & {
  readonly checkedAt: number | undefined;
  /** Null while paused, before the first check, and while no location has a recent result. */
  readonly state: CheckResult | null;
};

export type MonitorStatesResult =
  | { readonly monitors: readonly MonitorWithState[]; readonly ok: true }
  | { readonly ok: false; readonly reason: "unavailable" }
  /** A stored record this version cannot read; `id` names its monitor. */
  | { readonly id: string; readonly ok: false; readonly reason: "corrupt" };

/** Every monitor in creation order, or the one named, with its state; none when there is no such monitor. A client that waits asks for it again and again, so it reads no history. */
export async function readMonitorStates(
  storage: Pick<Storage, "checks" | "monitors">,
  now: number,
  id?: string,
  measuredAt?: LocationRequests["measuredAt"]
): Promise<MonitorStatesResult> {
  try {
    const [monitors, latest] = await Promise.all(
      id === undefined
        ? [storage.monitors.list(), storage.checks.latest()]
        : [
            storage.monitors.find(id).then((found) => (found ? [found] : [])),
            storage.checks.latest(id),
          ]
    );
    const checks = new Map(latest.map((check) => [check.monitorId, check]));
    return {
      monitors: monitors.map((monitor) => {
        const check = checks.get(monitor.id);
        const known =
          check &&
          !(monitor.paused || noRecentResult(monitor, check.startedAt, now));
        return {
          ...monitor,
          // A check written from locations may repeat a result older than itself.
          checkedAt:
            check && monitor.locations
              ? measuredAt?.(monitor.id, check.startedAt)
              : check?.startedAt,
          state: known ? check.result : null,
        };
      }),
      ok: true,
    };
  } catch (error) {
    return error instanceof CheckShapeError
      ? { id: error.monitorId, ok: false, reason: "corrupt" }
      : unavailable;
  }
}

/** The checklist while a line is open; none once every line is done. */
function stillOpen(lines: GettingStarted): GettingStarted | undefined {
  return Object.values(lines).every(Boolean) ? undefined : lines;
}

/** The command palette's read: every monitor's id, name and target, from one query, never the list read with its bars. */
export async function listMonitorChoices(
  storage: Pick<Storage, "monitors">
): Promise<MonitorChoicesResult> {
  try {
    return { monitors: await storage.monitors.choices(), ok: true };
  } catch {
    return unavailable;
  }
}

/** What a monitor's reach reads: every component's links, and the windows started and ending after `from` with what each covered, or with no `from` the windows not completed. A window or component this version cannot read reads as none, which never flatters an uptime, and the pages that own it name it. */
export async function readReach(
  storage: Pick<Storage, "components" | "maintenance">,
  from?: number
): Promise<{
  readonly components: readonly Component[];
  readonly covers: readonly WindowCover[];
  readonly windows: readonly MaintenanceWindow[];
}> {
  const read =
    from === undefined
      ? storage.maintenance.unfinished()
      : storage.maintenance.since(from);
  const [windows, components, covers] = await Promise.all([
    read.catch(noneUnreadable),
    storage.components.list().catch(noneUnreadable),
    from === undefined ? [] : storage.maintenance.covers(from),
  ]);
  return { components, covers, windows };
}

/** A record this version cannot read reads as none; any other failure stands. */
function noneUnreadable(error: unknown): never[] {
  if (
    error instanceof MaintenanceShapeError ||
    error instanceof ComponentShapeError ||
    error instanceof ChannelShapeError ||
    error instanceof OutageShapeError
  ) {
    return [];
  }
  throw error;
}

/** What of an HTTP monitor's TLS material the server cannot use: a CA bundle that is not certificates, or a client certificate whose key is missing, does not open or is not its own. Nothing for any other monitor. */
export function tlsRefusal(
  config: MonitorConfig,
  credentials: Credentials
): "ca_certificates" | "client_certificate" | undefined {
  if (config.type !== "http") {
    return;
  }
  const { caCertificates, clientCertificate } = config;
  if (caCertificates !== undefined && !caCertificatesReadable(caCertificates)) {
    return "ca_certificates";
  }
  if (clientCertificate === undefined) {
    return;
  }
  const { key, passphrase } = credentials.clientKey ?? {};
  return readClientCertificate(clientCertificate, key, passphrase).ok
    ? undefined
    : "client_certificate";
}

export function patternRefusal(config: MonitorConfig): Invalid | undefined {
  if (config.type !== "http") {
    return;
  }
  const patterns = compilePatterns(patternsIn(config.assertions)).each[
    Symbol.iterator
  ]();
  for (const [index, assertion] of config.assertions.entries()) {
    const compiled =
      assertion.kind === "json_matches" ? patterns.next().value : undefined;
    if (typeof compiled === "object") {
      const { part } = compiled;
      return invalidAt({
        path: ["config", "assertions", index, "pattern"],
        ...(part === undefined
          ? { code: "pattern_too_large" }
          : { code: "pattern_unsupported", values: { part } }),
      });
    }
  }
}

function refusalOf(
  config: MonitorConfig,
  credentials: Credentials
): Extract<MonitorSaveResult, { ok: false }> | undefined {
  const reason = tlsRefusal(config, credentials);
  return reason ? { ok: false, reason } : patternRefusal(config);
}

export async function createMonitor(
  storage: MonitorStorage,
  key: InstallKey,
  input: MonitorInput
): Promise<MonitorSaveResult> {
  // A new monitor has nothing stored, so a left-out secret cannot be kept.
  const credentials = credentialsFor(input);
  if ("ok" in credentials) {
    return credentials;
  }
  const refused = refusalOf(input.config, credentials);
  if (refused) {
    return refused;
  }
  try {
    if (!(await fires(storage, input))) {
      return neverFires;
    }
    const monitor = await storage.monitors.create(
      storedFields(input, credentials),
      await sealCredentials(key, credentials)
    );
    await storage.bump();
    return { monitor, ok: true };
  } catch {
    return unavailable;
  }
}

/** How an edit treats what the input does not carry. */
export interface EditOptions {
  /** A heartbeat monitor gets a new token; the old URL stops working. */
  readonly renewHeartbeatUrl?: boolean;
}

export async function editMonitor(
  storage: MonitorStorage,
  key: InstallKey,
  id: string,
  input: MonitorInput,
  options: EditOptions = {}
): Promise<MonitorSaveResult> {
  try {
    if (!(await fires(storage, input))) {
      return neverFires;
    }
    const { config: before, credentials: sealedBefore } =
      (await storage.monitors.findSealed(id)) ?? {};
    const stored =
      sealedBefore === undefined
        ? undefined
        : await openCredentials(key, sealedBefore);
    const credentials = credentialsFor(input, stored, before);
    if ("ok" in credentials) {
      return credentials;
    }
    const refused = refusalOf(input.config, credentials);
    if (refused) {
      return refused;
    }
    // Credentials this key cannot open stay when the edit says nothing of them, so the right key recovers them. A new address drops them: they could not be kept there.
    const { auth, clientKey, proxyAuth } = input.credentials ?? {};
    const untold =
      sealedBefore !== undefined &&
      stored === undefined &&
      ["http", "webhook"].includes(input.config.type) &&
      isEmpty(credentials) &&
      ![auth, clientKey, proxyAuth].includes(null) &&
      keptFor(input, stored, before).target;
    const sealed = untold
      ? sealedBefore
      : await sealCredentials(key, credentials);
    // One that could not be read still says its check type, which is all the repair's rule for its open alerts asks.
    const was = before ? { config: before } : await storage.monitors.find(id);
    const monitor = await storage.monitors.update(
      id,
      storedFields(input, credentials),
      sealed,
      {
        renewHeartbeatToken: options.renewHeartbeatUrl,
        stale: was && staleAfter(was, input),
      }
    );
    if (!monitor) {
      return { ok: false, reason: "not_found" };
    }
    await storage.bump();
    return { monitor, ok: true };
  } catch (error) {
    return refusedSave(error);
  }
}

/** Why a change by hand failed: a file manages the monitor, or the database did not take it. */
const refusedSave = (error: unknown) =>
  error instanceof ManagedMonitorError
    ? ({ id: error.monitorId, ok: false, reason: "managed" } as const)
    : unavailable;

/** What was read of a monitor as it was and says nothing of it as it will be. */
export function staleAfter(
  { config }: Pick<StoredMonitor, "config">,
  input: Pick<MonitorFields, "config">
): Stale[] {
  // Another check type takes no calls, so its open alerts are closed. Any other save keeps them: "Close open alerts" is the way out.
  const alerts =
    checkTypeOf({ config }) === "webhook" && input.config.type !== "webhook"
      ? ["alerts" as const]
      : [];
  // Nothing else was read of one that could not be read, so nothing else of it is stale.
  if (config.type === "unreadable") {
    return alerts;
  }
  return [
    // A new host, port or scheme, or the expiry option switched off; without a record the reader is due at once.
    ...(certificateHost({ config }) === certificateHost(input)
      ? []
      : ["certificate" as const]),
    ...alerts,
    ...(registrationHost(config) === registrationHost(input.config)
      ? []
      : ["registration" as const]),
  ];
}

/** Whether a heartbeat monitor's schedule fires in the install time zone; a cron expression for 30 February passes the grammar and never does. Any other check type fires. */
async function fires(
  storage: MonitorStorage,
  input: MonitorInput
): Promise<boolean> {
  if (input.config.type !== "heartbeat") {
    return true;
  }
  const { timeZone } = await readClock(storage);
  return scheduleFires(input.config.schedule, Date.now(), timeZone);
}

/** A stored heartbeat or external alert monitor's URL, at the public address or else the request's origin, and its latest calls; nothing for another check type. */
export async function heartbeatView(
  storage: Pick<Storage, "heartbeats" | "monitors" | "settings">,
  monitor: StoredMonitor,
  requestOrigin: string | undefined
): Promise<HeartbeatView | undefined> {
  const token = await storage.monitors.heartbeatTokenOf(monitor.id);
  const { type } = monitor.config;
  if (!isCalled(type) || token === undefined) {
    return;
  }
  const [address, recent] = await Promise.all([
    readPublicAddress(storage),
    storage.heartbeats.recent(monitor.id, heartbeatsShown),
  ]);
  return {
    last: recent[0],
    recent,
    url: (type === "webhook" ? webhookUrl : heartbeatUrl)(
      address ?? requestOrigin ?? "",
      token
    ),
  };
}

/** A heartbeat monitor's view as the signed-in operator may see it: whoever holds the URL posts heartbeats, so only a role that edits monitors sees it. */
export function heartbeatFor(
  view: HeartbeatView | undefined,
  role: Role
): HeartbeatView | undefined {
  return view && !can(role, "monitors") ? { ...view, url: undefined } : view;
}

/** The form's read: the monitor to edit (none for a new one), the names of its credentials, a heartbeat monitor's URL and last heartbeat, the group and tag names to suggest, the channels and probes to select, and the install's retention. The URL is at the public address, or at the request's origin when none is stored. A new monitor may duplicate `copy`: its fields and whether it has credentials, never them. */
export async function readMonitorForm(
  storage: MonitorStorage,
  key: InstallKey,
  id: string | undefined,
  requestOrigin: string | undefined,
  copy?: string
): Promise<MonitorFormResult> {
  try {
    const [names, retentionDefaultDays, channels, probes, original, others] =
      await Promise.all([
        storage.monitors.organization(),
        readRetentionDays(storage),
        channelChoices(storage),
        storage.probes.list(),
        id === undefined && copy !== undefined
          ? readOriginal(storage, copy)
          : undefined,
        storage.monitors.choices(),
      ]);
    const options = {
      ...names,
      channels,
      // A monitor never depends on itself.
      monitors: others.filter((other) => other.id !== id),
      probes: probes.map((probe) => ({ id: probe.id, name: probe.name })),
      retentionDefaultDays,
    };
    if (id === undefined) {
      return {
        certificate: undefined,
        credentials: noCredentials,
        credentialsUnreadable: false,
        heartbeat: undefined,
        monitor: undefined,
        ok: true,
        options,
        original,
      };
    }
    const monitor = await storage.monitors.find(id);
    if (!monitor) {
      return { ok: false, reason: "not_found" };
    }
    const certificate = await storage.certificates.find(id);
    // Credentials this key cannot open read as none, and typing them again repairs them.
    const sealed = await storage.monitors.credentialsOf(id);
    const stored =
      sealed === undefined ? undefined : await openCredentials(key, sealed);
    return {
      certificate: certificate && {
        validFrom: certificate.validFrom,
        validTo: certificate.validTo,
      },
      credentials: credentialsView(stored),
      credentialsUnreadable: sealed !== undefined && stored === undefined,
      heartbeat: await heartbeatView(storage, monitor, requestOrigin),
      monitor,
      ok: true,
      options,
      original: undefined,
    };
  } catch {
    return unavailable;
  }
}

/** Every channel a monitor may select, in creation order. */
async function channelChoices(
  storage: MonitorStorage
): Promise<ChannelChoice[]> {
  return (await storage.channels.list()).map((channel) => ({
    appliesToNew: channel.appliesToNew,
    events: channel.events,
    id: channel.id,
    name: channel.name,
    type: channel.type,
  }));
}

/** The monitor a duplicate starts from, or nothing when it no longer exists. Its credentials are never opened: only whether it has any is read. */
async function readOriginal(
  storage: MonitorStorage,
  id: string
): Promise<MonitorOriginal | undefined> {
  const [monitor, sealed] = await Promise.all([
    storage.monitors.find(id),
    storage.monitors.credentialsOf(id),
  ]);
  return monitor && { hadCredentials: sealed !== undefined, monitor };
}

/** "Test now": runs one check of the form as it stands and records nothing. It answers the row and what a row never keeps, such as the address a TCP check connected to. */
export async function testMonitor(
  storage: MonitorStorage,
  key: InstallKey,
  io: LiveIo,
  input: MonitorInput,
  id: string | undefined
): Promise<MonitorTestResult> {
  let stored: Credentials | undefined;
  let before: MonitorConfig | undefined;
  if (id !== undefined) {
    try {
      const found = await storage.monitors.findSealed(id);
      if (!found) {
        return notFound;
      }
      before = found.config;
      stored =
        found.credentials === undefined
          ? undefined
          : await openCredentials(key, found.credentials);
    } catch {
      return unavailable;
    }
  }
  const credentials = credentialsFor(input, stored, before);
  if ("ok" in credentials) {
    return credentials;
  }
  const refused = refusalOf(input.config, credentials);
  if (refused) {
    return refused;
  }
  // What the one attempt's connection or query answered, which no check row keeps.
  const seen: {
    address?: string;
    answer?: string;
    records?: readonly string[];
  } = {};
  const watched: LiveIo = {
    ...io,
    askUdp: async (ask) => {
      const reply = await io.askUdp(ask);
      seen.answer = cutReply(textOf(reply));
      return reply;
    },
    askWebSocket: async (ask) => {
      const reply = await io.askWebSocket(ask);
      seen.answer = reply && cutReply(shownMessage(reply));
      return reply;
    },
    connect: async (target) => {
      seen.address = await io.connect(target);
      return seen.address;
    },
    queryDatabase: async (query) => {
      const answer = await io.queryDatabase(query);
      seen.answer = maskCredentialText(
        answerText(answer),
        secretsOf(query.url)
      ).slice(0, observedMaxLength);
      return answer;
    },
    resolve: async (query) => {
      seen.records = await io.resolve(query);
      return seen.records;
    },
  };
  // One attempt, so the answer comes within the timeout; the response is kept as "always" would keep it, and dropped with the answer.
  const run = runCheck(
    {
      config: testConfig(input.config),
      credentials,
      degradedMs: input.degradedMs,
      id: id ?? "test",
      retries: 0,
      timeoutMs: input.timeoutMs,
    },
    watched
  );
  if (!run) {
    return invalidAt({
      code: "check_type_without_test",
      path: ["config", "type"],
    });
  }
  return {
    ok: true,
    test: { ...testOf(await run), ...seen },
    tested: testedAddress(storedFields(input, credentials).config),
  };
}

/** Where a test of the config sends its request: a URL's scheme, host and port alone, since its path or query may be a secret. */
function testedAddress(config: MonitorConfig): string | undefined {
  switch (config.type) {
    case "http":
    case "websocket":
      return new URL(config.url).origin;
    case "dns":
      return config.resolver ?? config.name;
    case "docker":
      return isSocketPath(config.endpoint)
        ? config.endpoint
        : new URL(config.endpoint).origin;
    default:
      return targetOf(config);
  }
}

/** Whether an edit or its test uses a stored secret, which it does not bring, for anything but the request it is sent with now: at another address it can be read, and another request acts as whoever holds it. */
export async function movesKeptSecret(
  storage: Pick<Storage, "monitors">,
  key: InstallKey,
  id: string,
  input: MonitorInput
): Promise<boolean> {
  const found = await storage.monitors.findSealed(id);
  if (found?.credentials === undefined) {
    return false;
  }
  const [stored, monitor] = await Promise.all([
    openCredentials(key, found.credentials),
    storage.monitors.find(id),
  ]);
  if (!(stored && found.config && monitor)) {
    // What cannot be read cannot be judged, and a save may keep it sealed.
    return true;
  }
  const sent = credentialsFor(input, stored, found.config);
  if ("ok" in sent) {
    // A secret left out that this address or sign-in has none of.
    return true;
  }
  if (Bun.deepEquals(sent, credentialsFor(input))) {
    // Nothing stored was used: the input brings all it sends.
    return false;
  }
  const given = probesGiven(monitor);
  const request = (config: MonitorConfig, credentials: Credentials) => [
    requestOf(config, credentials),
    keptSignIns(input.credentials ?? {}, credentials),
  ];
  return !(
    probesGiven(input).every((probe) => given.includes(probe)) &&
    (follows(found.config) || !follows(input.config)) &&
    Bun.deepEquals(request(input.config, sent), request(found.config, stored))
  );
}

/** The probes a monitor's secrets are sent to. */
const probesGiven = ({
  locations = [],
  shareCredentials,
}: Pick<MonitorFields, "locations" | "shareCredentials">) =>
  shareCredentials ? locations.filter((each) => each !== mainLocation) : [];

/** Whether a check goes on to the page an answer names, with the secret when it is of the same origin. */
const follows = (config: MonitorConfig): boolean =>
  config.type === "http" && config.followRedirects;

/** What a check asks with the stored secret, whose answer a test shows. A header counts, since some name another page or method. */
function requestOf(config: MonitorConfig, { headers }: Credentials): unknown {
  if (config.type === "http") {
    return [config.url, config.method, config.body, headers];
  }
  return "query" in config ? config.query : undefined;
}

function testConfig(config: MonitorConfig): MonitorConfig {
  return config.type === "http" ? { ...config, captureMode: "always" } : config;
}

/** What the form shows of one check: the row, the failure detail and the capture, never a credential. */
function testOf({ capture, check, detail }: CheckOutcome): MonitorTest {
  return {
    bytes: check.bytes,
    failure: detail && {
      assertion: detail.assertion,
      error: detail.error,
      params: detail.params,
    },
    reason: reasonName(check.reason) ?? "unknown",
    response: capture && {
      body: new TextDecoder().decode(capture.body),
      headers: capture.headers,
    },
    responseMs: check.responseMs,
    result: check.result,
    statusCode: check.statusCode,
  };
}

/** `host:port` of the monitor's certificate target, or nothing when the monitor has none. */
function certificateHost(
  monitor: Pick<Monitor, "config"> | undefined
): string | undefined {
  const target = monitor && certificateTarget(monitor);
  return target && `${target.host}:${target.port}`;
}

/** Pauses the monitors, for `durationMs` or until they are resumed; the repository ends their open outages at the pause time in the same write. */
export function pauseMonitors(
  storage: MonitorStorage,
  ids: readonly string[],
  durationMs?: number
): Promise<MonitorBulkResult> {
  return bulk(storage, (monitors) => monitors.pause(ids, durationMs));
}

export function resumeMonitors(
  storage: MonitorStorage,
  ids: readonly string[]
): Promise<MonitorBulkResult> {
  return bulk(storage, (monitors) => monitors.resume(ids));
}

/** Makes one change to every one of these monitors: a channel, the group or a tag. A monitor that already has it, or lacks what is removed, is left as it is; adding a channel leaves the monitor's events as they are, as selecting one in the form does. The change counter moves only when a monitor changed. */
export function changeMonitors(
  storage: MonitorStorage,
  ids: readonly string[],
  change: MonitorChange
): Promise<MonitorBulkResult> {
  return bulk(
    storage,
    async (monitors) => {
      switch (change.kind) {
        case "add_channel":
          return (
            (await monitors.addChannel(ids, change.channel)) ?? {
              ok: false,
              reason: "not_found",
            }
          );
        case "remove_channel":
          return monitors.removeChannel(ids, change.channel);
        case "set_group":
          return (
            (await monitors.setGroup(ids, change.group, change.existing)) ??
            notFound
          );
        case "add_tag":
          return (
            (await monitors.addTag(ids, change.tag)) ?? {
              ok: false,
              reason: "tags_full",
            }
          );
        case "remove_tag":
          return monitors.removeTag(ids, change.tag);
        default:
          return change satisfies never;
      }
    },
    // A change that changed no monitor leaves the public memo as it is.
    true
  );
}

/** Takes every monitor out of the group, which ends it; a group no monitor is in changes nothing. */
export function ungroupMonitors(
  storage: MonitorStorage,
  group: string
): Promise<MonitorBulkResult> {
  return bulk(
    storage,
    async (monitors) => {
      const ids = (await monitors.list())
        .filter((monitor) => monitor.group === group)
        .map((monitor) => monitor.id);
      return (await monitors.setGroup(ids, undefined)) ?? 0;
    },
    true
  );
}

export function deleteMonitors(
  storage: MonitorStorage,
  ids: readonly string[]
): Promise<MonitorBulkResult> {
  return bulk(storage, (monitors) => monitors.remove(ids));
}

/** Lets a monitor go from the file that manages it, to be changed by hand. One no file manages is as asked already. */
export async function releaseMonitor(
  storage: Pick<Storage, "bump" | "monitors">,
  id: string
): Promise<SaveResult> {
  try {
    const released = await storage.monitors.release(id);
    if (released) {
      await storage.bump();
    }
    return { ok: true, ...unchangedIf(!released) };
  } catch {
    return unavailable;
  }
}

/** One write over many monitors: the count it answers moves the change counter once; a refusal wrote nothing and moves nothing, and with `onlyWhenChanged` neither does a write that changed no monitor. */
async function bulk(
  storage: MonitorStorage,
  act: (
    monitors: Storage["monitors"]
  ) => Promise<number | Extract<MonitorBulkResult, { ok: false }>>,
  onlyWhenChanged = false
): Promise<MonitorBulkResult> {
  try {
    const count = await act(storage.monitors);
    if (typeof count !== "number") {
      return count;
    }
    if (count > 0 || !onlyWhenChanged) {
      await storage.bump();
    }
    return { count, ok: true };
  } catch (error) {
    return refusedSave(error);
  }
}

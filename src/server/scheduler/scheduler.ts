/**
 * One event loop, no worker threads. Due times are times of day, so each tick compares the wall
 * clock with the monotonic one and moves them when the clock was set.
 */

import { purgeAudit } from "@/server/audit/audit.ts";
import type { InstallKey } from "@/server/boot/installkey.ts";
import {
  evaluateHeartbeat,
  gapLimitsOf,
  heartbeatsKept,
} from "@/server/checks/heartbeat.ts";
import type { LiveIo } from "@/server/checks/io.ts";
import { createRegistrationReader } from "@/server/checks/registration.ts";
import { runCheck } from "@/server/checks/run.ts";
import { evaluateAlerts } from "@/server/checks/webhook.ts";
import { error as logError, info as logInfo, reasonOf } from "@/server/log.ts";
import { openCredentials } from "@/server/monitors/credentials.ts";
import type { HostLookup } from "@/server/notify/destination.ts";
import {
  createOperatorNotifications,
  settingsNotification,
} from "@/server/notify/operator.ts";
import { createNotificationQueue } from "@/server/notify/queue.ts";
import {
  createSubscriberNotifications,
  type SubscriberNotifications,
} from "@/server/notify/subscribers.ts";
import { readPublicAddress } from "@/server/settings/address.ts";
import { readClock } from "@/server/settings/clock.ts";
import { readOutgoingHeartbeat } from "@/server/settings/outgoing-heartbeat.ts";
import {
  referenceAddresses,
  referencesCounted,
} from "@/server/settings/references.ts";
import { CheckShapeError } from "@/server/storage/checks.ts";
import { OutageShapeError } from "@/server/storage/outages.ts";
import type { Storage } from "@/server/storage/storage.ts";
import {
  countOn,
  type InARow,
  noChecks,
} from "@/shared/domain/announcements.ts";
import { longestCheckMs } from "@/shared/domain/checks.ts";
import { holdingParents } from "@/shared/domain/dependencies.ts";
import { targetHost } from "@/shared/domain/monitors.ts";
import { isGap } from "@/shared/domain/uptime.ts";
import { hostTimeZone } from "@/shared/i18n/timezone.ts";
import type {
  Check,
  CheckOutcome,
  CheckResult,
} from "@/shared/schemas/check.ts";
import type { Credentials } from "@/shared/schemas/credentials.ts";
import type { CheckAsked, SlowCount } from "@/shared/schemas/detail.ts";
import type {
  Heartbeat,
  HeartbeatFailure,
} from "@/shared/schemas/heartbeat.ts";
import type { MaintenanceWindow } from "@/shared/schemas/maintenance.ts";
import {
  checkableByProbe,
  isDatabaseCheckType,
  isReadable,
  locationsOf,
  type Monitor,
  mainLocation,
  probesOnly,
  type StoredMonitor,
  thresholdMax,
} from "@/shared/schemas/monitor.ts";
import type {
  NotificationPayload,
  NotificationType,
} from "@/shared/schemas/notification.ts";
import type { Outage } from "@/shared/schemas/outage.ts";
import {
  type LocationState,
  type ProbeAssignments,
  type ProbeResult,
  probeProtocol,
  probeSilentAfterMs,
} from "@/shared/schemas/probe.ts";
import { confirmationLifetimeMs } from "@/shared/schemas/subscription.ts";
import { createSizeGuard } from "./budget.ts";
import { createCertificatePass } from "./certificates.ts";
import { type Liveness, tickVerdict } from "./health.ts";
import {
  freshForMs,
  isKnown,
  type LocationResult,
  locationResultFromProbe,
  locationResultOf,
  verdictOf,
  verdictOutcome,
} from "./locations.ts";
import { createMaintenancePass } from "./maintenance.ts";
import { createNightlyJob } from "./nightly.ts";
import { createOutgoingHeartbeat } from "./outgoing-heartbeat.ts";
import { createOwnNetwork, wentUnanswered } from "./own-network.ts";
import { createRecording } from "./recording.ts";
import { createRegistrationPass } from "./registrations.ts";
import {
  afterCheck,
  afterClockSet,
  arrivedWhileDown,
  bringForward,
  clockStepMs,
  downOf,
  dueMonitors,
  eventsOf,
  failedWhileUp,
  type MonitorEvent,
  movesCounter,
  type OutageEvent,
  reconcileSchedule,
  refreshPeriodMs,
  resumeWindows,
  type Schedule,
  type ScheduleEntry,
  type SeenFrom,
  type Settlement,
  spreadFirstRuns,
  startHoldMs,
  tickPeriodMs,
} from "./schedule.ts";

/** The credentials a probe needs for the monitor's check type, and no other: an HTTP request's auth (an OAuth 2.0 client secret included), client certificate key, headers and proxy sign-in, a database monitor's connection URL. */
function sentWith(
  monitor: Monitor,
  held: Credentials | undefined
): Credentials | undefined {
  if (!held) {
    return;
  }
  if (monitor.config.type === "http") {
    return {
      ...(held.auth && { auth: held.auth }),
      ...(held.clientKey && { clientKey: held.clientKey }),
      headers: held.headers,
      ...(held.proxyAuth && { proxyAuth: held.proxyAuth }),
    };
  }
  return isDatabaseCheckType(monitor.config.type) && held.url !== undefined
    ? { headers: [], url: held.url }
    : undefined;
}

/** What the scheduler needs of storage; the storage module satisfies it. */
export type SchedulerStorage = Pick<
  Storage,
  | "alerts"
  | "audit"
  | "bump"
  | "certificates"
  | "changeCounter"
  | "channels"
  | "checks"
  | "components"
  | "heartbeats"
  | "incidents"
  | "maintenance"
  | "monitors"
  | "notifications"
  | "outages"
  | "pages"
  | "probes"
  | "registrations"
  | "settings"
  | "size"
  | "subscriptions"
>;

/** A run's check, and for a monitor checked from several locations the ones that saw it down. */
interface Settled {
  readonly locations?: readonly SeenFrom[];
  readonly outcome: CheckOutcome;
}

/** A settled check, and what its monitor's outage and notifications are told by. */
interface Said
  extends Pick<
    Settlement,
    "check" | "detail" | "failure" | "locations" | "previous"
  > {
  /** When the check behind the result began. */
  readonly began: number;
}

/** What the caller knows of a heartbeat monitor's evaluation: what it heard, and what brought it forward from the window's end. */
interface Early {
  /** The heartbeat that says what the state does not: that the job failed or ran longer than the monitor allows, or for a down one that it ran. */
  readonly cause?: Heartbeat | undefined;
  /** When the monitor's latest heartbeat arrived. */
  readonly heardAt?: number | undefined;
  /** A started job did not end within this long. */
  readonly overranMs?: number;
}

/** The longest a heartbeat monitor lets its job run, when it sets one. */
function maxRunOf(monitor: Monitor | undefined): number | undefined {
  return monitor?.config.type === "heartbeat"
    ? monitor.config.maxRunMs
    : undefined;
}

/** Whether the heartbeat's job ran longer than the monitor allows. */
function ranTooLong(heartbeat: Heartbeat, monitor: Monitor | undefined) {
  return (
    (heartbeat.durationMs ?? 0) >
    (maxRunOf(monitor) ?? Number.POSITIVE_INFINITY)
  );
}

/** A check the reserve refuses is logged at most this often. */
const refusedLogPeriodMs = 60_000;

/** A heartbeat dated this far ahead of the tick is still taken as new. */
const pullBackMarginMs = 60_000;

/** Times later than now that could not be brought back are tried again this long after. */
const pullBackRetryMs = 60_000;

/** The watchdog looks at the last tick this often. */
export const watchdogPeriodMs = 30_000;

export interface SchedulerOptions {
  /** How often the certificate reader's pass runs; the reader itself decides what is due. */
  readonly certificatePeriodMs?: number;
  /** Opens each HTTP monitor's sealed credentials when the monitors are read. */
  readonly installKey: InstallKey;
  /** How a check's host is resolved to tell an internet address from a private one; the system's resolver by default. */
  readonly lookup?: HostLookup;
  /** How often the size guard measures before a check's row is written. */
  readonly measurePeriodMs?: number;
  /** Milliseconds that only ever go forward, `performance.now`: how the scheduler knows the time of day was set. */
  readonly monotonic: () => number;
  /** Called with every monitor event, raised by a settled check, the certificate pass or the registration pass; the entry logs them. Their notifications go to the queue whatever this does. */
  readonly onEvent?: (event: MonitorEvent) => void;
  /** Called with each maintenance window the scheduler moved, in its new stage; the entry logs them. */
  readonly onMaintenance?: (window: MaintenanceWindow) => void;
  /** Called by the watchdog when the last tick is older than the exit bound; the entry exits. */
  readonly onStale?: (sinceMs: number) => void;
  /** How often the tick moves the change counter with nothing else changed; five minutes by default. */
  readonly refreshPeriodMs?: number;
  readonly tickPeriodMs?: number;
  /** How often the watchdog looks at the last tick. */
  readonly watchdogPeriodMs?: number;
}

/** "Check now": the monitor's next scheduled check runs at the next tick, recorded like any other. */
export interface CheckRequests {
  /** Asks for the monitor's check at the next tick; `running` when one is already in flight, which the caller waits for instead. The caller refuses first a monitor that is paused, a heartbeat or checked from probes alone; the tick skips one all the same. */
  readonly checkNow: (monitorId: string) => CheckAsked;
}

/** An outage the operator acknowledged: its reminders stop at once, before the next pass reads anything. */
export interface OutageRequests {
  readonly acknowledge: (outage: Outage) => void;
}

/** A channel the operator changed, or whose test was delivered: what it holds goes now. */
export interface ChannelRequests {
  readonly retryChannel: (channelId: string, delivered?: boolean) => void;
}

/** What a monitor's page asks of its notifications. */
export interface HoldRequests {
  /** What withholds the monitor's notifications now, with the monitor it depends on that is down; nothing when they go. */
  readonly holdOf: (monitorId: string) =>
    | { readonly by: "window" }
    | { readonly by: "parent"; readonly parentId: string }
    /** `seen` checks in a row say so of the `needed`; none known after a restart, until the next one. */
    | {
        readonly by: "counting";
        readonly needed: number;
        readonly seen: number;
      }
    | undefined;
  /** How many slow checks in a row its degraded notification waits for, and how many came; nothing when none came, it went or something else holds it. */
  readonly slowCount: (monitorId: string) => SlowCount | undefined;
}

/** What a route may ask of the subscriber notifications: an event to announce, a confirmation to send. */
export interface SubscriberRequests {
  readonly subscribers: Pick<SubscriberNotifications, "announce" | "confirm">;
}

/** What the probe API and a monitor's page ask of the locations (ADR-0012). */
export interface LocationRequests {
  /** A probe's assignments: its unpaused monitors of a check type it runs, with their opened credentials only when they share them; nothing until the monitors were read. A probe whose build does not match patterns safely is not given a monitor that matches one, and that monitor's channels are told. */
  readonly assignmentsOf: (
    probeId: string,
    linearPatterns: boolean
  ) => ProbeAssignments | undefined;
  /** Each location's state for a monitor checked from more than one, in its order; nothing for one checked from the main location alone. */
  readonly locationStates: (monitorId: string) => LocationState[] | undefined;
  /** When the oldest location result behind the monitor's check of this start was measured; nothing for a check this run did not write from locations. */
  readonly measuredAt: (
    monitorId: string,
    startedAt: number
  ) => number | undefined;
  /** Takes a probe's results as received now: one for a monitor not assigned to it, or older than the state held, is dropped; one that would change the monitor's verdict brings its next run to the next tick. */
  readonly report: (probeId: string, results: readonly ProbeResult[]) => void;
}

export interface Scheduler
  extends Liveness,
    ChannelRequests,
    CheckRequests,
    HoldRequests,
    LocationRequests,
    OutageRequests,
    SubscriberRequests {
  /** Resolves once no check is in flight; tests wait on it. */
  idle: () => Promise<void>;
  /** Ticks now and then every period, and starts the watchdog. */
  start: () => void;
  /** Stops the timers and waits for a settlement already under way; a check still in flight is not recorded. */
  stop: () => Promise<void>;
  /** One tick: reads what changed, starts the due checks, runs the certificate and registration passes and the nightly job when their time has come. */
  tick: () => Promise<void>;
  /** The watchdog's look: calls `onStale` when the last tick is older than the exit bound. */
  watch: () => void;
}

/** Those of monitors the install checks itself, or all of them when each is checked from probes alone. */
function ownOrAll<T>(
  each: readonly T[],
  monitorOf: (one: T) => Monitor
): readonly T[] {
  const own = each.filter((one) => !probesOnly(monitorOf(one)));
  return own.length > 0 ? own : each;
}

export function createScheduler(
  storage: SchedulerStorage,
  io: LiveIo,
  options: SchedulerOptions
): Scheduler {
  const tickPeriod = options.tickPeriodMs ?? tickPeriodMs;
  const watchdogPeriod = options.watchdogPeriodMs ?? watchdogPeriodMs;
  const refreshPeriod = options.refreshPeriodMs ?? refreshPeriodMs;
  const { monotonic } = options;

  let schedule: Schedule | undefined;
  /** Every monitor as last read, paused ones included, for the certificate pass and the nightly job. */
  let monitors: readonly Monitor[] = [];
  /** The opened credentials of the monitors as last read, by id. */
  let credentials: ReadonlyMap<string, Credentials> = new Map();
  /** The install time zone a cron schedule is read in, as last read with the monitors. */
  let timeZone = hostTimeZone();
  /** Whether the monitors were read once: until then the reminder pass would drop every open outage for a monitor it cannot see. */
  let monitorsRead = false;
  /** The stored public address the notifications' links point at, as last read with the monitors. */
  let publicAddress: string | undefined;
  /** The outgoing heartbeat's URL, and whether it goes at a time with the last check recorded so long before; as last read with the monitors. */
  let outgoing: Awaited<ReturnType<typeof readOutgoing>>;
  /** When this run's first check is due, its job's longest run included, on the monotonic clock; nothing once it was. Until then none recorded is no fault. */
  let firstDueOn: number | undefined = Number.POSITIVE_INFINITY;
  /** The change counter as the scheduler last saw it; a value it did not expect means the operator changed something. */
  let known: number | undefined;
  /** On the monotonic clock. */
  let lastTickAt: number | undefined;
  /** The wall clock less the monotonic one, as the schedule was last set by. */
  let clockOffset: number | undefined;
  /** Whether storage may hold times the clock has yet to reach: from boot, and once it is set, until they are pulled back. */
  let timesInDoubt = true;
  /** After pulling them back failed, the next try waits until then, on the monotonic clock. */
  let pullBackAt = Number.NEGATIVE_INFINITY;
  /** The first tick's time: the held states start empty there. */
  let bootAt: number | undefined;
  /** The same on the monotonic clock. */
  let bootOn: number | undefined;
  /** When the tick last moved the counter for the figures that follow the clock alone. */
  let refreshedAt: number | undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setInterval> | undefined;
  /** Each probe's name as last read with the monitors, by id. */
  let probeNames: ReadonlyMap<string, string> = new Map();
  /** When the install last heard from each probe: a pull or a push; a probe first known at boot or when made counts from then. */
  const heard = new Map<string, number>();
  /** The probes whose silence the channels were told of. */
  const silent = new Set<string>();
  /** The monitors each probe is too old to be given, whose channels were told of it. */
  const withheld = new Map<string, ReadonlySet<string>>();
  /** The monitors whose stored settings cannot be read: not checked, and no other monitor is held up by them. */
  let setAside: readonly StoredMonitor[] = [];
  /** Those of them whose channels were told. */
  const toldSetAside = new Set<string>();
  /** The notifications of probes and of monitors set aside being queued, one after another; idle and stop wait for them. */
  let telling: Promise<void> = Promise.resolve();
  /** Each location's latest result, by monitor and location, for the monitors checked from more than one (ADR-0012). */
  const held = new Map<string, Map<string, LocationResult>>();
  /** The latest check written from a monitor's locations, and when the oldest result behind it was measured. */
  const measured = new Map<
    string,
    { readonly measuredAt: number; readonly startedAt: number }
  >();
  /** The state before the next check of each monitor, seeded once from the latest checks. */
  const states = new Map<string, CheckResult>();
  /** When the check behind each state started, as its row says: a clock being set moves neither these nor the stored heartbeats. */
  const statesAt = new Map<string, number>();
  let statesSeeded = false;
  /** What checks said that the monitor's outages do not say yet, in order: a write was refused, or the process before died first. The next tick writes it, since a job's next check may be months away. */
  const unwritten = new Map<string, readonly Said[]>();
  /** Whether the heartbeat windows stand where they did before the restart; only the boot moves them. */
  let windowsResumed = false;
  /** The jobs whose miss an earlier run already gave its minute. */
  const waitedOut = new Set<string>();
  const inFlight = new Map<string, Promise<void>>();
  /** When each check in flight started, by monitor; its row starts then or later. */
  const flightStarts = new Map<string, number>();
  /** The monitors "check now" asked for since the last tick; the tick brings them forward once. */
  const requested = new Set<string>();
  /** The first start of each heartbeat monitor's job since its last heartbeat, as this run saw it. */
  const firstStarts = new Map<string, number>();
  /** The monitors whose window waits for a job that runs, as the last tick found them: past its end, and not late. */
  let waiting: ReadonlySet<string> = new Set();
  /** The settlements past their stop guard, whose writes stop waits for. */
  const settling = new Set<Promise<unknown>>();
  /** Each unpaused monitor's parents that may hold its notifications (CONTEXT.md "Dependency"), as last read with the monitors. */
  let parents: ReadonlyMap<string, readonly string[]> = new Map();
  /** When each monitor's latest settled check began, in this run: only such a check makes a parent's state known, and a parent checked since its dependent failed needs no other check. */
  const checkedAt = new Map<string, number>();
  /** Each monitor's latest checks in a row; none before its first check in this run. */
  const inARow = new Map<string, InARow>();
  /** When a parent last stopped holding each dependent, in this run: only a check of the dependent begun since can announce it. */
  const freedAt = new Map<string, number>();
  /** Ends the wait for a parent's check when the scheduler stops. */
  let halt = Promise.withResolvers<void>();
  let refusedLoggedAt: number | undefined;
  /** Own bumps run one after another, so each can tell whether the counter moved by exactly its one. */
  let bumps: Promise<void> = Promise.resolve();

  /** Reads the monitors, then the maintenance windows and their links, whatever the monitors did; answers whether both reads are settled. Every window write moves the counter, so the windows are read here too. */
  async function readMonitors(now: number): Promise<boolean> {
    const settled = await readMonitorRows(now);
    return (await maintenance.read()) && settled;
  }

  /** Reads the monitors and answers whether it could; a failure is tried again next tick. This runs when the counter moves, so a setting the scheduler reads is read here. */
  async function readMonitorRows(now: number): Promise<boolean> {
    try {
      // The time zone reads a cron schedule; saving it moves the counter, which brings the scheduler here.
      ({ timeZone } = await readClock(storage));
      // Saving the general settings moves the counter too, so a new public address is read here.
      publicAddress = await readPublicAddress(storage);
      const seen = new Map(
        monitors.map(({ id, updatedAt }) => [id, updatedAt])
      );
      const read = await storage.monitors.listSealed();
      const aside = read.monitors.filter((monitor) => !isReadable(monitor));
      const sealed = new Map(read.credentials);
      // The address its secret was typed for cannot be read, so the secret is not opened.
      for (const { id } of aside) {
        sealed.delete(id);
      }
      const opened = await openAll(sealed);
      // Together: a probe that asks between them would pair an address with another's secret.
      monitors = read.monitors.filter(isReadable);
      setAside = aside;
      credentials = opened;
      const behind = [...parents.keys()].filter(parentDown);
      // A paused monitor holds nothing, and is held by nothing.
      parents = holdingParents(monitors.filter((monitor) => !monitor.paused));
      await readNetwork();
      probeNames = new Map(
        (await storage.probes.list()).map((probe) => [probe.id, probe.name])
      );
      for (const id of probeNames.keys()) {
        if (!heard.has(id)) {
          heard.set(id, now);
        }
      }
      forgetLocations();
      if (monitorsRead && monitors.some((monitor) => !seen.has(monitor.id))) {
        // A monitor may arrive with its history, as an import writes it: its latest check and its open outage are read as at boot.
        statesSeeded = false;
        operator.adopt();
      }
      adoptResumed(seen);
      monitorsRead = true;
      tellSetAside(now);
      schedule = schedule
        ? reconcileSchedule(schedule, monitors, now, timeZone)
        : spreadFirstRuns(monitors, now, timeZone);
      findFirstDue(schedule, now);
      for (const id of behind) {
        // A parent paused, edited, deleted or no longer depended on stops holding as one that recovered does.
        if (!parentDown(id)) {
          release(id, now);
        }
      }
      return true;
    } catch (error) {
      logError(
        `the scheduler keeps its monitors as they were: ${reasonOf(error)}`
      );
      return false;
    }
  }

  /** A resume opens the outage of a job that is still down, which its next missed run tells of: the open outages are read again once a job changed since it was `seen`. */
  function adoptResumed(seen: ReadonlyMap<string, number>): void {
    const changed = monitors.filter(
      ({ config, id, updatedAt }) =>
        config.type === "heartbeat" && (seen.get(id) ?? updatedAt) !== updatedAt
    );
    for (const { id } of changed) {
      // Counted again from the stored checks: a miss before the pause is not of the outage open now.
      inARow.delete(id);
    }
    if (changed.length > 0) {
      operator.adopt();
    }
  }

  function findFirstDue(each: Schedule, now: number): void {
    if (firstDueOn !== undefined) {
      const due = ownOrAll([...each.values()], ({ monitor }) => monitor);
      // A first job that runs holds its window open, as in readOutgoing.
      const first = Math.min(
        ...due.map(
          ({ monitor, nextDueAt }) => nextDueAt + (maxRunOf(monitor) ?? 0)
        )
      );
      firstDueOn = first - now + monotonic();
    }
  }

  /**
   * It goes until the silence since the last check is a gap for any monitor. One checked from probes
   * alone sets that only when no other runs: a silent probe is not this install's.
   */
  async function readOutgoing() {
    const url = await readOutgoingHeartbeat(storage, options.installKey);
    const judged = ownOrAll(
      monitors.filter((monitor) => !monitor.paused),
      (monitor) => monitor
    ).map((monitor) => ({
      // Its window waits for a job that runs, and nothing is recorded meanwhile.
      aheadMs: longestCheckMs(monitor) + (maxRunOf(monitor) ?? 0),
      limits: gapLimitsOf(monitor, timeZone),
    }));
    return url === undefined || judged.length === 0
      ? undefined
      : {
          goes: (now: number, quietMs: number) =>
            !judged.some(({ aheadMs, limits }) =>
              isGap({ from: now - quietMs, to: now - aheadMs }, limits)
            ),
          url,
        };
  }

  /** Reads what the settings say of the install's network: the outgoing heartbeat and the reference addresses. */
  async function readNetwork(): Promise<void> {
    outgoing = await readOutgoing();
    ownNetwork.use(
      (await storage.settings.get(referenceAddresses)) ?? [],
      (await storage.settings.get(referencesCounted)) ?? []
    );
  }

  /** Drops the results of locations a monitor is no longer checked from, and of monitors gone or checked from the main location alone. */
  function forgetLocations(): void {
    const located = new Map(
      monitors
        .filter((monitor) => monitor.locations !== undefined)
        .map((monitor) => [monitor.id, new Set(locationsOf(monitor))])
    );
    for (const [monitorId, results] of held) {
      const wanted = located.get(monitorId);
      if (!wanted) {
        held.delete(monitorId);
        measured.delete(monitorId);
        continue;
      }
      for (const location of results.keys()) {
        if (!wanted.has(location)) {
          results.delete(location);
        }
      }
    }
  }

  function heldOf(monitorId: string): Map<string, LocationResult> {
    let results = held.get(monitorId);
    if (!results) {
      results = new Map();
      held.set(monitorId, results);
    }
    return results;
  }

  /** The check a run writes for a monitor checked from several locations: their verdict at `startedAt`, or nothing when no location's state is known. */
  function confirmed(
    monitor: Monitor,
    startedAt: number,
    own: CheckOutcome | undefined
  ): Settled | undefined {
    const results = heldOf(monitor.id);
    const now = clock();
    const verdict = verdictOf(monitor, results, now);
    if (!verdict) {
      return;
    }
    // After a restart the held states are empty: a down that fewer locations than the count decide waits until each had its time to answer.
    if (
      verdict.result === "down" &&
      verdict.known < (monitor.confirmations ?? 1) &&
      now < (bootAt ?? now) + freshForMs(monitor)
    ) {
      return;
    }
    measured.set(monitor.id, { measuredAt: verdict.measuredAt, startedAt });
    return {
      locations: verdict.down.map((id) => ({
        id,
        name: id === mainLocation ? undefined : probeNames.get(id),
      })),
      outcome: verdictOutcome(monitor.id, verdict, results, startedAt, own),
    };
  }

  /** Opens every monitor's sealed credentials; ones the key cannot open are logged by monitor and not sent, so the check still runs and shows what the target answers without them. */
  async function openAll(
    sealed: ReadonlyMap<string, string>
  ): Promise<Map<string, Credentials>> {
    const opened = new Map<string, Credentials>();
    const { installKey } = options;
    for (const [id, text] of sealed) {
      // biome-ignore lint/performance/noAwaitInLoops: one small decrypt per credentialed monitor, only when the operator changed something
      const open = await openCredentials(installKey, text);
      if (open) {
        opened.set(id, open);
      } else {
        logError(
          `the credentials of the monitor ${id} cannot be opened with this install key; its checks run without them`
        );
      }
    }
    return opened;
  }

  /** The last call each job's latest check judged, for those with both. */
  async function judgedCalls(
    checks: ReadonlyMap<string, Check>,
    arrivals: ReadonlyMap<string, Heartbeat>
  ): Promise<ReadonlyMap<string, number>> {
    const judged = new Map<string, number>();
    for (const [id, { arrivedAt }] of arrivals) {
      const judgedAt = checks.get(id)?.startedAt;
      const config = schedule?.get(id)?.monitor.config;
      if (judgedAt === undefined || config?.type !== "heartbeat") {
        continue;
      }
      let heardAt: number | undefined = arrivedAt;
      if (config.schedule.kind === "cron" && arrivedAt >= judgedAt) {
        // With a grace longer than the period, the check alone does not say which run it judged.
        // biome-ignore lint/performance/noAwaitInLoops: one seek, for a cron job alone that called since its check
        const before = await storage.heartbeats.latest([id], judgedAt);
        heardAt = before.get(id)?.arrivedAt;
      }
      if (heardAt !== undefined && heardAt < judgedAt) {
        judged.set(id, heardAt);
      }
    }
    return judged;
  }

  /** Puts each heartbeat monitor's window where it stood before the restart. */
  async function resumeHeartbeats(latest: readonly Check[]): Promise<void> {
    if (!schedule) {
      return;
    }
    const checks = new Map(latest.map((check) => [check.monitorId, check]));
    const ids = [...schedule.values()].flatMap(({ monitor }) =>
      monitor.config.type === "heartbeat" ? [monitor.id] : []
    );
    const arrivals =
      ids.length > 0
        ? await storage.heartbeats.latest(ids)
        : new Map<string, Heartbeat>();
    schedule = resumeWindows(
      schedule,
      checks,
      await judgedCalls(checks, arrivals),
      timeZone
    );
    // What an earlier run stored a minute past a grace's end says it was up for the call to come
    // again. A call can be stored since this start: the server listens while the first tick reads.
    const startedAt = bootAt ?? 0;
    const upAt = Math.max(
      ...[
        ...latest.map((check) => check.startedAt),
        ...[...arrivals.values()].map(({ arrivedAt }) => arrivedAt),
      ].filter((at) => at < startedAt)
    );
    for (const [id, { nextDueAt }] of schedule) {
      if (nextDueAt + startHoldMs <= upAt) {
        waitedOut.add(id);
      }
    }
    windowsResumed = true;
  }

  /** Seeds the state of each monitor the scheduler does not know yet before its next check; a failed read is tried again next tick, a row this version cannot read is logged and given up on. */
  async function seedStates(): Promise<boolean> {
    try {
      const latest = await withUnwritten(await storage.checks.latest());
      if (!windowsResumed) {
        await resumeHeartbeats(latest);
      }
      for (const check of latest) {
        if (!states.has(check.monitorId)) {
          states.set(check.monitorId, check.result);
          statesAt.set(check.monitorId, check.startedAt);
        }
        recording.seed(check.startedAt);
      }
      return true;
    } catch (error) {
      logError(
        `the scheduler could not read the latest checks: ${reasonOf(error)}`
      );
      return error instanceof CheckShapeError;
    }
  }

  /** The latest checks, with the newest of each monitor whose outage outlived a good one. At a start it finds the outages that are behind their checks: one read of the open ones, and one small read for each monitor that reads down. */
  async function withUnwritten(latest: readonly Check[]): Promise<Check[]> {
    const down = latest.filter(
      ({ monitorId, result }) =>
        result === "down" && !states.has(monitorId) && schedule?.has(monitorId)
    );
    if (down.length === 0) {
      return [...latest];
    }
    let open: Map<string, Outage>;
    try {
      open = new Map(
        (await storage.outages.ongoing()).map((each) => [each.monitorId, each])
      );
    } catch (error) {
      if (error instanceof OutageShapeError) {
        return [...latest];
      }
      throw error;
    }
    const good = new Map<string, Check>();
    const now = io.now();
    await Promise.all(
      down.map(async (check) => {
        const { monitorId, startedAt: began } = check;
        const outage = open.get(monitorId);
        if (!outage) {
          // Any other monitor is checked again within the start's spread, which says it better.
          const isJob =
            schedule?.get(monitorId)?.monitor.config.type === "heartbeat";
          if (isJob && began <= now && !(await isToldSince(monitorId, began))) {
            unwritten.set(monitorId, [{ began, check, previous: undefined }]);
          }
          return;
        }
        const newest = await goodSince(outage);
        if (newest) {
          good.set(monitorId, newest);
        }
      })
    );
    return latest.map((check) => good.get(check.monitorId) ?? check);
  }

  /** Whether an outage speaks of a failed check begun at `at` already: one ended since, where the good check's own row was lost, or told since, where the clock was set back after and moved its times. */
  async function isToldSince(monitorId: string, at: number): Promise<boolean> {
    const page = { limit: 1, offset: 0 };
    const { outages } = await storage.outages.matching({ monitorId }, page);
    return outages.some(
      ({ announcedAt = 0, endedAt = 0 }) => Math.max(announcedAt, endedAt) >= at
    );
  }

  /** The newest check of a monitor whose outage is open though it was found good since; the tick closes that outage at the first good one. */
  async function goodSince(outage: Outage): Promise<Check | undefined> {
    const { monitorId, startedAt } = outage;
    const since = await storage.checks.recent(monitorId, thresholdMax + 1, {
      from: startedAt,
      to: io.now() + 1,
    });
    const failed = since.findIndex(({ result }) => result === "down");
    const good = failed === -1 ? since : since.slice(0, failed);
    const [newest] = good;
    const first = good.at(-1);
    const monitor = schedule?.get(monitorId)?.monitor;
    if (
      !(newest && first && monitor) ||
      // A good check before a failed one: a clock set back left them out of order, and nothing says which came last.
      since.slice(good.length).some(({ result }) => result !== "down")
    ) {
      return;
    }
    const after = { ...newest, startedAt: newest.startedAt + 1 };
    inARow.set(monitorId, await storedInARow(monitor, after));
    unwritten.set(monitorId, [
      { began: first.startedAt, check: first, previous: "down" },
    ]);
    return newest;
  }

  /** Whether the monitor is known to be down now: by a check settled in this run since it last changed or, checked from probes alone, by their verdict as it stands. A state only remembered holds nothing. */
  function knownDown(monitorId: string): boolean {
    const monitor = schedule?.get(monitorId)?.monitor;
    if (!monitor || states.get(monitorId) !== "down") {
      return false;
    }
    // A probe-run parent holds until its own run settles: its verdict may turn up a tick before its dependents are released.
    return probesOnly(monitor)
      ? verdictOf(monitor, heldOf(monitorId), clock()) !== undefined
      : (checkedAt.get(monitorId) ?? Number.NEGATIVE_INFINITY) >=
          monitor.updatedAt;
  }

  /** The first monitor the monitor depends on that is known to be down, which holds its notifications. */
  function downParent(monitorId: string): string | undefined {
    return parents.get(monitorId)?.find(knownDown);
  }

  const parentDown = (monitorId: string): boolean =>
    downParent(monitorId) !== undefined;

  /** A parent stopped holding the dependent at `now`. Still down, it is checked now, and only a check begun since can announce it; a heartbeat monitor, whose check cannot be asked for, is judged as it stands. */
  function release(monitorId: string, now: number): void {
    freedAt.set(monitorId, now);
    const monitor = schedule?.get(monitorId)?.monitor;
    if (!monitor || states.get(monitorId) !== "down") {
      return;
    }
    if (monitor.config.type !== "heartbeat") {
      requested.add(monitorId);
      return;
    }
    track(operator.stillDown(monitor, now, now));
  }

  /** How many checks in a row the monitor's state is held to, and how many said it: failing ones while it is down, good ones while it is not. */
  function stateCount(monitorId: string): {
    readonly needed: number;
    readonly seen: number;
  } {
    const monitor = schedule?.get(monitorId)?.monitor;
    const { failing, good } = inARow.get(monitorId) ?? noChecks;
    return states.get(monitorId) === "down"
      ? { needed: monitor?.failureThreshold ?? 1, seen: failing }
      : { needed: monitor?.successThreshold ?? 1, seen: good };
  }

  function counting(monitorId: string): boolean {
    const { needed, seen } = stateCount(monitorId);
    return needed > 1 && seen < needed;
  }

  /** Counts a settled check. Held here, so checks the disk has no room for count too; the first check after a restart reads what the checks before it said. */
  async function countCheck(monitor: Monitor, check: Check): Promise<void> {
    const before = await countBefore(monitor, check);
    inARow.set(monitor.id, countOn(before, check.result));
  }

  async function countBefore(monitor: Monitor, check: Check): Promise<InARow> {
    return inARow.get(monitor.id) ?? (await storedInARow(monitor, check));
  }

  /** Whether the monitor was down for as many checks as it asks for, so one more says nothing new. */
  async function downForGood(monitor: Monitor, check: Check): Promise<boolean> {
    const { failureThreshold = 1, id } = monitor;
    return (
      states.get(id) === "down" &&
      (failureThreshold === 1 ||
        (await countBefore(monitor, check)).failing >= failureThreshold)
    );
  }

  /** What the stored checks before this one count; the failing ones of an outage that a pause closed are not of the one open now. Unread, the count starts here, which only tells later. */
  async function storedInARow(
    { degradedMs, failureThreshold = 1, successThreshold = 1 }: Monitor,
    { monitorId, startedAt: at }: Check
  ): Promise<InARow> {
    if (failureThreshold + successThreshold === 2 && degradedMs === undefined) {
      return noChecks;
    }
    try {
      const [last] = await storage.outages.list(monitorId);
      const before = (await storage.checks.recent(monitorId, thresholdMax + 1))
        .filter(({ startedAt }) => startedAt < at)
        .toReversed();
      const count = (since: number) =>
        before
          .filter(({ startedAt }) => startedAt >= since)
          .reduce((row, { result }) => countOn(row, result), noChecks);
      return { ...count(0), failing: count(last?.startedAt ?? 0).failing };
    } catch {
      return noChecks;
    }
  }

  /** Work that stop and idle wait for, whether or not it succeeds. */
  function track(work: Promise<unknown>): void {
    const ended = work
      .catch(() => undefined)
      .finally(() => settling.delete(ended));
    settling.add(ended);
  }

  /** The parent left down: each of its dependents is released. */
  function releaseDependents(parentId: string, now: number): void {
    for (const [dependent, holding] of parents) {
      if (holding.includes(parentId)) {
        release(dependent, now);
      }
    }
  }

  /** When the check behind a settled result began. A probe's result may be older than the run that reads it, so it is the oldest of the results that saw the monitor down. */
  function beganAt(monitor: Monitor, settled: Settled): number {
    const { startedAt } = settled.outcome.check;
    const results = heldOf(monitor.id);
    return Math.min(
      startedAt,
      ...(settled.locations ?? []).map(
        ({ id }) => results.get(id)?.startedAt ?? startedAt
      )
    );
  }

  /** A check of the parent begun no earlier than `since`; one in flight from before then is waited out first. A heartbeat or probe-run parent cannot be checked on request. */
  async function freshCheck(parentId: string, since: number): Promise<void> {
    const fresh = () =>
      (checkedAt.get(parentId) ?? Number.NEGATIVE_INFINITY) >= since;
    const out = fresh() ? undefined : inFlight.get(parentId);
    await out;
    if (out && knownDown(parentId)) {
      // A check that was out as the dependent failed and answers down says it is down now.
      return;
    }
    const parent = schedule?.get(parentId)?.monitor;
    if (
      stopped ||
      !parent ||
      parent.config.type === "heartbeat" ||
      probesOnly(parent)
    ) {
      return;
    }
    if (schedule && !(inFlight.has(parentId) || fresh())) {
      const startedAt = io.now();
      schedule = bringForward(schedule, new Set([parentId]), startedAt);
      start(parent, startedAt);
    }
    await inFlight.get(parentId);
  }

  /** Before a dependent's down notification first goes, each of its parents is checked, since its check can fail before theirs does; answers whether it has any. A stop ends the wait. */
  async function parentsChecked(
    monitorId: string,
    now: number
  ): Promise<boolean> {
    const named = parents.get(monitorId);
    if (!named) {
      return false;
    }
    await Promise.race([
      Promise.all(named.map((id) => freshCheck(id, now))),
      halt.promise,
    ]);
    return true;
  }

  /** A dependent down by a check of its own begun before its parents let go is checked now, not at its interval. A heartbeat's check, and a probe's result, cannot be asked for. */
  function recheck(monitorId: string): void {
    const monitor = schedule?.get(monitorId)?.monitor;
    const began = checkedAt.get(monitorId) ?? Number.NEGATIVE_INFINITY;
    if (
      monitor &&
      monitor.config.type !== "heartbeat" &&
      began < (freedAt.get(monitorId) ?? Number.NEGATIVE_INFINITY)
    ) {
      requested.add(monitorId);
    }
  }

  /** Now, by the clock the times held here are in: one written after a step would be moved twice. */
  function clock(): number {
    const now = io.now();
    const step = now - monotonic() - (clockOffset ?? now - monotonic());
    return Math.abs(step) < clockStepMs ? now : now - step;
  }

  function bump(): Promise<void> {
    bumps = bumps
      .then(async () => {
        const value = await storage.bump();
        // Any other move leaves `known` behind, so the next tick re-reads the monitors.
        if (known !== undefined && value === known + 1) {
          known = value;
        }
      })
      .catch((error: unknown) => {
        logError(`the change counter did not move: ${reasonOf(error)}`);
      });
    return bumps;
  }

  /** Holds the history under the size budget and the SQLite reserve before a check's row is written. */
  const guard = createSizeGuard(storage, {
    bump,
    measurePeriodMs: options.measurePeriodMs,
  });

  const isStopped = () => stopped;

  /** The monitors a window covers, and those whose outage is over though the database does not say so yet: what waits tells of that one, though the monitor failed again since. */
  const silenced = () => [
    ...maintenance.covered(),
    ...[...unwritten].flatMap(([id, said]) =>
      said.some(({ check }) => check.result !== "down") ? [id] : []
    ),
  ];

  /** The notification queue's drain, on the same tick. */
  const queue = createNotificationQueue(storage, io, {
    doubted: (monitorId) => operator.doubted(monitorId),
    installKey: options.installKey,
    isStopped,
    silenced,
  });

  /** Whether the install's own network is gone, asked when a check gets no answer. */
  const ownNetwork = createOwnNetwork(io, {
    channelsOf: (ids) =>
      channelsOf(monitors.filter(({ id, paused }) => !paused && ids.has(id))),
    isStopped,
    lookup: options.lookup,
    monotonic,
    now: () => io.now(),
    onBack: () => {
      // No probe could reach the install either: each has its two minutes again.
      for (const id of heard.keys()) {
        heard.set(id, clock());
      }
    },
    onChange: () => track(bump()),
    onCounted: (addresses) =>
      storage.settings.set(referencesCounted, [...addresses]),
    onFree: (ids) => {
      for (const id of ids) {
        requested.add(id);
      }
    },
    onRecovered: (channels, payload) =>
      tell(channels, payload, "the install's own network", io.now()),
  });

  /** Whether the checks are recorded, and its two notifications. */
  const recording = createRecording(queue, {
    channels: () => channelsOf(monitors.filter((each) => !each.paused)),
    isStopped,
  });

  const outgoingHeartbeat = createOutgoingHeartbeat(io);

  /** The monitor events' notifications and the reminders while a monitor stays down, none while a window covers it or a monitor it depends on is down. */
  const operator = createOperatorNotifications(storage, queue, {
    confirm: parentsChecked,
    context: () => ({ publicAddress }),
    counting,
    covers: (monitorId) => maintenance.covers(monitorId),
    inARow: (monitorId) => inARow.get(monitorId),
    isStopped,
    parents: (monitorId) => ({
      any: parents.has(monitorId),
      freedAt: freedAt.get(monitorId),
      parentDown: parentDown(monitorId),
    }),
    recheck,
  });

  /** The subscriber notifications: the events routes and the maintenance pass announce, and the confirmations of sign-ups, through the same queue. */
  const subscribers = createSubscriberNotifications(storage, queue, {
    isStopped,
  });

  /** Moves each maintenance window at its start and its end, schedules each series' occurrences a week ahead, and hands on the monitors a completed window left uncovered for their down notification; each move is a subscriber event. */
  const maintenance = createMaintenancePass(storage, {
    bump,
    isStopped,
    onMoved: (window) => {
      options.onMaintenance?.(window);
      subscribers
        .announce(
          {
            type:
              window.stage === "completed"
                ? "maintenance.completed"
                : "maintenance.started",
            windowId: window.id,
          },
          io.now()
        )
        .catch(() => undefined);
    },
    onUncovered: (monitorIds, now) =>
      operator.uncovered(monitorIds, now, monitors),
  });

  /** Whether an expiry warning waits: a window covers the monitor or a monitor it depends on is down, and it goes once neither does. */
  const warningHeld = (monitorId: string): boolean =>
    maintenance.covers(monitorId) || parentDown(monitorId);

  /** Whether any of a monitor's channels takes the warning. */
  const anyTakes =
    (type: NotificationType) =>
    async (channelIds: readonly string[]): Promise<boolean> =>
      (await storage.notifications.takenBy(channelIds, type)).size > 0;

  /** Reads the due certificates over the monitors the tick already read, one connection at a time, beside the checks and never in their way; raises each certificate warning that falls due. */
  const certificates = createCertificatePass(storage, io, {
    covers: warningHeld,
    isStopped,
    onExpiring: async (event) => {
      options.onEvent?.(event);
      const monitor = monitors.find((each) => each.id === event.monitorId);
      if (monitor && !(await operator.raise(event, monitor, io.now()))) {
        throw new Error("its notification was not queued");
      }
    },
    periodMs: options.certificatePeriodMs,
    takes: anyTakes("monitor.certificate_expiring"),
  });

  /** Reads the due domain registrations over the monitors the tick already read, one at a time, beside the checks and never in their way; raises each domain expiring warning that falls due. */
  const registrations = createRegistrationPass(
    storage,
    createRegistrationReader(io),
    {
      covers: warningHeld,
      isStopped,
      onExpiring: async (event) => {
        options.onEvent?.(event);
        const monitor = monitors.find((each) => each.id === event.monitorId);
        if (monitor && !(await operator.raise(event, monitor, io.now()))) {
          throw new Error("its notification was not queued");
        }
      },
      takes: anyTakes("monitor.domain_expiring"),
    }
  );

  /** Once a closed day is safe to seal, the sealing pass and then the purge, beside the checks. */
  const nightly = createNightlyJob(storage, {
    bump,
    expire: async (now) => {
      await storage.subscriptions.expire(now - confirmationLifetimeMs);
      // Audit entries past the install's retention go with the day's purge.
      await purgeAudit(storage, now);
    },
    isStopped,
  });

  /** Moves the counter, then raises a settlement's events in order, then lets a monitor still down send the down notification that never went, if it is due now. `began` is when the check behind the result began. */
  async function raiseEvents(
    monitor: Monitor,
    settlement: Settlement,
    began: number,
    now: number
  ): Promise<void> {
    // Before the events, which may wait for a parent's check: the status page shows the result at once.
    if (movesCounter(settlement)) {
      await bump();
    }
    for (const event of eventsOf(settlement)) {
      options.onEvent?.(event);
      // The degraded pair's notifications wait for more checks than this one, which `saw` counts.
      if (event.kind === "down" || event.kind === "recovered") {
        // biome-ignore lint/performance/noAwaitInLoops: a settlement raises at most two events, queued in order
        await operator.raise(event, monitor, now, began);
      }
    }
    if (states.get(monitor.id) === "down") {
      if (!settlement.opened && settlement.previous !== "down") {
        // Its open outage was taken for ended: with the clock set back before a restart, the latest
        // check by its time is not the last one made.
        operator.adopt();
      }
      await operator.stillDown(monitor, began, now, downOf(settlement));
    } else {
      await operator.stillUp(monitor, settlement.check.startedAt, now);
    }
  }

  /** Writes the check's row. One the database refuses is logged, and its outage and its events still run, as they do under the reserve. */
  async function record(outcome: CheckOutcome, now: number): Promise<void> {
    try {
      await storage.checks.record(outcome);
      recording.recorded(now, monotonic());
    } catch (error) {
      const { monitorId } = outcome.check;
      const deleted = await storage.monitors.find(monitorId).then(
        (found) => !found,
        () => false
      );
      if (!deleted) {
        recording.missed(monotonic());
      }
      logError(
        `the check of the monitor ${outcome.check.monitorId} could not be recorded: ${reasonOf(error)}`
      );
    }
  }

  async function settle(monitor: Monitor, settled: Settled): Promise<void> {
    if (stopped) {
      return;
    }
    const { outcome } = settled;
    const { check } = outcome;
    const now = io.now();
    if (await guard.admit(now)) {
      await record(outcome, now);
    } else {
      recording.missed(monotonic());
      if (
        refusedLoggedAt === undefined ||
        now - refusedLoggedAt >= refusedLogPeriodMs
      ) {
        refusedLoggedAt = now;
        logError(
          `the check of the monitor ${monitor.id} was not recorded: ${guard.refusal()}`
        );
      }
    }
    const previous = states.get(monitor.id);
    states.set(monitor.id, check.result);
    statesAt.set(monitor.id, check.startedAt);
    checkedAt.set(monitor.id, check.startedAt);
    if (previous === "down" && check.result !== "down") {
      // Before anything is awaited, so a dependent settling beside it is already released or still held, never between.
      releaseDependents(monitor.id, clock());
    }
    const { detail } = outcome;
    // What the failing heartbeat behind a heartbeat_failed check carried, or the alert's own words, for the notification.
    let failure: HeartbeatFailure | undefined;
    if (detail?.params.reason === "heartbeat_failed") {
      failure = { exitCode: detail.params.exitCode, message: detail.error };
    } else if (detail?.params.reason === "alert_open") {
      failure = { exitCode: undefined, message: detail.error };
    }
    // Before the outage opens or closes, since what that owes depends on the count.
    await countCheck(monitor, check);
    if (monitor.degradedMs !== undefined) {
      operator.saw(monitor, check);
    }
    await writeOutages(monitor, {
      began: beganAt(monitor, settled),
      check,
      detail,
      failure,
      locations: settled.locations,
      previous,
    });
  }

  /** Writes what the monitor's checks said, what was refused before first, so an outage ends at its first good check. A failure over before it could be written is left out: its down and its end would be told together. A refusal keeps the rest, in order. */
  async function writeOutages(monitor: Monitor, said?: Said): Promise<void> {
    // Kept until all of it is stored: the queue reads meanwhile what is not.
    const refused = unwritten.get(monitor.id) ?? [];
    const isDown = (each?: Said) => each?.check.result === "down";
    const all = (said ? [...refused, said] : refused).filter(
      (each, at, list) =>
        !isDown(each) || at === list.length - 1 || isDown(list[at + 1])
    );
    for (const [index, each] of all.entries()) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: an outage ends before the next one begins
        await writeOutage(monitor, each, refused.includes(each));
      } catch (error) {
        // Last in the line from here, whatever its place was. Of checks in a row that say the same, the first says it.
        unwritten.delete(monitor.id);
        unwritten.set(
          monitor.id,
          all
            .slice(index)
            .filter(
              (one, at, left) =>
                at === 0 || isDown(one) !== isDown(left[at - 1])
            )
        );
        throw error;
      }
    }
    unwritten.delete(monitor.id);
  }

  /** Opens or closes the monitor's outage as its check says, with what that owes, and tells it. `again` when a write before may have gone through, its answer lost. */
  async function writeOutage(
    monitor: Monitor,
    said: Said,
    again = false
  ): Promise<void> {
    const { began, ...seen } = said;
    const { check } = said;
    const now = io.now();
    /** What the outage's change owes the channels, by the event it raises. */
    const owes = async (change: Pick<Settlement, "closed" | "opened">) => {
      const event = eventsOf({ ...seen, ...change }).find(
        (each): each is OutageEvent =>
          each.kind === "down" || each.kind === "recovered"
      );
      return event && (await operator.owed(event, monitor, now, began));
    };
    const isDown = check.result === "down";
    let announcedAt: number | undefined;
    const opened =
      isDown &&
      (await storage.outages.open(
        monitor.id,
        check.startedAt,
        check.reason,
        async () => {
          // An outage that opens starts the count of its failing checks again.
          inARow.set(monitor.id, {
            ...(inARow.get(monitor.id) ?? noChecks),
            failing: 1,
          });
          const owed = await owes({ closed: undefined, opened: true });
          announcedAt = owed?.at;
          return owed;
        }
      ));
    let closed = isDown
      ? undefined
      : await storage.outages.close(monitor.id, check.startedAt, (outage) =>
          owes({ closed: outage, opened: false })
        );
    if (again && !(isDown || closed)) {
      closed = (await storage.outages.list(monitor.id)).find(
        ({ endedAt }) => endedAt === check.startedAt
      );
    }
    const settlement = { ...seen, announcedAt, closed, opened };
    const raised = raiseEvents(monitor, settlement, began, now);
    track(raised);
    // A dependent's announcement may wait for a parent's check: its own next checks do not, so its history stays true.
    if (!parents.has(monitor.id)) {
      await raised;
    }
  }

  /** On the tick: writes the outages that are behind their checks, until the database refuses one. */
  async function writeUnwritten(): Promise<void> {
    for (const id of [...unwritten.keys()]) {
      const monitor = schedule?.get(id)?.monitor;
      if (!monitor) {
        unwritten.delete(id);
        continue;
      }
      // A check that is out writes them itself.
      if (inFlight.has(id)) {
        continue;
      }
      let isRefused = false;
      const writing = writeOutages(monitor)
        // Its first refusal is logged. Kept last now, so one that can never be stored holds back no other.
        .catch(() => {
          isRefused = true;
        })
        .finally(() => inFlight.delete(id));
      inFlight.set(id, writing);
      // biome-ignore lint/performance/noAwaitInLoops: one refusal says enough of the database
      await writing;
      if (isRefused) {
        return;
      }
    }
  }

  /** A heartbeat monitor's run: its window's one check from the latest heartbeat, or from what brought the evaluation forward, a failing heartbeat or a started job that did not end in time, then the heartbeats past the latest hundred go. */
  async function evaluateWindow(
    entry: ScheduleEntry,
    now: number,
    { cause, overranMs }: Early
  ): Promise<CheckOutcome> {
    const { id } = entry.monitor;
    // Only what arrived before this evaluation's time: a heartbeat landing while it reads belongs to the next window.
    const latest = cause
      ? new Map([[id, cause]])
      : await storage.heartbeats.latest([id], now);
    await storage.heartbeats
      .prune(id, heartbeatsKept)
      .catch((error: unknown) => {
        logError(
          `the heartbeats of the monitor ${id} were not pruned: ${reasonOf(error)}`
        );
      });
    return evaluateHeartbeat({
      graceMs: entry.graceMs,
      lastArrivedAt: latest.get(id)?.arrivedAt,
      lastDurationMs: latest.get(id)?.durationMs,
      lastFailure: latest.get(id)?.failure,
      maxRunMs: maxRunOf(entry.monitor),
      monitorId: id,
      now,
      overranMs,
      // Only a down job's own run can come from before the window.
      since: Math.min(entry.since, cause?.arrivedAt ?? entry.since),
    });
  }

  function runOf(
    monitor: Monitor,
    now: number,
    early: Early
  ): Promise<Settled | undefined> | undefined {
    if (monitor.config.type === "heartbeat") {
      const entry = schedule?.get(monitor.id);
      return (
        entry &&
        evaluateWindow(entry, now, early).then((outcome) => ({ outcome }))
      );
    }
    if (monitor.config.type === "webhook") {
      // An external alert monitor's check reads what the tool's calls left open; before its first good call it has nothing to say, so it is not up.
      const { id } = monitor;
      return Promise.all([
        storage.alerts.first(id),
        states.has(id) || storage.heartbeats.accepted(id),
      ]).then(([open, called]) =>
        open || called ? { outcome: evaluateAlerts(id, open, now) } : undefined
      );
    }
    if (probesOnly(monitor)) {
      // Checked from probes alone: the run is their verdict as it stands.
      return Promise.resolve(confirmed(monitor, now, undefined));
    }
    // The time of day is read once, so a clock set while the check runs is no response time.
    const beganOn = monotonic();
    const offset = io.now() - beganOn;
    const run = runCheck(
      { ...monitor, credentials: credentials.get(monitor.id) },
      { ...io, now: () => Math.round(offset + monotonic()) }
    );
    if (monitor.locations === undefined) {
      return run?.then(async (outcome) =>
        (await unjudged(monitor, outcome, beganOn)) ? undefined : { outcome }
      );
    }
    return run?.then(async (own) => {
      const { startedAt } = own.check;
      if (await unjudged(monitor, own, beganOn)) {
        // The main location's state is unknown, as a silent probe's is.
        heldOf(monitor.id).delete(mainLocation);
        return confirmed(monitor, startedAt, undefined);
      }
      heldOf(monitor.id).set(mainLocation, locationResultOf(own));
      return confirmed(monitor, startedAt, own);
    });
  }

  /** Whether the install's own check says nothing, since its network is gone: one that got no answer and would take the monitor down, or count towards it. */
  async function unjudged(
    monitor: Monitor,
    { check }: CheckOutcome,
    beganOn: number
  ): Promise<boolean> {
    const host = targetHost(monitor.config);
    const answered = !wentUnanswered(check.reason);
    if (answered && host !== undefined) {
      ownNetwork.answered(host);
    }
    if (check.result !== "down") {
      ownNetwork.passed(beganOn);
    }
    const unknown =
      !(answered || (await downForGood(monitor, check))) &&
      (await ownNetwork.holds(monitor.id, host, check.startedAt, beganOn));
    if (!unknown) {
      ownNetwork.judged(monitor.id);
    }
    return unknown;
  }

  /** The unpaused monitors a probe checks: whose channels are told of its silence. */
  const checkedBy = (probeId: string) =>
    monitors.filter(
      (monitor) => !monitor.paused && monitor.locations?.includes(probeId)
    );

  /** Queues a notification no check raised; a refusal is logged. */
  function tell(
    channels: readonly string[],
    payload: NotificationPayload,
    about: string,
    now: number
  ): void {
    if (channels.length === 0) {
      return;
    }
    const queued = async () => {
      try {
        await queue.enqueue(channels, payload, now);
      } catch (error) {
        logError(
          `the ${payload.type} notification of ${about} was not queued: ${reasonOf(error)}`
        );
      }
    };
    telling = telling.then(queued);
  }

  /** On each read of the monitors: the channels of one set aside are told once, and again when it can be read. A paused one was not being checked, so nobody is told. */
  function tellSetAside(now: number): void {
    const running = setAside.filter((monitor) => !monitor.paused);
    const about = (
      type: "monitor.readable" | "monitor.unreadable",
      monitor: StoredMonitor
    ) =>
      tell(
        monitor.channels,
        settingsNotification(type, monitor, { publicAddress }, now),
        `the monitor ${monitor.id}`,
        now
      );
    for (const monitor of running) {
      if (!toldSetAside.has(monitor.id)) {
        toldSetAside.add(monitor.id);
        logError(
          `the stored settings of the monitor ${monitor.id} cannot be read; it is not checked`
        );
        about("monitor.unreadable", monitor);
      }
    }
    const still = new Set(running.map((monitor) => monitor.id));
    for (const id of toldSetAside) {
      if (!still.has(id)) {
        toldSetAside.delete(id);
        const monitor = monitors.find((each) => each.id === id);
        if (monitor) {
          about("monitor.readable", monitor);
        }
      }
    }
  }

  const channelsOf = (about: readonly Monitor[]) => [
    ...new Set(about.flatMap((each) => each.channels)),
  ];

  /** Queues a probe's silence or its return for the channels of these monitors, `outdated` when its build is the cause. */
  function tellProbe(
    type: "probe.reporting" | "probe.silent",
    probeId: string,
    about: readonly Monitor[],
    lastHeardAt: number,
    now: number,
    outdated?: true
  ): void {
    const payload = {
      data: {
        lastHeardAt: new Date(lastHeardAt).toISOString(),
        outdated,
        probe: { id: probeId, name: probeNames.get(probeId) ?? probeId },
      },
      timestamp: new Date(now).toISOString(),
      type,
    };
    tell(channelsOf(about), payload, `the probe ${probeId}`, now);
  }

  /** A request from the probe: it is heard, and a silence told is ended. */
  function hear(probeId: string, now: number): void {
    const before = heard.get(probeId);
    heard.set(probeId, now);
    if (silent.delete(probeId)) {
      tellProbe(
        "probe.reporting",
        probeId,
        checkedBy(probeId),
        before ?? now,
        now
      );
    }
  }

  /** On the tick: each probe not heard from for two minutes is told of once. */
  function watchProbes(now: number): void {
    if (ownNetwork.holding()) {
      return;
    }
    for (const [id, at] of heard) {
      if (!probeNames.has(id)) {
        heard.delete(id);
        silent.delete(id);
        withheld.delete(id);
        continue;
      }
      if (!silent.has(id) && now - at >= probeSilentAfterMs) {
        silent.add(id);
        track(
          ownNetwork.gone().then((gone) => {
            if (gone) {
              silent.delete(id);
            } else {
              tellProbe("probe.silent", id, checkedBy(id), at, now);
            }
          })
        );
      }
    }
  }

  function report(probeId: string, results: readonly ProbeResult[]): void {
    const receivedAt = clock();
    hear(probeId, receivedAt);
    for (const result of results) {
      const monitor = monitors.find((each) => each.id === result.monitorId);
      if (
        !monitor ||
        monitor.paused ||
        !monitor.locations?.includes(probeId) ||
        !checkableByProbe(monitor.config.type)
      ) {
        continue;
      }
      const state = locationResultFromProbe(result, receivedAt);
      const located = heldOf(monitor.id);
      const before = located.get(probeId);
      // A check from before the monitor last changed checked what it no longer is.
      if (
        state.startedAt < monitor.updatedAt ||
        (before && before.startedAt >= state.startedAt)
      ) {
        continue;
      }
      located.set(probeId, state);
      const verdict = verdictOf(monitor, located, receivedAt);
      if (verdict && verdict.result !== states.get(monitor.id)) {
        // The install checks again at once, so an agreeing location opens the outage within a tick.
        requested.add(monitor.id);
      }
    }
  }

  /** Notes the monitors a probe is too old to be given: the channels of each are told once, and again when the probe is given them all. */
  function withhold(probeId: string, kept: readonly Monitor[]): void {
    const told = withheld.get(probeId);
    const now = io.now();
    const running = kept.filter((monitor) => !monitor.paused);
    const untold = running.filter(({ id }) => !told?.has(id));
    if (untold.length > 0) {
      tellProbe("probe.silent", probeId, untold, now, now, true);
    }
    if (told && kept.length === 0) {
      const given = monitors.filter(({ id }) => told.has(id));
      tellProbe("probe.reporting", probeId, given, now, now, true);
      withheld.delete(probeId);
    } else if (running.length > 0) {
      withheld.set(probeId, new Set(running.map(({ id }) => id)));
    }
  }

  function assignmentsOf(
    probeId: string,
    linearPatterns: boolean
  ): ProbeAssignments | undefined {
    if (!monitorsRead) {
      return;
    }
    const tooNew = (monitor: Monitor) =>
      !linearPatterns &&
      monitor.config.type === "http" &&
      monitor.config.assertions.some(({ kind }) => kind === "json_matches");
    if (probeNames.has(probeId)) {
      hear(probeId, clock());
      withhold(
        probeId,
        monitors.filter(
          (monitor) => monitor.locations?.includes(probeId) && tooNew(monitor)
        )
      );
    }
    return {
      monitors: monitors
        .filter(
          (monitor) =>
            !monitor.paused &&
            monitor.locations?.includes(probeId) &&
            checkableByProbe(monitor.config.type) &&
            !tooNew(monitor)
        )
        .map((monitor) => ({
          config: monitor.config,
          credentials: monitor.shareCredentials
            ? sentWith(monitor, credentials.get(monitor.id))
            : undefined,
          degradedMs: monitor.degradedMs,
          id: monitor.id,
          intervalMs: monitor.intervalMs,
          retries: monitor.retries,
          timeoutMs: monitor.timeoutMs,
          updatedAt: monitor.updatedAt,
        })),
      protocol: probeProtocol,
    };
  }

  function locationStates(monitorId: string): LocationState[] | undefined {
    const monitor = monitors.find((each) => each.id === monitorId);
    if (!monitor?.locations) {
      return;
    }
    const results = held.get(monitorId);
    const freshFor = freshForMs(monitor);
    const now = clock();
    return monitor.locations.map((location) => {
      const state = results?.get(location);
      const fresh =
        state !== undefined && isKnown(monitor, state, now, freshFor);
      return {
        location,
        name: location === mainLocation ? undefined : probeNames.get(location),
        outdated: withheld.get(location)?.has(monitorId) ?? false,
        responseMs: fresh ? state.responseMs : undefined,
        result: fresh ? state.result : undefined,
        startedAt: state?.startedAt,
      };
    });
  }

  function start(monitor: Monitor, now: number, early: Early = {}): void {
    // The run takes the window as it stands before afterCheck opens the next one.
    const run = runOf(monitor, now, early);
    if (!(run && schedule)) {
      return;
    }
    schedule = afterCheck(
      schedule,
      monitor.id,
      now,
      timeZone,
      early.cause?.arrivedAt ?? early.heardAt
    );
    const flight = run
      .then((settled) => {
        if (!settled) {
          return;
        }
        const settlement = settle(monitor, settled);
        track(settlement);
        return settlement;
      })
      .catch((error: unknown) => {
        logError(
          `the check of the monitor ${monitor.id} could not be recorded: ${reasonOf(error)}`
        );
        // Its outage may be stored all the same with what it owes, the answer lost.
        operator.adopt();
        queue.wake(monitor.channels, io.now());
      })
      .finally(() => {
        inFlight.delete(monitor.id);
        flightStarts.delete(monitor.id);
      });
    inFlight.set(monitor.id, flight);
    flightStarts.set(monitor.id, now);
  }

  /**
   * Evaluates now each heartbeat monitor whose heartbeats since its window opened say what its state
   * does not: a down one whose job ran in its time, one not down that heard a failure, even one
   * followed by a run, or whose latest run took longer than it allows. Answers their latest heartbeats.
   */
  async function startHeard(
    now: number
  ): Promise<ReadonlyMap<string, Heartbeat>> {
    const heartbeatMonitors = [...(schedule?.values() ?? [])]
      .map(({ monitor }) => monitor)
      .filter((monitor) => monitor.config.type === "heartbeat")
      .map((monitor) => monitor.id);
    const notDown = heartbeatMonitors.filter((id) => states.get(id) !== "down");
    let latest: ReadonlyMap<string, Heartbeat>;
    let failures: ReadonlyMap<string, Heartbeat>;
    try {
      [latest, failures] = await Promise.all([
        heartbeatMonitors.length > 0
          ? storage.heartbeats.latest(heartbeatMonitors, now)
          : new Map<string, Heartbeat>(),
        notDown.length > 0
          ? storage.heartbeats.lastFailures(notDown, now)
          : new Map<string, Heartbeat>(),
      ]);
    } catch (error) {
      logError(
        `the scheduler could not read the heartbeats: ${reasonOf(error)}`
      );
      return new Map();
    }
    if (stopped || !schedule) {
      return latest;
    }
    const monitorOf = (id: string) => schedule?.get(id)?.monitor;
    const ran = new Map(
      [...latest]
        .filter(
          ([id, heartbeat]) =>
            states.get(id) === "down" &&
            !(heartbeat.failure || ranTooLong(heartbeat, monitorOf(id)))
        )
        .map(([id, heartbeat]) => [id, heartbeat.arrivedAt])
    );
    // A failure in the window is judged as itself, before a later run that took too long.
    const causes = new Map(
      [...failures].filter(
        ([id, heartbeat]) =>
          heartbeat.arrivedAt >= (schedule?.get(id)?.since ?? now)
      )
    );
    for (const id of notDown) {
      const heartbeat = latest.get(id);
      if (
        heartbeat &&
        !causes.has(id) &&
        ranTooLong(heartbeat, monitorOf(id))
      ) {
        causes.set(id, heartbeat);
      }
    }
    const flying = new Set(inFlight.keys());
    // Both lists are read before any evaluation starts, which moves the schedule.
    const recovered = arrivedWhileDown(schedule, states, ran, flying, statesAt);
    const judged = failedWhileUp(
      schedule,
      states,
      new Map([...causes].map(([id, heartbeat]) => [id, heartbeat.arrivedAt])),
      flying
    );
    for (const monitor of recovered) {
      start(monitor, now, { cause: latest.get(monitor.id) });
    }
    for (const monitor of judged) {
      start(monitor, now, { cause: causes.get(monitor.id) });
    }
    return latest;
  }

  /** How long a started job of the monitor has to end. */
  const limitOf = ({ graceMs, monitor }: ScheduleEntry): number =>
    maxRunOf(monitor) ?? graceMs;

  /**
   * Whether a window that heard nothing waits for the job: for its limit from the first start since the
   * last heartbeat, so a job that starts again and again without ending adds no time. A start that is
   * gone was ended by a heartbeat this tick does not count yet, and holds it the same.
   */
  function waitsForJob(
    entry: ScheduleEntry,
    startedAt: number | undefined,
    heardAt: number,
    now: number
  ): boolean {
    const { id } = entry.monitor;
    const seen = firstStarts.get(id);
    const first = seen !== undefined && seen > heardAt ? seen : startedAt;
    if (first === undefined) {
      firstStarts.delete(id);
      return false;
    }
    firstStarts.set(id, first);
    return heardAt < entry.since && now - first < limitOf(entry);
  }

  /**
   * Evaluates now each heartbeat monitor not down whose job started and did not end within its
   * longest run, or its grace period without one. Answers the ones whose window waits for a run.
   */
  async function startOverran(
    now: number,
    latest: ReadonlyMap<string, Heartbeat>
  ): Promise<ReadonlySet<string>> {
    const running = new Set<string>();
    const entries = [...(schedule?.values() ?? [])].filter(
      ({ monitor }) =>
        monitor.config.type === "heartbeat" && states.get(monitor.id) !== "down"
    );
    if (entries.length === 0) {
      return running;
    }
    let starts: ReadonlyMap<string, number>;
    try {
      starts = await storage.heartbeats.started(
        entries.map(({ monitor }) => monitor.id)
      );
    } catch (error) {
      logError(
        `the scheduler could not read the jobs' starts: ${reasonOf(error)}`
      );
      // Which jobs run is not known, so none is called late: the next tick asks again.
      return new Set(entries.map(({ monitor }) => monitor.id));
    }
    if (stopped) {
      return running;
    }
    for (const entry of entries) {
      const { monitor } = entry;
      const startedAt = starts.get(monitor.id);
      const heardAt =
        latest.get(monitor.id)?.arrivedAt ?? Number.NEGATIVE_INFINITY;
      if (waitsForJob(entry, startedAt, heardAt, now)) {
        running.add(monitor.id);
      } else if (
        startedAt !== undefined &&
        now - startedAt >= limitOf(entry) &&
        // A start from before the monitor last changed, or this boot, may have ended unheard.
        startedAt >= Math.max(monitor.updatedAt, bootAt ?? now) &&
        !inFlight.has(monitor.id)
      ) {
        start(monitor, now, { overranMs: limitOf(entry) });
      }
    }
    return running;
  }

  /**
   * The jobs due before this start and not heard since: a call that found Raaqeb stopped may come again.
   * The hold is timed on the monotonic clock, which no clock being set makes longer or shorter; that a
   * job was due by the start is a wall time, and moves with `bootAt` when the clock is set.
   */
  function heldAtStart(latest: ReadonlyMap<string, Heartbeat>): string[] {
    const startedAt = bootAt;
    if (startedAt === undefined || monotonic() - (bootOn ?? 0) >= startHoldMs) {
      return [];
    }
    return [...(schedule?.values() ?? [])]
      .filter(
        ({ graceMs, monitor, nextDueAt, since }) =>
          monitor.config.type === "heartbeat" &&
          nextDueAt - graceMs < startedAt &&
          !waitedOut.has(monitor.id) &&
          (latest.get(monitor.id)?.arrivedAt ?? Number.NEGATIVE_INFINITY) <
            since
      )
      .map(({ monitor }) => monitor.id);
  }

  /** The tick's reads: the counter, the monitors when the operator moved it, the states once. Answers whether checks may start. */
  async function ready(now: number): Promise<boolean> {
    let counter: number;
    try {
      counter = await storage.changeCounter();
    } catch (error) {
      logError(
        `the scheduler could not read the change counter: ${reasonOf(error)}`
      );
      return false;
    }
    if (
      (schedule === undefined || counter !== known) &&
      (await readMonitors(now))
    ) {
      known = counter;
    }
    if (!statesSeeded && schedule !== undefined) {
      // No check starts before the states are known, or a restart could repeat a degraded event.
      statesSeeded = await seedStates();
    }
    return statesSeeded && schedule !== undefined && !stopped;
  }

  /** Moves what the scheduler holds in times of day when the clock was set, or the machine slept, since the last tick, which the clock as it is now puts at `since`: the schedule, and every time it compares with now. */
  async function followClock(now: number, since: number): Promise<void> {
    const offset = now - monotonic();
    clockOffset ??= offset;
    const step = offset - clockOffset;
    if (Math.abs(step) < clockStepMs) {
      return;
    }
    clockOffset = offset;
    timesInDoubt = true;
    queue.clockMoved(step);
    pullBackAt = Number.NEGATIVE_INFINITY;
    logInfo(
      `the clock moved ${step < 0 ? "back" : "on"} by ${Math.round(Math.abs(step) / 1000)} seconds; the checks go on at their intervals`
    );
    // A running job is timed from its start, which the step made older or later than it is.
    await storage.heartbeats
      .moveStarts(step, since, now)
      .catch((error: unknown) => {
        logError(
          `the starts of the running jobs were not moved with the clock: ${reasonOf(error)}`
        );
      });
    const arrivals = await storage.heartbeats
      .latest(
        monitors
          .filter((monitor) => monitor.config.type === "heartbeat")
          .map((monitor) => monitor.id)
      )
      .catch((error: unknown) => {
        logError(
          `the scheduler could not read the heartbeats: ${reasonOf(error)}`
        );
        return new Map<string, Heartbeat>();
      });
    schedule &&= afterClockSet(
      schedule,
      step,
      now,
      timeZone,
      new Map([...arrivals].map(([id, { arrivedAt }]) => [id, arrivedAt]))
    );
    for (const times of [
      heard,
      checkedAt,
      freedAt,
      flightStarts,
      firstStarts,
    ]) {
      for (const [id, at] of times) {
        times.set(id, at + step);
      }
    }
    for (const results of held.values()) {
      for (const [location, result] of results) {
        results.set(location, {
          ...result,
          startedAt: result.startedAt + step,
        });
      }
    }
    bootAt = bootAt === undefined ? undefined : bootAt + step;
    refreshedAt = refreshedAt === undefined ? undefined : refreshedAt + step;
  }

  /**
   * Brings back what storage dates later than now, at boot and once the clock was set. Left ahead, a
   * monitor's last change keeps its outages shut, and an open outage's start leaves it no downtime.
   */
  async function pullBack(now: number): Promise<void> {
    if (!timesInDoubt || monotonic() < pullBackAt) {
      return;
    }
    try {
      await queue.clockSet(now);
      // A heartbeat arriving as this runs is dated a moment after the tick.
      await storage.heartbeats.pullBack(now + pullBackMarginMs);
      const outages = await storage.outages.pullBack(now);
      operator.clockSet(now);
      if ((await storage.monitors.pullBack()) + outages > 0) {
        await storage.bump();
      }
      timesInDoubt = false;
    } catch (error) {
      pullBackAt = monotonic() + pullBackRetryMs;
      logError(
        `times later than now could not be brought back: ${reasonOf(error)}`
      );
    }
  }

  /** Resumes the monitors whose pause has reached its end. The database's word decides which, and the bump brings the next tick to read them running. */
  async function resumeDue(now: number): Promise<void> {
    if (
      !monitors.some(
        ({ resumeAt = Number.POSITIVE_INFINITY }) => resumeAt <= now
      )
    ) {
      return;
    }
    try {
      await storage.monitors.resumeDue();
      await storage.bump();
    } catch (error) {
      logError(
        `the monitors whose pause ended are still paused: ${reasonOf(error)}`
      );
    }
  }

  /** Sends the heartbeat out, while checks are recorded, and from a start until the first is due if they could be; `able` is whether the tick could read the database. */
  function sendHeartbeat(able: boolean): void {
    const on = monotonic();
    const quietMs = recording.quietMs(on);
    if (firstDueOn !== undefined && on >= firstDueOn) {
      firstDueOn = undefined;
    }
    if (
      outgoing &&
      ((able && firstDueOn !== undefined) ||
        (quietMs !== undefined && outgoing.goes(io.now(), quietMs)))
    ) {
      outgoingHeartbeat.run(outgoing.url, on);
    }
  }

  async function tick(): Promise<void> {
    if (stopped) {
      return;
    }
    const now = io.now();
    const on = monotonic();
    const sinceLastTick = on - (lastTickAt ?? on);
    lastTickAt = on;
    bootAt ??= now;
    bootOn ??= on;
    await followClock(now, now - sinceLastTick);
    await pullBack(now);
    const starts = await ready(now);
    if (schedule?.size === 0) {
      recording.nothingDue();
    } else if (
      !starts &&
      (schedule === undefined ||
        dueMonitors(schedule, new Set(), now).length > 0)
    ) {
      recording.missed(monotonic());
    }
    recording.watch(now, monotonic());
    sendHeartbeat(starts);
    ownNetwork.run();
    if (!(starts && schedule)) {
      // Notifications go out whether or not the monitors could be read.
      queue.run(now);
      return;
    }
    await resumeDue(now);
    // Before the queue sends and the checks start, so both meet the windows as they stand.
    await maintenance.run(now);
    await writeUnwritten();
    // After what the database refused before, so an outage that is over is not told as one that goes on.
    queue.run(now);
    if (requested.size > 0) {
      // Read after the monitors, so a paused or deleted one is no longer on the schedule and is dropped.
      schedule = bringForward(schedule, requested, now);
      requested.clear();
    }
    // Before the due windows, so a failure heard inside one is evaluated as itself, with its message, and not lost to a later heartbeat that says the job ran; what it starts is in flight, and the due loop leaves it.
    const latest = await startHeard(now);
    // A job still in its time keeps its window open: it is not late while it runs.
    waiting = await startOverran(now, latest);
    // The schedule as startHeard left it: its evaluations opened their next windows.
    for (const monitor of dueMonitors(
      schedule,
      new Set([...inFlight.keys(), ...waiting, ...heldAtStart(latest)]),
      now
    )) {
      start(monitor, now, { heardAt: latest.get(monitor.id)?.arrivedAt });
    }
    if (monitorsRead) {
      operator.remind(now, monitors, (id) => states.get(id) === "down");
    }
    watchProbes(now);
    certificates.run(now, monitors);
    registrations.run(now, monitors);
    nightly.run(now, monitors, timeZone);
    refreshedAt ??= now;
    if (now - refreshedAt >= refreshPeriod) {
      refreshedAt = now;
      await bump();
    }
  }

  function watch(): void {
    const now = monotonic();
    if (lastTickAt !== undefined && tickVerdict(lastTickAt, now) === "dead") {
      options.onStale?.(now - lastTickAt);
    }
  }

  /** A tick never rejects (every failure is a log line), so the chain of ticks and timers never ends on its own. */
  function tickThenLoop(): void {
    tick()
      .finally(loop)
      .catch(() => undefined);
  }

  function loop(): void {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      tickThenLoop();
    }, tickPeriod);
  }

  return {
    acknowledge: (outage) => operator.acknowledge(outage),
    assignmentsOf,
    holdOf: (monitorId) => {
      const by = operator.holdOf(monitorId);
      const parentId = downParent(monitorId);
      if (by === "parent") {
        return parentId === undefined ? undefined : { by, parentId };
      }
      if (by === "counting") {
        return { by, ...stateCount(monitorId) };
      }
      return by && { by };
    },
    locationStates,
    measuredAt: (monitorId, startedAt) => {
      const latest = measured.get(monitorId);
      return latest?.startedAt === startedAt ? latest.measuredAt : undefined;
    },
    report,
    slowCount: (monitorId) => {
      const monitor = schedule?.get(monitorId)?.monitor;
      return monitor && operator.slowCount(monitor);
    },
    checkNow: (monitorId) => {
      const monitor = monitors.find((each) => each.id === monitorId);
      const startedAt = flightStarts.get(monitorId);
      if (startedAt !== undefined) {
        // An external alert monitor's check in flight may have read its alerts before the call that asks: one more follows it.
        if (monitor?.config.type === "webhook") {
          requested.add(monitorId);
        }
        return { answer: "running", from: startedAt };
      }
      requested.add(monitorId);
      // The tick that brings it forward starts it after this, whatever time that tick read.
      return { answer: "queued", from: io.now() };
    },
    idle: async () => {
      // A dependent's events follow its check without holding it; wait for the checks and for what they left.
      while (inFlight.size > 0 || settling.size > 0) {
        // biome-ignore lint/performance/noAwaitInLoops: until nothing is left, what started meanwhile included
        await Promise.all([...inFlight.values(), ...settling]);
      }
      await Promise.all([
        certificates.idle(),
        registrations.idle(),
        maintenance.idle(),
        nightly.idle(),
        operator.idle(),
        subscribers.idle(),
        recording.idle(),
        outgoingHeartbeat.idle(),
        ownNetwork.idle(),
        queue.idle(),
        telling,
      ]);
      await bumps;
    },
    lastTickAt: () => lastTickAt,
    overdueMs: () => {
      if (!schedule) {
        return;
      }
      const now = clock();
      const due = [...schedule.values()]
        .filter(({ monitor }) => !waiting.has(monitor.id))
        .map(({ nextDueAt }) => nextDueAt);
      return now - Math.min(now, ...due);
    },
    failingChannels: queue.failingChannels,
    silenced,
    recording: () => ({
      ...recording.now(),
      networkGoneSince: ownNetwork.goneSince(),
    }),
    start: () => {
      stopped = false;
      halt = Promise.withResolvers<void>();
      watchdog = setInterval(watch, watchdogPeriod);
      tickThenLoop();
    },
    stop: async () => {
      stopped = true;
      halt.resolve();
      clearTimeout(timer);
      clearInterval(watchdog);
      // The job ends at the next monitor, so a day it is sealing or purging lands whole; a certificate or registration read or a notification still out writes nothing.
      // A window's move under way lands whole, with its bump and its notifications.
      await maintenance.idle();
      while (settling.size > 0) {
        // biome-ignore lint/performance/noAwaitInLoops: until nothing is left, what a settlement left behind included
        await Promise.all([...settling]);
      }
      await Promise.all([
        nightly.idle(),
        operator.idle(),
        subscribers.idle(),
        certificates.flush(),
        registrations.flush(),
        recording.flush(),
        queue.flush(),
        telling,
      ]);
      await bumps;
    },
    retryChannel: (channelId, delivered) =>
      track(queue.retry(channelId, io.now(), delivered)),
    subscribers,
    tick,
    watch,
  };
}

/**
 * The scheduler's pure rules (ADR-0007): which monitors are due,
 * when the first runs go after boot, when the next run of a monitor is, what
 * a settled check means for the monitor's state, and which settlements move
 * the change counter; for a heartbeat monitor, when its window opens and
 * closes; which closed days the sealing job may seal. Nothing here does
 * I/O; `now` is a parameter.
 */

import { evaluationAt } from "@/server/checks/heartbeat.ts";
import type { CertificateWarning } from "@/shared/schemas/certificate.ts";
import type {
  Check,
  CheckResult,
  FailureDetail,
} from "@/shared/schemas/check.ts";
import type { HeartbeatFailure } from "@/shared/schemas/heartbeat.ts";
import type { Monitor } from "@/shared/schemas/monitor.ts";
import type { Outage } from "@/shared/schemas/outage.ts";
import type { ReasonCode } from "@/shared/schemas/reason.ts";
import { rollupSpanMs } from "@/shared/schemas/rollup.ts";

/** The scheduler looks for due monitors this often. */
export const tickPeriodMs = 1000;

/** The wall clock leaving the monotonic one by this much between two ticks is the clock being set, or the machine waking; less is drift, which adds up until it is this much. */
export const clockStepMs = 500;

/** How often the tick moves the change counter with nothing else changed, so the figures that grow with the clock alone (today's cell, a window's uptime) reach a memoised page within five minutes. */
export const refreshPeriodMs = 5 * 60_000;

/** First runs after boot are spread over this window, each capped by its monitor's interval, so a restart never fires every check at once. */
export const spreadWindowMs = 30_000;

/** Monitors new or changed together start this far apart, closer when more come than fit the window. */
const togetherApartMs = 250;

/** The sealing job seals a closed UTC day this long after its end: past `longestCheckMs` at the form's limits (shared/domain/checks.ts), so no check of the day is still in flight. */
export const sealingDelayMs = 15 * 60_000;

/** Every day that starts before this is safely closed: the start of the UTC day `sealingDelayMs` ago. */
export function sealingCutoff(now: number): number {
  const { day } = rollupSpanMs;
  return Math.floor((now - sealingDelayMs) / day) * day;
}

/** What the schedule reads of a monitor; a probe schedules its assignments by the same rules. */
export type Scheduled = Pick<
  Monitor,
  "config" | "id" | "intervalMs" | "paused" | "updatedAt"
>;

/** A monitor on the schedule and when its next check is due. */
export interface ScheduleEntry<M extends Scheduled = Monitor> {
  /** A heartbeat monitor's grace period for the window, kept in a late heartbeat's reason. */
  readonly graceMs: number;
  readonly monitor: M;
  readonly nextDueAt: number;
  /** When a heartbeat monitor's window opened: a heartbeat after it counts. */
  readonly since: number;
}

/** The monitors the scheduler runs, by id. */
export type Schedule<M extends Scheduled = Monitor> = ReadonlyMap<
  string,
  ScheduleEntry<M>
>;

/** Whether the scheduler runs this monitor: every active monitor; a heartbeat monitor's run is the evaluation of its window. */
export function schedulable(monitor: Scheduled): boolean {
  return !monitor.paused;
}

/** A heartbeat monitor's entry for a window opened at `since`: evaluated at the next expected time plus grace, never when the schedule never fires. */
function windowEntry<M extends Scheduled>(
  monitor: M,
  since: number,
  timeZone: string
): ScheduleEntry<M> {
  const evaluation =
    monitor.config.type === "heartbeat"
      ? evaluationAt(monitor.config, since, timeZone)
      : undefined;
  return {
    graceMs: evaluation?.graceMs ?? 0,
    monitor,
    nextDueAt: evaluation?.at ?? Number.POSITIVE_INFINITY,
    since,
  };
}

/**
 * The schedule at boot. The first checks are spread evenly over the window from `bootAt`, or over the
 * monitor's own interval when that is shorter: past its end they would share one second for good. A
 * heartbeat monitor takes no slot, and `resumeWindows` sets its own.
 */
export function spreadFirstRuns<M extends Scheduled>(
  monitors: readonly M[],
  bootAt: number,
  timeZone: string,
  apartMs = spreadWindowMs
): Schedule<M> {
  const runnable = monitors.filter(schedulable);
  const checked = runnable.filter(
    (monitor) => monitor.config.type !== "heartbeat"
  );
  let slot = 0;
  return new Map(
    runnable.map((monitor) => {
      if (monitor.config.type === "heartbeat") {
        return [monitor.id, windowEntry(monitor, bootAt, timeZone)];
      }
      const windowMs = Math.min(spreadWindowMs, monitor.intervalMs);
      const offset = slot * Math.min(apartMs, windowMs / checked.length);
      slot += 1;
      return [
        monitor.id,
        { graceMs: 0, monitor, nextDueAt: bootAt + offset, since: bootAt },
      ];
    })
  );
}

/** A miss whose job was due before the start is told once this long has passed since: a call that found Raaqeb stopped comes again, by its `curl` retries within half a minute or by the job's next run. */
export const startHoldMs = 60_000;

/**
 * Heartbeat windows after a restart, as if Raaqeb had run on: one that ended meanwhile is judged at the
 * first tick, so every window leaves its check. `judged` is the last call before each latest check.
 */
export function resumeWindows(
  schedule: Schedule,
  latest: ReadonlyMap<string, Pick<Check, "result" | "startedAt">>,
  judged: ReadonlyMap<string, number>,
  timeZone: string
): Schedule {
  return new Map(
    [...schedule].map(([id, entry]) => {
      const { monitor, since: bootAt } = entry;
      const check = latest.get(id);
      if (monitor.config.type !== "heartbeat") {
        return [id, entry];
      }
      // A clock set back since leaves no window that opens later than now.
      const from = (at: number) =>
        windowEntry(monitor, Math.min(at, bootAt), timeZone);
      // A check from before the monitor was last saved or resumed judged a window that is gone.
      if (!check || check.startedAt < monitor.updatedAt) {
        return [id, from(monitor.updatedAt)];
      }
      if (check.result === "down") {
        // Told already: the next call recovers it, whatever its window.
        return [id, entry];
      }
      const heardAt = judged.get(id);
      if (heardAt === undefined || heardAt < monitor.updatedAt) {
        return [id, from(check.startedAt)];
      }
      const next = from(heardAt + 1);
      // Judged by then, so a cron job's call came just before that time and was for it.
      return [
        id,
        isCron(monitor) && next.nextDueAt <= check.startedAt
          ? from(next.nextDueAt - next.graceMs)
          : next,
      ];
    })
  );
}

/**
 * Monitors new or changed in one tick take places of their own, so that many never share a second
 * from then on. One about to be checked keeps its earlier time: a change repeated before the new
 * place came round would put its check off for good.
 */
export function reconcileSchedule<M extends Scheduled>(
  schedule: Schedule<M>,
  monitors: readonly M[],
  now: number,
  timeZone: string
): Schedule<M> {
  const runnable = monitors.filter(schedulable);
  const placed = spreadFirstRuns(
    runnable.filter(
      ({ id, updatedAt }) => schedule.get(id)?.monitor.updatedAt !== updatedAt
    ),
    now,
    timeZone,
    togetherApartMs
  );
  const next = new Map(placed);
  for (const monitor of runnable) {
    const known = schedule.get(monitor.id);
    const place = placed.get(monitor.id);
    if (known && monitor.config.type !== "heartbeat") {
      const nextDueAt = Math.min(
        known.nextDueAt,
        place?.nextDueAt ?? known.nextDueAt
      );
      next.set(monitor.id, { ...known, monitor, nextDueAt });
    } else if (known && !place) {
      // The time zone may have changed since the window opened.
      next.set(monitor.id, windowEntry(monitor, known.since, timeZone));
    }
  }
  return next;
}

/** The monitors whose next run is due and that have no check in flight. */
export function dueMonitors<M extends Scheduled>(
  schedule: Schedule<M>,
  inFlight: ReadonlySet<string>,
  now: number
): M[] {
  return [...schedule.values()]
    .filter(
      ({ monitor, nextDueAt }) => nextDueAt <= now && !inFlight.has(monitor.id)
    )
    .map(({ monitor }) => monitor);
}

const isCron = ({ config }: Scheduled): boolean =>
  config.type === "heartbeat" && config.schedule.kind === "cron";

/**
 * From the last call and not from the evaluation, which would add its own delay to every window: a
 * daily job that stopped was called late up to a day after its grace. A call since still counts.
 */
function nextOpening(
  { graceMs, monitor, nextDueAt, since }: ScheduleEntry<Scheduled>,
  startedAt: number,
  heardAt = Number.NEGATIVE_INFINITY
): number {
  if (heardAt < since) {
    return startedAt;
  }
  // A cron job's call from just before its time was for that time, or it would be late the same day.
  return isCron(monitor) && nextDueAt <= startedAt
    ? Math.max(heardAt + 1, nextDueAt - graceMs)
    : heardAt + 1;
}

/**
 * A late check keeps its place in the cadence and skips the runs it missed: anchored on its own
 * start, every monitor made late by one clock step would share that second until a restart.
 */
export function afterCheck<M extends Scheduled>(
  schedule: Schedule<M>,
  monitorId: string,
  startedAt: number,
  timeZone: string,
  heardAt?: number
): Schedule<M> {
  const entry = schedule.get(monitorId);
  if (!entry) {
    return schedule;
  }
  const next = new Map(schedule);
  if (entry.monitor.config.type === "heartbeat") {
    next.set(
      monitorId,
      windowEntry(
        entry.monitor,
        nextOpening(entry, startedAt, heardAt),
        timeZone
      )
    );
    return next;
  }
  const { intervalMs } = entry.monitor;
  const missed = Math.floor((startedAt - entry.nextDueAt) / intervalMs);
  next.set(monitorId, {
    graceMs: 0,
    monitor: entry.monitor,
    nextDueAt: entry.nextDueAt + (missed + 1) * intervalMs,
    since: startedAt,
  });
  return next;
}

/**
 * The schedule after the clock moved by `step` while no such time passed. A heartbeat monitor's
 * window keeps the time it had left, or opens again when its call already came, never so early that
 * the call counts twice: neither a clock being set nor a machine asleep is a late job.
 */
export function afterClockSet<M extends Scheduled>(
  schedule: Schedule<M>,
  step: number,
  now: number,
  timeZone: string,
  lastArrivals: ReadonlyMap<string, number>
): Schedule<M> {
  return new Map(
    [...schedule].map(([id, entry]) => {
      if (entry.monitor.config.type !== "heartbeat") {
        return [
          id,
          { ...entry, nextDueAt: entry.nextDueAt + Math.min(step, 0) },
        ];
      }
      const heardAt = lastArrivals.get(id) ?? Number.NEGATIVE_INFINITY;
      const opened =
        entry.monitor.config.schedule.kind === "every"
          ? Math.min(now, heardAt + Math.max(step, 0) + 1)
          : now;
      const since = heardAt >= entry.since ? opened : entry.since + step;
      return [id, windowEntry(entry.monitor, since, timeZone)];
    })
  );
}

/**
 * A check asked for now takes nothing from the cadence, whose next run stays where it was: many
 * asked for at once, as a recovered parent's dependents are, would share its second from then on.
 */
export function bringForward(
  schedule: Schedule,
  monitorIds: ReadonlySet<string>,
  now: number
): Schedule {
  const next = new Map(schedule);
  for (const id of monitorIds) {
    const entry = schedule.get(id);
    if (entry && entry.monitor.config.type !== "heartbeat") {
      const { intervalMs } = entry.monitor;
      const ahead = Math.ceil((entry.nextDueAt - now) / intervalMs);
      next.set(id, {
        ...entry,
        nextDueAt: entry.nextDueAt - Math.max(0, ahead) * intervalMs,
      });
    }
  }
  return next;
}

/**
 * The heartbeat monitors whose state is down and that heard a heartbeat after their window opened or,
 * when a resume or an edit opened it, since their last check, which no window judges: evaluated at
 * once, not at the window's end.
 */
export function arrivedWhileDown(
  schedule: Schedule,
  states: ReadonlyMap<string, CheckResult>,
  lastArrivals: ReadonlyMap<string, number>,
  inFlight: ReadonlySet<string>,
  lastChecks: ReadonlyMap<string, number>
): Monitor[] {
  return [...schedule.values()]
    .filter(({ monitor, since }) => {
      const { config, id, updatedAt } = monitor;
      const checkedAt = lastChecks.get(id) ?? updatedAt;
      const from = checkedAt < updatedAt ? Math.min(checkedAt, since) : since;
      return (
        config.type === "heartbeat" &&
        states.get(id) === "down" &&
        !inFlight.has(id) &&
        (lastArrivals.get(id) ?? from - 1) >= from
      );
    })
    .map(({ monitor }) => monitor);
}

/** The heartbeat monitors that are not down and whose latest heartbeat after their window opened said the job failed: evaluated at once, not at the window's end. */
export function failedWhileUp(
  schedule: Schedule,
  states: ReadonlyMap<string, CheckResult>,
  failedArrivals: ReadonlyMap<string, number>,
  inFlight: ReadonlySet<string>
): Monitor[] {
  return [...schedule.values()]
    .filter(
      ({ monitor, since }) =>
        monitor.config.type === "heartbeat" &&
        states.get(monitor.id) !== "down" &&
        !inFlight.has(monitor.id) &&
        (failedArrivals.get(monitor.id) ?? since - 1) >= since
    )
    .map(({ monitor }) => monitor);
}

/** A location that saw a monitor down, as a notification names it: the main location has no name. */
export interface SeenFrom {
  readonly id: string;
  readonly name: string | undefined;
}

/** The assertion a down check failed, when one did, and what the check saw. */
export type SeenDetail = Pick<FailureDetail, "assertion" | "params">;

/** A monitor event (CONTEXT.md "Monitor event"): the four a settled check raises, certificate expiring, which the certificate pass raises, and domain expiring, which the registration pass raises. */
export type MonitorEvent =
  | {
      readonly at: number;
      readonly kind: "down" | "recovered";
      /** The locations whose checks saw it down, for a monitor checked from more than one. */
      readonly locations?: readonly SeenFrom[];
      readonly monitorId: string;
      /** The outage this down event opened or this recovered event closed; the notification of each follows it. */
      readonly outage?: Outage;
      readonly reason: ReasonCode;
      /** What a heartbeat that reported failure carried, on the down event it opened. */
      readonly failure?: HeartbeatFailure;
      /** What the check behind a down event saw. */
      readonly detail?: SeenDetail;
    }
  | {
      readonly at: number;
      readonly kind: "degraded_started" | "degraded_ended";
      readonly monitorId: string;
      readonly reason: ReasonCode;
      /** How long the check behind a degraded start took. */
      readonly responseMs?: number | undefined;
    }
  | {
      readonly at: number;
      /** The name of the intermediate it is about; absent, it is the monitor's own certificate. */
      readonly intermediate?: string | undefined;
      readonly kind: "certificate_expiring";
      readonly monitorId: string;
      readonly validTo: number;
      readonly warning: CertificateWarning;
    }
  | {
      readonly at: number;
      /** The registered domain, as the registry named it. */
      readonly domain: string;
      /** When the registration expires, in UTC milliseconds. */
      readonly expiresAt: number;
      readonly kind: "domain_expiring";
      readonly monitorId: string;
    };

/** An event of an outage opening or closing. */
export type OutageEvent = Extract<MonitorEvent, { kind: "down" | "recovered" }>;

/** What a recorded check changed: whether it opened an outage, the outage it closed, and the state before it. */
export interface Settlement {
  /** When the outage it opened was announced; nothing for one that opened held. */
  readonly announcedAt?: number | undefined;
  readonly check: Check;
  readonly closed: Outage | undefined;
  /** What the check saw, when it kept a failure detail. */
  readonly detail?: SeenDetail | undefined;
  /** What the failing heartbeat behind a down check carried. */
  readonly failure?: HeartbeatFailure | undefined;
  /** The locations that saw it down, for a monitor checked from more than one. */
  readonly locations?: readonly SeenFrom[];
  readonly opened: boolean;
  readonly previous: CheckResult | undefined;
}

/** What a down check says: its outage when it opened one, and what it saw. */
export function downOf({
  announcedAt,
  check,
  detail,
  failure,
  locations,
  opened,
}: Settlement): OutageEvent {
  const { monitorId, reason, startedAt } = check;
  return {
    at: startedAt,
    kind: "down",
    monitorId,
    outage: opened
      ? { announcedAt, endedAt: undefined, monitorId, reason, startedAt }
      : undefined,
    reason,
    ...(locations && { locations }),
    ...(failure && { failure }),
    ...(detail && { detail }),
  };
}

/**
 * The events a settlement raises: down when an outage opened or the state
 * left up or degraded for down; recovered when an outage closed or the state
 * left down (a pause may have closed the outage already); the degraded pair
 * on the state before and after, except that down alone speaks for a
 * degraded monitor going down.
 */
export function eventsOf(settlement: Settlement): MonitorEvent[] {
  const { check, closed, opened, previous } = settlement;
  const { result } = check;
  const base = {
    at: check.startedAt,
    monitorId: check.monitorId,
    reason: check.reason,
  };
  const events: MonitorEvent[] = [];
  if (closed || (previous === "down" && result !== "down")) {
    events.push({ ...base, kind: "recovered", outage: closed });
  }
  if (previous === "degraded" && result === "up") {
    events.push({ ...base, kind: "degraded_ended" });
  }
  if (opened || (previous !== "down" && result === "down")) {
    events.push(downOf(settlement));
  }
  if (previous !== "degraded" && result === "degraded") {
    events.push({
      ...base,
      kind: "degraded_started",
      responseMs: check.responseMs,
    });
  }
  return events;
}

/** Whether the settlement moves the change counter: a state transition, the first check (the page showed no data), or a failing check while down. */
export function movesCounter(settlement: Settlement): boolean {
  const { check, previous } = settlement;
  return check.result === "down" || previous !== check.result;
}

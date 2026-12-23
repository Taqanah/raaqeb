/**
 * A heartbeat monitor's evaluation (CONTEXT.md "Heartbeat monitor", "Grace
 * period"): once per expected period plus
 * grace period it writes one check, up when a heartbeat arrived since the
 * window opened, otherwise down with "heartbeat late" and no response time.
 * "Every N" expects a heartbeat N after the window opens; a cron expression
 * at its next fire time in the install time zone, read by `Bun.cron.parse`.
 * The grace period, when the monitor sets none, is a fifth of the period
 * that follows the expected time. Pure: `now` and the latest heartbeat are
 * parameters.
 */
import { type GapLimits, steadyLimit } from "@/shared/domain/uptime.ts";
import type { CheckOutcome } from "@/shared/schemas/check.ts";
import type { HeartbeatFailure } from "@/shared/schemas/heartbeat.ts";
import type {
  HeartbeatConfig,
  HeartbeatSchedule,
  StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import { type ReasonParams, reasons } from "@/shared/schemas/reason.ts";

/** A monitor without its own grace period waits this fraction of the period. */
export const defaultGraceFraction = 0.2;

/** Each monitor keeps its latest heartbeats up to this many; the evaluation prunes the rest. */
export const heartbeatsKept = 100;

/** The first time strictly after `after` at which the schedule expects a heartbeat, or nothing when it never fires. */
export function nextExpectedAt(
  schedule: HeartbeatSchedule,
  after: number,
  timeZone: string
): number | undefined {
  if (schedule.kind === "every") {
    return after + schedule.everyMs;
  }
  // Bun answers the next matching minute after the moment given, never the moment itself.
  return nextFire(schedule.expression, after, timeZone)?.getTime();
}

function nextFire(
  expression: string,
  after: number,
  timeZone: string
): Date | null {
  try {
    return Bun.cron.parse(expression, after, { tz: timeZone });
  } catch {
    // A stored expression this Bun cannot read, or a time zone it does not know: the schedule never fires.
    return null;
  }
}

/** When a window opened at `from` is evaluated: the next expected time plus the grace period; nothing when the schedule never fires. */
export function evaluationAt(
  config: HeartbeatConfig,
  from: number,
  timeZone: string
): { readonly at: number; readonly graceMs: number } | undefined {
  const expected = nextExpectedAt(config.schedule, from, timeZone);
  if (expected === undefined) {
    return;
  }
  let { graceMs } = config;
  if (graceMs === undefined) {
    // The period is the gap to the fire after the expected one: Bun's parser only looks forward.
    const following = nextExpectedAt(config.schedule, expected, timeZone);
    graceMs = Math.round(
      defaultGraceFraction * ((following ?? expected) - expected)
    );
  }
  return { at: expected + graceMs, graceMs };
}

const dayMs = 86_400_000;

/**
 * Four years with a leap day: every shape a cron's days take but a weekday within a month, whose
 * silence some other year has a week longer. The gap limit, twice the window, has room for it.
 */
const sampled = { from: Date.UTC(2000, 0, 1), to: Date.UTC(2004, 0, 1) };

/**
 * The shortest and the longest time between two fires of a cron expression; nothing when it never
 * fires. Read in UTC, so a clock change, an hour at the most, is left out of them.
 */
function silencesIn(expression: string) {
  const fireAfter = (at: number) =>
    nextFire(expression, at, "UTC")?.getTime() ?? Number.POSITIVE_INFINITY;
  let last = fireAfter(sampled.from - 1);
  if (last > sampled.to) {
    return;
  }
  const found: number[] = [];
  let day = last - (last % dayMs);
  // It fires at the same times on each of its days, so one day's are read and then only the days.
  for (let next = fireAfter(last); next < day + dayMs; next = fireAfter(last)) {
    found.push(next - last);
    last = next;
  }
  const lastInDay = last - day;
  while (day < sampled.to) {
    const next = fireAfter(day + dayMs - 1);
    found.push(next - day - lastInDay);
    day = next - (next % dayMs);
  }
  return { longest: Math.max(...found), shortest: Math.min(...found) };
}

/** Each expression's silences, which nothing else decides, so a list of monitors reads them once. */
const silences = new Map<string, ReturnType<typeof silencesIn>>();

/** The shortest and the longest period plus grace period between two evaluations. Nothing when the schedule never fires. */
export function windowsOf({ graceMs, schedule }: HeartbeatConfig) {
  let read: ReturnType<typeof silencesIn>;
  if (schedule.kind === "every") {
    read = { longest: schedule.everyMs, shortest: schedule.everyMs };
  } else {
    const { expression } = schedule;
    read = silences.has(expression)
      ? silences.get(expression)
      : silencesIn(expression);
    silences.set(expression, read);
  }
  const windowOf = (silenceMs: number) =>
    silenceMs + (graceMs ?? Math.round(defaultGraceFraction * silenceMs));
  return (
    read && {
      longest: windowOf(read.longest),
      shortest: windowOf(read.shortest),
    }
  );
}

/**
 * The present gap limit alone, for a cron job its longest: a reader of past checks takes
 * `gapLimitsOf`, or a change of the interval rewrites the past.
 */
export function gapLimitMs({
  config,
  intervalMs,
}: Pick<StoredMonitor, "config" | "intervalMs">): number {
  const windows = config.type === "heartbeat" ? windowsOf(config) : undefined;
  return 2 * (windows?.longest ?? intervalMs);
}

/**
 * The gap limits a monitor's observed time is judged by: the ones it had, then its present one. A
 * cron job's is twice the window the scheduler opens after each check, long before its days off.
 */
export function gapLimitsOf(
  monitor: Pick<StoredMonitor, "config" | "intervalMs" | "pastGapLimits">,
  timeZone: string
): GapLimits {
  const { config, pastGapLimits = [] } = monitor;
  const [present] = steadyLimit(gapLimitMs(monitor));
  const windows = config.type === "heartbeat" ? windowsOf(config) : undefined;
  if (
    config.type !== "heartbeat" ||
    !windows ||
    windows.shortest === windows.longest
  ) {
    return [...pastGapLimits, present];
  }
  const after = (from: number) => {
    const next = evaluationAt(config, from, timeZone);
    const second = next && evaluationAt(config, next.at, timeZone);
    return Math.max(
      2 * ((next?.at ?? from) - from),
      // A window an edit or a restart opened again leaves no check: one alone is never a gap.
      second ? second.at + second.graceMs - from : 0
    );
  };
  return [
    ...pastGapLimits,
    { ...present, varies: { after, leastMs: 2 * windows.shortest } },
  ];
}

/** Whether the schedule fires at all, in this time zone, after `now`: a cron expression for 30 February parses and never does. */
export function scheduleFires(
  schedule: HeartbeatSchedule,
  now: number,
  timeZone: string
): boolean {
  return nextExpectedAt(schedule, now, timeZone) !== undefined;
}

export interface HeartbeatEvaluation {
  /** The grace period the window allowed, kept in the reason of a late heartbeat. */
  readonly graceMs: number;
  /** The latest heartbeat's arrival, or nothing when the monitor has none. */
  readonly lastArrivedAt: number | undefined;
  /** How long the latest heartbeat's job ran, when it is known. */
  readonly lastDurationMs?: number | undefined;
  /** What the latest heartbeat reported when it said the job failed; nothing for one that said it ran. */
  readonly lastFailure?: HeartbeatFailure;
  /** The longest a run may take, when the monitor sets one. */
  readonly maxRunMs?: number | undefined;
  readonly monitorId: string;
  readonly now: number;
  /** Set when a started job did not end within this long: the check is down whatever else was heard. */
  readonly overranMs?: number | undefined;
  /** When the window opened: the last evaluation, or when the monitor was created, edited or resumed, or the boot. */
  readonly since: number;
}

/**
 * The one check of a window, timed by the job's run when known: up when a heartbeat arrived in it;
 * down when the latest said the job failed, when a run took too long, or when none came in time.
 */
export function evaluateHeartbeat({
  graceMs,
  lastArrivedAt,
  lastDurationMs,
  lastFailure,
  maxRunMs,
  monitorId,
  now,
  overranMs,
  since,
}: HeartbeatEvaluation): CheckOutcome {
  // A window is half-open: a heartbeat at its opening counts for it, one at the evaluation for the next.
  const heard =
    overranMs === undefined &&
    lastArrivedAt !== undefined &&
    lastArrivedAt >= since &&
    lastArrivedAt < now;
  const failure = heard ? lastFailure : undefined;
  let params: ReasonParams;
  if (overranMs !== undefined) {
    params = { limitMs: overranMs, reason: "heartbeat_overran" };
  } else if (!heard) {
    params = { graceMs, reason: "heartbeat_late" };
  } else if (failure) {
    params = {
      ...(failure.exitCode !== undefined && { exitCode: failure.exitCode }),
      reason: "heartbeat_failed",
    };
  } else if (maxRunMs !== undefined && (lastDurationMs ?? 0) > maxRunMs) {
    params = {
      limitMs: maxRunMs,
      observedMs: lastDurationMs,
      reason: "heartbeat_overran",
    };
  } else {
    params = { reason: "ok" };
  }
  const up = params.reason === "ok";
  return {
    capture: undefined,
    check: {
      attempts: 1,
      bytes: 0,
      monitorId,
      reason: reasons[params.reason],
      responseMs: heard ? lastDurationMs : undefined,
      result: up ? "up" : "down",
      startedAt: now,
      statusCode: undefined,
    },
    detail: up
      ? undefined
      : {
          assertion: undefined,
          error: failure?.message,
          monitorId,
          params,
          startedAt: now,
        },
  };
}

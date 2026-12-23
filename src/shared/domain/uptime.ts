/**
 * A monitor's uptime (CONTEXT.md "Uptime", "Downtime", "Observed time";
 * ADR-0005): one minus its downtime over its observed time inside
 * a window. Observed time is where Raaqeb had checks to judge the monitor
 * by: a check covers the span up to the next one, a gap longer than the
 * gap limit leaves the window whole, and maintenance windows are cut out.
 * Downtime is the outage time that falls inside observed time, so a gap or
 * a maintenance window never counts against the monitor. Inside the raw
 * window observed time comes from the checks; beyond it, from the observed
 * time on the hourly rollups. Displayed numbers never flatter:
 * rounded down, with more decimals until an outage shows.
 * Pure: `now` and every record are parameters.
 */

import type { GapLimit } from "@/shared/schemas/monitor.ts";
import { utcDayStart } from "./retention.ts";

/** A span of time, `from` included and `to` not, in UTC milliseconds. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

/** The gap limits a monitor had, oldest first; the last holds without end. A silence is judged by the limit in force at the time, never by the present one alone. Where runs are not evenly spaced a silence has the limit its start gives it, from `leastMs` to `limitMs`. */
export type GapLimits = readonly (GapLimit & {
  readonly varies?: {
    readonly after: (from: number) => number;
    readonly leastMs: number;
  };
})[];

/** The gap limits of a monitor whose limit never changed. */
export function steadyLimit(limitMs: number): readonly [GapLimit] {
  return [{ limitMs, until: Number.POSITIVE_INFINITY }];
}

/** Whether the silence between two consecutive checks is a gap: the part of it under one gap limit is longer than that limit. */
export function isGap(silence: Span, limits: GapLimits): boolean {
  let { from } = silence;
  for (const { limitMs, until, varies } of limits) {
    if (until > from) {
      const lasted = Math.min(silence.to, until) - from;
      if (
        lasted > (varies?.leastMs ?? limitMs) &&
        lasted > (varies?.after(from) ?? limitMs)
      ) {
        return true;
      }
      from = until;
    }
  }
  return false;
}

/** The earliest a check can have run and still cover `at`: the start of the longest silence up to `at` that is no gap. */
export function coveredFrom(at: number, limits: GapLimits): number {
  let from = at;
  for (const [index, { limitMs }] of [...limits.entries()].toReversed()) {
    const since = limits[index - 1]?.until ?? Number.NEGATIVE_INFINITY;
    if (since < from) {
      if (from - limitMs >= since) {
        return from - limitMs;
      }
      from = since;
    }
  }
  return from;
}

/** What the checks say about one monitor over a range: the first and last check, and every gap between two consecutive checks. */
export interface CheckCoverage {
  readonly first: number;
  /** Each from one check to the next, oldest first. */
  readonly gaps: readonly Span[];
  readonly last: number;
}

/** An outage as uptime reads it: open while it has no end. */
export interface OutageSpan {
  readonly endedAt: number | undefined;
  readonly startedAt: number;
}

/** The windows the monitor detail shows, each ending now. */
export const uptimeWindows = ["24h", "90d"] as const;
export type UptimeWindow = (typeof uptimeWindows)[number];

export const uptimeWindowMs: Readonly<Record<UptimeWindow, number>> = {
  "24h": 86_400_000,
  "90d": 90 * 86_400_000,
};

/** How far back uptime reads the checks themselves at most (raw checks for 30 days, less with a shorter retention); older time reads the hourly rollups. */
export const rawWindowMs = 30 * 86_400_000;

/**
 * Where uptime turns from the hourly rollups to the checks: the start of the raw window, or later,
 * the hour of the oldest check still kept, since only the rollups have what lies before it.
 */
export function rawFromOf(
  coverage: CheckCoverage | undefined,
  now: number,
  rawWindow: number
): number {
  if (!coverage) {
    return now;
  }
  return Math.max(now - rawWindow, coverage.first - (coverage.first % hourMs));
}

/** An hourly rollup as uptime reads it: only its observed time (CONTEXT.md "Rollup"). */
export interface ObservedHour {
  /** The hour's start, UTC milliseconds. */
  readonly at: number;
  readonly observedMs: number;
}

/** One window's two durations; uptime is `1 - downtimeMs / observedMs`. */
export interface UptimeReading {
  readonly downtimeMs: number;
  readonly observedMs: number;
  readonly window: UptimeWindow;
}

/** Uptime as a screen shows it: a percentage rounded down to `decimals` places, or exactly 100 with none when there was no downtime. */
export interface DisplayedUptime {
  readonly decimals: number;
  readonly percent: number;
}

/** The coverage of check times sorted oldest first, duplicates allowed: the first, the last and every gap between two consecutive ones; nothing without a check. */
export function coverageOf(
  startedAt: Float64Array | readonly number[],
  gapLimits: GapLimits
): CheckCoverage | undefined {
  const [first] = startedAt;
  const last = startedAt.at(-1);
  if (first === undefined || last === undefined) {
    return;
  }
  const gaps: Span[] = [];
  for (let index = 1; index < startedAt.length; index += 1) {
    const from = startedAt[index - 1] ?? first;
    const to = startedAt[index] ?? last;
    if (isGap({ from, to }, gapLimits)) {
      gaps.push({ from, to });
    }
  }
  return { first, gaps, last };
}

/** Sorted and disjoint. The time since the last check counts as observed while it is no gap. */
export function observedSpans(
  coverage: CheckCoverage | undefined,
  window: Span,
  gapLimits: GapLimits,
  excluded: readonly Span[]
): Span[] {
  if (!coverage) {
    return [];
  }
  // The time since the last check is a gap like any other: observed while short, none of it once long.
  const end = isGap({ from: coverage.last, to: window.to }, gapLimits)
    ? coverage.last
    : window.to;
  return without(
    without([{ from: coverage.first, to: end }], coverage.gaps),
    excluded
  )
    .map((span) => ({
      from: Math.max(span.from, window.from),
      to: Math.min(span.to, window.to),
    }))
    .filter((span) => span.from < span.to);
}

/** The spans less every hole, sorted and disjoint when the spans were. */
export function without(
  spans: readonly Span[],
  holes: readonly Span[]
): Span[] {
  return holes.reduce<Span[]>((rest, hole) => cut(rest, hole), [...spans]);
}

/** The spans less one span. */
function cut(spans: readonly Span[], hole: Span): Span[] {
  return spans.flatMap((span) => {
    if (hole.to <= span.from || hole.from >= span.to) {
      return [span];
    }
    return [
      { from: span.from, to: hole.from },
      { from: hole.to, to: span.to },
    ].filter((part) => part.from < part.to);
  });
}

/** A stretch of time and how much of it was observed: all of it, or a rollup's total, which does not say where. */
export interface Stretch extends Span {
  readonly observedMs: number;
}

const dayMs = 86_400_000;

/** The spans cut at each UTC midnight; one that ends before it starts has no part. */
export function byUtcDay(spans: readonly Span[]): Span[] {
  return spans.flatMap(({ from, to }) => {
    const parts: Span[] = [];
    let start = from;
    while (start < to) {
      const end = Math.min(utcDayStart(start) + dayMs, to);
      parts.push({ from: start, to: end });
      start = end;
    }
    return parts;
  });
}

/** The stretches observed whole. */
export function wholly(spans: readonly Span[]): Stretch[] {
  return spans.map((span) => ({ ...span, observedMs: span.to - span.from }));
}

/**
 * The stretches with the millisecond of each check that opened an outage and is still `kept`: it saw
 * the target down, so an outage always counts, even where nothing after that check was observed.
 */
export function withOpenings(
  stretches: readonly Stretch[],
  outages: readonly OutageSpan[],
  excluded: readonly Span[],
  kept: (at: number) => boolean
): Stretch[] {
  const inside = (span: Span, at: number) => at >= span.from && at < span.to;
  const all = stretches.toSorted((a, b) => a.from - b.from);
  let next = 0;
  const openings = outages
    .map(({ startedAt }) => startedAt)
    .toSorted((a, b) => a - b)
    .filter((at) => {
      while ((all[next]?.to ?? at + 1) <= at) {
        next += 1;
      }
      const stretch = all[next];
      const observed = stretch && inside(stretch, at) && stretch.observedMs > 0;
      return (
        !observed && kept(at) && !excluded.some((each) => inside(each, at))
      );
    });
  return openings.length === 0
    ? all
    : [
        ...all,
        ...wholly(openings.map((from) => ({ from, to: from + 1 }))),
      ].toSorted((a, b) => a.from - b.from);
}

/** What one outage took of one stretch. */
export interface Taken<Outage extends OutageSpan> {
  readonly downtimeMs: number;
  readonly outage: Outage;
  readonly parts: readonly Span[];
}

/** The UTC days the stretches lie on. */
export function daysObserved(
  stretches: readonly Stretch[]
): ReadonlySet<number> {
  return new Set(stretches.map(({ from }) => utcDayStart(from)));
}

/** What an outage counts at least on a day it was open and the figure is observed: the smallest time a figure holds, which keeps it under 100%. */
export const leastMs = 1;

/**
 * One monitor's outage time inside its observed time, which every uptime figure counts as downtime.
 * Outages longer than a rollup's total share that total in proportion, so no figure flatters.
 * `stretches` are disjoint, oldest first and cut at UTC midnights.
 */
export function observedDowntime<Outage extends OutageSpan>(
  outages: readonly Outage[],
  stretches: readonly Stretch[],
  excluded: readonly Span[],
  window: Span,
  /** The days the figure is observed on: the monitor's own, or its component's, which another monitor may observe. */
  observed = daysObserved(stretches)
): Taken<Outage>[] {
  const now = window.to;
  const sorted = outages.toSorted((a, b) => a.startedAt - b.startedAt);
  let first = 0;
  const taken = stretches.flatMap(({ from, observedMs, to }) => {
    // Oldest first, so the ones over by here are over for every later stretch.
    while ((sorted[first]?.endedAt ?? now) <= from && first < sorted.length) {
      first += 1;
    }
    // The windows of this stretch alone: a year of them against every outage took seconds.
    const holes = excluded.filter((hole) => hole.from < to && hole.to > from);
    const inside: Taken<Outage>[] = [];
    for (let index = first; index < sorted.length; index += 1) {
      const outage = sorted[index];
      if (!outage || outage.startedAt >= to) {
        break;
      }
      const start = Math.max(outage.startedAt, from);
      const end = Math.min(outage.endedAt ?? now, to, now);
      const parts =
        start < end ? without([{ from: start, to: end }], holes) : [];
      if (parts.length > 0) {
        inside.push({ downtimeMs: spansLength(parts), outage, parts });
      }
    }
    const total = inside.reduce((sum, each) => sum + each.downtimeMs, 0);
    return total <= observedMs
      ? inside
      : inside.map((each) => ({
          ...each,
          downtimeMs: (each.downtimeMs * observedMs) / total,
        }));
  });
  const seen = new Set(
    taken.map(
      ({ outage, parts }) =>
        `${outage.startedAt} ${utcDayStart(parts[0]?.from ?? now)}`
    )
  );
  const unseen = sorted.flatMap((outage) => {
    const open = {
      from: Math.max(outage.startedAt, window.from),
      to: Math.min(outage.endedAt ?? now, now),
    };
    return byUtcDay([open]).flatMap((part) => {
      const day = utcDayStart(part.from);
      if (!observed.has(day) || seen.has(`${outage.startedAt} ${day}`)) {
        return [];
      }
      const [span] = without([part], excluded);
      return span
        ? [
            {
              downtimeMs: leastMs,
              outage,
              parts: [{ from: span.from, to: span.from + leastMs }],
            },
          ]
        : [];
    });
  });
  return [...taken, ...unseen];
}

/** The downtime of these, in whole milliseconds. */
export function takenMs(taken: readonly Taken<OutageSpan>[]): number {
  return Math.round(taken.reduce((sum, each) => sum + each.downtimeMs, 0));
}

/** The total length of disjoint spans. */
export function spansLength(spans: readonly Span[]): number {
  return spans.reduce((sum, span) => sum + span.to - span.from, 0);
}

/**
 * Every window's reading, each ending at `now`. The part of a window from
 * `rawFrom` on reads the checks' coverage; the part before it reads the
 * hourly rollups, where an hour's downtime is its outage time capped at its
 * observed time, and an hour the window cuts counts in proportion.
 */
export function uptimeReadings(input: {
  /** The checks from the one that may cover `rawFrom` (`coveredFrom`) to `now`. */
  readonly coverage: CheckCoverage | undefined;
  readonly excluded: readonly Span[];
  readonly gapLimits: GapLimits;
  /** The hourly rollups; only the part before `rawFrom` counts. */
  readonly hours: readonly ObservedHour[];
  readonly now: number;
  readonly outages: readonly OutageSpan[];
  /** Where the checks take over from the rollups. */
  readonly rawFrom: number;
}): UptimeReading[] {
  return uptimeWindows.map((window) => {
    const from = input.now - uptimeWindowMs[window];
    const { coverage, now, rawFrom } = input;
    const hours = new Set(input.hours.map(({ at }) => at));
    const observed = [
      ...cutHours(input.hours, {
        from,
        to: Math.min(input.rawFrom, input.now),
      }),
      ...wholly(
        byUtcDay(
          observedSpans(
            input.coverage,
            { from: Math.max(from, input.rawFrom), to: input.now },
            input.gapLimits,
            input.excluded
          )
        )
      ),
    ].filter(({ observedMs }) => observedMs > 0);
    const stretches = withOpenings(
      observed,
      input.outages,
      input.excluded,
      (at) =>
        at >= from &&
        at < now &&
        (at < rawFrom
          ? hours.has(Math.floor(at / hourMs) * hourMs)
          : coverage !== undefined && at >= coverage.first)
    );
    return {
      downtimeMs: takenMs(
        observedDowntime(input.outages, stretches, input.excluded, {
          from,
          to: now,
        })
      ),
      observedMs: stretches.reduce((sum, each) => sum + each.observedMs, 0),
      window,
    };
  });
}

/** An hour's length; every hourly rollup spans one. */
const hourMs = 3_600_000;

/** The hours inside the span; one it cuts counts in proportion, in whole milliseconds. */
function cutHours(hours: readonly ObservedHour[], span: Span): Stretch[] {
  return hours
    .map((hour) => {
      const from = Math.max(hour.at, span.from);
      const to = Math.min(hour.at + hourMs, span.to);
      const observedMs = Math.round((hour.observedMs * (to - from)) / hourMs);
      return { from, observedMs, to };
    })
    .filter(({ from, to }) => from < to);
}

/** The fewest and most decimals a displayed uptime takes. */
const fewestDecimals = 2;
const mostDecimals = 5;

/**
 * The displayed uptime, or nothing with no observed time. With no downtime
 * it is 100 exactly; otherwise it is rounded down with the fewest decimals,
 * from `fewest` (2 unless a report asks for more) up to 5, at which it is
 * not all nines, so a small outage shows how small it was and a window with
 * any downtime never reads 100%.
 */
export function displayedUptime(
  reading: Pick<UptimeReading, "downtimeMs" | "observedMs">,
  fewest = fewestDecimals
): DisplayedUptime | undefined {
  const { downtimeMs, observedMs } = reading;
  if (observedMs <= 0) {
    return;
  }
  if (downtimeMs <= 0) {
    return { decimals: 0, percent: 100 };
  }
  // Integer arithmetic: 90 days of milliseconds times 10^7 is past what a double holds exactly.
  const up = BigInt(Math.max(0, observedMs - downtimeMs));
  const observed = BigInt(observedMs);
  let decimals = fewest;
  let scaled = 0n;
  for (; decimals <= mostDecimals; decimals += 1) {
    const scale = 100n * 10n ** BigInt(decimals);
    scaled = (up * scale) / observed;
    // All nines at this many places is 100 less one unit of the last place.
    if (scaled !== scale - 1n || decimals === mostDecimals) {
      break;
    }
  }
  return { decimals, percent: Number(scaled) / 10 ** decimals };
}

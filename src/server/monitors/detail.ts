/** The reads behind a monitor's page, and its "check now" and acknowledge. Each answers a result and never throws. */

import { gapLimitsOf } from "@/server/checks/heartbeat.ts";
import { noRecentResult } from "@/server/scheduler/locations.ts";
import type {
  CheckRequests,
  HoldRequests,
  OutageRequests,
} from "@/server/scheduler/scheduler.ts";
import { readClock } from "@/server/settings/clock.ts";
import { readRetentionDays } from "@/server/settings/retention.ts";
import {
  coveredMonitors,
  coveredSpans,
  coveredUntil,
  coveredWhenSealed,
} from "@/server/status/maintenance.ts";
import { CertificateShapeError } from "@/server/storage/certificates.ts";
import { CheckShapeError } from "@/server/storage/checks.ts";
import { OutageShapeError } from "@/server/storage/outages.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { zoomedChart } from "@/shared/domain/chart.ts";
import { grouped } from "@/shared/domain/grouped.ts";
import { retentionBounds, utcDayStart } from "@/shared/domain/retention.ts";
import {
  coveredFrom,
  isGap,
  type ObservedHour,
  observedSpans,
  rawFromOf,
  rawWindowMs,
  type Span,
  uptimeReadings,
  uptimeWindowMs,
  without,
} from "@/shared/domain/uptime.ts";
import type { Check, FailureDetail } from "@/shared/schemas/check.ts";
import {
  type AcknowledgeInput,
  type AcknowledgeResult,
  type ChartRange,
  type ChartSpan,
  type CheckNowResult,
  type CheckRecordResult,
  chartBucketMs,
  chartRangeMs,
  chartTiers,
  type MonitorDetailResult,
  monitorBarDays,
  outagesShown,
  type ResponseSeries,
  recentChecksShown,
  type SpanChecks,
  type SpanChecksPage,
  type SpanChecksResult,
} from "@/shared/schemas/detail.ts";
import {
  isCalled,
  isReadable,
  probesOnly,
  type StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import type { Outage } from "@/shared/schemas/outage.ts";
import type { LocationState } from "@/shared/schemas/probe.ts";
import { dayView, readMonitorDays } from "./days.ts";
import { heartbeatView, readReach } from "./monitors.ts";
import { readTelling } from "./telling.ts";

export type DetailStorage = Pick<
  Storage,
  | "alerts"
  | "certificates"
  | "channels"
  | "checks"
  | "components"
  | "heartbeats"
  | "maintenance"
  | "monitors"
  | "notifications"
  | "outages"
  | "registrations"
  | "settings"
>;

const unavailable = { ok: false, reason: "unavailable" } as const;

/** The longest uptime window; the outages listed and the hourly rollups read span it. */
const longestWindow = uptimeWindowMs["90d"];

export interface DetailOptions {
  /** What withholds the monitor's notifications now, as the scheduler decides it. */
  readonly holdOf?: HoldRequests["holdOf"];
  /** Each location's state of a monitor checked from more than one, as the scheduler holds it. */
  readonly locations?: (
    monitorId: string
  ) => readonly LocationState[] | undefined;
  readonly now: number;
  readonly range: ChartRange;
  /** The request's origin, for a heartbeat monitor's URL when no public address is stored. */
  readonly requestOrigin: string | undefined;
  /** What the monitor's degraded notification waits for, as the scheduler counts it. */
  readonly slowCount?: HoldRequests["slowCount"];
  /** A span of the range the operator zoomed into; the chart reads it with finer points. */
  readonly span?: ChartSpan;
}

const hourMs = 3_600_000;
const dayMs = 86_400_000;

/** The outages that ran on the UTC day starting at `day`, oldest first, from `outages` newest first; one that ended as it started ran at its start. */
function ranOn(outages: readonly Outage[], day: number): Outage[] {
  return outages
    .filter(
      (each) =>
        each.startedAt < day + dayMs &&
        (each.startedAt >= day ||
          (each.endedAt ?? Number.POSITIVE_INFINITY) > day)
    )
    .toReversed();
}

/** A stored record this version cannot read, named by its monitor. */
export function shapeError(error: unknown): string | undefined {
  if (
    error instanceof CheckShapeError ||
    error instanceof OutageShapeError ||
    error instanceof CertificateShapeError
  ) {
    return error.monitorId;
  }
}

/** The check recorded last: a clock set back leaves earlier ones dated later. */
function recordedLast(
  storage: DetailStorage,
  id: string,
  [newest]: readonly Check[]
): Check | undefined {
  return newest && (storage.checks.lastRecorded(id) ?? newest);
}

export async function readMonitorDetail(
  storage: DetailStorage,
  id: string,
  {
    holdOf,
    locations,
    now,
    range,
    requestOrigin,
    slowCount,
    span,
  }: DetailOptions
): Promise<MonitorDetailResult> {
  try {
    const monitor = await storage.monitors.find(id);
    if (!monitor) {
      return { ok: false, reason: "not_found" };
    }
    const { timeZone } = await readClock(storage);
    const gapLimits = gapLimitsOf(monitor, timeZone);
    const since = now - longestWindow;
    const rawStart = now - rawWindowMs;
    // A span the operator zoomed into is read in its own, finer points; a span too narrow to show is the range.
    const zoom = span === undefined ? undefined : zoomedChart(span, now);
    const bucketMs = zoom?.bucketMs ?? chartBucketMs[range];
    const tier = zoom?.tier ?? chartTiers[range];
    // On the hourly tier a bucket is whole hours, so the rollups fall inside it.
    const chartFrom =
      zoom?.from ??
      (tier === "raw"
        ? now - chartRangeMs[range]
        : Math.floor((now - chartRangeMs[range]) / bucketMs) * bucketMs);
    const chartTo = zoom?.to ?? now;
    const rawFrom = rawChecksFrom(storage, monitor, now);
    const [
      coverage,
      hours,
      outages,
      newest,
      buckets,
      certificate,
      registration,
      beats,
      reach,
      barDays,
      rawStartsAt,
      zoomedChecks,
      tellingNoOne,
    ] = await Promise.all([
      // A check just before the raw window covers its start, so the read reaches further back.
      storage.checks.coverage(
        id,
        coveredFrom(rawStart, gapLimits),
        now,
        gapLimits
      ),
      // An hour the longest window's start cuts counts in part, so the read starts an hour early; it runs to now, since a size-budget delete may have left only rollups inside the raw window.
      hoursOf(storage, id, since - 3_600_000, now),
      storage.outages.list(id, since),
      // One check past the page says whether older ones remain.
      storage.checks.recent(id, recentChecksShown + 1),
      storage.checks.series(id, chartFrom, chartTo, bucketMs, tier),
      storage.certificates.find(id),
      storage.registrations.find(id),
      heartbeatView(storage, monitor, requestOrigin),
      readReach(storage, since),
      // One read of each kind for the bar's 90 days, never one a day.
      readMonitorDays(storage, [monitor], { days: monitorBarDays, now }),
      rawFrom,
      // The list follows the chart: zoomed only where the chart zoomed.
      span === undefined || zoom === undefined
        ? undefined
        : firstSpanPage(storage, id, span, rawFrom),
      storage.monitors.tellingNoOne(),
    ]);
    const recent = newest.slice(0, recentChecksShown);
    const history = {
      coverage,
      gapLimits,
      hours,
      rawFrom: rawFromOf(coverage, now, rawWindowMs),
    };
    const chart = chartOf(monitor, newest, {
      bucketMs,
      buckets,
      from: chartFrom,
      gaps: gapsOf({ from: chartFrom, to: chartTo }, history),
      range,
      to: chartTo,
    });
    const last = recordedLast(storage, id, newest);
    const stale = noRecentResult(monitor, last?.startedAt, now);
    // A check before the raw window waits only for the nightly purge; the list never shows it.
    const kept = newest.filter((each) => each.startedAt >= rawStartsAt);
    const { components, windows } = reach;
    const openAlerts =
      monitor.config.type === "webhook" ? await storage.alerts.count(id) : 0;
    return {
      detail: {
        certificate,
        registration,
        covered: coveredMonitors(windows, components).has(id),
        days: (barDays.get(id) ?? []).map((each) => ({
          ...dayView(each),
          outages: ranOn(outages, each.day),
        })),
        chart,
        failure: await readFailure(storage, outages[0]),
        telling: isReadable(monitor)
          ? await readTelling(storage, monitor, outages[0], {
              coveredUntil: coveredUntil(windows, components, id),
              holdOf,
              slowCount,
              // One line of the page: what it cannot read takes nothing else down.
            }).catch(() => undefined)
          : undefined,
        heartbeat: beats,
        locations: locations?.(id),
        monitor,
        now,
        openAlerts,
        outages: outages.slice(0, outagesShown),
        outagesTotal: outages.length,
        recent,
        // Unzoomed, the list is the span from the raw checks' window to now.
        spanChecks: (chart && zoomedChecks) ?? {
          checks: kept.slice(0, recentChecksShown),
          from: rawStartsAt,
          kept: true,
          more: kept.length > recentChecksShown,
        },
        state: stale ? undefined : last?.result,
        tellsNoOne: tellingNoOne.includes(id),
        ...(stale && { unknown: true }),
        uptime: uptimeReadings({
          ...history,
          excluded: coveredWhenSealed({
            days: sealedDaysOf(hours),
            hours,
            linked: coveredSpans(windows, components, now).get(id) ?? [],
            now,
            windows,
          }),
          now,
          outages,
        }),
      },
      ok: true,
    };
  } catch (error) {
    const corrupt = shapeError(error);
    return corrupt === undefined
      ? unavailable
      : { id: corrupt, ok: false, reason: "corrupt" };
  }
}

/** The sealed days these hourly rollups are of. */
function sealedDaysOf(hours: readonly ObservedHour[]): ObservedHour[] {
  return [...grouped(hours, ({ at }) => utcDayStart(at))].map(([at, each]) => ({
    at,
    observedMs: each.reduce((sum, { observedMs }) => sum + observedMs, 0),
  }));
}

/** What the check that opened the monitor's latest outage saw, while it is open; one this version cannot read leaves the page its reason. */
async function readFailure(
  storage: DetailStorage,
  latest: Outage | undefined
): Promise<FailureDetail | undefined> {
  if (!latest || latest.endedAt !== undefined) {
    return;
  }
  try {
    return await storage.checks.detail(latest.monitorId, latest.startedAt);
  } catch (error) {
    if (error instanceof CheckShapeError) {
      return;
    }
    throw error;
  }
}

/** The hourly rollups of the span; a day without a check that was observed whole keeps a daily one alone, which stands for its hours. */
async function hoursOf(
  storage: DetailStorage,
  id: string,
  from: number,
  to: number
): Promise<ObservedHour[]> {
  const [hours, days] = await Promise.all([
    storage.checks.rollups(id, "hour", from, to),
    storage.checks.rollups(id, "day", from - dayMs, to),
  ]);
  const quiet = days.filter(
    ({ checks, observedMs }) => checks === 0 && observedMs === dayMs
  );
  return [
    ...hours,
    ...quiet.flatMap((day) =>
      Array.from({ length: 24 }, (_, hour) => ({
        at: day.at + hour * hourMs,
        observedMs: hourMs,
      }))
    ),
  ];
}

/** The time of a chart with no data: what the checks do not cover and, before `rawFrom`, each silence between two hours of rollups that is a gap. */
function gapsOf(
  chart: Span,
  {
    coverage,
    gapLimits,
    hours,
    rawFrom,
  }: Omit<Parameters<typeof uptimeReadings>[0], "excluded" | "now" | "outages">
): Span[] {
  const turn = Math.min(Math.max(chart.from, rawFrom), chart.to);
  const rolled = without(
    [{ from: chart.from, to: turn }],
    hours.map(({ at }) => ({ from: at, to: at + hourMs }))
  );
  const raw = { from: turn, to: chart.to };
  return [
    ...rolled.filter((silence) => isGap(silence, gapLimits)),
    ...without([raw], observedSpans(coverage, raw, gapLimits, [])),
  ];
}

/** The chart of a monitor's checks; a called monitor has one once a recent job said how long it ran, whatever the range, so the range stays switchable. */
function chartOf(
  monitor: StoredMonitor,
  recent: readonly { readonly responseMs?: number | undefined }[],
  series: ResponseSeries
): ResponseSeries | undefined {
  return !isCalled(monitor.config.type) ||
    recent.some((check) => check.responseMs !== undefined) ||
    series.buckets.some((bucket) => bucket.averageMs !== undefined)
    ? series
    : undefined;
}

/** One page of a span's checks; one check past the page says whether older ones remain. */
async function spanPage(
  storage: DetailStorage,
  id: string,
  span: ChartSpan
): Promise<SpanChecksPage> {
  const checks = await storage.checks.recent(id, recentChecksShown + 1, span);
  return {
    checks: checks.slice(0, recentChecksShown),
    more: checks.length > recentChecksShown,
  };
}

/** Where the monitor's raw checks start, by its retention or the install's; the nightly job empties what lies before. */
async function rawChecksFrom(
  storage: DetailStorage,
  monitor: StoredMonitor,
  now: number
): Promise<number> {
  const retention = monitor.retentionDays ?? (await readRetentionDays(storage));
  return retentionBounds(retention, now).raw;
}

/** A zoomed span's first page, or none kept once the span ended before the raw checks' window. */
async function firstSpanPage(
  storage: DetailStorage,
  id: string,
  span: ChartSpan,
  rawFrom: Promise<number>
): Promise<SpanChecks> {
  if (span.to <= (await rawFrom)) {
    return { kept: false };
  }
  return {
    from: span.from,
    kept: true,
    ...(await spanPage(storage, id, span)),
  };
}

/** One page of a zoomed span's checks, newest first, at most `recentChecksShown`, and whether older ones remain in the span. */
export async function readSpanChecks(
  storage: DetailStorage,
  id: string,
  span: ChartSpan
): Promise<SpanChecksResult> {
  try {
    return { ok: true, ...(await spanPage(storage, id, span)) };
  } catch (error) {
    return error instanceof CheckShapeError
      ? { ok: false, reason: "corrupt" }
      : unavailable;
  }
}

/** One check's failure detail and capture, the body as text. */
export async function readCheckRecord(
  storage: DetailStorage,
  id: string,
  startedAt: number
): Promise<CheckRecordResult> {
  try {
    const [detail, capture] = await Promise.all([
      storage.checks.detail(id, startedAt),
      storage.checks.capture(id, startedAt),
    ]);
    return {
      ok: true,
      record: {
        capture: capture && {
          body: new TextDecoder().decode(capture.body),
          headers: capture.headers,
        },
        failure: detail && {
          assertion: detail.assertion,
          error: detail.error,
          params: detail.params,
        },
      },
    };
  } catch (error) {
    return error instanceof CheckShapeError
      ? { ok: false, reason: "corrupt" }
      : unavailable;
  }
}

/** "Check now": refused for a monitor that is paused, a heartbeat or checked from probes alone, otherwise the scheduler runs its next check at the next tick. */
export async function checkNow(
  storage: DetailStorage,
  scheduler: CheckRequests | undefined,
  id: string
): Promise<CheckNowResult> {
  if (!scheduler) {
    return unavailable;
  }
  let monitor: StoredMonitor | undefined;
  try {
    monitor = await storage.monitors.find(id);
  } catch {
    return unavailable;
  }
  if (!monitor) {
    return { ok: false, reason: "not_found" };
  }
  if (monitor.paused) {
    return { ok: false, reason: "paused" };
  }
  if (monitor.config.type === "heartbeat") {
    return { ok: false, reason: "heartbeat" };
  }
  if (monitor.config.type === "unreadable") {
    return { ok: false, reason: "unreadable" };
  }
  if (probesOnly(monitor)) {
    return { ok: false, reason: "probes_only" };
  }
  return { ...scheduler.checkNow(id), ok: true };
}

/** Acknowledges the outage the screen showed, by its monitor and start: its reminders stop, its checks, its outage and its recovered notification go on. Refused when that outage is no longer open or was acknowledged before. */
export async function acknowledgeOutage(
  storage: Pick<Storage, "bump" | "outages">,
  scheduler: OutageRequests | undefined,
  { id, startedAt }: AcknowledgeInput,
  now: number
): Promise<AcknowledgeResult> {
  try {
    const outage = await storage.outages.acknowledge(id, startedAt, now);
    if (!outage) {
      // The guarded write refused; whether the outage named is still open says why.
      const open = await storage.outages.list(id, now);
      return {
        ok: false,
        reason: open.some(
          (each) => each.endedAt === undefined && each.startedAt === startedAt
        )
          ? "acknowledged"
          : "no_outage",
      };
    }
    // With no scheduler running the column alone carries it; the reminders read it when one starts.
    scheduler?.acknowledge(outage);
    await storage.bump();
    return { acknowledgedAt: now, ok: true };
  } catch {
    return unavailable;
  }
}

/**
 * One scrape of `/metrics`: the token is judged first, so a refusal reads no monitor. The bars' read
 * of the last seven days sums today's checks in the database, so no scrape holds a row per check.
 */

import { error as logError, reasonOf } from "@/server/log.ts";
import { readMonitorDays } from "@/server/monitors/days.ts";
import { attemptsTakeMs } from "@/server/notify/queue.ts";
import { currentVersion } from "@/server/release/version.ts";
import type { Liveness } from "@/server/scheduler/health.ts";
import type { BarDay } from "@/server/status/uptime.ts";
import { CheckShapeError } from "@/server/storage/checks.ts";
import type { Storage } from "@/server/storage/storage.ts";
import {
  checkTypeOf,
  isReadable,
  type StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import {
  contentType,
  exposition,
  type InstallSample,
  installExposition,
  type MonitorSample,
} from "./exposition.ts";
import { judge } from "./token.ts";

export type ScrapeStorage = Pick<
  Storage,
  | "certificates"
  | "checks"
  | "components"
  | "maintenance"
  | "monitors"
  | "notifications"
  | "outages"
  | "settings"
  | "size"
>;

/** What a scrape reads of the scheduler, from its memory. */
export type ScrapedScheduler = Pick<
  Liveness,
  "overdueMs" | "recording" | "silenced"
>;

/** The days the uptime ratio spans, today's UTC day included. */
export const uptimeDays = 7;

/** The monitors' days for the uptime ratio; a monitor with a record this version cannot read is left out, so it has no ratio and the others keep theirs. */
async function uptimeDaysOf(
  storage: ScrapeStorage,
  monitors: readonly StoredMonitor[],
  now: number
): Promise<Map<string, BarDay[]>> {
  let readable = monitors;
  for (;;) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: each attempt drops the monitor the last one named
      return await readMonitorDays(storage, readable, {
        days: uptimeDays,
        now,
      });
    } catch (thrown) {
      const rest = readable.filter(
        (monitor) =>
          !(thrown instanceof CheckShapeError) ||
          monitor.id !== thrown.monitorId
      );
      if (rest.length === readable.length) {
        throw thrown;
      }
      readable = rest;
    }
  }
}

export async function readSamples(
  storage: ScrapeStorage,
  now: number
): Promise<MonitorSample[]> {
  const [monitors, latest, certificates] = await Promise.all([
    storage.monitors.list(),
    storage.checks.latest(),
    storage.certificates.list(),
  ]);
  const days = await uptimeDaysOf(storage, monitors, now);
  const checks = new Map(latest.map((check) => [check.monitorId, check]));
  const expiries = new Map(
    certificates.map((record) => [record.monitorId, record.validTo])
  );
  return monitors.map((monitor) => {
    const check = checks.get(monitor.id);
    // Nothing checks one that cannot be read, so its latest check says nothing of now.
    const current = isReadable(monitor) ? check : undefined;
    let downtime = 0;
    let observed = 0;
    for (const each of days.get(monitor.id) ?? []) {
      downtime += each.downtimeMs;
      observed += each.observedMs;
    }
    return {
      certificateExpiresAt: expiries.get(monitor.id),
      checkedAt: check?.startedAt,
      checkType: checkTypeOf(monitor) ?? monitor.config.type,
      group: monitor.group ?? "",
      monitor: monitor.name,
      monitorId: monitor.id,
      paused: monitor.paused,
      // A heartbeat's time is its job's run, not a response.
      responseMs:
        monitor.config.type === "heartbeat" ? undefined : current?.responseMs,
      state: current?.result,
      uptime: observed > 0 ? 1 - downtime / observed : undefined,
    };
  });
}

async function readInstall(
  storage: ScrapeStorage,
  scheduler: ScrapedScheduler | undefined,
  now: number
): Promise<InstallSample> {
  const [backlog, databaseBytes] = await Promise.all([
    storage.notifications.backlog(now - attemptsTakeMs, scheduler?.silenced()),
    storage.size.used(),
  ]);
  return {
    databaseBytes,
    failedByChannel: backlog.channels,
    lastRecordedAt: scheduler?.recording().lastRecordedAt,
    overdueMs: scheduler?.overdueMs(),
    pendingMs:
      backlog.oldestPendingAt === undefined
        ? 0
        : Math.max(0, now - backlog.oldestPendingAt),
    residentBytes: process.memoryUsage.rss(),
  };
}

/** The answer to a scrape request: 404 while the endpoint is off, 401 for a missing or wrong token, else the text. */
export async function scrape(
  storage: ScrapeStorage,
  authorization: string | null,
  now: number,
  scheduler?: ScrapedScheduler
): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  try {
    const verdict = await judge(storage, authorization);
    if (verdict === "off") {
      return new Response(null, { headers, status: 404 });
    }
    if (verdict === "denied") {
      return new Response(null, {
        headers: { ...headers, "www-authenticate": "Bearer" },
        status: 401,
      });
    }
    const [samples, install] = await Promise.all([
      readSamples(storage, now),
      readInstall(storage, scheduler, now),
    ]);
    return new Response(
      exposition(currentVersion, samples) + installExposition(install),
      { headers: { ...headers, "content-type": contentType } }
    );
  } catch (thrown) {
    logError(`the metrics scrape failed: ${reasonOf(thrown)}`);
    return new Response(null, { headers, status: 503 });
  }
}

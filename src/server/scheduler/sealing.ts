/**
 * The nightly sealing job's pass (CONTEXT.md "Sealed day",
 * ADR-0005): every closed UTC day before the cutoff that still has head
 * rows is sealed, one monitor at a time, oldest day first, each day its own
 * transaction, with the time maintenance windows covered the monitor left
 * out of its observed time. The pass yields to the event loop between monitors, so a
 * due check never waits behind it, and stops between monitors once the
 * scheduler stops. A day that fails is logged and left for the next pass.
 */

import { gapLimitsOf } from "@/server/checks/heartbeat.ts";
import { error as logError, reasonOf } from "@/server/log.ts";
import { reachOf, runningPause } from "@/server/status/maintenance.ts";
import type { ChecksRepository } from "@/server/storage/checks.ts";
import {
  ComponentShapeError,
  type ComponentsRepository,
} from "@/server/storage/components.ts";
import {
  type MaintenanceRepository,
  MaintenanceShapeError,
} from "@/server/storage/maintenance.ts";
import { rawDaysMax } from "@/shared/domain/retention.ts";
import { type Span, without } from "@/shared/domain/uptime.ts";
import type { Monitor } from "@/shared/schemas/monitor.ts";
import { rollupSpanMs } from "@/shared/schemas/rollup.ts";

const dayMs = rollupSpanMs.day;

export interface SealingOptions {
  /** Days that start before this are sealed (`sealingCutoff`). */
  readonly cutoff: number;
  /** Whether the scheduler has stopped; the pass ends at the next monitor. */
  readonly isStopped: () => boolean;
  /** Every monitor as the scheduler last read it; a monitor's gap limits read its schedule. */
  readonly monitors: readonly Monitor[];
  readonly now: number;
  /** The install time zone a heartbeat monitor's cron schedule is read in. */
  readonly timeZone: string;
}

/** What one pass did: the days it sealed and the days it left for the next pass. */
export interface SealingPass {
  readonly failed: number;
  readonly sealed: number;
}

/** What the pass needs of storage: the checks to seal, and the windows and links that say where each monitor was covered. */
export interface SealingStorage {
  readonly checks: Pick<
    ChecksRepository,
    "rollupsOf" | "seal" | "sealQuiet" | "unsealed"
  >;
  readonly components: Pick<ComponentsRepository, "list">;
  readonly maintenance: Pick<MaintenanceRepository, "covers" | "since">;
}

export async function sealClosedDays(
  storage: SealingStorage,
  options: SealingOptions
): Promise<SealingPass> {
  const monitors = new Map(
    options.monitors.map((monitor) => [monitor.id, monitor])
  );
  const byMonitor = await partsOf(storage, options);
  const covered = await coveredDays(
    storage,
    [...byMonitor.values()].flat().map(({ from }) => from),
    options.now
  );
  let sealed = 0;
  let failed = 0;
  let first = true;
  for (const [monitorId, parts] of byMonitor) {
    if (options.isStopped()) {
      break;
    }
    if (!first) {
      // Between monitors the loop runs whatever is due: a check, a request.
      // biome-ignore lint/performance/noAwaitInLoops: the pause is the point
      await Bun.sleep(0);
    }
    first = false;
    const monitor = monitors.get(monitorId);
    if (!monitor) {
      // Created since the scheduler last read the monitors; the next pass has it.
      failed += parts.length;
      logError(
        `the sealing job left the monitor ${monitorId} for its next pass: the scheduler has not read it yet`
      );
      continue;
    }
    const gapLimits = gapLimitsOf(monitor, options.timeZone);
    // A pause can outlast every check its silence is judged by.
    const excluded = [
      ...covered(monitorId),
      ...runningPause(monitor, options.now),
    ];
    for (const { from, quiet, to } of parts) {
      try {
        // biome-ignore lint/performance/noAwaitInLoops: oldest day first, since each day reads the one before it
        await (quiet
          ? storage.checks.sealQuiet(
              monitorId,
              { from, to },
              gapLimits,
              excluded,
              options.now
            )
          : storage.checks.seal(monitorId, from, gapLimits, excluded));
        sealed += quiet ? 0 : 1;
      } catch (error) {
        failed += 1;
        logError(
          `the sealing job could not seal the day ${new Date(from).toISOString().slice(0, 10)} of the monitor ${monitorId}: ${reasonOf(error)}`
        );
      }
    }
  }
  return { failed, sealed };
}

/** A closed day with checks to seal, or a run of them without a check. */
interface Part extends Span {
  readonly quiet: boolean;
}

/** What the pass seals of each monitor: its days with head rows, oldest first, in the order the monitors first appear, then the days of the raw window with neither those nor a rollup. */
async function partsOf(
  { checks }: SealingStorage,
  { cutoff, monitors }: SealingOptions
): Promise<Map<string, Part[]>> {
  const parts = new Map<string, Part[]>();
  const add = (id: string, spans: readonly Span[], quiet: boolean) => {
    if (spans.length > 0) {
      const own = spans.map((span) => ({ ...span, quiet }));
      parts.set(id, [...(parts.get(id) ?? []), ...own]);
    }
  };
  const wholeDay = (day: number) => ({ from: day, to: day + dayMs });
  for (const { day, monitorId } of await checks.unsealed(cutoff)) {
    add(monitorId, [wholeDay(day)], false);
  }
  const from = cutoff - rawDaysMax * dayMs;
  const ids = monitors.map(({ id }) => id);
  const rolled = await checks.rollupsOf(ids, "day", from, cutoff);
  for (const id of ids) {
    const taken = (rolled.get(id) ?? []).map(({ at }) => wholeDay(at));
    const known = [...taken, ...(parts.get(id) ?? [])];
    add(id, without([{ from, to: cutoff }], known), true);
  }
  return parts;
}

/** The spans windows covered each monitor, read once for the days left to seal, and only when one is left. */
async function coveredDays(
  storage: SealingStorage,
  days: readonly number[],
  now: number
): Promise<(monitorId: string) => readonly Span[]> {
  const none = () => [];
  if (days.length === 0) {
    return none;
  }
  const from = days.reduce((a, b) => Math.min(a, b));
  try {
    const [covers, windows, links] = await Promise.all([
      storage.maintenance.covers(from),
      storage.maintenance.since(from),
      storage.components.list(),
    ]);
    const reach = reachOf({ covers, links, windows }, now);
    return (id) => [...reach.kept(id), ...reach.linked(id)];
  } catch (error) {
    if (
      !(
        error instanceof MaintenanceShapeError ||
        error instanceof ComponentShapeError
      )
    ) {
      throw error;
    }
    // Sealed with no time left out, which never flatters an uptime, rather than never sealed at all.
    logError(
      `the sealing job seals without the maintenance windows: ${error.message}`
    );
    return none;
  }
}

/**
 * Export (CONTEXT.md "Export"): the
 * install as one streamed `raaqeb-export.jsonl.zst`. The header line holds
 * the configuration with every credential opened with the install key, and
 * each page image follows on a line of its own; in the full mode each
 * monitor's history follows, its outages first and
 * then its days oldest first, each day in the finest kind it still has:
 * checks (sealed days decoded), else hourly rollups, else the daily one.
 * The stream pulls one monitor-day of checks at a time, so the history never
 * sits in memory; a monitor's rollups and outages are read whole, beside it. One monitor's history over a range is the same records, for the
 * detail page's download. One export downloads at a time.
 */
import { z } from "zod";
import { decrypt, type InstallKey } from "@/server/boot/installkey.ts";
import { error as logError, reasonOf } from "@/server/log.ts";
import type { Storage } from "@/server/storage/storage.ts";
import type { StoredConfiguration } from "@/server/storage/transfer.ts";
import { utcDayStart } from "@/shared/domain/retention.ts";
import type { Check } from "@/shared/schemas/check.ts";
import {
  type ChartRange,
  type ChartSpan,
  chartRangeMs,
  type HistoryRefusal,
} from "@/shared/schemas/detail.ts";
import {
  type ExportMode,
  type ExportRecord,
  exportVersion,
  type HistoryRecord,
  headerSchema,
  recordSchema,
} from "@/shared/schemas/export.ts";
import type {
  ExportRefusal,
  ExportSizes,
} from "@/shared/schemas/export-page.ts";
import { isReadable } from "@/shared/schemas/monitor.ts";
import type { Outage } from "@/shared/schemas/outage.ts";
import { type ReasonCode, reasonName } from "@/shared/schemas/reason.ts";
import { rollupSpanMs } from "@/shared/schemas/rollup.ts";
import { compressLines } from "./lines.ts";

const dayMs = rollupSpanMs.day;

/** A download that started, or why it could not: before the first byte, so the page can say why. */
export type ExportStart =
  | {
      readonly body: ReadableStream<Uint8Array>;
      /** How many monitors the file leaves out, since they cannot be read. */
      readonly leftOut: number;
      readonly ok: true;
    }
  | {
      readonly ok: false;
      readonly reason: ExportRefusal;
      /** For credentials the key cannot open: the monitor, channel or subscription holding them. */
      readonly record?: string;
    };

/** Thrown while opening credentials: the key cannot open those of this record. */
class UnreadableCredentialsError extends Error {
  readonly record: string;
  constructor(record: string) {
    super(`the install key cannot open the credentials of ${record}`);
    this.name = "UnreadableCredentialsError";
    this.record = record;
  }
}

/** Each by its id when its name is damaged too, since SQLite may hold bytes there, which the file takes no more than the settings. */
const unreadableMonitors = async (storage: Pick<Storage, "monitors">) =>
  (await storage.monitors.list())
    .filter((monitor) => !isReadable(monitor))
    .map(({ id, name }) => ({
      id,
      name: typeof name === "string" ? name : id,
    }));

/** The names of the monitors an export leaves out: an import refuses a whole file for one whose stored settings cannot be read. */
export const leftOutOf = async (
  storage: Pick<Storage, "monitors">
): Promise<string[]> =>
  (await unreadableMonitors(storage)).map(({ name }) => name);

/** The configuration without these monitors and the rows that name them. */
function without(
  configuration: StoredConfiguration,
  ids: ReadonlySet<string>
): StoredConfiguration {
  const kept = (row: { readonly monitorId: string }) => !ids.has(row.monitorId);
  return {
    ...configuration,
    componentMonitors: configuration.componentMonitors.filter(kept),
    monitorChannels: configuration.monitorChannels.filter(kept),
    monitorDependencies: configuration.monitorDependencies.filter(
      (row) => kept(row) && !ids.has(row.dependsOnId)
    ),
    monitorProbes: configuration.monitorProbes.filter(kept),
    monitorTags: configuration.monitorTags.filter(kept),
    monitors: configuration.monitors.filter(({ id }) => !ids.has(id)),
  };
}

/** The configuration with no channel told of an outage or a slow period, for a file that carries none. */
const untold = (configuration: StoredConfiguration): StoredConfiguration => ({
  ...configuration,
  monitorChannels: configuration.monitorChannels.map((row) => ({
    ...row,
    toldDown: 0,
    toldSlow: 0,
  })),
});

/** Every sealed credential of the configuration opened with the install key. */
async function opened(
  key: InstallKey,
  configuration: StoredConfiguration
): Promise<StoredConfiguration> {
  const open = async <Row extends { id: string; credentials: string | null }>(
    row: Row
  ): Promise<Row> => {
    if (row.credentials === null) {
      return row;
    }
    const text = await decrypt(key, row.credentials);
    if (text === undefined) {
      throw new UnreadableCredentialsError(row.id);
    }
    return { ...row, credentials: text };
  };
  return {
    ...configuration,
    channels: await Promise.all(configuration.channels.map(open)),
    monitors: await Promise.all(configuration.monitors.map(open)),
    subscriptions: await Promise.all(configuration.subscriptions.map(open)),
  };
}

/** The record a stored row this version cannot write names: the row's id where it has one, else its table. */
function recordOf(
  configuration: StoredConfiguration,
  error: z.ZodError
): string {
  const [, table, index] = error.issues[0]?.path ?? [];
  if (typeof table !== "string" || typeof index !== "number") {
    return "configuration";
  }
  const rows = new Map<string, unknown>(Object.entries(configuration)).get(
    table
  );
  const row: unknown = Array.isArray(rows) ? rows[index] : undefined;
  const id =
    typeof row === "object" && row !== null
      ? new Map<string, unknown>(Object.entries(row)).get("id")
      : undefined;
  return typeof id === "string" ? id : table;
}

/** The install's export in this mode, zstd-compressed JSON Lines; refused as busy while another of the install's exports downloads, until its stream ends or is cancelled. */
export async function exportInstall(
  storage: Storage | undefined,
  key: InstallKey,
  mode: ExportMode,
  now: number
): Promise<ExportStart> {
  if (!storage) {
    return { ok: false, reason: "unavailable" };
  }
  const release = placeFor(storage, "export");
  if (!release) {
    return { ok: false, reason: "busy" };
  }
  let started: Awaited<ReturnType<typeof exportLines>> | undefined;
  try {
    started = await exportLines(storage, key, mode, now);
  } finally {
    // A refusal or a throw writes nothing, so the next download may start.
    if (!started?.ok) {
      release();
    }
  }
  if (!started.ok) {
    return started;
  }
  const { leftOut, lines } = started;
  if (leftOut.length > 0) {
    logError(
      `the export left out the monitors that cannot be read (${leftOut.length}): ${leftOut.join(", ")}`
    );
  }
  return {
    body: compressLines(until(lines, release)),
    leftOut: leftOut.length,
    ok: true,
  };
}

/**
 * An unread download holds what it has read, tens of megabytes for an export and four and a half for
 * a history. The export has a place of its own, so no viewer's downloads hold up a backup.
 */
const places = { export: 1, history: 4 };
const downloading = new WeakMap<Storage, Record<keyof typeof places, number>>();

/** Takes a place for a download and answers what frees it, or nothing when all are taken. */
function placeFor(
  storage: Storage,
  kind: keyof typeof places
): (() => void) | undefined {
  const taken = downloading.get(storage) ?? { export: 0, history: 0 };
  if (taken[kind] >= places[kind]) {
    return;
  }
  downloading.set(storage, taken);
  taken[kind] += 1;
  let held = true;
  // Once only, so a late cancel cannot free the download after this one.
  return () => {
    if (held) {
      held = false;
      taken[kind] -= 1;
    }
  };
}

/** The lines, then `done` once they end, fail or are cancelled; a generator's `finally` would not run on a cancel before its first line. */
function until(
  lines: AsyncGenerator<string>,
  done: () => void
): AsyncIterableIterator<string> {
  return {
    next: () =>
      lines.next().then(
        (next) => {
          if (next.done) {
            done();
          }
          return next;
        },
        (error: unknown) => {
          done();
          throw error;
        }
      ),
    return: () => {
      done();
      return lines.return(undefined);
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

/** The export's lines in this mode, or why it cannot start. */
async function exportLines(
  storage: Storage,
  key: InstallKey,
  mode: ExportMode,
  now: number
): Promise<
  | {
      readonly leftOut: readonly string[];
      readonly lines: AsyncGenerator<string>;
      readonly ok: true;
    }
  | Extract<ExportStart, { ok: false }>
> {
  let configuration: StoredConfiguration;
  let leftOut: string[];
  try {
    const unreadable = await unreadableMonitors(storage);
    leftOut = unreadable.map(({ name }) => name);
    const stored = await storage.transfer.configuration();
    const kept = without(stored, new Set(unreadable.map(({ id }) => id)));
    configuration = await opened(
      key,
      mode === "configuration" ? untold(kept) : kept
    );
  } catch (error) {
    if (error instanceof UnreadableCredentialsError) {
      return { ok: false, reason: "unreadable", record: error.record };
    }
    logError(`the export could not read the configuration: ${reasonOf(error)}`);
    return { ok: false, reason: "unavailable" };
  }
  let header: string;
  try {
    // Every image is checked before the first byte, without its bytes, which are read one at a time as its line is written.
    for (const { pageId, kind, ...image } of configuration.pageImages) {
      lineOf({
        ...image,
        body: new Uint8Array(),
        image: kind,
        kind: "image",
        page: pageId,
      });
    }
    header = JSON.stringify(
      headerSchema.encode({
        configuration: { ...configuration, pageImages: [] },
        exportedAt: now,
        leftOut,
        mode,
        raaqeb: "export",
        version: exportVersion,
      })
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      return {
        ok: false,
        reason: "unreadable",
        record: recordOf(configuration, error),
      };
    }
    throw error;
  }
  async function* lines(): AsyncGenerator<string> {
    yield header;
    // Each image on a line of its own, read as it is written, so one is held at a time.
    for (const { kind, pageId } of configuration.pageImages) {
      // biome-ignore lint/performance/noAwaitInLoops: one image at a time, so one is held
      const image = await storage.transfer.image(pageId, kind);
      // One removed since the configuration was read is left out, as if it had gone before.
      if (image) {
        const { pageId: page, kind: imageKind, ...row } = image;
        yield lineOf({ ...row, image: imageKind, kind: "image", page });
      }
    }
    if (mode === "configuration") {
      return;
    }
    yield* coverLines(
      storage,
      new Set(configuration.monitors.map(({ id }) => id))
    );
    for (const monitor of configuration.monitors) {
      // biome-ignore lint/performance/noAwaitInLoops: one monitor after another, so the file is grouped by monitor
      for await (const record of historyRecords(
        storage,
        monitor.id,
        0,
        Number.MAX_SAFE_INTEGER
      )) {
        yield lineOf(record);
      }
    }
  }
  return { leftOut, lines: lines(), ok: true };
}

/** What each maintenance window covered of these monitors, before their history: an import seals each monitor's days by it. */
async function* coverLines(
  storage: Storage,
  monitors: ReadonlySet<string>
): AsyncGenerator<string> {
  let after = "";
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: a few windows at a time, so a long history is never held
    const covers = await storage.transfer.covers(after);
    for (const { endsAt, spans, windowId } of covers) {
      yield lineOf({
        endsAt,
        kind: "cover",
        spans: spans.map(({ from, monitorIds, to }) => ({
          from,
          monitors: monitorIds.filter((id) => monitors.has(id)),
          to,
        })),
        window: windowId,
      });
    }
    const last = covers.at(-1);
    if (!last) {
      return;
    }
    after = last.windowId;
  }
}

/** A record as its line in the file. */
function lineOf(record: ExportRecord): string {
  return JSON.stringify(recordSchema.encode(record));
}

/**
 * The full size is estimated, since writing the whole file pinned a small install's CPU and memory.
 * An answer is kept for five minutes, and callers that ask while it is read share that read.
 */
export async function exportSizes(
  storage: Storage | undefined,
  key: InstallKey,
  now: number
): Promise<ExportSizes> {
  if (!storage) {
    return { ok: false, reason: "unavailable" };
  }
  const kept = keptSizes.get(storage);
  if (kept && now - kept.at < sizesKeptMs) {
    return kept.sizes;
  }
  const sizes = readSizes(storage, key, now).catch(
    (error: unknown): ExportSizes => {
      logError(`the export sizes could not be read: ${reasonOf(error)}`);
      return { ok: false, reason: "unavailable" };
    }
  );
  keptSizes.set(storage, { at: now, sizes });
  const answer = await sizes;
  // A refusal is not kept, so the next visit asks again.
  if (!answer.ok && keptSizes.get(storage)?.sizes === sizes) {
    keptSizes.delete(storage);
  }
  return answer;
}

/** Drops an install's kept sizes, for a write that changes what the file holds at once (an import). */
export function forgetExportSizes(storage: Storage): void {
  keptSizes.delete(storage);
}

const sizesKeptMs = 5 * 60_000;
// ponytail: one answer per open storage, in memory; a restart reads it again.
const keptSizes = new WeakMap<
  Storage,
  { readonly at: number; readonly sizes: Promise<ExportSizes> }
>();

/**
 * Compressed bytes a line, measured on Bun 1.5.0 on the exports of 15 seeded installs. A check of
 * a heartbeat or TCP monitor takes about half, so an install of those alone is estimated at twice.
 */
const lineBytes = { check: 8.5, daily: 9, hourly: 8, outage: 18 };

async function readSizes(
  storage: Storage,
  key: InstallKey,
  now: number
): Promise<ExportSizes> {
  const header = await exportLines(storage, key, "configuration", now);
  if (!header.ok) {
    return header;
  }
  const configuration = await byteLength(compressLines(header.lines));
  const counts = await storage.transfer.historyCounts();
  const history =
    counts.check * lineBytes.check +
    counts.daily * lineBytes.daily +
    counts.hourly * lineBytes.hourly +
    counts.outage * lineBytes.outage;
  return { configuration, full: configuration + Math.round(history), ok: true };
}

/** The bytes a stream holds, counted as they pass, none kept. */
async function byteLength(body: ReadableStream<Uint8Array>): Promise<number> {
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
  }
  return total;
}

/** A monitor's download, or why there is none. */
export type HistoryDownload =
  | { readonly ok: true; readonly body: ReadableStream<Uint8Array> }
  | {
      readonly ok: false;
      readonly reason: HistoryRefusal | "not_found";
    };

/** One monitor's records over the chart's range ending now, or over the span zoomed into, zstd-compressed JSON Lines. */
export async function historyDownload(
  storage: Storage | undefined,
  monitorId: string,
  range: ChartRange,
  now: number,
  span?: ChartSpan
): Promise<HistoryDownload> {
  if (!storage) {
    return { ok: false, reason: "unavailable" };
  }
  try {
    if (!(await storage.monitors.find(monitorId))) {
      return { ok: false, reason: "not_found" };
    }
  } catch (error) {
    logError(
      `the history download could not read the monitor ${monitorId}: ${reasonOf(error)}`
    );
    return { ok: false, reason: "unavailable" };
  }
  // A zoomed span is downloaded as it is, cut to the chart's longest range and to now.
  const zoomFrom = span && Math.max(span.from, now - chartRangeMs["90d"]);
  const zoomTo = span && Math.min(span.to, now);
  const zoomed =
    zoomFrom !== undefined && zoomTo !== undefined && zoomFrom < zoomTo;
  const from = zoomed ? zoomFrom : now - chartRangeMs[range];
  const to = zoomed ? zoomTo : now;
  async function* lines(open: Storage): AsyncGenerator<string> {
    for await (const record of historyRecords(open, monitorId, from, to)) {
      yield JSON.stringify(recordSchema.encode(record));
    }
  }
  const release = placeFor(storage, "history");
  return release
    ? { body: compressLines(until(lines(storage), release)), ok: true }
    : { ok: false, reason: "busy" };
}

/** A stored reason's name; a code this version does not know cannot be written. */
function nameOf(
  reason: ReasonCode
): NonNullable<ReturnType<typeof reasonName>> {
  const name = reasonName(reason);
  if (name === undefined) {
    throw new Error(`the reason code ${reason} has no name in this version`);
  }
  return name;
}

/** An outage as a line of history, with when it was acknowledged or null. */
function outageRecord(outage: Outage): HistoryRecord {
  return {
    acknowledgedAt: outage.acknowledgedAt ?? null,
    announcedAt: outage.announcedAt ?? null,
    endedAt: outage.endedAt ?? null,
    kind: "outage",
    monitor: outage.monitorId,
    reason: nameOf(outage.reason),
    startedAt: outage.startedAt,
  };
}

/**
 * One monitor's records with `from <= at < to`: the outages that overlap
 * the span, then each UTC day in the finest kind it has, oldest first.
 */
export async function* historyRecords(
  storage: Storage,
  monitorId: string,
  from: number,
  to: number
): AsyncGenerator<HistoryRecord> {
  // ponytail: one monitor's outages, hourly rollups (90 days at most) and daily rollups are read whole; outages are never purged, so a monitor that flaps for years holds them all while its records stream. Page them when the benchmark shows one.
  const outages = await storage.outages.list(monitorId, from);
  for (const outage of outages.reverse()) {
    if (outage.startedAt < to) {
      yield outageRecord(outage);
    }
  }
  const first = utcDayStart(from);
  const checked = new Set(await storage.checks.days(monitorId, first, to));
  const hours = new Map<number, HistoryRecord[]>();
  for (const rollup of await storage.checks.rollups(
    monitorId,
    "hour",
    first,
    to
  )) {
    const day = utcDayStart(rollup.at);
    if (rollup.at >= from) {
      hours.set(day, [
        ...(hours.get(day) ?? []),
        { ...rollupFields(rollup), kind: "hourly", monitor: monitorId },
      ]);
    }
  }
  const days = new Map<number, HistoryRecord>();
  for (const rollup of await storage.checks.rollups(
    monitorId,
    "day",
    first,
    to
  )) {
    days.set(rollup.at, {
      ...rollupFields(rollup),
      kind: "daily",
      monitor: monitorId,
    });
  }
  const every = [
    ...new Set([...checked, ...hours.keys(), ...days.keys()]),
  ].sort((a, b) => a - b);
  for (const day of every) {
    if (checked.has(day)) {
      // biome-ignore lint/performance/noAwaitInLoops: one day at a time, so the history never sits in memory
      const checks = await storage.checks.range(
        monitorId,
        Math.max(day, from),
        Math.min(day + dayMs, to)
      );
      for (const check of checks) {
        yield checkRecord(check, monitorId);
      }
      continue;
    }
    const daily = days.get(day);
    yield* hours.get(day) ?? (daily ? [daily] : []);
  }
}

/** A check as a line of history. */
function checkRecord(check: Check, monitorId: string): HistoryRecord {
  return {
    at: check.startedAt,
    attempts: check.attempts,
    bytes: check.bytes,
    kind: "check",
    monitor: monitorId,
    reason: nameOf(check.reason),
    responseMs: check.responseMs ?? null,
    result: check.result,
    statusCode: check.statusCode ?? null,
  };
}

function rollupFields(rollup: {
  readonly at: number;
  readonly averageMs: number | undefined;
  readonly checks: number;
  readonly degraded: number;
  readonly failed: number;
  readonly maxMs: number | undefined;
  readonly minMs: number | undefined;
  readonly observedMs: number;
}) {
  return {
    at: rollup.at,
    averageMs: rollup.averageMs ?? null,
    checks: rollup.checks,
    degraded: rollup.degraded,
    failed: rollup.failed,
    maxMs: rollup.maxMs ?? null,
    minMs: rollup.minMs ?? null,
    observedMs: rollup.observedMs,
  };
}

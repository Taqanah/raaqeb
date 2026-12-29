/**
 * An outage outlives the checks that produced it: retention and the size budget never delete one,
 * only its monitor does.
 */
import { and, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import type { Outage } from "@/shared/schemas/outage.ts";
import { type ReasonCode, reasonName } from "@/shared/schemas/reason.ts";
import type { Executor } from "./connection.ts";
import {
  ask,
  dropReminders,
  type Owed,
  owesEnd,
  tell,
} from "./notifications.ts";

/** Which outages to list: every part given narrows it. A time counts an outage that ran at any moment of `[from, to)`. */
export interface OutageFilter {
  /** Every monitor's but this one's. */
  readonly exceptMonitorId?: string;
  readonly from?: number;
  readonly monitorId?: string;
  /** Only outages that started then or later. */
  readonly startedFrom?: number;
  readonly state?: "ended" | "open";
  readonly to?: number;
}

export interface OutagesRepository {
  /** Acknowledges the monitor's outage that started at `startedAt` at this time, when it is still open and nobody acknowledged it, and takes back its reminders that wait; answers the acknowledged outage or nothing. */
  acknowledge: (
    monitorId: string,
    startedAt: number,
    at: number
  ) => Promise<Outage | undefined>;
  /** Announces the open outage at `owed.at` and tells what it owes; answers false for one that ended first or is announced already, which changes nothing. `again` also accepts finding this same time written, after a write whose answer was lost. */
  announce: (
    monitorId: string,
    startedAt: number,
    owed: Owed,
    again?: boolean
  ) => Promise<boolean>;
  /** Tells the monitor's open outage, once announced, to its channels that never heard of it; answers whether there was one. */
  ask: (
    monitorId: string,
    payload: NotificationPayload | undefined,
    at: number
  ) => Promise<boolean>;
  /** Closes the monitor's open outage at this time, when it has one, and queues what `owes` answers for the closed outage; answers the closed outage or nothing. */
  close: (
    monitorId: string,
    endedAt: number,
    owes?: (closed: Outage) => Promise<Owed | undefined>
  ) => Promise<Outage | undefined>;
  /** The outages of one monitor, newest first; with `since`, only those still open or ended after it. */
  list: (monitorId: string, since?: number) => Promise<Outage[]>;
  /** One page of the outages the filter keeps, across monitors, newest first, and how many it keeps in all. */
  matching: (
    filter: OutageFilter,
    page: { readonly limit: number; readonly offset: number }
  ) => Promise<{ readonly outages: Outage[]; readonly total: number }>;
  /** Every outage still open, across monitors, in key order. */
  ongoing: () => Promise<Outage[]>;
  /** Opens an outage for an active monitor that has none open and was not changed since the check started; answers whether one was opened. A paused monitor gets none. When `owes` answers its down notification, the outage opens announced and that is queued; it is asked only when none is open. */
  open: (
    monitorId: string,
    startedAt: number,
    reason: ReasonCode,
    owes?: () => Promise<Owed | undefined>
  ) => Promise<boolean>;
  /** The monitor's last told outage, once it is over, while a channel holds its down one or is to get it, and no end of it is queued. */
  owed: (monitorId: string) => Promise<Outage | undefined>;
  /** Lets each open outage that begins later than now begin now, as only a clock set back leaves it; answers how many did. */
  pullBack: (now: number) => Promise<number>;
  /** Tells the end of the monitor's trouble, once however often it is asked. */
  recover: (monitorId: string, owed: Owed) => Promise<void>;
  /** The outages of many monitors still open or ended after `since`, newest first, by monitor id, in one read. A monitor with none is left out. */
  since: (
    monitorIds: readonly string[],
    since: number
  ) => Promise<Map<string, Outage[]>>;
}

/** Thrown by a read when a stored row carries a reason this version does not know; the message names the outage, never the text. */
export class OutageShapeError extends Error {
  readonly monitorId: string;
  readonly startedAt: number;
  constructor(monitorId: string, startedAt: number) {
    super(
      `the stored outage of the monitor ${monitorId} at ${startedAt} does not fit its schema`
    );
    this.name = "OutageShapeError";
    this.monitorId = monitorId;
    this.startedAt = startedAt;
  }
}

/** A row as the driver answers it. */
interface OutageRow {
  acknowledged_at: number | null;
  announced_at: number | null;
  ended_at: number | null;
  monitor_id: string;
  reason: number;
  started_at: number;
}

export function outagesRepository(executor: Executor): OutagesRepository {
  const { monitors, outages } = executor.tables;
  const column = (name: string) => sql.identifier(name);
  const columns = sql`${outages.monitorId} AS monitor_id, ${outages.startedAt} AS started_at, ${outages.endedAt} AS ended_at, ${outages.reason} AS reason, ${outages.acknowledgedAt} AS acknowledged_at, ${outages.announcedAt} AS announced_at`;

  const openOutage = async (monitorId: string) =>
    (
      await executor.rows<OutageRow>(
        sql`SELECT ${columns} FROM ${outages} WHERE ${outages.monitorId} = ${monitorId} AND ${outages.endedAt} IS NULL`
      )
    )[0];

  const self: OutagesRepository = {
    acknowledge: async (monitorId, startedAt, at) => {
      const [row] = await executor.transaction(async (tx) => {
        const rows = await tx.rows<OutageRow>(
          sql`UPDATE ${outages} SET ${column("acknowledged_at")} = ${at} WHERE ${outages.monitorId} = ${monitorId} AND ${outages.startedAt} = ${startedAt} AND ${outages.endedAt} IS NULL AND ${outages.acknowledgedAt} IS NULL RETURNING ${columns}`
        );
        if (rows.length > 0) {
          await dropReminders(tx, monitorId, at);
        }
        return rows;
      });
      return row ? outageOf(row) : undefined;
    },
    ask: (monitorId, payload, at) =>
      executor.transaction(async (tx) => {
        const lock = tx.backend === "postgres" ? sql` FOR UPDATE` : sql``;
        const open = await tx.rows(
          sql`SELECT 1 FROM ${outages} WHERE ${outages.monitorId} = ${monitorId} AND ${outages.endedAt} IS NULL AND ${outages.announcedAt} IS NOT NULL${lock}`
        );
        return open.length > 0 && (await ask(tx, monitorId, payload, at));
      }),
    announce: async (monitorId, startedAt, owed, again = false) => {
      const announced = await executor.transaction(async (tx) => {
        const changed = await tx.run(
          sql`UPDATE ${outages} SET ${column("announced_at")} = ${owed.at} WHERE ${outages.monitorId} = ${monitorId} AND ${outages.startedAt} = ${startedAt} AND ${outages.endedAt} IS NULL AND ${outages.announcedAt} IS NULL`
        );
        if (changed > 0) {
          await tell(tx, monitorId, owed);
        }
        return changed > 0;
      });
      // Its own time found written says the lost answer was yes, and what it owed was queued with it.
      return (
        announced ||
        (again && (await openOutage(monitorId))?.announced_at === owed.at)
      );
    },
    close: async (monitorId, at, owes) => {
      const open = await openOutage(monitorId);
      if (!open) {
        return;
      }
      // Never before it started, which a clock set back in between would say.
      const endedAt = Math.max(open.started_at, at);
      const owed = await owes?.(outageOf({ ...open, ended_at: endedAt }));
      const [closed] = await executor.transaction(async (tx) => {
        // Only as it was read: what it owes depends on whether it was announced.
        const rows = await tx.rows<OutageRow>(
          sql`UPDATE ${outages} SET ${column("ended_at")} = ${endedAt} WHERE ${outages.monitorId} = ${monitorId} AND ${outages.startedAt} = ${open.started_at} AND ${outages.endedAt} IS NULL AND COALESCE(${outages.announcedAt}, -1) = ${open.announced_at ?? -1} RETURNING ${columns}`
        );
        if (rows.length > 0 && owed) {
          await tell(tx, monitorId, owed);
        }
        return rows;
      });
      // Announced or closed since it was read: asked again.
      return closed ? outageOf(closed) : self.close(monitorId, at, owes);
    },
    list: async (monitorId, since) => {
      const recent =
        since === undefined
          ? sql``
          : sql` AND (${outages.endedAt} IS NULL OR ${outages.endedAt} > ${since})`;
      const rows = await executor.rows<OutageRow>(
        sql`SELECT ${columns} FROM ${outages} WHERE ${outages.monitorId} = ${monitorId}${recent} ORDER BY ${outages.startedAt} DESC`
      );
      return rows.map(outageOf);
    },
    owed: async (monitorId) => {
      const [row] = await executor.rows<OutageRow>(
        sql`SELECT ${columns} FROM ${outages} WHERE ${outages.monitorId} = ${monitorId} AND ${outages.announcedAt} IS NOT NULL AND ${outages.endedAt} IS NOT NULL AND ${owesEnd(executor, monitorId)} ORDER BY ${outages.startedAt} DESC LIMIT 1`
      );
      return row && outageOf(row);
    },
    recover: (monitorId, owed) =>
      executor.transaction((tx) => tell(tx, monitorId, owed)),
    since: async (monitorIds, since) => {
      const read = new Map<string, Outage[]>();
      if (monitorIds.length === 0) {
        return read;
      }
      const rows = await executor.rows<OutageRow>(
        sql`SELECT ${columns} FROM ${outages} WHERE ${outages.monitorId} IN (${sql.join(
          monitorIds.map((id) => sql`${id}`),
          sql`, `
        )}) AND (${outages.endedAt} IS NULL OR ${outages.endedAt} > ${since}) ORDER BY ${outages.monitorId}, ${outages.startedAt} DESC`
      );
      for (const row of rows) {
        const list = read.get(row.monitor_id) ?? [];
        list.push(outageOf(row));
        read.set(row.monitor_id, list);
      }
      return read;
    },
    matching: async (
      { exceptMonitorId, from, monitorId, startedFrom, state, to },
      { limit, offset }
    ) => {
      const kept = and(
        monitorId === undefined
          ? undefined
          : sql`${outages.monitorId} = ${monitorId}`,
        exceptMonitorId === undefined
          ? undefined
          : sql`${outages.monitorId} <> ${exceptMonitorId}`,
        state === "open" ? sql`${outages.endedAt} IS NULL` : undefined,
        state === "ended" ? sql`${outages.endedAt} IS NOT NULL` : undefined,
        from === undefined
          ? undefined
          : sql`(${outages.endedAt} IS NULL OR ${outages.endedAt} > ${from})`,
        startedFrom === undefined
          ? undefined
          : sql`${outages.startedAt} >= ${startedFrom}`,
        to === undefined ? undefined : sql`${outages.startedAt} < ${to}`
      );
      const where = kept ? sql` WHERE ${kept}` : sql``;
      const [counted, rows] = await Promise.all([
        executor.rows<{ total: number }>(
          sql`SELECT CAST(COUNT(*) AS INTEGER) AS total FROM ${outages}${where}`
        ),
        executor.rows<OutageRow>(
          sql`SELECT ${columns} FROM ${outages}${where} ORDER BY ${outages.startedAt} DESC, ${outages.monitorId} LIMIT ${limit} OFFSET ${offset}`
        ),
      ]);
      return { outages: rows.map(outageOf), total: counted[0]?.total ?? 0 };
    },
    ongoing: async () => {
      const rows = await executor.rows<OutageRow>(
        sql`SELECT ${columns} FROM ${outages} WHERE ${outages.endedAt} IS NULL ORDER BY ${outages.monitorId}, ${outages.startedAt}`
      );
      return rows.map(outageOf);
    },
    open: async (monitorId, startedAt, reason, owes) => {
      if (await openOutage(monitorId)) {
        return false;
      }
      const owed = await owes?.();
      return await executor.transaction(async (tx) => {
        // One statement decides: the monitor exists, is active, was not paused, resumed or edited since the check started (a check that outlives a pause does not speak for the monitor as it is now), and has no open outage. A paused monitor's time is never downtime.
        const rows = await tx.rows<{ monitor_id: string }>(
          sql`INSERT INTO ${outages} (${column("monitor_id")}, ${column("started_at")}, ${column("ended_at")}, ${column("reason")}, ${column("announced_at")}) SELECT ${monitors.id}, ${startedAt}, NULL, ${reason}, ${owed?.at ?? null} FROM ${monitors} WHERE ${monitors.id} = ${monitorId} AND ${monitors.paused} = 0 AND ${monitors.updatedAt} <= ${startedAt} AND NOT EXISTS (SELECT 1 FROM ${outages} WHERE ${outages.monitorId} = ${monitorId} AND ${outages.endedAt} IS NULL) RETURNING ${outages.monitorId} AS monitor_id`
        );
        if (rows.length > 0 && owed) {
          await tell(tx, monitorId, owed);
        }
        return rows.length > 0;
      });
    },
    pullBack: (now) =>
      executor.run(
        sql`UPDATE ${outages} SET ${column("started_at")} = ${now} WHERE ${outages.endedAt} IS NULL AND ${outages.startedAt} > ${now}`
      ),
  };
  return self;
}

/** When an outage closed at `at` ended: never before it started, which a clock set back in between would say. */
export function endedFrom(startedAt: SQLWrapper, at: number): SQL {
  return sql`CASE WHEN ${startedAt} > ${at} THEN ${startedAt} ELSE ${at} END`;
}

function outageOf(row: OutageRow): Outage {
  if (!reasonName(row.reason)) {
    throw new OutageShapeError(row.monitor_id, row.started_at);
  }
  return {
    acknowledgedAt: row.acknowledged_at ?? undefined,
    announcedAt: row.announced_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
    monitorId: row.monitor_id,
    reason: row.reason as ReasonCode,
    startedAt: row.started_at,
  };
}

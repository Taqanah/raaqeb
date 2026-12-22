/**
 * The heartbeats repository (CONTEXT.md "Heartbeat"): one row per call to a monitor's unique URL,
 * keyed by monitor and arrival, the latest hundred kept, and a running job's start on its monitor.
 * Rows never leave this file.
 */
import { inArray, sql } from "drizzle-orm";
import {
  type Heartbeat,
  type HeartbeatFailure,
  heartbeatDurationMaxMs,
} from "@/shared/schemas/heartbeat.ts";
import type { Executor } from "./connection.ts";

export interface HeartbeatsRepository {
  /** Whether a heartbeat or webhook monitor has this token: one seek of its unique index. */
  knows: (token: string) => Promise<boolean>;
  /** The newest heartbeat of each of these monitors that reported failure, even when a heartbeat that says the job ran came after it; with `before`, the newest that arrived before that time. */
  lastFailures: (
    monitorIds: readonly string[],
    before?: number
  ) => Promise<ReadonlyMap<string, Heartbeat>>;
  /** The latest heartbeat of each of these monitors that has one, by monitor id; with `before`, the latest that arrived before that time. */
  latest: (
    monitorIds: readonly string[],
    before?: number
  ) => Promise<ReadonlyMap<string, Heartbeat>>;
  /** Moves the start held for each running job by `step`, which the clock moved, and none past `now`; one from `since` to `now` is of the new time already. */
  moveStarts: (step: number, since: number, now: number) => Promise<void>;
  /** Deletes every heartbeat of the monitor but the newest `keep`. */
  prune: (monitorId: string, keep: number) => Promise<void>;
  /** Deletes every heartbeat dated after `latest`: a clock set back would count it for a window that has not opened yet. */
  pullBack: (latest: number) => Promise<void>;
  /** The monitor's newest `limit` heartbeats, newest first. */
  recent: (monitorId: string, limit: number) => Promise<readonly Heartbeat[]>;
  /**
   * Stores a call for the monitor of this check type and token and answers its id, or nothing when
   * no such monitor has it. `failure` marks a failed job or an opened alert. A heartbeat's duration
   * is the one given, or the time since its job's start, which it ends. One millisecond, one row.
   */
  record: (
    token: string,
    arrivedAt: number,
    sourceIp: string | undefined,
    failure?: HeartbeatFailure,
    durationMs?: number,
    checkType?: "heartbeat" | "webhook"
  ) => Promise<string | undefined>;
  /** Holds the job's start for the heartbeat monitor with this token, in place of an earlier one, and answers its id, or nothing when no heartbeat monitor has the token. */
  start: (token: string, at: number) => Promise<string | undefined>;
  /** The start held for each of these monitors whose job has not ended since, by monitor id. */
  started: (
    monitorIds: readonly string[]
  ) => Promise<ReadonlyMap<string, number>>;
}

/** A heartbeat row as the driver answers it. */
interface HeartbeatRow {
  arrived_at: number | string;
  duration_ms: number | string | null;
  exit_code: number | string | null;
  failed: number | string;
  message: string | null;
  monitor_id: string;
  source_ip: string | null;
}

function heartbeatOf(row: HeartbeatRow): Heartbeat {
  return {
    arrivedAt: Number(row.arrived_at),
    durationMs: row.duration_ms === null ? undefined : Number(row.duration_ms),
    failure:
      Number(row.failed) === 1
        ? {
            exitCode:
              row.exit_code === null ? undefined : Number(row.exit_code),
            message: row.message ?? undefined,
          }
        : undefined,
    sourceIp: row.source_ip ?? undefined,
  };
}

export function heartbeatsRepository(executor: Executor): HeartbeatsRepository {
  const { heartbeats, monitors } = executor.tables;
  const column = (name: string) => sql.identifier(name);
  /** The columns a row is read with, under the names `HeartbeatRow` has. */
  const fields = sql`${heartbeats.monitorId} AS monitor_id, ${heartbeats.arrivedAt} AS arrived_at, ${heartbeats.sourceIp} AS source_ip, ${heartbeats.failed} AS failed, ${heartbeats.exitCode} AS exit_code, ${heartbeats.message} AS message, ${heartbeats.durationMs} AS duration_ms`;

  return {
    knows: async (token) =>
      (
        await executor.rows<{ one: number }>(
          sql`SELECT 1 AS one FROM ${monitors} WHERE ${monitors.heartbeatToken} = ${token} LIMIT 1`
        )
      ).length > 0,
    latest: async (monitorIds, before) => {
      if (monitorIds.length === 0) {
        return new Map();
      }
      const bound =
        before === undefined
          ? sql``
          : sql` AND latest.${column("arrived_at")} < ${before}`;
      // Driven from the monitors asked about, one key seek each: the newest row of the pair key.
      const rows = await executor.rows<HeartbeatRow>(
        sql`SELECT ${fields} FROM ${heartbeats} WHERE ${heartbeats.arrivedAt} = (SELECT max(${column("arrived_at")}) FROM ${heartbeats} AS latest WHERE latest.${column("monitor_id")} = ${heartbeats.monitorId}${bound}) AND ${inArray(heartbeats.monitorId, [...monitorIds])}`
      );
      return new Map(rows.map((row) => [row.monitor_id, heartbeatOf(row)]));
    },
    prune: async (monitorId, keep) => {
      // The newest `keep` stay; the arrival time of the one past them is the line, and nothing past a short list deletes anything.
      await executor.run(
        sql`DELETE FROM ${heartbeats} WHERE ${heartbeats.monitorId} = ${monitorId} AND ${heartbeats.arrivedAt} <= (SELECT ${column("arrived_at")} FROM ${heartbeats} WHERE ${heartbeats.monitorId} = ${monitorId} ORDER BY ${column("arrived_at")} DESC LIMIT 1 OFFSET ${keep})`
      );
    },
    pullBack: async (latest) => {
      await executor.run(
        sql`DELETE FROM ${heartbeats} WHERE ${heartbeats.arrivedAt} > ${latest}`
      );
    },
    lastFailures: async (monitorIds, before) => {
      if (monitorIds.length === 0) {
        return new Map();
      }
      const bound =
        before === undefined
          ? sql``
          : sql` AND latest.${column("arrived_at")} < ${before}`;
      // As `latest`, over the failing rows alone: at most the hundred a monitor keeps are looked through.
      const rows = await executor.rows<HeartbeatRow>(
        sql`SELECT ${fields} FROM ${heartbeats} WHERE ${heartbeats.failed} = 1 AND ${heartbeats.arrivedAt} = (SELECT max(${column("arrived_at")}) FROM ${heartbeats} AS latest WHERE latest.${column("monitor_id")} = ${heartbeats.monitorId} AND latest.${column("failed")} = 1${bound}) AND ${inArray(heartbeats.monitorId, [...monitorIds])}`
      );
      return new Map(rows.map((row) => [row.monitor_id, heartbeatOf(row)]));
    },
    recent: async (monitorId, limit) => {
      const rows = await executor.rows<HeartbeatRow>(
        sql`SELECT ${fields} FROM ${heartbeats} WHERE ${heartbeats.monitorId} = ${monitorId} ORDER BY ${heartbeats.arrivedAt} DESC LIMIT ${limit}`
      );
      return rows.map(heartbeatOf);
    },
    record: (
      token,
      arrivedAt,
      sourceIp,
      failure,
      durationMs,
      checkType = "heartbeat"
    ) =>
      executor.transaction(async (tx) => {
        const started = sql`${arrivedAt} - ${monitors.heartbeatStartedAt}`;
        const duration =
          durationMs === undefined
            ? sql`CASE WHEN ${started} BETWEEN 0 AND ${heartbeatDurationMaxMs} THEN ${started} END`
            : sql`${durationMs}`;
        // One statement: the token names a monitor of this check type or nothing is written; a second call in the same millisecond updates the one row, so it still answers the monitor.
        const rows = await tx.rows<{ monitor_id: string }>(
          sql`INSERT INTO ${heartbeats} (${column("monitor_id")}, ${column("arrived_at")}, ${column("source_ip")}, ${column("failed")}, ${column("exit_code")}, ${column("message")}, ${column("duration_ms")}) SELECT ${monitors.id}, ${arrivedAt}, ${sourceIp ?? null}, ${failure ? 1 : 0}, ${failure?.exitCode ?? null}, ${failure?.message ?? null}, ${duration} FROM ${monitors} WHERE ${monitors.heartbeatToken} = ${token} AND ${monitors.checkType} = ${checkType} ON CONFLICT (${column("monitor_id")}, ${column("arrived_at")}) DO UPDATE SET ${column("source_ip")} = excluded.${column("source_ip")}, ${column("failed")} = excluded.${column("failed")}, ${column("exit_code")} = excluded.${column("exit_code")}, ${column("message")} = excluded.${column("message")}, ${column("duration_ms")} = excluded.${column("duration_ms")} RETURNING ${column("monitor_id")} AS monitor_id`
        );
        // The job ended, so no start is held; most monitors hold none and no row changes.
        await tx.run(
          sql`UPDATE ${monitors} SET ${column("heartbeat_started_at")} = NULL WHERE ${monitors.heartbeatToken} = ${token} AND ${monitors.heartbeatStartedAt} IS NOT NULL`
        );
        return rows[0]?.monitor_id;
      }),
    start: async (token, at) => {
      // A webhook monitor's token is no job's to start.
      const rows = await executor.rows<{ id: string }>(
        sql`UPDATE ${monitors} SET ${column("heartbeat_started_at")} = ${at} WHERE ${monitors.heartbeatToken} = ${token} AND ${monitors.checkType} = ${"heartbeat"} RETURNING ${monitors.id} AS id`
      );
      return rows[0]?.id;
    },
    moveStarts: async (step, since, now) => {
      const moved = sql`${monitors.heartbeatStartedAt} + ${step}`;
      await executor.run(
        sql`UPDATE ${monitors} SET ${column("heartbeat_started_at")} = CASE WHEN ${moved} > ${now} THEN ${now} ELSE ${moved} END WHERE ${monitors.heartbeatStartedAt} NOT BETWEEN ${since} AND ${now}`
      );
    },
    started: async (monitorIds) => {
      if (monitorIds.length === 0) {
        return new Map();
      }
      const rows = await executor.rows<{ at: number | string; id: string }>(
        sql`SELECT ${monitors.id} AS id, ${monitors.heartbeatStartedAt} AS at FROM ${monitors} WHERE ${monitors.heartbeatStartedAt} IS NOT NULL AND ${inArray(monitors.id, [...monitorIds])}`
      );
      return new Map(rows.map((row) => [row.id, Number(row.at)]));
    },
  };
}

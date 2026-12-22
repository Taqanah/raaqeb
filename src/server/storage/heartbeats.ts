/**
 * The heartbeats repository (CONTEXT.md "Heartbeat"): one row per call to a monitor's unique URL,
 * keyed by monitor and arrival, the latest hundred kept, and a running job's start on its monitor.
 * Rows never leave this file.
 */
import { inArray, type SQL, sql } from "drizzle-orm";
import {
  type CallKept,
  type Heartbeat,
  type HeartbeatFailure,
  heartbeatDurationMaxMs,
  heartbeatExitCodeMax,
} from "@/shared/schemas/heartbeat.ts";
import type { Executor } from "./connection.ts";

export interface HeartbeatsRepository {
  /** Whether a call the external alert monitor accepted is among those kept: a refused one is kept with the status it was answered. */
  accepted: (monitorId: string) => Promise<boolean>;
  /** Whether a heartbeat or external alert monitor has this token: one seek of its unique index. */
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
   * Stores a heartbeat for the heartbeat monitor with this token and answers its id, or nothing when
   * no heartbeat monitor has it. `failure` marks a failed job. Its duration is the one given, or the
   * time since its job's start, which it ends. One millisecond, one row.
   */
  record: (
    token: string,
    arrivedAt: number,
    sourceIp: string | undefined,
    failure?: HeartbeatFailure,
    durationMs?: number
  ) => Promise<string | undefined>;
  /** Stores a call to an external alert monitor, by the monitor's id, with what it said. */
  recordCall: (
    monitorId: string,
    arrivedAt: number,
    sourceIp: string | undefined,
    said?: CallKept
  ) => Promise<void>;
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
  const code = row.exit_code === null ? undefined : Number(row.exit_code);
  const call = {
    arrivedAt: Number(row.arrived_at),
    durationMs: row.duration_ms === null ? undefined : Number(row.duration_ms),
    sourceIp: row.source_ip ?? undefined,
  };
  // A refused call is stored by the status it was answered, which no job's exit code reaches.
  if (code !== undefined && code > heartbeatExitCodeMax) {
    return {
      ...call,
      failure: undefined,
      refused: { message: row.message ?? "", status: code },
    };
  }
  return {
    ...call,
    failure:
      Number(row.failed) === 1
        ? { exitCode: code, message: row.message ?? undefined }
        : undefined,
  };
}

export function heartbeatsRepository(executor: Executor): HeartbeatsRepository {
  const { heartbeats, monitors } = executor.tables;
  const column = (name: string) => sql.identifier(name);
  /** The columns a row is read with, under the names `HeartbeatRow` has. */
  const fields = sql`${heartbeats.monitorId} AS monitor_id, ${heartbeats.arrivedAt} AS arrived_at, ${heartbeats.sourceIp} AS source_ip, ${heartbeats.failed} AS failed, ${heartbeats.exitCode} AS exit_code, ${heartbeats.message} AS message, ${heartbeats.durationMs} AS duration_ms`;

  /** One statement on `on`: the monitor `whose` names gets the row, or nothing is written; a second call in the same millisecond updates the one row, so it still answers the monitor. */
  const store = async (
    on: Executor,
    whose: SQL,
    arrivedAt: number,
    sourceIp: string | undefined,
    failure?: HeartbeatFailure,
    duration: SQL = sql`NULL`
  ): Promise<string | undefined> => {
    const rows = await on.rows<{ monitor_id: string }>(
      sql`INSERT INTO ${heartbeats} (${column("monitor_id")}, ${column("arrived_at")}, ${column("source_ip")}, ${column("failed")}, ${column("exit_code")}, ${column("message")}, ${column("duration_ms")}) SELECT ${monitors.id}, ${arrivedAt}, ${sourceIp ?? null}, ${failure ? 1 : 0}, ${failure?.exitCode ?? null}, ${failure?.message ?? null}, ${duration} FROM ${monitors} WHERE ${whose} ON CONFLICT (${column("monitor_id")}, ${column("arrived_at")}) DO UPDATE SET ${column("source_ip")} = excluded.${column("source_ip")}, ${column("failed")} = excluded.${column("failed")}, ${column("exit_code")} = excluded.${column("exit_code")}, ${column("message")} = excluded.${column("message")}, ${column("duration_ms")} = excluded.${column("duration_ms")} RETURNING ${column("monitor_id")} AS monitor_id`
    );
    return rows[0]?.monitor_id;
  };

  return {
    accepted: async (monitorId) =>
      (
        await executor.rows<{ one: number }>(
          sql`SELECT 1 AS one FROM ${heartbeats} WHERE ${heartbeats.monitorId} = ${monitorId} AND ${heartbeats.exitCode} IS NULL LIMIT 1`
        )
      ).length > 0,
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
    record: (token, arrivedAt, sourceIp, failure, durationMs) =>
      executor.transaction(async (tx) => {
        const started = sql`${arrivedAt} - ${monitors.heartbeatStartedAt}`;
        const id = await store(
          tx,
          sql`${monitors.heartbeatToken} = ${token} AND ${monitors.checkType} = 'heartbeat'`,
          arrivedAt,
          sourceIp,
          failure,
          durationMs === undefined
            ? sql`CASE WHEN ${started} BETWEEN 0 AND ${heartbeatDurationMaxMs} THEN ${started} END`
            : sql`${durationMs}`
        );
        // The job ended, so no start is held; most monitors hold none and no row changes.
        await tx.run(
          sql`UPDATE ${monitors} SET ${column("heartbeat_started_at")} = NULL WHERE ${monitors.heartbeatToken} = ${token} AND ${monitors.heartbeatStartedAt} IS NOT NULL`
        );
        return id;
      }),
    recordCall: async (monitorId, arrivedAt, sourceIp, said) => {
      const stored =
        said &&
        ("refused" in said
          ? { exitCode: said.refused.status, message: said.refused.message }
          : { exitCode: undefined, message: said.opened });
      await store(
        executor,
        sql`${monitors.id} = ${monitorId}`,
        arrivedAt,
        sourceIp,
        stored
      );
    },
    start: async (token, at) => {
      // An external alert monitor's token is no job's to start.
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

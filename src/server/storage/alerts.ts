/**
 * The alerts repository (CONTEXT.md "Alert"): one row per open alert of a
 * external alert monitor, by its key. The call that closes an alert deletes its
 * row, so a monitor with a row is down. Rows never leave this file.
 */
import { sql } from "drizzle-orm";
import type { Executor } from "./connection.ts";

export interface AlertsRepository {
  /** Closes the monitor's alert with this key, or every alert of the monitor when no key is given; answers how many it closed. */
  close: (monitorId: string, key?: string) => Promise<number>;
  /** How many alerts the monitor holds open. */
  count: (monitorId: string) => Promise<number>;
  /** The message of the monitor's alert that opened first, in an object so an alert without one still reads as open; nothing when none is open. */
  first: (
    monitorId: string
  ) => Promise<{ readonly message: string | undefined } | undefined>;
  /** Opens the alert, or leaves the one already open with its first time and this message; answers false, with nothing stored, when the monitor already holds `max` other alerts. */
  open: (
    monitorId: string,
    key: string,
    openedAt: number,
    message: string | undefined,
    max: number
  ) => Promise<boolean>;
}

export function alertsRepository(executor: Executor): AlertsRepository {
  const { alerts, monitors } = executor.tables;
  const column = (name: string) => sql.identifier(name);

  return {
    close: async (monitorId, key) => {
      const one =
        key === undefined ? sql`` : sql` AND ${alerts.alertKey} = ${key}`;
      const closed = await executor.rows(
        sql`DELETE FROM ${alerts} WHERE ${alerts.monitorId} = ${monitorId}${one} RETURNING 1 AS closed`
      );
      return closed.length;
    },
    count: async (monitorId) => {
      const [row] = await executor.rows<{ total: number }>(
        sql`SELECT CAST(COUNT(*) AS INTEGER) AS total FROM ${alerts} WHERE ${alerts.monitorId} = ${monitorId}`
      );
      return Number(row?.total);
    },
    first: async (monitorId) => {
      const [row] = await executor.rows<{ message: string | null }>(
        sql`SELECT ${alerts.message} AS message FROM ${alerts} WHERE ${alerts.monitorId} = ${monitorId} ORDER BY ${alerts.openedAt}, ${alerts.alertKey} LIMIT 1`
      );
      return row && { message: row.message ?? undefined };
    },
    open: async (monitorId, key, openedAt, message, max) => {
      // One statement decides: the monitor exists and has room, or already holds this key.
      const rows = await executor.rows<{ monitor_id: string }>(
        sql`INSERT INTO ${alerts} (${column("monitor_id")}, ${column("alert_key")}, ${column("opened_at")}, ${column("message")}) SELECT ${monitors.id}, ${key}, ${openedAt}, ${message ?? null} FROM ${monitors} WHERE ${monitors.id} = ${monitorId} AND ((SELECT count(*) FROM ${alerts} WHERE ${alerts.monitorId} = ${monitorId}) < ${max} OR EXISTS (SELECT 1 FROM ${alerts} WHERE ${alerts.monitorId} = ${monitorId} AND ${alerts.alertKey} = ${key})) ON CONFLICT (${column("monitor_id")}, ${column("alert_key")}) DO UPDATE SET ${column("message")} = excluded.${column("message")} RETURNING ${column("monitor_id")} AS monitor_id`
      );
      return rows.length === 1;
    },
  };
}

/** Who is told of what: the events a channel takes, and the monitors whose outage reaches no channel. */
import { inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  type MonitorEventKind,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";
import type { Executor } from "./connection.ts";

const storedChoice = z.array(z.string());

/** The events a channel's stored choice takes. One that cannot be read takes every event, an alert too many and never one lost; a name this version does not know is left out. */
export function eventsTaken(stored: string): readonly MonitorEventKind[] {
  const choice = storedChoice.safeParse(parseJson(stored));
  return choice.success
    ? monitorEventKinds.filter((kind) => choice.data.includes(kind))
    : monitorEventKinds;
}

/** The one rule of a monitor that tells no one, as a condition on its row: none of its channels takes Down. */
export async function tellsNoOne(
  executor: Executor
): Promise<ReturnType<typeof sql>> {
  const { channels, monitorChannels, monitors } = executor.tables;
  const rows = await executor.rows<{ events: string; id: string }>(
    sql`SELECT ${channels.id} AS id, ${channels.events} AS events FROM ${channels}`
  );
  const takers = rows
    .filter(({ events }) => eventsTaken(events).includes("down"))
    .map(({ id }) => id);
  return takers.length === 0
    ? sql`1 = 1`
    : sql`NOT EXISTS (SELECT 1 FROM ${monitorChannels} WHERE ${monitorChannels.monitorId} = ${monitors.id} AND ${inArray(monitorChannels.channelId, takers)})`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Not JSON: the caller takes every event.
  }
}

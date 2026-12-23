/**
 * Which monitors each maintenance window covered, and when (CONTEXT.md "Cover"): one row a window,
 * written as the window starts and followed as links or its end change while it runs. The row names
 * its window with no reference, since a window goes with its last component and its time stays covered.
 */
import { inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { WindowCover } from "@/shared/schemas/maintenance.ts";
import type { Executor } from "./connection.ts";
import { parseJson } from "./content.ts";

const spansSchema = z.array(
  z.object({
    from: z.number(),
    monitorIds: z.array(z.string()),
    to: z.number(),
  })
);

interface CoverRow {
  ends_at: number;
  spans: string;
  window_id: string;
}

/** A cover as its row holds it; one that does not fit covers nothing, which never flatters an uptime. */
export function coverOf(row: CoverRow): WindowCover {
  const spans = spansSchema.safeParse(parseJson(row.spans));
  return {
    endsAt: row.ends_at,
    spans: spans.success ? spans.data : [],
    windowId: row.window_id,
  };
}

/** The spans, those with no monitor or no length left out. */
const kept = (spans: WindowCover["spans"]) =>
  spans.filter(
    ({ from, monitorIds, to }) => monitorIds.length > 0 && from < to
  );

/** The cover once its window ends at `endsAt` and is linked to these monitors: a span still open ends with the window, or now for a monitor that left. */
export function followed(
  cover: WindowCover,
  endsAt: number,
  linked: ReadonlySet<string>,
  now: number
): WindowCover {
  const open = cover.spans.filter(({ to }) => to === cover.endsAt);
  const covered = new Set(open.flatMap(({ monitorIds }) => monitorIds));
  // Over already, though the tick has yet to complete it: a link changed since changes nothing.
  const stays = (id: string) => endsAt <= now || linked.has(id);
  return {
    ...cover,
    endsAt,
    spans: kept([
      ...cover.spans.filter(({ to }) => to !== cover.endsAt),
      ...open.flatMap(({ from, monitorIds }) => [
        { from, monitorIds: monitorIds.filter(stays), to: endsAt },
        { from, monitorIds: monitorIds.filter((id) => !stays(id)), to: now },
      ]),
      {
        from: now,
        monitorIds: [...linked].filter((id) => !covered.has(id)),
        to: endsAt,
      },
    ]),
  };
}

/** Stores covers, each in place of the one its window had. */
export async function writeCovers(
  run: Executor,
  covers: readonly WindowCover[]
): Promise<void> {
  const { maintenanceCovers } = run.tables;
  const column = (name: string) => sql.identifier(name);
  for (const { endsAt, spans, windowId } of covers) {
    // biome-ignore lint/performance/noAwaitInLoops: one statement after another on the transaction's connection
    await run.run(
      sql`INSERT INTO ${maintenanceCovers} (${column("window_id")}, ${column("ends_at")}, ${column("spans")}) VALUES (${windowId}, ${endsAt}, ${JSON.stringify(spans)}) ON CONFLICT (${column("window_id")}) DO UPDATE SET ${column("ends_at")} = excluded.${column("ends_at")}, ${column("spans")} = excluded.${column("spans")}`
    );
  }
}

/**
 * Brings the covers up to the windows and links as a write just left them, in its transaction: one
 * for each window it `started`, and those of the windows still running or `gone` while they ran.
 */
export async function settleCovers(
  tx: Executor,
  now: number,
  {
    gone = [],
    started = [],
  }: {
    readonly gone?: readonly string[];
    readonly started?: readonly string[];
  } = {}
): Promise<void> {
  const {
    componentMonitors,
    maintenanceComponents,
    maintenanceCovers,
    maintenanceWindows,
  } = tx.tables;
  if (tx.backend === "postgres") {
    // A window's start and a link's change at once would each miss the other's write.
    await tx.run(
      sql`LOCK TABLE ${maintenanceCovers} IN SHARE ROW EXCLUSIVE MODE`
    );
  }
  const windows = await tx.rows<{
    ends_at: number;
    id: string;
    starts_at: number;
  }>(
    sql`SELECT ${maintenanceWindows.id} AS id, ${maintenanceWindows.startsAt} AS starts_at, ${maintenanceWindows.endsAt} AS ends_at FROM ${maintenanceWindows} WHERE ${maintenanceWindows.stage} = ${"in_progress"}${started.length === 0 ? sql`` : sql` OR ${inArray(maintenanceWindows.id, [...started])}`}`
  );
  const ids = windows.map(({ id }) => id);
  if (ids.length + gone.length === 0) {
    return;
  }
  const rows = await tx.rows<CoverRow>(
    sql`SELECT ${maintenanceCovers.windowId} AS window_id, ${maintenanceCovers.endsAt} AS ends_at, ${maintenanceCovers.spans} AS spans FROM ${maintenanceCovers} WHERE ${inArray(maintenanceCovers.windowId, [...ids, ...gone])}`
  );
  const covers = new Map(rows.map((row) => [row.window_id, coverOf(row)]));
  const links =
    ids.length === 0
      ? []
      : await tx.rows<{ monitor_id: string; window_id: string }>(
          sql`SELECT DISTINCT ${maintenanceComponents.windowId} AS window_id, ${componentMonitors.monitorId} AS monitor_id FROM ${maintenanceComponents} JOIN ${componentMonitors} ON ${componentMonitors.componentId} = ${maintenanceComponents.componentId} WHERE ${inArray(maintenanceComponents.windowId, ids)}`
        );
  const next = windows.flatMap(({ ends_at: to, id, starts_at: from }) => {
    const linked = links
      .filter((each) => each.window_id === id)
      .map((each) => each.monitor_id);
    const cover = covers.get(id);
    if (cover) {
      return [followed(cover, to, new Set(linked), now)];
    }
    // One found running with none started before Raaqeb kept them: a cover made now would rewrite its sealed days.
    return started.includes(id)
      ? [
          {
            endsAt: to,
            spans: kept([{ from, monitorIds: linked, to }]),
            windowId: id,
          },
        ]
      : [];
  });
  const cut = gone.flatMap((id) => {
    const cover = covers.get(id);
    return cover
      ? [followed(cover, Math.min(cover.endsAt, now), new Set(), now)]
      : [];
  });
  await writeCovers(
    tx,
    [...next, ...cut].filter(
      (cover) => !Bun.deepEquals(cover, covers.get(cover.windowId))
    )
  );
}

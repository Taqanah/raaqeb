/** The outages the management API lists (CONTEXT.md "Outage"): one page across monitors, newest first, each with its monitor's name. Never throws. */
import { OutageShapeError } from "@/server/storage/outages.ts";
import type { Storage } from "@/server/storage/storage.ts";
import type { OutageQuery, OutageRecord } from "@/shared/api/records.ts";
import { reasonName } from "@/shared/schemas/reason.ts";

export type OutageListResult =
  | {
      readonly ok: true;
      readonly page: {
        readonly items: readonly OutageRecord[];
        readonly limit: number;
        readonly offset: number;
        readonly total: number;
      };
    }
  | { readonly ok: false; readonly reason: "unavailable" }
  /** A stored outage this version cannot read; `id` names its monitor. */
  | { readonly id: string; readonly ok: false; readonly reason: "corrupt" };

export async function listOutages(
  storage: Pick<Storage, "monitors" | "outages">,
  { limit, offset, ...filter }: OutageQuery
): Promise<OutageListResult> {
  try {
    const [{ outages, total }, monitors] = await Promise.all([
      storage.outages.matching(filter, { limit, offset }),
      storage.monitors.choices(),
    ]);
    const names = new Map(monitors.map(({ id, name }) => [id, name]));
    return {
      ok: true,
      page: {
        // When its down notification went stays inside: the answer's fields are a public contract.
        items: outages.map(({ announcedAt: _, ...outage }) => ({
          ...outage,
          monitorName: names.get(outage.monitorId) ?? "",
          reason: reasonName(outage.reason) ?? "unknown",
        })),
        limit,
        offset,
        total,
      },
    };
  } catch (error) {
    return error instanceof OutageShapeError
      ? { id: error.monitorId, ok: false, reason: "corrupt" }
      : { ok: false, reason: "unavailable" };
  }
}

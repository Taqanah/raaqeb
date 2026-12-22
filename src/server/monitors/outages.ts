/** The outages the management API answers (CONTEXT.md "Outage"): one page across monitors, newest first, and one with why it opened, each with its monitor's name. Never throws. */
import type { Storage } from "@/server/storage/storage.ts";
import {
  type OutageDetail,
  type OutageQuery,
  type OutageReadQuery,
  type OutageRecord,
  outageNearMs,
  outageNearShown,
} from "@/shared/api/records.ts";
import type { Check } from "@/shared/schemas/check.ts";
import type { Outage } from "@/shared/schemas/outage.ts";
import { reasonName } from "@/shared/schemas/reason.ts";
import { type DetailStorage, readCheckRecord, shapeError } from "./detail.ts";

type OutageRefusal =
  | { readonly ok: false; readonly reason: "unavailable" }
  /** A stored record this version cannot read; `id` names its monitor. */
  | { readonly id: string; readonly ok: false; readonly reason: "corrupt" };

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
  | OutageRefusal;

export type OutageReadResult =
  | { readonly ok: true; readonly outage: OutageDetail }
  | { readonly ok: false; readonly reason: "no_outage" | "not_found" }
  | OutageRefusal;

/** When its down notification went stays inside: the answer's fields are a public contract. */
const recordOf = (
  { announcedAt: _, ...outage }: Outage,
  monitorName: string
): OutageRecord => ({
  ...outage,
  monitorName,
  reason: reasonName(outage.reason) ?? "unknown",
});

/** The outages as the API answers them, by their monitors' names now. */
async function named(
  storage: Pick<Storage, "monitors">,
  outages: readonly Outage[]
): Promise<OutageRecord[]> {
  const names = new Map(
    (await storage.monitors.choices()).map(({ id, name }) => [id, name])
  );
  return outages.map((outage) =>
    recordOf(outage, names.get(outage.monitorId) ?? "")
  );
}

function refusalOf(error: unknown): OutageRefusal {
  const corrupt = shapeError(error);
  return corrupt === undefined
    ? { ok: false, reason: "unavailable" }
    : { id: corrupt, ok: false, reason: "corrupt" };
}

export async function listOutages(
  storage: Pick<Storage, "monitors" | "outages">,
  { limit, offset, ...filter }: OutageQuery
): Promise<OutageListResult> {
  try {
    const { outages, total } = await storage.outages.matching(filter, {
      limit,
      offset,
    });
    const items = await named(storage, outages);
    return { ok: true, page: { items, limit, offset, total } };
  } catch (error) {
    return refusalOf(error);
  }
}

/** How many checks before an outage are searched for a good one: a monitor resumed while its target was down opens an outage after down checks. */
const checksBefore = 20;

const seen = ({ responseMs, statusCode }: Check) => ({
  responseMs,
  statusCode,
});

/** One outage of the monitor, the newest or the one that started when asked, with the failure of the check that opened it and what was around it. */
export async function readOutage(
  storage: DetailStorage,
  monitorId: string,
  { body, startedAt: asked }: OutageReadQuery
): Promise<OutageReadResult> {
  try {
    const [monitor, { outages }] = await Promise.all([
      storage.monitors.find(monitorId),
      storage.outages.matching(
        {
          monitorId,
          startedFrom: asked,
          to: asked === undefined ? undefined : asked + 1,
        },
        { limit: 1, offset: 0 }
      ),
    ]);
    if (!monitor) {
      return { ok: false, reason: "not_found" };
    }
    const [outage] = outages;
    if (!outage) {
      return { ok: false, reason: "no_outage" };
    }
    const { startedAt } = outage;
    const [record, checks, near] = await Promise.all([
      readCheckRecord(storage, monitorId, startedAt),
      storage.checks.recent(monitorId, checksBefore + 1, {
        from: 0,
        to: startedAt + 1,
      }),
      storage.outages.matching(
        {
          exceptMonitorId: monitorId,
          startedFrom: startedAt - outageNearMs,
          to: startedAt + outageNearMs + 1,
        },
        { limit: outageNearShown, offset: 0 }
      ),
    ]);
    if (!record.ok) {
      return record.reason === "corrupt"
        ? { id: monitorId, ok: false, reason: "corrupt" }
        : { ok: false, reason: "unavailable" };
    }
    const opening = checks.find((check) => check.startedAt === startedAt);
    const good = checks.find(
      (check) => check.startedAt < startedAt && check.result !== "down"
    );
    const { capture, failure } = record.record;
    const others = await named(storage, near.outages);
    return {
      ok: true,
      outage: {
        ...recordOf(outage, monitor.name),
        captured: Boolean(capture?.body),
        check: opening && { ...seen(opening), attempts: opening.attempts },
        failure,
        lastGoodCheck: good && { ...seen(good), startedAt: good.startedAt },
        others: {
          items: others.map(
            ({ acknowledgedAt: _, endedAt: __, ...each }) => each
          ),
          total: near.total,
        },
        ...(body && { untrustedBody: capture?.body }),
      },
    };
  } catch (error) {
    return refusalOf(error);
  }
}

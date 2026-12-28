/**
 * 200 in onboarding, when nothing ticks yet, and while checks are not recorded: a load balancer
 * must still let the operator in and go on serving the status page.
 */

import { error as logError } from "@/server/log.ts";
import type { Storage } from "@/server/storage/storage.ts";
import {
  type ChecksVerdict,
  type HealthReport,
  healthReportSchema,
} from "@/shared/schemas/health.ts";
import type { CheckRecording } from "./recording.ts";

/** What `/health` and `/metrics` read of the scheduler: when it last ticked, on the monotonic clock, or nothing before the first tick; how late the most overdue check is; whether its checks are recorded, which channels do not deliver, and which monitors nothing is told of. */
export interface Liveness {
  /** The channels that are not delivering, by id. */
  readonly failingChannels: () => readonly string[];
  readonly lastTickAt: () => number | undefined;
  /** 0 when none is late; nothing before the monitors were read. */
  readonly overdueMs: () => number | undefined;
  readonly recording: () => CheckRecording;
  /** The monitors whose state no channel is told now, by id. */
  readonly silenced: () => readonly string[];
}

/** A tick older than this makes `/health` answer 503: two default check intervals. */
export const staleAfterMs = 120_000;

/** A tick older than this makes the process exit non-zero, so the supervisor restarts it. */
export const exitAfterMs = 300_000;

/** `ok` within the stale bound, `stale` past it, `dead` past the exit bound; no tick at all is `stale`. */
export type TickVerdict = "ok" | "stale" | "dead";

export function tickVerdict(
  lastTickAt: number | undefined,
  now: number
): TickVerdict {
  if (lastTickAt === undefined) {
    return "stale";
  }
  const since = now - lastTickAt;
  if (since >= exitAfterMs) {
    return "dead";
  }
  return since >= staleAfterMs ? "stale" : "ok";
}

/** What `/health` and the admin area say of the checks. */
export function checksVerdict({
  failing,
  networkGoneSince,
}: CheckRecording): ChecksVerdict {
  if (failing) {
    return "failing";
  }
  return networkGoneSince === undefined ? "ok" : "no_network";
}

/** The report at `now` on the monotonic clock: onboarding without a storage; otherwise the database is asked one question, the last tick is judged, and checks that are not recorded and channels that do not deliver are named, which leaves the answer 200. */
export async function healthReport(
  storage: Pick<Storage, "changeCounter"> | undefined,
  liveness: Omit<Liveness, "overdueMs" | "silenced"> | undefined,
  now: number
): Promise<HealthReport> {
  if (!storage) {
    return { ok: true, onboarding: true };
  }
  const database = await storage.changeCounter().then(
    () => "ok" as const,
    () => "unreachable" as const
  );
  const scheduler =
    tickVerdict(liveness?.lastTickAt(), now) === "ok" ? "ok" : "stale";
  return {
    channels: liveness?.failingChannels().length ? "failing" : "ok",
    checks: liveness ? checksVerdict(liveness.recording()) : "ok",
    database,
    ok: database === "ok" && scheduler === "ok",
    scheduler,
  };
}

/** The response for a report: 200 or 503, JSON, never cached. */
export function healthResponse(report: HealthReport): Response {
  return new Response(JSON.stringify(report), {
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json",
    },
    status: report.ok ? 200 : 503,
  });
}

const unspecified: Readonly<Record<string, string>> = {
  "0.0.0.0": "127.0.0.1",
  "::": "[::1]",
};

/** Where `raaqeb health` calls: the boot settings' port on the bind address, or the loopback address when the bind address is unspecified. */
export function healthUrl(host: string, port: number): string {
  const reached = unspecified[host] ?? host;
  const literal =
    reached.includes(":") && !reached.startsWith("[")
      ? `[${reached}]`
      : reached;
  return `http://${literal}:${port}/health`;
}

/** Calls the endpoint and answers the exit code: 0 on a 200, 1 on anything else, including no answer. Checks that are not recorded are said in a line and stay a 0, since restarting would not record them. */
export async function healthCommand(
  url: string,
  fetchFn: typeof fetch
): Promise<0 | 1> {
  try {
    // This machine's own process, never through the install's outbound proxy, which would send the probe to the proxy's loopback.
    const response = await fetchFn(url, { proxy: false });
    if (response.status !== 200) {
      return 1;
    }
    const report = healthReportSchema.safeParse(
      await response.json().catch(() => undefined)
    );
    const checks =
      report.success && "checks" in report.data ? report.data.checks : "ok";
    if (checks === "failing") {
      logError("no check could be recorded for two minutes; see the log");
    } else if (checks === "no_network") {
      logError(
        "raaqeb has no network; status pages are shown as unconfirmed, and for ten minutes at most a check that gets no answer is not judged"
      );
    }
    return 0;
  } catch {
    return 1;
  }
}

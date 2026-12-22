/**
 * An external alert monitor's ingest (CONTEXT.md "External alert monitor"): a tool's call to
 * `/api/webhook/<token>` opens or closes an alert, paused or not, and asks for the check. A call
 * that changes nothing answers 200, since tools send again; one it cannot read answers 4xx.
 */
import type { InstallKey } from "@/server/boot/installkey.ts";
import { heartbeatsKept } from "@/server/checks/heartbeat.ts";
import { readAlertCall } from "@/server/checks/webhook.ts";
import type { CheckRequests } from "@/server/scheduler/scheduler.ts";
import type { Storage } from "@/server/storage/storage.ts";
import {
  type CallKept,
  heartbeatTokenSchema,
} from "@/shared/schemas/heartbeat.ts";
import { alertsMax } from "@/shared/schemas/webhook.ts";
import { openCredentials } from "./credentials.ts";

function answer(status: number, text: string): Response {
  return new Response(text, {
    headers: {
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
    },
    status,
  });
}

/** Two texts compared through digests of equal length, so the comparison reveals nothing of the stored one. */
function same(presented: string, held: string): boolean {
  const digest = (text: string) =>
    new Bun.CryptoHasher("sha256").update(text).digest();
  return crypto.timingSafeEqual(digest(presented), digest(held));
}

/** Whether the call carries every header the monitor asks for, with its value. Credentials the install key cannot open admit nobody. */
async function admitted(
  key: InstallKey,
  sealed: string | undefined,
  headers: Headers
): Promise<boolean> {
  if (sealed === undefined) {
    return true;
  }
  const credentials = await openCredentials(key, sealed);
  return (
    credentials?.headers.every((header) => {
      const presented = headers.get(header.name);
      return presented !== null && same(presented, header.value);
    }) ?? false
  );
}

/** What the ingest reads of a request's context; the install key only once a database is open. */
export interface AlertCallContext {
  readonly boot: { readonly installKey: InstallKey };
  readonly scheduler: CheckRequests | undefined;
  readonly storage:
    | Pick<Storage, "alerts" | "heartbeats" | "monitors">
    | undefined;
}

/** Takes one call to an external alert monitor's URL and answers the tool. */
export async function receiveAlertCall(
  { boot, scheduler, storage }: AlertCallContext,
  token: string,
  request: Request,
  sourceIp: string | undefined
): Promise<Response> {
  if (!storage) {
    return answer(503, "Service Unavailable");
  }
  const now = Date.now();
  try {
    // Text that is not a token never reaches the database.
    const id = heartbeatTokenSchema.safeParse(token).success
      ? await storage.monitors.idOfToken(token)
      : undefined;
    const monitor =
      id === undefined ? undefined : await storage.monitors.find(id);
    if (monitor?.config.type === "unreadable") {
      return answer(503, "Service Unavailable");
    }
    if (monitor?.config.type !== "webhook") {
      return answer(404, "Not Found");
    }
    const sealed = await storage.monitors.credentialsOf(monitor.id);
    if (!(await admitted(boot.installKey, sealed, request.headers))) {
      return answer(401, "Unauthorized");
    }
    // From here the caller holds the address and its headers, so a call it gets wrong is kept for the operator, by its answer and never its body.
    const kept = async (said?: CallKept) => {
      await storage.heartbeats.recordCall(monitor.id, now, sourceIp, said);
      await storage.heartbeats
        .prune(monitor.id, heartbeatsKept)
        .catch(() => undefined);
    };
    const refused = async (status: number, why: string, said?: string) => {
      await kept({ refused: { message: why, status } });
      return answer(status, said === undefined ? why : `${why}: "${said}"`);
    };
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return await refused(400, "the body is not JSON");
    }
    const call = readAlertCall(monitor.config, body);
    if (!call.ok) {
      return await refused(422, call.refusal, call.said);
    }
    if (call.state === "closed") {
      // A monitor that reads no key has one alert, which any close ends.
      await storage.alerts.close(
        monitor.id,
        monitor.config.keyPath === undefined ? undefined : call.key
      );
    } else if (
      !(await storage.alerts.open(
        monitor.id,
        call.key,
        now,
        call.message,
        alertsMax
      ))
    ) {
      return await refused(
        409,
        `the monitor already holds ${alertsMax} open alerts`
      );
    }
    await kept(call.state === "open" ? { opened: call.message } : undefined);
    if (!monitor.paused) {
      scheduler?.checkNow(monitor.id);
    }
    return answer(200, "OK");
  } catch {
    return answer(503, "Service Unavailable");
  }
}

/** What "Close open alerts" answers: from when the page waits for the asked check, none for a paused monitor; or why nothing was closed. */
export type CloseAlertsResult =
  | { readonly from: number | undefined; readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "no_alert" | "not_found" | "unavailable" | "unreadable";
    };

/** "Close open alerts": every alert the monitor holds is closed, as if its tool had sent each closing call, and its check is asked for. For an alert whose closing call will never come: its rule was deleted in the tool, or the monitor's paths changed under it. */
export async function closeAlerts(
  storage: Pick<Storage, "alerts" | "monitors">,
  scheduler: CheckRequests | undefined,
  id: string
): Promise<CloseAlertsResult> {
  try {
    const monitor = await storage.monitors.find(id);
    if (!monitor) {
      return { ok: false, reason: "not_found" };
    }
    // Its alerts wait for the repair: until then nothing says which of them a call could still close.
    if (monitor.config.type === "unreadable") {
      return { ok: false, reason: "unreadable" };
    }
    if ((await storage.alerts.close(id)) === 0) {
      return { ok: false, reason: "no_alert" };
    }
    if (monitor.paused || !scheduler) {
      return { from: undefined, ok: true };
    }
    scheduler.checkNow(id);
    // A check in flight may have read the alerts before they closed: the one asked for starts from now.
    return { from: Date.now(), ok: true };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

/**
 * A webhook monitor's ingest (CONTEXT.md "Webhook monitor"): `POST /api/webhook/<token>` from an
 * alerting tool opens or closes an alert, paused or not, and asks for the monitor's check. A call
 * that changes nothing still answers 200, since tools send again; one it cannot read answers 4xx.
 */
import type { InstallKey } from "@/server/boot/installkey.ts";
import { heartbeatsKept } from "@/server/checks/heartbeat.ts";
import { readAlertCall } from "@/server/checks/webhook.ts";
import type { CheckRequests } from "@/server/scheduler/scheduler.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { heartbeatTokenSchema } from "@/shared/schemas/heartbeat.ts";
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

/** Takes one call to a webhook monitor's URL and answers the tool. */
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
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return answer(400, "the body is not JSON");
    }
    const call = readAlertCall(monitor.config, body);
    if (!call.ok) {
      return answer(422, call.refusal);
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
      return answer(409, `the monitor already holds ${alertsMax} open alerts`);
    }
    await storage.heartbeats.record(
      token,
      now,
      sourceIp,
      call.state === "open"
        ? { exitCode: undefined, message: call.message }
        : undefined,
      undefined,
      "webhook"
    );
    await storage.heartbeats
      .prune(monitor.id, heartbeatsKept)
      .catch(() => undefined);
    if (!monitor.paused) {
      scheduler?.checkNow(monitor.id);
    }
    return answer(200, "OK");
  } catch {
    return answer(503, "Service Unavailable");
  }
}

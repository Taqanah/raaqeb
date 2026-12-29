import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { authEmailChannel } from "@/server/auth/mail.ts";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { encrypt } from "@/server/boot/installkey.ts";
import { type LiveIo, liveIo } from "@/server/checks/io.ts";
import { exportInstall } from "@/server/export/export.ts";
import { fileOf, linesOf, targetInstall } from "@/server/export/fixture.ts";
import { importInstall } from "@/server/export/import.ts";
import { createIncident, postUpdate } from "@/server/incidents/incidents.ts";
import { createWindow } from "@/server/maintenance/maintenance.ts";
import { sealCredentials } from "@/server/monitors/credentials.ts";
import { readMonitorDetail } from "@/server/monitors/detail.ts";
import {
  changeMonitors,
  createMonitor,
  editMonitor,
  pauseMonitors,
  readMonitorForm,
  readMonitorStates,
  resumeMonitors,
} from "@/server/monitors/monitors.ts";
import { receiveAlertCall } from "@/server/monitors/webhook.ts";
import {
  createChannel,
  deleteChannel,
  editChannel,
  sendTest,
} from "@/server/notify/channels.ts";
import { type FakeSmtp, fakeSmtp, parse } from "@/server/notify/fixture.ts";
import { sendsKept } from "@/server/notify/queue.ts";
import type { SubscriberEvent } from "@/server/notify/subscribers.ts";
import { newSigningSecret } from "@/server/notify/webhook.ts";
import { readComponentStatuses } from "@/server/pages/components.ts";
import { overviewResponse } from "@/server/pages/overview.ts";
import { createPage, savePage } from "@/server/pages/pages.ts";
import { publicAddress } from "@/server/settings/address.ts";
import { timeZone } from "@/server/settings/clock.ts";
import {
  endNotificationHold,
  notificationHold,
} from "@/server/settings/hold.ts";
import { saveOutgoingHeartbeat } from "@/server/settings/outgoing-heartbeat.ts";
import {
  referenceAddresses,
  referencesCounted,
} from "@/server/settings/references.ts";
import { retentionDays, sizeBudgetBytes } from "@/server/settings/retention.ts";
import {
  fixtureBackend,
  landingAfterRead,
  runSql,
  scratchDatabase,
} from "@/server/storage/fixture.ts";
import { openSqlite } from "@/server/storage/sqlite.ts";
import {
  type DatabaseLocation,
  type OpenStorageOptions,
  openStorage,
  type Storage,
} from "@/server/storage/storage.ts";
import { askedCheckLanded } from "@/shared/domain/checks.ts";
import { steadyLimit } from "@/shared/domain/uptime.ts";
import type { HeartbeatFailure } from "@/shared/schemas/heartbeat.ts";
import type { MaintenanceWindow } from "@/shared/schemas/maintenance.ts";
import type {
  Assertion,
  HeartbeatConfig,
  HttpConfig,
  MonitorInput,
} from "@/shared/schemas/monitor.ts";
import {
  isReadable,
  type MonitorEventKind,
  mainLocation,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";
import { overviewDocumentSchema } from "@/shared/schemas/overview.ts";
import { defaultCustomization } from "@/shared/schemas/page.ts";
import {
  type ProbeResult,
  probeSilentAfterMs,
} from "@/shared/schemas/probe.ts";
import { reasonName, reasons } from "@/shared/schemas/reason.ts";
import { rollupSpanMs } from "@/shared/schemas/rollup.ts";
import type { StatusLevel } from "@/shared/schemas/status.ts";
import {
  checksVerdict,
  exitAfterMs,
  healthReport,
  healthResponse,
} from "./health.ts";
import {
  type MonitorEvent,
  refreshPeriodMs,
  sealingDelayMs,
  spreadWindowMs,
} from "./schedule.ts";
import {
  createScheduler,
  type Scheduler,
  type SchedulerOptions,
} from "./scheduler.ts";

const byText = (a: string, b: string) => a.localeCompare(b);

/** Resolves once this holds, however slow the database; what never comes ends at the test's own timeout. */
async function until(holds: () => boolean | Promise<boolean>) {
  do {
    // Before the first look too, so what the last answer let run has run.
    // biome-ignore lint/performance/noAwaitInLoops: looks again until it holds
    await Bun.sleep(1);
  } while (!(await holds()));
}

const key = await scratchInstallKey();

/** How the local target answers: "slow" after a delay, "held" only once the test releases it. */
type Mode = "ok" | "error" | "slow" | "held";

interface Harness {
  advance: (ms: number) => void;
  count: (monitorId: string) => Promise<number>;
  events: MonitorEvent[];
  io: LiveIo;
  location: DatabaseLocation;
  monotonic: () => number;
  port: number;
  /** Whether the channel's receiver refuses. */
  refuseHook: (refuses: boolean) => void;
  /** Lets the held requests answer, those still on their way included, so the check in flight settles. */
  release: () => void;
  /** The request headers the local target got, in order. */
  seen: Headers[];
  /** Sets how the target answers; a slow answer takes `slowMs`, past any degraded threshold under it. */
  setMode: (mode: Mode, slowMs?: number) => void;
  /** Sets the machine's clock on or back by this much, while no time passes. */
  step: (ms: number) => void;
  storage: Storage;
}

let open:
  | {
      cleanup: () => Promise<void>;
      server: Bun.Server<undefined>;
      storage: Storage;
    }
  | undefined;

/** A local target whose answer the test flips, the open storage, and the live I/O on a clock the test moves. */
async function harness(
  options: OpenStorageOptions = {},
  // A fixed base, so time moves only when the test advances it; the checks and the storage share it.
  base = Date.now()
): Promise<Harness> {
  let offset = 0;
  /** How far the machine's clock was set from the time that passed. */
  let set = 0;
  const now = () => base + offset + set;
  const scratch = await scratchDatabase({ migrated: true });
  const opened = await openStorage(scratch.location, { ...options, now });
  if (!opened.ok) {
    throw new Error(opened.message);
  }
  let mode: Mode = "ok";
  let hookRefuses = false;
  let slow = 0;
  const hold = Promise.withResolvers<undefined>();
  const seen: Headers[] = [];
  const server = Bun.serve({
    fetch: async (request) => {
      seen.push(request.headers);
      if (mode === "slow") {
        offset += slow;
      }
      if (mode === "held") {
        await hold.promise;
      }
      // The channel's receiver answers while the monitors' target fails.
      const failing =
        new URL(request.url).pathname === "/hook"
          ? hookRefuses
          : mode === "error";
      return new Response(failing ? "error" : "hello", {
        status: failing ? 500 : 200,
      });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  open = { cleanup: scratch.cleanup, server, storage: opened.storage };
  if (server.port === undefined) {
    throw new Error("the local target has no port");
  }
  const { port } = server;
  const live = liveIo();
  const io: LiveIo = {
    ...live,
    now,
    sleep: () => Promise.resolve(),
  };
  return {
    advance: (ms) => {
      offset += ms;
    },
    count: async (monitorId) =>
      (await opened.storage.checks.range(monitorId, 0, Number.MAX_SAFE_INTEGER))
        .length,
    events: [],
    io,
    location: scratch.location,
    // The base too, so a tick's time on it reads as the time of day until the clock is set.
    monotonic: () => base + offset,
    port,
    release: () => hold.resolve(undefined),
    seen,
    refuseHook: (refuses) => {
      hookRefuses = refuses;
    },
    setMode: (next, slowMs = 10) => {
      mode = next;
      slow = slowMs;
    },
    step: (ms) => {
      set += ms;
    },
    storage: opened.storage,
  };
}

async function closeOpen() {
  if (open) {
    await open.server.stop(true);
    await open.storage.close();
    await open.cleanup();
    open = undefined;
  }
}

afterEach(closeOpen);

/** A fetch for a monitor of an address that is not served here: it answers at once, so a check never waits on the network and waiting for the scheduler waits only for what the test is about. */
const answersAtOnce = (() =>
  Promise.resolve(new Response("hello"))) as unknown as typeof fetch;

/** A fetch for a receiver that refuses whatever it is sent. */
const refusing = Object.assign(
  () => Promise.resolve(new Response("", { status: 404 })),
  { preconnect: () => undefined }
);

const http = (port: number, path = "/"): HttpConfig => ({
  assertions: [{ codes: ["2xx"], kind: "status" }],
  captureMode: "off",
  followRedirects: true,
  ignoreTlsErrors: false,
  method: "GET",
  type: "http",
  url: `http://127.0.0.1:${port}${path}`,
});

const input = (
  name: string,
  config: MonitorInput["config"],
  overrides: Partial<MonitorInput> = {}
): MonitorInput => ({
  config,
  intervalMs: 20_000,
  name,
  retries: 1,
  channels: [],
  events: [...monitorEventKinds],
  tags: [],
  timeoutMs: 5000,
  ...overrides,
});

/** The three monitors of the plan's "done when": two HTTP and one TCP, all at the local target. */
async function threeMonitors(h: Harness) {
  const site = await h.storage.monitors.create(input("Site", http(h.port)));
  const body = await h.storage.monitors.create(
    input("Body", {
      ...http(h.port, "/status"),
      assertions: [
        { codes: ["2xx"], kind: "status" },
        { kind: "body_contains", text: "hello" },
      ],
    })
  );
  const port = await h.storage.monitors.create(
    input("Port", { host: "127.0.0.1", port: h.port, type: "tcp" })
  );
  return { body, port, site };
}

function scheduler(h: Harness, options: Partial<SchedulerOptions> = {}) {
  return createScheduler(h.storage, h.io, {
    installKey: key,
    monotonic: h.monotonic,
    onEvent: (event) => h.events.push(event),
    // The five-minute refresh has its own tests; the counts of the others stay exact across long advances.
    refreshPeriodMs: Number.POSITIVE_INFINITY,
    ...options,
  });
}

/** Leaves these monitors' stored settings in a shape no version has. */
async function unreadable(h: Harness, ...ids: string[]) {
  for (const id of ids) {
    // biome-ignore lint/performance/noAwaitInLoops: one row after another
    await runSql(h.location, "UPDATE monitors SET config = ? WHERE id = ?", [
      '{"type":"ping"}',
      id,
    ]);
  }
}

describe("the scheduler over three monitors and a local target", () => {
  test("first runs are spread over the window after boot, then each monitor runs once per interval", async () => {
    const h = await harness();
    const { body, port, site } = await threeMonitors(h);
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    expect(await h.count(site.id)).toBe(1);
    expect(await h.count(body.id)).toBe(0);
    expect(await h.count(port.id)).toBe(0);
    h.advance(spreadWindowMs);
    await s.tick();
    await s.idle();
    // Site was due again at 20 s; Body at 10 s and Port at 20 s ran their first.
    expect(await h.count(site.id)).toBe(2);
    expect(await h.count(body.id)).toBe(1);
    expect(await h.count(port.id)).toBe(1);
    h.advance(20_000);
    await s.tick();
    await s.idle();
    expect(await h.count(site.id)).toBe(3);
    expect(await h.count(body.id)).toBe(2);
    expect(await h.count(port.id)).toBe(2);
    for (const check of await h.storage.checks.latest()) {
      expect(check.result).toBe("up");
      expect(check.reason).toBe(reasons.ok);
    }
  });

  test("an outage opens on the first confirmed down check and closes on the first recovered one; the counter moves on each transition and on every failing check while down", async () => {
    const h = await harness();
    const { body, port, site } = await threeMonitors(h);
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    h.advance(spreadWindowMs);
    await s.tick();
    await s.idle();
    const c0 = await h.storage.changeCounter();
    h.setMode("error");
    h.advance(20_000);
    await s.tick();
    await s.idle();
    const ongoing = await h.storage.outages.ongoing();
    const byId = (a: string, b: string) => a.localeCompare(b);
    expect(ongoing.map((o) => o.monitorId).toSorted(byId)).toEqual(
      [body.id, site.id].toSorted(byId)
    );
    for (const outage of ongoing) {
      expect(outage.reason).toBe(reasons.unexpected_status);
      expect(outage.endedAt).toBeUndefined();
    }
    const down = (await h.storage.checks.latest()).filter(
      (c) => c.monitorId !== port.id
    );
    expect(down.map((c) => c.result)).toEqual(["down", "down"]);
    expect(down.map((c) => c.attempts)).toEqual([2, 2]);
    const byTime = (a: number, b: number) => a - b;
    expect(ongoing.map((o) => o.startedAt).toSorted(byTime)).toEqual(
      down.map((c) => c.startedAt).toSorted(byTime)
    );
    expect(await h.storage.changeCounter()).toBe(c0 + 2);
    expect(h.events.map((e) => e.kind)).toEqual(["down", "down"]);

    h.advance(20_000);
    await s.tick();
    await s.idle();
    expect(await h.storage.outages.ongoing()).toEqual(ongoing);
    expect(await h.storage.changeCounter()).toBe(c0 + 4);
    expect(h.events).toHaveLength(2);

    h.setMode("ok");
    h.advance(20_000);
    await s.tick();
    await s.idle();
    expect(await h.storage.outages.ongoing()).toEqual([]);
    const [closed] = await h.storage.outages.list(site.id);
    const [latest] = await h.storage.checks
      .range(site.id, closed?.startedAt ?? 0, Number.MAX_SAFE_INTEGER)
      .then((rows) => rows.slice(-1));
    expect(closed?.endedAt).toBe(latest?.startedAt);
    expect(await h.storage.changeCounter()).toBe(c0 + 6);
    expect(h.events.slice(2).map((e) => e.kind)).toEqual([
      "recovered",
      "recovered",
    ]);
    expect(h.events[2]).toMatchObject({ reason: reasons.ok });
  });

  test("a degraded check is a success: it starts degraded, opens no outage, and closes one that is open", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { degradedMs: 1 })
    );
    const s = scheduler(h);
    h.setMode("slow");
    await s.tick();
    await s.idle();
    const c0 = await h.storage.changeCounter();
    expect((await h.storage.checks.latest())[0]?.result).toBe("degraded");
    expect(await h.storage.outages.ongoing()).toEqual([]);
    expect(h.events.map((e) => e.kind)).toEqual(["degraded_started"]);

    h.advance(20_000);
    await s.tick();
    await s.idle();
    expect(await h.storage.changeCounter()).toBe(c0);
    expect(h.events).toHaveLength(1);

    h.setMode("error");
    h.advance(20_000);
    await s.tick();
    await s.idle();
    expect((await h.storage.outages.ongoing()).map((o) => o.monitorId)).toEqual(
      [id]
    );
    // Down alone speaks for a degraded monitor going down.
    expect(h.events.slice(1).map((e) => e.kind)).toEqual(["down"]);

    h.setMode("slow");
    h.advance(20_000);
    await s.tick();
    await s.idle();
    expect(await h.storage.outages.ongoing()).toEqual([]);
    expect(h.events.slice(2).map((e) => e.kind)).toEqual([
      "recovered",
      "degraded_started",
    ]);
    expect(await h.storage.changeCounter()).toBe(c0 + 2);
  });

  test("a paused monitor runs no check and pausing closes its outage at the pause time; a resumed one runs at once", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    h.setMode("error");
    await s.tick();
    await s.idle();
    expect(await h.storage.outages.ongoing()).toHaveLength(1);
    h.advance(1000);
    expect(await pauseMonitors(h.storage, [id])).toEqual({
      count: 1,
      ok: true,
    });
    expect((await h.storage.outages.list(id))[0]?.endedAt).toBe(h.io.now());
    h.advance(20_000);
    await s.tick();
    await s.idle();
    h.advance(20_000);
    await s.tick();
    await s.idle();
    expect(await h.count(id)).toBe(1);

    await h.storage.monitors.resume([id]);
    await h.storage.bump();
    await s.tick();
    await s.idle();
    expect(await h.count(id)).toBe(2);
    expect(await h.storage.outages.list(id)).toHaveLength(2);
  });

  test("a pause with an end runs no check before it, and the monitor is checked again once it comes", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    const tick = async () => {
      await s.tick();
      await s.idle();
    };
    await tick();
    await pauseMonitors(h.storage, [id], 1_800_000);
    h.advance(1_799_999);
    await tick();
    await tick();
    expect(await h.count(id)).toBe(1);
    h.advance(1);
    await tick();
    // The resume moved the change counter, so the next tick reads the monitor as running.
    await tick();
    expect((await h.storage.monitors.find(id))?.paused).toBe(false);
    expect(await h.count(id)).toBe(2);
  });

  test("a monitor the operator creates runs at the next tick, and the monitors are re-read only when the operator changed something", async () => {
    const h = await harness();
    await h.storage.monitors.create(input("Site", http(h.port)));
    const list = spyOn(h.storage.monitors, "listSealed");
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    expect(list).toHaveBeenCalledTimes(1);
    h.setMode("error");
    h.advance(20_000);
    await s.tick();
    await s.idle();
    h.advance(20_000);
    await s.tick();
    await s.idle();
    // Two own bumps (the down transition, a failing check while down) are not the operator's.
    expect(list).toHaveBeenCalledTimes(1);

    const created = await createMonitor(
      h.storage,
      key,
      input("API", http(h.port))
    );
    if (!created.ok) {
      throw new Error(created.reason);
    }
    await s.tick();
    await s.idle();
    expect(list).toHaveBeenCalledTimes(2);
    expect(await h.count(created.monitor.id)).toBe(1);
  });

  test("a monitor with a check in flight is not started again", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    h.setMode("held");
    await s.tick();
    h.advance(60_000);
    await s.tick();
    h.release();
    await s.idle();
    expect(await h.count(id)).toBe(1);
  });

  test("check now runs a check at the next tick, recorded like any other, and the cadence stays where it was", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    expect(await h.count(id)).toBe(1);
    h.advance(5000);
    h.setMode("error");
    expect(s.checkNow(id).answer).toBe("queued");
    await s.tick();
    await s.idle();
    expect(await h.count(id)).toBe(2);
    // Recorded like any check: the down check opened an outage and raised down.
    expect(await h.storage.outages.ongoing()).toHaveLength(1);
    expect(h.events.map((event) => event.kind)).toEqual(["down"]);
    h.setMode("ok");
    h.advance(14_000);
    await s.tick();
    await s.idle();
    expect(await h.count(id)).toBe(2);
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.count(id)).toBe(3);
  });

  test("check now while a check is in flight answers running and starts no second one", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    h.setMode("held");
    await s.tick();
    expect(s.checkNow(id).answer).toBe("running");
    await s.tick();
    h.release();
    await s.idle();
    expect(await h.count(id)).toBe(1);
  });

  test("check now that meets a check in flight asks for no other: only an external alert monitor's call does", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    h.setMode("held");
    await s.tick();
    expect(s.checkNow(id).answer).toBe("running");
    h.release();
    await s.idle();
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.count(id)).toBe(1);
  });

  /** The start times of the monitor's checks, oldest first. */
  async function starts(h: Harness, id: string): Promise<number[]> {
    return (await h.storage.checks.range(id, 0, Number.MAX_SAFE_INTEGER))
      .map((check) => check.startedAt)
      .toSorted((a, b) => a - b);
  }

  test("check now answered queued waits for the check the next tick brings forward, not one that landed before the ask", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    h.advance(5000);
    const asked = s.checkNow(id);
    expect(asked.answer).toBe("queued");
    const [landed] = await starts(h, id);
    expect(askedCheckLanded(landed, asked.from)).toBe(false);
    h.advance(1000);
    await s.tick();
    await s.idle();
    const [, brought] = await starts(h, id);
    expect(askedCheckLanded(brought, asked.from)).toBe(true);
  });

  test("check now asked while a tick that read its time before the ask is under way waits for the check that tick brings forward", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    h.advance(5000);
    const ticking = s.tick();
    h.advance(1000);
    const asked = s.checkNow(id);
    expect(asked.answer).toBe("queued");
    await ticking;
    await s.idle();
    const [landed, brought] = await starts(h, id);
    expect(brought).toBeDefined();
    expect(askedCheckLanded(landed, asked.from)).toBe(false);
    expect(askedCheckLanded(brought, asked.from)).toBe(true);
  });

  test("check now answered running waits for the check in flight, not the one before it", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    h.setMode("held");
    h.advance(20_000);
    await s.tick();
    // The ask arrives a while after the check in flight started.
    h.advance(1000);
    const asked = s.checkNow(id);
    expect(asked.answer).toBe("running");
    h.release();
    await s.idle();
    const [before, inFlight] = await starts(h, id);
    expect(askedCheckLanded(before, asked.from)).toBe(false);
    expect(askedCheckLanded(inFlight, asked.from)).toBe(true);
  });

  test("check now asked for a paused monitor runs nothing", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    await h.storage.monitors.pause([id]);
    await h.storage.bump();
    s.checkNow(id);
    await s.tick();
    await s.idle();
    expect(await h.count(id)).toBe(1);
  });

  test("a heartbeat monitor sends no request, and has no check before its first window closes", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(
      input("Backup", {
        schedule: { everyMs: 3_600_000, kind: "every" },
        type: "heartbeat",
      })
    );
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    h.advance(spreadWindowMs);
    await s.tick();
    await s.idle();
    expect(await h.count(id)).toBe(0);
    expect(h.seen).toEqual([]);
  });

  test("a due check that has not started: the scheduler says how late it is, until it runs", async () => {
    const h = await harness();
    await h.storage.monitors.create(
      input("Site", http(h.port), { intervalMs: 60_000 })
    );
    const s = scheduler(h);
    expect(s.overdueMs()).toBeUndefined();
    await s.tick();
    await s.idle();
    expect(s.overdueMs()).toBe(0);
    h.advance(90_000);
    expect(s.overdueMs()).toBe(30_000);
    await s.tick();
    await s.idle();
    expect(s.overdueMs()).toBe(0);
  });

  test("a window that waits for its running job past its end: no check is late", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(
      input("Backup", {
        graceMs: 60_000,
        maxRunMs: 7_200_000,
        schedule: { everyMs: 600_000, kind: "every" },
        type: "heartbeat",
      })
    );
    const token = (await h.storage.monitors.heartbeatTokenOf(id)) ?? "";
    h.advance(1000);
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    await h.storage.heartbeats.start(token, h.io.now());
    h.advance(3_600_000);
    await s.tick();
    await s.idle();
    expect(await h.storage.outages.ongoing()).toEqual([]);
    expect(s.overdueMs()).toBe(0);
    h.advance(3_600_000);
    await s.tick();
    await s.idle();
    expect(await h.storage.outages.ongoing()).toHaveLength(1);
  });

  test("the tick records its time, and the watchdog asks the entry to exit once the last tick is five minutes old", async () => {
    const h = await harness();
    const stale: number[] = [];
    const s = scheduler(h, { onStale: (since) => stale.push(since) });
    expect(s.lastTickAt()).toBeUndefined();
    const before = h.io.now();
    await s.tick();
    expect(s.lastTickAt()).toBe(before);
    h.advance(exitAfterMs - 1);
    s.watch();
    expect(stale).toEqual([]);
    h.advance(1);
    s.watch();
    expect(stale).toEqual([exitAfterMs]);
  });

  test("stopping drops a check still in flight", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    h.setMode("held");
    await s.tick();
    await s.stop();
    h.release();
    await s.idle();
    expect(await h.count(id)).toBe(0);
    expect(await h.storage.outages.ongoing()).toEqual([]);
  });

  test("a monitor this version cannot read, at boot: set aside, and every other monitor is checked", async () => {
    const h = await harness();
    const site = await h.storage.monitors.create(input("Site", http(h.port)));
    const api = await h.storage.monitors.create(input("API", http(h.port)));
    await unreadable(h, api.id);
    const s = scheduler(h);
    for (let ticks = 0; ticks < 3; ticks += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other, as the scheduler runs
      await s.tick();
      await s.idle();
      h.advance(20_000);
    }
    expect(await h.count(site.id)).toBe(3);
    expect(await h.count(api.id)).toBe(0);
  });

  test.each([
    ["interval_ms", "often"],
    ["interval_ms", -5],
    ["interval_ms", 1.5],
    ["interval_ms", 9e300],
    ["timeout_ms", -5],
    ["timeout_ms", 9e300],
  ])(
    "%s of %p after a restart: never up, told once, checked again once saved",
    async (column, value) => {
      const h = await harness();
      const channel = await webhookChannel(h);
      const site = input("Site", http(h.port), { channels: [channel] });
      const { id } = await h.storage.monitors.create(site);
      const first = scheduler(h);
      await first.tick();
      await first.idle();
      await first.stop();
      const damage = runSql(
        h.location,
        `UPDATE monitors SET ${column} = ? WHERE id = ?`,
        [value, id]
      );
      if (h.location.backend === "postgres" && value !== -5) {
        // An integer column rounds a fraction there, and refuses text and a number past its size.
        await (value === 1.5 ? damage : expect(damage).rejects.toThrow());
        return;
      }
      await damage;
      const s = scheduler(h);
      const step = async () => {
        h.advance(60_000);
        await s.tick();
        await s.idle();
        const list = await readMonitorStates(h.storage, h.io.now());
        return list.ok && list.monitors.map(({ state }) => state);
      };
      await step();
      expect(await step()).toEqual([null]);
      expect(await h.count(id)).toBe(1);
      expect(
        (await queuedFor(h, channel)).map(({ payload }) => payload.type)
      ).toEqual(["monitor.unreadable"]);
      await h.storage.monitors.update(id, site);
      await h.storage.bump();
      expect(await step()).toEqual(["up"]);
    }
  );

  test("a monitor that cannot be read any more: no longer checked, and checked again once it can be", async () => {
    const h = await harness();
    const api = await h.storage.monitors.create(input("API", http(h.port)));
    const s = scheduler(h);
    const step = async () => {
      h.advance(20_000);
      await s.tick();
      await s.idle();
      return h.count(api.id);
    };
    await s.tick();
    await s.idle();
    expect(await step()).toBe(2);
    await unreadable(h, api.id);
    await h.storage.bump();
    expect(await step()).toBe(2);
    await h.storage.monitors.update(api.id, input("API", http(h.port)));
    await h.storage.bump();
    expect(await step()).toBe(3);
  });

  test("a damaged monitor repaired through its form: its next outage still notifies", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("API", http(h.port), {
        channels: [channel],
        events: ["down"],
        retries: 0,
      })
    );
    await unreadable(h, id);
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    const read = await readMonitorForm(h.storage, key, id, undefined);
    if (!(read.ok && read.monitor)) {
      throw new Error("the form did not open");
    }
    // What the form posts: what it read, but for the part the operator typed again.
    const { channels, events } = read.monitor;
    const repaired = input("API", http(h.port), {
      channels,
      events,
      retries: 0,
    });
    expect((await editMonitor(h.storage, key, id, repaired)).ok).toBe(true);
    h.setMode("error");
    h.advance(20_000);
    await s.tick();
    await s.idle();
    expect(
      (await queuedFor(h, channel)).map(({ payload }) => payload.type)
    ).toEqual(["monitor.unreadable", "monitor.readable", "monitor.down"]);
  });

  test("a monitor that cannot be read: its channels are told once, and again when it can be", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const api = input("API", http(h.port), { channels: [channel] });
    const { id } = await h.storage.monitors.create(api);
    const paused = await h.storage.monitors.create(api);
    await h.storage.monitors.pause([paused.id]);
    await unreadable(h, id, paused.id);
    const s = scheduler(h);
    const told = async () => {
      await h.storage.bump();
      h.advance(20_000);
      await s.tick();
      await s.idle();
      return (await queuedFor(h, channel)).map(({ payload }) => payload);
    };
    await told();
    expect(await told()).toEqual([
      expect.objectContaining({
        data: { monitor: expect.objectContaining({ id, name: "API" }) },
        type: "monitor.unreadable",
      }),
    ]);
    await h.storage.monitors.update(id, api);
    expect((await told()).map(({ type }) => type)).toEqual([
      "monitor.unreadable",
      "monitor.readable",
    ]);
  });

  test("a monitors read that fails is tried again on the next tick, and the first read that succeeds still spreads the first runs", async () => {
    const h = await harness();
    const site = await h.storage.monitors.create(input("Site", http(h.port)));
    const api = await h.storage.monitors.create(input("API", http(h.port)));
    let failures = 1;
    const s = createScheduler(
      {
        ...h.storage,
        monitors: {
          ...h.storage.monitors,
          listSealed: () => {
            if (failures > 0) {
              failures -= 1;
              return Promise.reject(new Error("database blip"));
            }
            return h.storage.monitors.listSealed();
          },
        },
      },
      h.io,
      { installKey: key, monotonic: h.monotonic }
    );
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await s.tick();
      await s.idle();
      expect(await h.count(site.id)).toBe(0);
      await s.tick();
      await s.idle();
    } finally {
      stderr.mockRestore();
    }
    // The spread: Site at once, API half a window later, never both at once.
    expect(await h.count(site.id)).toBe(1);
    expect(await h.count(api.id)).toBe(0);
    h.advance(spreadWindowMs / 2);
    await s.tick();
    await s.idle();
    expect(await h.count(api.id)).toBe(1);
  });

  test("a read that fails after a change: tried again on the next tick, so the change is not missed", async () => {
    const h = await harness();
    let fails = false;
    const listSealed = () => {
      const blip = fails;
      fails = false;
      return blip
        ? Promise.reject(new Error("database blip"))
        : h.storage.monitors.listSealed();
    };
    const monitors = { ...h.storage.monitors, listSealed };
    const s = createScheduler({ ...h.storage, monitors }, h.io, {
      installKey: key,
      monotonic: h.monotonic,
    });
    await s.tick();
    const site = await h.storage.monitors.create(input("Site", http(h.port)));
    await h.storage.bump();
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      fails = true;
      await s.tick();
      expect(fails).toBe(false);
      await s.tick();
      await s.idle();
    } finally {
      stderr.mockRestore();
    }
    expect(await h.count(site.id)).toBe(1);
  });

  test("a check that outlives a pause and a resume opens no outage over the paused time", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    // The check's request is held until the pause, the resume and the bump are done.
    const requested = Promise.withResolvers<undefined>();
    const reply = Promise.withResolvers<undefined>();
    const held = ((resource: string | URL | Request, init?: RequestInit) => {
      requested.resolve(undefined);
      return reply.promise.then(() => h.io.fetch(resource, init));
    }) as typeof fetch;
    const s = scheduler({ ...h, io: { ...h.io, fetch: held } });
    h.setMode("error");
    await s.tick();
    await requested.promise;
    // The pause lands one millisecond after the check's start.
    h.advance(1);
    // The check is in flight; the operator pauses and resumes before it settles down.
    await pauseMonitors(h.storage, [id]);
    await h.storage.monitors.resume([id]);
    await h.storage.bump();
    reply.resolve(undefined);
    await s.idle();
    expect((await h.storage.checks.latest())[0]?.result).toBe("down");
    expect(await h.storage.outages.ongoing()).toEqual([]);
    // The next check, started after the resume, speaks for the monitor and opens the outage.
    h.setMode("error");
    h.advance(20_000);
    await s.tick();
    await s.idle();
    const [outage] = await h.storage.outages.ongoing();
    expect(outage?.startedAt).toBe(
      (await h.storage.checks.latest())[0]?.startedAt
    );
  });

  test("stopping waits for a settlement already under way, so no write lands after the storage closes", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const recording = Promise.withResolvers<undefined>();
    const s = createScheduler(
      {
        ...h.storage,
        checks: {
          ...h.storage.checks,
          record: async (outcome) => {
            recording.resolve(undefined);
            await Bun.sleep(100);
            await h.storage.checks.record(outcome);
          },
        },
      },
      h.io,
      { installKey: key, monotonic: h.monotonic }
    );
    h.setMode("error");
    await s.tick();
    await recording.promise;
    await s.stop();
    expect(await h.count(id)).toBe(1);
    expect(await h.storage.outages.ongoing()).toHaveLength(1);
  });

  test("stopping while the database refuses a check's row waits for it and ends as any stop does", async () => {
    const h = await harness();
    await h.storage.monitors.create(input("Site", http(h.port)));
    const recording = Promise.withResolvers<undefined>();
    const s = createScheduler(
      {
        ...h.storage,
        checks: {
          ...h.storage.checks,
          record: async () => {
            recording.resolve(undefined);
            await Bun.sleep(20);
            throw new Error("refused");
          },
        },
      },
      h.io,
      { installKey: key, monotonic: h.monotonic }
    );
    const logged = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await s.tick();
      await recording.promise;
      await s.stop();
      expect(String(logged.mock.calls[0]?.[0])).toContain("refused");
    } finally {
      logged.mockRestore();
    }
  });

  test("a certificate read that ends after stop writes no record", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(
      input("Site", {
        ...http(h.port),
        tlsExpiryDays: 14,
        url: "https://example.test/",
      })
    );
    const reading = Promise.withResolvers<undefined>();
    const read = Promise.withResolvers<undefined>();
    const s = createScheduler(
      h.storage,
      {
        ...h.io,
        fetch: answersAtOnce,
        readTls: async () => {
          reading.resolve(undefined);
          await read.promise;
          return {
            fingerprint256: "AA:BB",
            issuer: { CN: "issuer" },
            subject: { CN: "example.test" },
            valid_from: "Jan  1 00:00:00 2026 GMT",
            valid_to: "Jan  1 00:00:00 2027 GMT",
          };
        },
      },
      { installKey: key, monotonic: h.monotonic }
    );
    await s.tick();
    await reading.promise;
    await s.stop();
    read.resolve(undefined);
    await s.idle();
    expect(await h.storage.certificates.find(id)).toBeUndefined();
  });

  test("the certificate reader's pass stores the record it read, and waiting for the scheduler waits for the pass", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(
      input("Site", {
        ...http(h.port),
        tlsExpiryDays: 14,
        url: "https://example.test/",
      })
    );
    const s = createScheduler(
      h.storage,
      {
        ...h.io,
        fetch: answersAtOnce,
        readTls: async () => {
          await Bun.sleep(30);
          return {
            fingerprint256: "AA:BB",
            issuer: { CN: "issuer" },
            subject: { CN: "example.test" },
            valid_from: "Jan  1 00:00:00 2026 GMT",
            valid_to: "Jan  1 00:00:00 2027 GMT",
          };
        },
      },
      { installKey: key, monotonic: h.monotonic }
    );
    await s.tick();
    await s.idle();
    expect(await h.storage.certificates.find(id)).toMatchObject({
      fingerprint: "AA:BB",
      monitorId: id,
    });
    await s.stop();
  });

  test("stopping waits for a certificate record write already under way, so it lands before the storage closes", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(
      input("Site", {
        ...http(h.port),
        tlsExpiryDays: 14,
        url: "https://example.test/",
      })
    );
    const writing = Promise.withResolvers<undefined>();
    let landed = false;
    const s = createScheduler(
      {
        ...h.storage,
        certificates: {
          ...h.storage.certificates,
          replace: async (record) => {
            writing.resolve(undefined);
            await Bun.sleep(60);
            await h.storage.certificates.replace(record);
            landed = true;
          },
        },
      },
      {
        ...h.io,
        fetch: answersAtOnce,
        readTls: () =>
          Promise.resolve({
            fingerprint256: "AA:BB",
            issuer: { CN: "issuer" },
            subject: { CN: "example.test" },
            valid_from: "Jan  1 00:00:00 2026 GMT",
            valid_to: "Jan  1 00:00:00 2027 GMT",
          }),
      },
      { installKey: key, monotonic: h.monotonic }
    );
    await s.tick();
    await writing.promise;
    await s.stop();
    expect(landed).toBe(true);
    expect(await h.storage.certificates.find(id)).toMatchObject({
      fingerprint: "AA:BB",
    });
  });

  test("a latest-checks read that fails at boot is tried again before any check starts, so a restart never repeats a degraded event", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { degradedMs: 1 })
    );
    await h.storage.checks.record({
      capture: undefined,
      check: {
        attempts: 1,
        bytes: 5,
        monitorId: id,
        reason: reasons.ok,
        responseMs: 300,
        result: "degraded",
        startedAt: h.io.now() - 20_000,
        statusCode: 200,
      },
      detail: undefined,
    });
    let failures = 1;
    const s = createScheduler(
      {
        ...h.storage,
        checks: {
          ...h.storage.checks,
          latest: () => {
            if (failures > 0) {
              failures -= 1;
              return Promise.reject(new Error("database blip"));
            }
            return h.storage.checks.latest();
          },
        },
      },
      h.io,
      {
        installKey: key,
        monotonic: h.monotonic,
        onEvent: (event) => h.events.push(event),
      }
    );
    h.setMode("slow");
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await s.tick();
      await s.idle();
      // No check starts until the states are known: one tick's delay, never a repeated event.
      expect(await h.count(id)).toBe(1);
      await s.tick();
      await s.idle();
    } finally {
      stderr.mockRestore();
    }
    expect(await h.count(id)).toBe(2);
    expect((await h.storage.checks.latest())[0]?.result).toBe("degraded");
    expect(h.events).toEqual([]);
  });

  test("a change counter that cannot be read is logged and the tick starts nothing, without throwing", async () => {
    const h = await harness();
    await h.storage.monitors.create(input("Site", http(h.port)));
    const s = createScheduler(
      {
        ...h.storage,
        changeCounter: () => Promise.reject(new Error("database gone")),
      },
      h.io,
      { installKey: key, monotonic: h.monotonic }
    );
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await s.tick();
      await s.idle();
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(String(stderr.mock.calls[0]?.[0])).toContain("change counter");
    } finally {
      stderr.mockRestore();
    }
    expect(await h.storage.checks.latest()).toEqual([]);
    expect(s.lastTickAt()).toBeDefined();
  });

  test("a monitor deleted while its check is in flight is logged by id when the check cannot be recorded, and nothing else stops", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    h.setMode("held");
    await s.tick();
    await h.storage.monitors.remove([id]);
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      h.release();
      await s.idle();
      expect(stderr).toHaveBeenCalledTimes(1);
      // The failed query's own message carries the id among its parameters, so the scheduler's words must name the monitor.
      expect(String(stderr.mock.calls[0]?.[0])).toContain(`monitor ${id}`);
    } finally {
      stderr.mockRestore();
    }
    expect(await h.storage.checks.latest()).toEqual([]);
    expect(await h.storage.outages.ongoing()).toEqual([]);
  });

  test("a check that cannot be recorded logs the monitor and the reason, never the values of its capture", async () => {
    const h = await harness();
    const secret = "s3cret-header-value";
    const dropped = Promise.withResolvers<undefined>();
    const target = Bun.serve({
      fetch: async () => {
        await dropped.promise;
        return new Response("hello", { headers: { "x-trace": secret } });
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      const { id } = await h.storage.monitors.create(
        input("Site", { ...http(target.port ?? 0), captureMode: "always" })
      );
      const s = scheduler(h);
      await s.tick();
      await runSql(h.location, "DROP TABLE captures");
      dropped.resolve(undefined);
      await s.idle();
      const lines = stderr.mock.calls.map((call) => String(call[0]));
      const line = lines.find((text) => text.includes("could not be recorded"));
      expect(line).toContain(id);
      expect(line).not.toContain(secret);
    } finally {
      stderr.mockRestore();
      await target.stop(true);
    }
  });

  test("the certificate reader's pass runs on its own cadence beside the checks, at the period the entry hands in", async () => {
    const h = await harness();
    const list = spyOn(h.storage.certificates, "list");
    // Not the default period, so a pass that ignored the one handed in would run off this cadence.
    const s = scheduler(h, { certificatePeriodMs: 5000 });
    await s.tick();
    await s.idle();
    expect(list).toHaveBeenCalledTimes(1);
    h.advance(4000);
    await s.tick();
    await s.idle();
    expect(list).toHaveBeenCalledTimes(1);
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(list).toHaveBeenCalledTimes(2);
  });

  test("start ticks at once and then every period; stop ends it", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    // Each tick reads the counter once.
    const ticks = spyOn(h.storage, "changeCounter");
    const s = scheduler(h, { tickPeriodMs: 20, watchdogPeriodMs: 20 });
    s.start();
    expect(s.lastTickAt()).toBeDefined();
    await until(() => ticks.mock.calls.length >= 3);
    await s.idle();
    expect(await h.count(id)).toBe(1);
    h.advance(20_000);
    await until(async () => (await h.count(id)) === 2);
    await s.stop();
    const ticked = ticks.mock.calls.length;
    await Bun.sleep(50);
    expect(ticks).toHaveBeenCalledTimes(ticked);
  });
});

describe("many monitors made due at one moment", () => {
  const count = 12;
  const everyone = (monitors: readonly { id: string }[]) =>
    monitors.map(({ id }) => id);
  const doors: [
    string,
    (
      h: Harness,
      s: ReturnType<typeof scheduler>,
      ids: string[]
    ) => Promise<unknown> | undefined,
  ][] = [
    [
      "the clock set on by an hour",
      (h) => {
        // Not a whole number of intervals.
        h.advance(3_607_000);
      },
    ],
    [
      "the wall clock alone set on by an hour",
      (h) => {
        h.step(3_607_000);
      },
    ],
    [
      "the wall clock alone set back by an hour",
      (h) => {
        h.step(-3_607_000);
      },
    ],
    [
      "resumed together",
      async (h, s, ids) => {
        await h.storage.monitors.pause(ids);
        await h.storage.bump();
        await s.tick();
        h.advance(60_000);
        await h.storage.monitors.resume(ids);
        await h.storage.bump();
      },
    ],
    [
      "changed together",
      async (h, _, ids) => {
        await h.storage.monitors.addTag(ids, "shop");
        await h.storage.bump();
      },
    ],
    [
      "changed together every ten seconds for three minutes",
      async (h, s, ids) => {
        for (let round = 0; round < 18; round += 1) {
          // biome-ignore lint/performance/noAwaitInLoops: one change after another
          await (round % 2 === 0
            ? h.storage.monitors.addTag(ids, "shop")
            : h.storage.monitors.removeTag(ids, "shop"));
          await h.storage.bump();
          for (let tick = 0; tick < 10; tick += 1) {
            // biome-ignore lint/performance/noAwaitInLoops: one tick after another
            await s.tick();
            await s.idle();
            h.advance(1000);
          }
        }
      },
    ],
    [
      "asked for a check now together",
      (_, s, ids) => {
        for (const id of ids) {
          s.checkNow(id);
        }
      },
    ],
  ];
  for (const [door, enter] of doors) {
    test(`${door}: spread again within two intervals, none waiting longer than its own`, async () => {
      const h = await harness();
      for (let index = 0; index < count; index += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one monitor after another
        await h.storage.monitors.create(input(`Site ${index}`, http(h.port)));
      }
      const s = scheduler(h);
      /** How many checks each of the next twenty ticks starts, one interval at a tick a second. */
      const interval = async (): Promise<number[]> => {
        const started: number[] = [];
        for (let tick = 0; tick < 20; tick += 1) {
          const before = h.seen.length;
          // biome-ignore lint/performance/noAwaitInLoops: one tick after another
          await s.tick();
          await s.idle();
          started.push(h.seen.length - before);
          h.advance(1000);
        }
        return started;
      };
      await interval();
      await interval();
      const usual = await interval();
      const ids = everyone(await h.storage.monitors.list());
      const before = h.io.now();
      await enter(h, s, ids);
      const entered = h.io.now();
      await interval();
      await interval();
      const after = await interval();
      expect(after.reduce((sum, each) => sum + each, 0)).toBe(count);
      // Those that take new places start a quarter of a second apart.
      expect(Math.max(...after)).toBeLessThanOrEqual(4);
      expect(Math.max(...usual)).toBeLessThan(count / 2);
      // An hour the clock skipped and a pause are no wait: those count from their end.
      const changed = door.startsWith("changed");
      const since = changed ? before - 20_000 : entered;
      for (const id of ids) {
        // biome-ignore lint/performance/noAwaitInLoops: one monitor after another
        const checks = await h.storage.checks.range(id, since, h.io.now());
        const times = checks.map((check) => check.startedAt);
        const from = changed ? times : [entered, ...times];
        const waits = from
          .slice(1)
          .map((at, index) => at - (from[index] ?? at));
        // The tick that finds a check due comes up to a second after.
        expect(Math.max(...waits)).toBeLessThanOrEqual(21_000);
      }
    });
  }
});

describe("many monitors checked every twenty seconds", () => {
  const doors: [string, (h: Harness, make: () => Promise<void>) => unknown][] =
    [
      ["at a start", (_, make) => make()],
      [
        "at a restart",
        async (h, make) => {
          await make();
          const s = scheduler(h);
          await s.tick();
          await s.idle();
          await s.stop();
          h.advance(5000);
        },
      ],
    ];

  async function monitorsMade(h: Harness, count: number): Promise<void> {
    for (let index = 0; index < count; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one monitor after another
      await h.storage.monitors.create(input(`Site ${index}`, http(h.port)));
    }
    await h.storage.bump();
  }

  /** How many checks each second of two intervals starts, at a tick a second. */
  async function startedBy(
    h: Harness,
    s: ReturnType<typeof scheduler>
  ): Promise<number[]> {
    const started: number[] = [];
    for (let tick = 0; tick < 40; tick += 1) {
      const before = h.seen.length;
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await s.tick();
      await s.idle();
      started.push(h.seen.length - before);
      h.advance(1000);
    }
    return started;
  }

  for (const [door, enter] of doors) {
    test(`${door}: each second starts its share, and none waits longer than its interval`, async () => {
      const h = await harness();
      await enter(h, () => monitorsMade(h, 60));
      h.seen.length = 0;
      expect(await startedBy(h, scheduler(h))).toEqual(
        // The first tick finds the first monitor alone.
        [1, ...Array.from({ length: 39 }, () => 3)]
      );
    });
  }

  test("a hundred and twenty made together: each second starts its share, all within the interval", async () => {
    const h = await harness();
    const s = scheduler(h);
    await s.tick();
    await monitorsMade(h, 120);
    const started = await startedBy(h, s);
    expect(Math.max(...started)).toBeLessThanOrEqual(7);
    expect(
      started.slice(0, 21).reduce((sum, each) => sum + each, 0)
    ).toBeGreaterThanOrEqual(120);
  });
});

describe("what a message says the check saw", () => {
  /** The text and the webhook's data that the first two checks of a monitor of the local target send. */
  async function told(h: Harness, monitor: MonitorInput) {
    const received: { data?: unknown; text?: string }[] = [];
    const receiver = Bun.serve({
      fetch: async (request) => {
        received.push(await request.json());
        return new Response("ok");
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    const secrets = {
      secret: newSigningSecret(),
      url: `http://127.0.0.1:${receiver.port}/`,
    };
    const channelOf = async (type: "slack" | "webhook") =>
      (
        await h.storage.channels.create(
          {
            appliesToNew: false,
            config: {},
            locale: "en",
            name: type,
            type,
          },
          await encrypt(key, JSON.stringify(secrets))
        )
      ).id;
    const channels = [await channelOf("slack"), await channelOf("webhook")];
    await h.storage.monitors.create({ ...monitor, channels, retries: 0 });
    const s = scheduler(h);
    try {
      // Two checks, since one slow check is not told, and a tick to send.
      for (const after of [0, 20_000, 0, 0]) {
        h.advance(after);
        // biome-ignore lint/performance/noAwaitInLoops: one tick after another
        await s.tick();
        await s.idle();
      }
    } finally {
      await s.stop();
      await receiver.stop(true);
    }
    // Both bodies have a text, and either may arrive first: only the webhook's has data.
    return {
      data: received.find((body) => body.data)?.data,
      text: received.find((body) => !body.data)?.text,
    };
  }

  test("a slow target over the degraded threshold: the time it took and the threshold", async () => {
    const h = await harness();
    h.setMode("slow", 1250);
    const { data, text } = await told(
      h,
      input("Payments", http(h.port), { degradedMs: 1000 })
    );
    expect(text).toStartWith("Payments is degraded: slow response, 1,250 ms\n");
    expect(text).toContain("Expected: &lt; 1,000 ms\nObserved: 1,250 ms");
    expect(data).toMatchObject({
      limitMs: 1000,
      observedMs: 1250,
      reason: "slow",
    });
  });

  test("a response-time assertion takes a monitor down: the same two times", async () => {
    const h = await harness();
    h.setMode("slow", 1250);
    const assertions = [{ kind: "response_time_under", ms: 1000 }] as const;
    const { data, text } = await told(
      h,
      input("Payments", { ...http(h.port), assertions: [...assertions] })
    );
    expect(text).toStartWith("Payments is down: slow response, 1,250 ms\n");
    expect(text).toContain("Expected: &lt; 1,000 ms\nObserved: 1,250 ms");
    expect(data).toMatchObject({
      limitMs: 1000,
      observedMs: 1250,
      reason: "slow",
    });
  });

  const document = {
    disk: "degraded",
    items: [1, 2],
    load: 9,
  };
  test.each<[Assertion, string, string]>([
    [
      { kind: "body_contains", text: "ready" },
      "Body contains ready",
      JSON.stringify(document),
    ],
    [
      { kind: "body_not_contains", text: "degraded" },
      "Body does not contain degraded",
      JSON.stringify(document),
    ],
    [
      { kind: "header_equals", name: "x-cache", value: "HIT" },
      "Header equals x-cache: HIT",
      "MISS",
    ],
    [
      { kind: "header_equals", name: "x-absent", value: "HIT" },
      "Header equals x-absent: HIT",
      "empty",
    ],
    [
      { kind: "json_equals", path: "disk", value: "ok" },
      "JSON value equals disk = ok",
      "degraded",
    ],
    [
      { kind: "json_equals", path: "queue.depth", value: "0" },
      "JSON value equals queue.depth = 0",
      "empty",
    ],
    [
      { kind: "json_matches", path: "disk", pattern: "^ok$" },
      "JSON value matches disk ~ ^ok$",
      "degraded",
    ],
    [
      { kind: "json_exists", path: "queue.depth" },
      "JSON value exists queue.depth",
      "empty",
    ],
    [
      { comparison: ">", kind: "json_length", path: "items", value: 5 },
      "JSON array length items > 5",
      "2",
    ],
    [
      { comparison: "<", kind: "json_number", path: "load", value: 5 },
      "JSON value load < 5",
      "9",
    ],
    [
      { comparison: "<", kind: "json_number", path: "disk", value: 5 },
      "JSON value disk < 5",
      "degraded",
    ],
    [
      { kind: "json_one_of", path: "disk", values: ["ok", "idle"] },
      "JSON value is one of disk = ok, idle",
      "degraded",
    ],
    [
      { kind: "resolved_ip", ranges: ["10.0.0.0/8"] },
      "Resolved IP in 10.0.0.0/8",
      "127.0.0.1",
    ],
  ])(
    "a failed %o: the message says the rule and what came back",
    async (assertion, rule, observed) => {
      const h = await harness();
      const target = Bun.serve({
        fetch: () =>
          Response.json(document, { headers: { "x-cache": "MISS" } }),
        hostname: "127.0.0.1",
        port: 0,
      });
      try {
        const { data, text } = await told(
          h,
          input("Payments", {
            ...http(target.port ?? 0),
            assertions: [assertion],
          })
        );
        const lines = (text ?? "")
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .split("\n");
        expect(lines).toContain(`Expected: ${rule}`);
        expect(lines).toContain(`Observed: ${observed}`);
        const { kind } = assertion;
        expect(data).toMatchObject({
          assertion: {
            kind,
            ...("name" in assertion && { name: assertion.name }),
            ...("path" in assertion && { path: assertion.path }),
          },
        });
      } finally {
        await target.stop(true);
      }
    }
  );

  test("a pattern that cannot run: the message says what in it", async () => {
    const h = await harness();
    const { data, text } = await told(
      h,
      input("Payments", {
        ...http(h.port),
        assertions: [{ kind: "json_matches", path: "a", pattern: "(?<=a)b" }],
      })
    );
    expect(text).toStartWith(
      "Payments is down: the assertion's pattern is not supported"
    );
    expect(text).toContain("Observed: (?&lt;=");
    expect(data).toMatchObject({ reason: "pattern_unsupported" });
  });

  test("a value that came back empty is said to be empty", async () => {
    const h = await harness();
    const assertions = [
      { kind: "header_equals", name: "x-ready", value: "yes" },
    ] as const;
    const { data, text } = await told(
      h,
      input("Payments", { ...http(h.port), assertions: [...assertions] })
    );
    expect(text).toStartWith("Payments is down: an assertion failed, empty\n");
    expect(text).toContain(
      "Expected: Header equals x-ready: yes\nObserved: empty"
    );
    expect(data).toMatchObject({ expected: "yes", observed: "" });
  });
});

describe("an HTTP monitor's credentials on its scheduled checks", () => {
  const bearer = (token: string): Partial<MonitorInput> => ({
    credentials: { auth: { kind: "bearer", token }, headers: [] },
  });

  /** Runs the first check of every monitor. */
  async function firstChecks(h: Harness, s: ReturnType<typeof scheduler>) {
    await s.tick();
    h.advance(spreadWindowMs);
    await s.tick();
    await s.idle();
  }

  test("the stored credentials are opened with the install key and sent", async () => {
    const h = await harness();
    const created = await createMonitor(
      h.storage,
      key,
      input("API", http(h.port), bearer("tok-1"))
    );
    expect(created.ok).toBe(true);
    const s = scheduler(h, { installKey: key, monotonic: h.monotonic });
    await firstChecks(h, s);
    expect(h.seen.at(-1)?.get("authorization")).toBe("Bearer tok-1");
    await s.stop();
  });

  test("a target that echoes the token it was sent: the message holds it masked and cut", async () => {
    const token = "tok_9f8e7d6c5b4a";
    const h = await harness();
    const echoing = Bun.serve({
      fetch: (request) =>
        Response.json({
          status: `refused ${request.headers.get("authorization")} ${"x".repeat(300)}`,
        }),
      hostname: "127.0.0.1",
      port: 0,
    });
    const received: string[] = [];
    const chat = Bun.serve({
      fetch: async (request) => {
        received.push(await request.text());
        return new Response("ok");
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    try {
      const url = JSON.stringify({ url: `http://127.0.0.1:${chat.port}/` });
      const channel = await h.storage.channels.create(
        {
          appliesToNew: false,
          config: {},
          locale: "en",
          name: "Ops",
          type: "slack",
        },
        await encrypt(key, url)
      );
      await createMonitor(
        h.storage,
        key,
        input(
          "API",
          {
            ...http(echoing.port ?? 0),
            assertions: [{ kind: "json_equals", path: "status", value: "ok" }],
          },
          { ...bearer(token), channels: [channel.id], retries: 0 }
        )
      );
      const s = scheduler(h);
      await s.tick();
      await s.idle();
      await s.tick();
      await s.idle();
      expect(received).toHaveLength(1);
      const text: string = JSON.parse(received[0] ?? "{}").text;
      expect(text).toStartWith("API is down: an assertion failed, refused ");
      expect(text).toContain("Expected: JSON value equals status = ok");
      const observed = text
        .split("\n")
        .find((line) => line.startsWith("Observed: "));
      expect(observed).toContain("[REDACTED]");
      expect(observed?.length).toBe("Observed: ".length + 200);
      expect(text).not.toContain(token);
      await s.stop();
    } finally {
      await echoing.stop(true);
      await chat.stop(true);
    }
  });

  test("a save during the scheduler's read gives the old address no token typed for the new", async () => {
    const h = await harness();
    const at = (host: string, token: string) =>
      input(
        "API",
        { ...http(h.port), url: `http://${host}:${h.port}/` },
        bearer(token)
      );
    const made = await createMonitor(h.storage, key, at("127.0.0.1", "old"));
    const id = made.ok ? made.monitor.id : "";
    const monitors = landingAfterRead(h.storage.monitors, () =>
      editMonitor(h.storage, key, id, at("localhost", "new"))
    );
    const s = createScheduler({ ...h.storage, monitors }, h.io, {
      installKey: key,
      monotonic: h.monotonic,
    });
    await s.tick();
    await s.idle();
    await s.stop();
    expect(h.seen).toHaveLength(1);
    const [sent] = h.seen;
    expect([
      `Bearer old 127.0.0.1:${h.port}`,
      `Bearer new localhost:${h.port}`,
    ]).toContain(`${sent?.get("authorization")} ${sent?.get("host")}`);
  });

  test("a probe asking while the scheduler reads a moved monitor gets no address with the other's token", async () => {
    const h = await harness();
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const at = (name: string) =>
      input(
        "API",
        { ...http(h.port), url: `https://${name}.example.test/` },
        { ...bearer(name), locations: [probe.id], shareCredentials: true }
      );
    const made = await createMonitor(h.storage, key, at("old"));
    const id = made.ok ? made.monitor.id : "";
    const s = scheduler(h);
    await s.tick();
    await editMonitor(h.storage, key, id, at("new"));
    const pairs = new Set<string>();
    let ticked = false;
    const tick = s.tick().then(() => {
      ticked = true;
    });
    while (!ticked) {
      const [assigned] = s.assignmentsOf(probe.id, true)?.monitors ?? [];
      const auth = assigned?.credentials?.auth;
      const token = auth?.kind === "bearer" ? auth.token : "none";
      const { config } = assigned ?? {};
      pairs.add(`${token} ${config?.type === "http" ? config.url : ""}`);
      // biome-ignore lint/performance/noAwaitInLoops: one look per turn of the event loop
      await new Promise((resolve) => setImmediate(resolve));
    }
    await tick;
    await s.stop();
    expect([...pairs].sort(byText)).not.toContain(
      "old https://new.example.test/"
    );
  });

  test("an edit of the credentials is sent from the next tick", async () => {
    const h = await harness();
    const created = await createMonitor(
      h.storage,
      key,
      input("API", http(h.port), bearer("tok-1"))
    );
    if (!created.ok) {
      throw new Error(created.reason);
    }
    const s = scheduler(h, { installKey: key, monotonic: h.monotonic });
    await firstChecks(h, s);
    await editMonitor(
      h.storage,
      key,
      created.monitor.id,
      input("API", http(h.port), bearer("tok-2"))
    );
    h.advance(20_000);
    await s.tick();
    await s.idle();
    expect(h.seen.at(-1)?.get("authorization")).toBe("Bearer tok-2");
    await s.stop();
  });

  test("a monitor that cannot be read: its secret goes to no target and no probe, and is not opened", async () => {
    const h = await harness();
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const api = input("API", http(h.port), {
      ...bearer("old"),
      locations: ["main", probe.id],
      shareCredentials: true,
    });
    const made = await createMonitor(h.storage, key, api);
    const id = made.ok ? made.monitor.id : "";
    const s = scheduler(h, { installKey: key });
    const step = async () => {
      h.advance(20_000);
      await s.tick();
      await s.idle();
    };
    await firstChecks(h, s);
    expect(s.assignmentsOf(probe.id, true)?.monitors).toHaveLength(1);
    const sent = h.seen.length;
    // Sealed with a key the install does not have, so that opening it would be logged.
    const lost = await sealCredentials(await scratchInstallKey(), {
      auth: { kind: "bearer", token: "old" },
      headers: [],
    });
    await runSql(
      h.location,
      "UPDATE monitors SET credentials = ? WHERE id = ?",
      [lost ?? "", id]
    );
    await unreadable(h, id);
    await h.storage.bump();
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await step();
      const logged = stderr.mock.calls.map((call) => String(call[0])).join("");
      expect(logged).toContain("cannot be read");
      expect(logged).not.toContain("credentials");
    } finally {
      stderr.mockRestore();
    }
    expect(h.seen).toHaveLength(sent);
    expect(s.assignmentsOf(probe.id, true)?.monitors).toEqual([]);
    await editMonitor(h.storage, key, id, { ...api, ...bearer("new") });
    await step();
    expect(
      h.seen.slice(sent).map((headers) => headers.get("authorization"))
    ).toEqual(["Bearer new"]);
    await s.stop();
  });

  test("credentials the key cannot open are not sent, the check still runs, and the monitor is named in the log", async () => {
    const h = await harness();
    const created = await createMonitor(
      h.storage,
      await scratchInstallKey(),
      input("API", http(h.port), bearer("tok-1"))
    );
    if (!created.ok) {
      throw new Error(created.reason);
    }
    const s = scheduler(h, { installKey: key, monotonic: h.monotonic });
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await firstChecks(h, s);
      const logged = stderr.mock.calls.map((call) => String(call[0])).join("");
      expect(logged).toContain(created.monitor.id);
      expect(logged).not.toContain("tok-1");
    } finally {
      stderr.mockRestore();
    }
    expect(h.seen.at(-1)?.has("authorization")).toBe(false);
    expect(await h.count(created.monitor.id)).toBe(1);
    await s.stop();
  });
});

describe("heartbeat monitors", () => {
  const everyMinute: MonitorInput["config"] = {
    schedule: { everyMs: 60_000, kind: "every" },
    type: "heartbeat",
  };
  // A period of a minute and the default grace of a fifth: evaluated 72 seconds after the window opens.
  const window = 72_000;

  async function beat(h: Harness, config = everyMinute) {
    const monitor = await h.storage.monitors.create(input("Backup", config));
    const token = await h.storage.monitors.heartbeatTokenOf(monitor.id);
    if (token === undefined) {
      throw new Error("a heartbeat monitor without a token");
    }
    return {
      id: monitor.id,
      fail: (failure: HeartbeatFailure, at = h.io.now()) =>
        h.storage.heartbeats.record(token, at, "203.0.113.7", failure),
      send: (at = h.io.now(), durationMs?: number) =>
        h.storage.heartbeats.record(
          token,
          at,
          "203.0.113.7",
          undefined,
          durationMs
        ),
      start: (at = h.io.now()) => h.storage.heartbeats.start(token, at),
    };
  }

  async function heartbeatCount(h: Harness, id: string): Promise<number> {
    const [row] = await runSql(
      h.location,
      `SELECT count(*) AS n FROM heartbeats WHERE monitor_id = '${id}'`
    );
    return Number(row?.n);
  }

  test("a burst of heartbeats in one window yields one up check", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(0);
    for (let i = 1; i <= 5; i += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: arrivals in order
      await b.send(h.io.now() + i * 1000);
    }
    h.advance(window);
    await s.tick();
    await s.idle();
    const checks = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(checks.map((check) => [check.result, check.reason])).toEqual([
      ["up", reasons.ok],
    ]);
    expect(checks[0]?.responseMs).toBeUndefined();
    expect(h.events).toEqual([]);
  });

  test("a silent period yields one down check with heartbeat late, opens an outage, raises down and moves the counter", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    const c0 = await h.storage.changeCounter();
    h.advance(window - 1000);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(0);
    h.advance(1000);
    await s.tick();
    await s.idle();
    const [check] = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(check?.result).toBe("down");
    expect(check?.reason).toBe(reasons.heartbeat_late);
    expect(check?.responseMs).toBeUndefined();
    expect(
      (await h.storage.checks.detail(b.id, check?.startedAt ?? 0))?.params
    ).toEqual({ graceMs: 12_000, reason: "heartbeat_late" });
    expect((await h.storage.outages.ongoing()).map((o) => o.monitorId)).toEqual(
      [b.id]
    );
    expect(h.events.map((event) => event.kind)).toEqual(["down"]);
    expect(await h.storage.changeCounter()).toBeGreaterThan(c0);
  });

  /** A moment as its day and its time, in minutes. */
  const on = (day: number, hours: number, minutes = 0) =>
    (day * 24 + hours) * 60 + minutes;

  /**
   * What was sent and when, in minutes from the midnight the monitor was saved at: a tick each `step`
   * minutes and one a minute after a start, but none, and no call taken in, while Raaqeb is stopped.
   */
  async function overRestarts(
    config: Omit<HeartbeatConfig, "type">,
    calls: readonly number[],
    stops: readonly (readonly [from: number, to: number])[],
    end: number,
    step = 10
  ) {
    const h = await harness();
    await h.storage.settings.set(timeZone, "UTC");
    h.advance(86_400_000 - (h.io.now() % 86_400_000));
    const savedAt = h.io.now();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Backup", { ...config, type: "heartbeat" }, { channels: [channel] })
    );
    const token = (await h.storage.monitors.heartbeatTokenOf(id)) ?? "";
    let s = scheduler(h);
    const times = new Set([
      ...Array.from({ length: end / step + 1 }, (_, index) => index * step),
      ...stops.map(([, to]) => to + 1),
    ]);
    for (const at of [...times].toSorted((one, other) => one - other)) {
      h.advance(savedAt + at * 60_000 - h.io.now());
      if (stops.some(([from]) => from === at)) {
        // biome-ignore lint/performance/noAwaitInLoops: one moment after another
        await s.stop();
        s = scheduler(h);
      }
      if (stops.some(([from, to]) => at >= from && at < to)) {
        continue;
      }
      if (calls.includes(at)) {
        await h.storage.heartbeats.record(token, h.io.now(), "203.0.113.7");
      }
      await s.tick();
      await s.idle();
    }
    await s.stop();
    return (await queuedFor(h, channel)).map(
      ({ payload, queuedAt }): [string, number] => [
        payload.type,
        (queuedAt - savedAt) / 60_000,
      ]
    );
  }

  describe.each([
    ["every 24 hours", { everyMs: 86_400_000, kind: "every" }, 20],
    ["cron at 02:00", { expression: "0 2 * * *", kind: "cron" }, 0],
  ] as const)(
    "a daily job, %s with an hour of grace, over a restart",
    (_kind, schedule, graceEnds) => {
      const sent = (
        calls: readonly number[],
        stops: readonly (readonly [from: number, to: number])[],
        end: number
      ) => overRestarts({ graceMs: 3_600_000, schedule }, calls, stops, end);

      const first = [on(0, 2, 10), on(1, 2, 10)];
      const back = on(3, 2, 10);
      const recovered: [string, number] = ["monitor.recovered", back + 10];

      test("one run missed, a restart inside its grace: told when the grace ends", async () => {
        expect(
          await sent([...first, back], [[on(2, 2, 30), on(2, 2, 40)]], on(3, 6))
        ).toEqual([["monitor.down", on(2, 3, graceEnds)], recovered]);
      });

      test("one run missed, its grace over while Raaqeb is stopped: told a minute after the start", async () => {
        expect(
          await sent([...first, back], [[on(2, 2, 30), on(2, 5)]], on(3, 6))
        ).toEqual([["monitor.down", on(2, 5, 1)], recovered]);
      });

      test("five runs missed in one long stop: told once", async () => {
        expect(await sent(first, [[on(1, 12), on(6, 12)]], on(9, 0))).toEqual([
          ["monitor.down", on(6, 12, 1)],
        ]);
      });

      test("a miss told, then two restarts: not told again", async () => {
        const stops = [on(2, 4), on(3, 1)].map((at) => [at, at + 10] as const);
        expect(await sent(first, stops, on(4, 0))).toEqual([
          ["monitor.down", on(2, 3, graceEnds)],
        ]);
      });

      test("a job that called, then a restart inside its grace: nothing", async () => {
        const calls = [...first, on(2, 2, 10), back, on(4, 1, 50)];
        const stops = [2, 3, 4].map(
          (day) => [on(day, 2, 30), on(day, 2, 40)] as const
        );
        expect(await sent(calls, stops, on(4, 12))).toEqual([]);
      });

      test("a job that calls just before its time, stopped each night as its grace ends: nothing", async () => {
        const nights = [2, 3, 4, 5];
        const calls = nights.map((day) => on(day, 1, 50));
        const stops = nights.map(
          (day) => [on(day, 2, 50), on(day, 3, 10)] as const
        );
        expect(await sent([...first, ...calls], stops, on(5, 12))).toEqual([]);
      });

      test("a call just before its time, a restart in its grace, days after a stop over one: nothing", async () => {
        const calls = [...first, on(2, 2, 10), on(3, 1, 50)];
        const stops = [
          [on(2, 2, 40), on(2, 3, 10)],
          [on(3, 2, 20), on(3, 2, 30)],
        ] as const;
        expect(await sent(calls, stops, on(3, 12))).toEqual([]);
      });

      test("a call just before its time, a restart after it was judged: nothing", async () => {
        const calls = [...first, on(2, 1, 50)];
        const stops = [[on(2, 4), on(2, 4, 10)]] as const;
        expect(await sent(calls, stops, on(2, 23))).toEqual([]);
      });

      test("a job that never called, a restart inside its first grace: told when it ends", async () => {
        const due = schedule.kind === "cron" ? on(0, 3) : on(1, 1);
        expect(await sent([], [[due - 30, due - 20]], due + 60)).toEqual([
          ["monitor.down", due],
        ]);
      });
    }
  );

  test("a cron job with a grace longer than its period, one run missed: told over a restart too", async () => {
    const config = {
      graceMs: 25 * 60_000,
      schedule: { expression: "*/20 * * * *", kind: "cron" },
    } as const;
    // Called for each run from 00:20 on, but for the one of 02:40.
    const calls = [21, 41, 61, 86, 108, 126, 145];
    const told: [string, number][] = [["monitor.down", on(0, 3, 5)]];
    expect(await overRestarts(config, calls, [], 200, 1)).toEqual(told);
    await closeOpen();
    expect(await overRestarts(config, calls, [[164, 165]], 200, 1)).toEqual(
      told
    );
  });

  /** When a job saved at midnight that never calls is told, in seconds; Raaqeb runs from and to these, beside a site it checks. */
  async function deadJobTold(
    schedule: HeartbeatConfig["schedule"],
    graceMs: number | undefined,
    runs: readonly (readonly [from: number, to: number])[]
  ) {
    const h = await harness();
    await h.storage.settings.set(timeZone, "UTC");
    h.advance(86_400_000 - (h.io.now() % 86_400_000));
    const savedAt = h.io.now();
    const channel = await webhookChannel(h);
    await h.storage.monitors.create(input("Site", http(h.port)));
    await h.storage.monitors.create(
      input(
        "Backup",
        { schedule, type: "heartbeat", ...(graceMs && { graceMs }) },
        { channels: [channel] }
      )
    );
    for (const [from, to] of runs) {
      const s = scheduler(h);
      for (let at = from; at < to; at += 1) {
        // The start, each check of the site and the end of a grace; between them nothing is due.
        if (at === from || at % 4 === 0) {
          h.advance(savedAt + at * 1000 - h.io.now());
          // biome-ignore lint/performance/noAwaitInLoops: one moment after another
          await s.tick();
          await s.idle();
        }
      }
      await s.stop();
    }
    return (await queuedFor(h, channel)).map(
      ({ queuedAt }) => (queuedAt - savedAt) / 1000
    );
  }

  test.each([
    [
      "up 50 seconds, down 3",
      [
        [0, 60],
        [63, 113],
        [116, 166],
        [169, 219],
        [222, 272],
      ],
      169,
    ],
    [
      "up 20 seconds, down 5",
      [
        [0, 60],
        [65, 85],
        [90, 110],
        [115, 135],
        [140, 160],
        [165, 185],
        [190, 210],
      ],
      165,
    ],
  ] as const)(
    "a dead job due as Raaqeb stopped, a crash loop, %s: told within two minutes",
    async (_loop, runs, told) => {
      // Due at 60, late at 72; a check of the site from 132 on says an earlier run gave it its minute.
      expect(
        await deadJobTold({ everyMs: 60_000, kind: "every" }, undefined, runs)
      ).toEqual([told]);
    }
  );

  test("a quarterly job down for two months, a restart, then its call: recovered is told once", async () => {
    const hour = 3_600_000;
    const h = await harness({}, Date.UTC(2026, 8, 30, 12));
    await h.storage.settings.set(timeZone, "UTC");
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input(
        "Drill",
        {
          graceMs: hour,
          schedule: { expression: "0 3 1 */3 *", kind: "cron" },
          type: "heartbeat",
        },
        { channels: [channel] }
      )
    );
    const token = (await h.storage.monitors.heartbeatTokenOf(id)) ?? "";
    let s = scheduler(h);
    const live = async (hours: number) => {
      for (let index = 0; index < hours; index += 1) {
        h.advance(hour);
        // biome-ignore lint/performance/noAwaitInLoops: one hour after another
        await s.tick();
        await s.idle();
      }
    };
    await live(24 * 60);
    await s.stop();
    s = scheduler(h);
    await live(2);
    await h.storage.heartbeats.record(token, h.io.now(), "x");
    await live(24 * 20);
    expect(
      (await queuedFor(h, channel)).map(({ payload }) => payload.type)
    ).toEqual(["monitor.down", "monitor.recovered"]);
    await s.stop();
  });

  test("a dead cron job, a restart every 55 seconds: told a minute after its grace", async () => {
    const runs = Array.from(
      { length: 20 },
      (_, index) => [index * 55, (index + 1) * 55] as const
    );
    // Due at 00:10, late at 00:15; the run from 00:15:35 checks the site past 00:16, the next one tells.
    expect(
      await deadJobTold(
        { expression: "10 0 * * *", kind: "cron" },
        300_000,
        runs
      )
    ).toEqual([18 * 55]);
  });

  test("a dead job due just after a start: told when its grace ends, not held", async () => {
    expect(
      await deadJobTold({ everyMs: 60_000, kind: "every" }, undefined, [
        [0, 12],
        [15, 100],
      ])
    ).toEqual([72]);
  });

  test("sixty jobs that call every minute, Raaqeb stopped for ten seconds: none is told late", async () => {
    const h = await harness();
    const jobs = await Promise.all(
      Array.from({ length: 60 }, () => beat(h, everyMinute))
    );
    let s = scheduler(h);
    await s.tick();
    for (let at = 0; at <= 170; at += 1) {
      const up = at < 90 || at >= 100;
      if (at === 90) {
        // biome-ignore lint/performance/noAwaitInLoops: one second after another
        await s.stop();
        s = scheduler(h);
      }
      if (up) {
        await jobs[at % 60]?.send();
      }
      h.advance(1000);
      // Up to the stop only the calls matter; after it, every second does.
      if (up && (at % 10 === 9 || at >= 100)) {
        await s.tick();
        await s.idle();
      }
    }
    expect(
      (await h.storage.checks.latest()).map(({ result }) => result)
    ).toEqual(Array.from({ length: 60 }, () => "up"));
    expect(h.events).toEqual([]);
  });

  test("sixty jobs, Raaqeb stopped for five minutes, one calls while the first tick reads: none is down", async () => {
    const h = await harness();
    const jobs = await Promise.all(
      Array.from({ length: 60 }, () => beat(h, everyMinute))
    );
    const before = scheduler(h);
    await before.tick();
    await Promise.all(jobs.map((job) => job.send()));
    h.advance(window);
    await before.tick();
    await before.idle();
    await before.stop();
    h.advance(5 * 60_000);
    const racing: Storage = {
      ...h.storage,
      heartbeats: {
        ...h.storage.heartbeats,
        latest: async (ids, bound) => {
          await jobs[0]?.send();
          return h.storage.heartbeats.latest(ids, bound);
        },
      },
    };
    const s = scheduler({ ...h, storage: racing });
    await s.tick();
    await s.idle();
    expect(
      (await h.storage.checks.latest()).map(({ result }) => result)
    ).toEqual(Array.from({ length: 60 }, () => "up"));
    expect(h.events).toEqual([]);
  });

  describe("a daily job with an hour of grace", () => {
    const { hour, day } = rollupSpanMs;
    const daily: MonitorInput["config"] = {
      graceMs: hour,
      schedule: { everyMs: day, kind: "every" },
      type: "heartbeat",
    };

    /** The monitor saved at 0 and called at each of these times; answers when it was told down, looking a second before and after each hour and each time in `looks`. */
    async function toldAt(calls: readonly number[], looks: readonly number[]) {
      const h = await harness();
      const b = await beat(h, daily);
      const s = scheduler(h);
      const savedAt = h.io.now();
      const end = Math.max(...looks);
      const times = [
        ...calls,
        ...looks.flatMap((at) => [at - 1000, at + 1000]),
        ...Array.from({ length: Math.ceil(end / hour) }, (_, n) => n * hour),
      ].toSorted((one, other) => one - other);
      for (const at of times) {
        h.advance(savedAt + at - h.io.now());
        if (calls.includes(at)) {
          // biome-ignore lint/performance/noAwaitInLoops: one moment after another
          await b.send();
        }
        await s.tick();
        await s.idle();
      }
      const checks = await h.storage.checks.range(b.id, 0, h.io.now() + 1);
      const late = checks.find(({ result }) => result === "down");
      return late && late.startedAt - savedAt;
    }

    test("no call ever came: late 25 hours after it was saved", async () => {
      const due = day + hour;
      expect(await toldAt([], [due])).toBe(due + 1000);
    });

    test("one call ten minutes after it was saved: late 25 hours after that call", async () => {
      const call = 600_000;
      const due = call + day + hour;
      expect(await toldAt([call], [due, 2 * day + 3 * hour])).toBe(due + 1000);
    });

    test("a call every day, then none: late 25 hours after the last one", async () => {
      const first = 600_000;
      const last = first + 5 * day;
      const calls = [0, 1, 2, 3, 4, 5].map((n) => first + n * day);
      const due = last + day + hour;
      expect(await toldAt(calls, [due, due + 2 * day])).toBe(due + 1000);
    });
  });

  test("a heartbeat while down is evaluated at the next tick: one up check, the outage closes, recovered is raised", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    h.advance(window);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(1);
    await b.send(h.io.now() + 500);
    h.advance(1000);
    await s.tick();
    await s.idle();
    const checks = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(checks.map((check) => check.result)).toEqual(["down", "up"]);
    expect(await h.storage.outages.ongoing()).toEqual([]);
    expect(h.events.map((event) => event.kind)).toEqual(["down", "recovered"]);
    // The next window opens at the recovery: nothing more until a period plus grace later.
    h.advance(window - 1000);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(2);
  });

  test("a heartbeat while up waits for the window's end: no check before it", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    await b.send(h.io.now() + 500);
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(0);
  });

  test("a heartbeat that says the job failed, while up, is evaluated at the next tick: one down check with heartbeat failed, the message as its detail, an outage and a down event", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    const c0 = await h.storage.changeCounter();
    await b.fail({ exitCode: 2, message: "disk full" }, h.io.now() + 500);
    h.advance(1000);
    await s.tick();
    await s.idle();
    const [check] = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(check?.result).toBe("down");
    expect(check?.reason).toBe(reasons.heartbeat_failed);
    const detail = await h.storage.checks.detail(b.id, check?.startedAt ?? 0);
    expect(detail?.params).toEqual({ exitCode: 2, reason: "heartbeat_failed" });
    expect(detail?.error).toBe("disk full");
    expect((await h.storage.outages.ongoing()).map((o) => o.monitorId)).toEqual(
      [b.id]
    );
    expect(h.events.map((event) => event.kind)).toEqual(["down"]);
    expect(await h.storage.changeCounter()).toBeGreaterThan(c0);
  });

  describe("a job that says how long it runs", () => {
    /** One tick, `ms` later. */
    async function later(
      h: Harness,
      s: ReturnType<typeof scheduler>,
      ms: number
    ) {
      h.advance(ms);
      await s.tick();
      await s.idle();
    }

    async function latest(h: Harness, id: string) {
      const [check] = await h.storage.checks.recent(id, 1);
      const detail =
        check && (await h.storage.checks.detail(id, check.startedAt));
      return { check, params: detail?.params };
    }

    test("a job's run is the check's time", async () => {
      const h = await harness();
      const b = await beat(h);
      const s = scheduler(h);
      await later(h, s, 0);
      await b.start();
      h.advance(20_000);
      await b.send();
      await later(h, s, window - 20_000);
      expect((await latest(h, b.id)).check).toMatchObject({
        responseMs: 20_000,
        result: "up",
      });
    });

    test("a job not ended within the grace period is down once, for a reason of its own, and up when it ends", async () => {
      const h = await harness();
      // An hour's period, and ten seconds to end once started.
      const b = await beat(h, {
        graceMs: 10_000,
        schedule: { everyMs: 3_600_000, kind: "every" },
        type: "heartbeat",
      });
      const s = scheduler(h);
      await later(h, s, 0);
      // A start in the boot's own millisecond is this boot's.
      await b.start();
      await later(h, s, 9999);
      expect(await h.count(b.id)).toBe(0);
      await later(h, s, 1);
      const { check, params } = await latest(h, b.id);
      expect(check).toMatchObject({
        reason: reasons.heartbeat_overran,
        result: "down",
      });
      expect(params).toEqual({ limitMs: 10_000, reason: "heartbeat_overran" });
      expect(h.events.map((event) => event.kind)).toEqual(["down"]);
      await later(h, s, 5000);
      expect(await h.count(b.id)).toBe(1);
      await b.send();
      await later(h, s, 1000);
      expect((await latest(h, b.id)).check).toMatchObject({
        responseMs: 15_000,
        result: "up",
      });
      expect(h.events.map((event) => event.kind)).toEqual([
        "down",
        "recovered",
      ]);
    });

    test("a job past its longest run is down, running or ended, and a shorter run recovers it", async () => {
      const h = await harness();
      const b = await beat(h, { ...everyMinute, maxRunMs: 30_000 });
      const s = scheduler(h);
      await later(h, s, 0);
      h.advance(1000);
      await b.start();
      // The longest run is the limit, not the twelve seconds of grace.
      await later(h, s, 20_000);
      expect(await h.count(b.id)).toBe(0);
      await later(h, s, 10_000);
      expect((await latest(h, b.id)).params).toEqual({
        limitMs: 30_000,
        reason: "heartbeat_overran",
      });
      h.advance(1000);
      await b.send();
      // Too long a run is no recovery: it waits for the window's end.
      await later(h, s, 1000);
      expect(await h.count(b.id)).toBe(1);
      await later(h, s, window);
      expect(await latest(h, b.id)).toMatchObject({
        check: { responseMs: 31_000, result: "down" },
        params: {
          limitMs: 30_000,
          observedMs: 31_000,
          reason: "heartbeat_overran",
        },
      });
      await b.send(h.io.now(), 30_000);
      await later(h, s, 1000);
      expect((await latest(h, b.id)).check).toMatchObject({
        responseMs: 30_000,
        result: "up",
      });
    });

    test("a job still within its longest run at the window's end is not late, and is judged when it ends", async () => {
      const h = await harness();
      const b = await beat(h, { ...everyMinute, maxRunMs: 5 * 60_000 });
      const s = scheduler(h);
      await later(h, s, 0);
      h.advance(50_000);
      await b.start();
      await later(h, s, window);
      expect(await h.count(b.id)).toBe(0);
      h.advance(128_000);
      await b.send();
      await later(h, s, 1000);
      expect((await latest(h, b.id)).check).toMatchObject({
        responseMs: 200_000,
        result: "up",
      });
      expect(h.events).toEqual([]);
    });

    test("a run that ended past its longest run downs a monitor that is up at once", async () => {
      const h = await harness();
      const b = await beat(h, { ...everyMinute, maxRunMs: 30_000 });
      const s = scheduler(h);
      await later(h, s, 0);
      await b.send(h.io.now() + 500, 40_000);
      await later(h, s, 1000);
      expect(await latest(h, b.id)).toMatchObject({
        check: { responseMs: 40_000, result: "down" },
        params: {
          limitMs: 30_000,
          observedMs: 40_000,
          reason: "heartbeat_overran",
        },
      });
      expect(h.events.map((event) => event.kind)).toEqual(["down"]);
      // The window that follows does not judge that run again.
      await later(h, s, window);
      expect((await latest(h, b.id)).check?.reason).toBe(
        reasons.heartbeat_late
      );
    });

    test("one that hangs while the monitor is already down adds no check before the window's end", async () => {
      const h = await harness();
      const b = await beat(h);
      const s = scheduler(h);
      await later(h, s, 0);
      await b.fail({ exitCode: 1, message: undefined });
      await later(h, s, 1000);
      expect(await h.count(b.id)).toBe(1);
      await b.start();
      // Past the twelve seconds of grace, short of the window's end.
      await later(h, s, 30_000);
      expect(await h.count(b.id)).toBe(1);
    });

    const minute = 60_000;
    const hour = 60 * minute;
    /** A job that starts at each multiple of `everyMs` and ends `runMs` later, or never when there is none; `loops` runs it again at once. */
    interface Job {
      everyMs: number;
      /** Its first run is the first the monitor hears of. */
      fresh?: boolean;
      loops?: boolean;
      offsetMs?: number;
      runMs?: number;
    }
    type JobConfig = Partial<HeartbeatConfig> &
      Pick<HeartbeatConfig, "schedule">;

    /** Runs the job for `periods` after one heartbeat; answers why the monitor first went down, and how long after the job's first start. */
    async function firstDown(
      config: JobConfig,
      { everyMs, fresh, loops, offsetMs = 0, runMs }: Job,
      periods: number,
      saysStart = true
    ) {
      const h = await harness();
      await h.storage.settings.set(timeZone, "UTC");
      const step = 5 * minute;
      // To the job's next start, less one step.
      h.advance(everyMs - ((h.io.now() - offsetMs) % everyMs) - step);
      const b = await beat(h, { type: "heartbeat", ...config });
      const s = scheduler(h);
      await later(h, s, 0);
      await (fresh || b.send());
      const firstAt = h.io.now() + step;
      const ends: number[] = [];
      for (let at = firstAt; at < firstAt + periods * everyMs; at += step) {
        h.advance(step);
        if (ends[0] === at) {
          ends.shift();
          // biome-ignore lint/performance/noAwaitInLoops: the job's own order
          await b.send();
        }
        if ((at - firstAt) % everyMs === 0) {
          await (saysStart && b.start(loops ? at + 1 : at));
          if (runMs !== undefined) {
            ends.push(at + runMs);
          }
        }
        await later(h, s, 0);
      }
      await s.stop();
      await closeOpen();
      for (const event of h.events) {
        if (event.kind === "down") {
          return [reasonName(event.reason), event.at - firstAt];
        }
      }
    }

    const minutes = (everyMs: number) =>
      ({ everyMs: everyMs * minute, kind: "every" }) as const;
    const cron = (expression: string) =>
      ({ expression, kind: "cron" }) as const;
    const graceMs = 10 * minute;

    test.each<[title: string, JobConfig, Job, periods: number]>([
      [
        "a nightly two-hour job with ten minutes of grace",
        { graceMs, maxRunMs: 3 * hour, schedule: cron("30 2 * * *") },
        {
          everyMs: 24 * hour,
          fresh: true,
          offsetMs: 2.5 * hour,
          runMs: 2 * hour,
        },
        4,
      ],
      [
        "an hourly job that runs into the next one",
        { graceMs, maxRunMs: 2 * hour, schedule: cron("0 * * * *") },
        { everyMs: hour, runMs: 90 * minute },
        12,
      ],
      [
        "a job that runs again as soon as it ends",
        { graceMs, maxRunMs: 30 * minute, schedule: minutes(5) },
        { everyMs: 25 * minute, loops: true, runMs: 25 * minute },
        12,
      ],
    ])("%s is never late", async (_title, config, job, periods) => {
      expect(await firstDown(config, job, periods)).toBeUndefined();
    });

    test.each<
      [
        title: string,
        JobConfig,
        everyMs: number,
        silentMs: number,
        reason: keyof typeof reasons,
        downMs: number,
      ]
    >([
      [
        "every 5 minutes with 10 of grace",
        { graceMs, schedule: minutes(5) },
        5 * minute,
        15 * minute,
        "heartbeat_late",
        15 * minute,
      ],
      [
        "hourly with a longest run of 2 hours",
        { graceMs, maxRunMs: 2 * hour, schedule: cron("0 * * * *") },
        hour,
        70 * minute,
        "heartbeat_late",
        2 * hour,
      ],
      [
        "every 30 minutes with a longest run of 20",
        { graceMs, maxRunMs: 20 * minute, schedule: minutes(30) },
        30 * minute,
        40 * minute,
        "heartbeat_overran",
        20 * minute,
      ],
    ])(
      "a job that starts and never ends, %s, is down by a silent one's time or its first run's",
      async (_title, config, everyMs, silentMs, reason, downMs) => {
        expect(await firstDown(config, { everyMs }, 12, false)).toEqual([
          "heartbeat_late",
          silentMs,
        ]);
        expect(await firstDown(config, { everyMs }, 12)).toEqual([
          reason,
          downMs,
        ]);
        expect(downMs).toBeLessThanOrEqual(
          Math.max(silentMs, config.maxRunMs ?? graceMs)
        );
      }
    );

    test("a job is not called late while its start cannot be read", async () => {
      const h = await harness();
      const b = await beat(h, { ...everyMinute, maxRunMs: 5 * minute });
      const s = scheduler(h);
      await later(h, s, 0);
      h.advance(50_000);
      await b.start();
      const quiet = spyOn(process.stderr, "write").mockImplementation(
        () => true
      );
      const read = spyOn(h.storage.heartbeats, "started").mockRejectedValue(
        new Error("connection lost")
      );
      await later(h, s, window);
      read.mockRestore();
      await later(h, s, 1000);
      quiet.mockRestore();
      expect(h.events).toEqual([]);
      await s.stop();
    });

    test("a start from before a restart is not judged: its end may have come while Raaqeb was stopped", async () => {
      const h = await harness();
      const b = await beat(h);
      await b.start();
      h.advance(1000);
      const s = scheduler(h);
      await later(h, s, 0);
      await later(h, s, 30_000);
      expect(await h.count(b.id)).toBe(0);
    });
  });

  test("the failing heartbeat is not the next window's, so the monitor is not judged on it twice", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    await b.fail({ exitCode: 1, message: undefined }, h.io.now() + 500);
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(1);
    // The window that follows holds no heartbeat of its own: its check is the silence, not the failure again.
    h.advance(window);
    await s.tick();
    await s.idle();
    const checks = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(checks.map((check) => check.reason)).toEqual([
      reasons.heartbeat_failed,
      reasons.heartbeat_late,
    ]);
  });

  test("another failure while down waits for the window's end: no check before it, then one down check with heartbeat failed", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    await b.fail({ exitCode: 1, message: "first" }, h.io.now() + 500);
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(1);
    await b.fail({ exitCode: 3, message: "second" }, h.io.now() + 500);
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(1);
    h.advance(window);
    await s.tick();
    await s.idle();
    const checks = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(checks.map((check) => [check.result, check.reason])).toEqual([
      ["down", reasons.heartbeat_failed],
      ["down", reasons.heartbeat_failed],
    ]);
    expect(
      (await h.storage.checks.detail(b.id, checks[1]?.startedAt ?? 0))?.error
    ).toBe("second");
    expect(h.events.map((event) => event.kind)).toEqual(["down"]);
  });

  test("a failure then an ok heartbeat before the tick still opens the outage, with the failure's message, and the ok heartbeat recovers it at the next tick", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    await b.fail({ exitCode: 1, message: "x" }, h.io.now() + 400);
    await b.send(h.io.now() + 500);
    h.advance(1000);
    await s.tick();
    await s.idle();
    const [down] = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(down?.reason).toBe(reasons.heartbeat_failed);
    expect(
      (await h.storage.checks.detail(b.id, down?.startedAt ?? 0))?.error
    ).toBe("x");
    expect(h.events.map((event) => event.kind)).toEqual(["down"]);
    h.advance(1000);
    await s.tick();
    await s.idle();
    const checks = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(checks.map((check) => check.result)).toEqual(["down", "up"]);
    expect(await h.storage.outages.ongoing()).toEqual([]);
    expect(h.events.map((event) => event.kind)).toEqual(["down", "recovered"]);
  });

  test("the down event carries the failure's exit code and message for the notification", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    await b.fail({ exitCode: 28, message: "disk full" }, h.io.now() + 500);
    h.advance(1000);
    await s.tick();
    await s.idle();
    const [event] = h.events;
    expect(event).toMatchObject({
      failure: { exitCode: 28, message: "disk full" },
      kind: "down",
    });
  });

  test("a failure and then an ok heartbeat inside the tick that closes the window still open the outage, then the ok heartbeat recovers it", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    // No tick between the two heartbeats and the window's end: the due evaluation is the first to read them.
    await b.fail({ exitCode: 3, message: "late failure" }, h.io.now() + 30_000);
    await b.send(h.io.now() + 31_000);
    h.advance(window);
    await s.tick();
    await s.idle();
    const [down] = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(down?.reason).toBe(reasons.heartbeat_failed);
    expect(
      (await h.storage.checks.detail(b.id, down?.startedAt ?? 0))?.error
    ).toBe("late failure");
    expect(h.events.map((event) => event.kind)).toEqual(["down"]);
    h.advance(1000);
    await s.tick();
    await s.idle();
    const checks = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(checks.map((check) => check.result)).toEqual(["down", "up"]);
    expect(h.events.map((event) => event.kind)).toEqual(["down", "recovered"]);
  });

  test("a failure that nothing follows, in a window that closes with it as the latest heartbeat, is down with heartbeat failed", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    // No tick runs between the failure and the window's end, so only the window's own evaluation reads it.
    await b.fail({ exitCode: 9, message: "late news" }, h.io.now() + 500);
    h.advance(window);
    await s.tick();
    await s.idle();
    const checks = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(checks.map((check) => check.reason)).toEqual([
      reasons.heartbeat_failed,
    ]);
  });

  test("a paused heartbeat monitor that was sent a failure is not evaluated for it", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    await pauseMonitors(h.storage, [b.id]);
    await b.fail({ exitCode: 1, message: "x" }, h.io.now() + 500);
    h.advance(2000);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(0);
    expect(h.events).toEqual([]);
  });

  test("a paused heartbeat monitor is never evaluated, and its heartbeats are kept", async () => {
    const h = await harness();
    const b = await beat(h);
    await pauseMonitors(h.storage, [b.id]);
    const s = scheduler(h);
    await s.tick();
    await b.send();
    h.advance(10 * window);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(0);
    expect(await heartbeatCount(h, b.id)).toBe(1);
  });

  test("each evaluation keeps the monitor's latest hundred heartbeats and deletes the rest", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    const start = h.io.now();
    for (let i = 1; i <= 150; i += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: arrivals in order
      await b.send(start + i * 10);
    }
    h.advance(window);
    await s.tick();
    await s.idle();
    expect(await heartbeatCount(h, b.id)).toBe(100);
    const [oldest] = await runSql(
      h.location,
      `SELECT min(arrived_at) AS at FROM heartbeats WHERE monitor_id = '${b.id}'`
    );
    expect(Number(oldest?.at)).toBe(start + 51 * 10);
  });

  test("a cron schedule is read in the install time zone", async () => {
    const h = await harness();
    await h.storage.settings.set(timeZone, "Asia/Riyadh");
    // Wednesday 23 September 2026, 12:00 UTC.
    h.advance(Date.UTC(2026, 8, 23, 12) - h.io.now());
    const b = await beat(h, {
      graceMs: 600_000,
      schedule: { expression: "0 3 * * *", kind: "cron" },
      type: "heartbeat",
    });
    const s = scheduler(h);
    await s.tick();
    // 03:00 in Riyadh is 00:00 UTC; the evaluation is ten minutes of grace later.
    h.advance(Date.UTC(2026, 8, 24, 0, 10) - h.io.now() - 1000);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(0);
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(1);
  });

  test("an edit opens a new window, so a heartbeat monitor edited just before its evaluation is not judged on a period it was not configured for", async () => {
    const h = await harness();
    const b = await beat(h);
    const s = scheduler(h);
    await s.tick();
    h.advance(window - 1000);
    await editMonitor(h.storage, key, b.id, input("Backup", everyMinute));
    await s.tick();
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.count(b.id)).toBe(0);
  });

  test("after a restart a down heartbeat monitor recovers on the first heartbeat, and one stored before the boot does not count", async () => {
    const h = await harness();
    const b = await beat(h);
    const first = scheduler(h);
    await first.tick();
    h.advance(window);
    await first.tick();
    await first.idle();
    await first.stop();
    // Sent while Raaqeb was stopping: before the next boot's window opens.
    await b.send();
    h.advance(1000);
    const second = scheduler(h);
    await second.tick();
    await second.idle();
    expect(await h.count(b.id)).toBe(1);
    await b.send(h.io.now() + 500);
    h.advance(1000);
    await second.tick();
    await second.idle();
    const checks = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(checks.map((check) => check.result)).toEqual(["down", "up"]);
    expect(await h.storage.outages.ongoing()).toEqual([]);
  });

  test("a heartbeat sent while paused does not count for the window that opens at the resume", async () => {
    const h = await harness();
    const b = await beat(h);
    await pauseMonitors(h.storage, [b.id]);
    const s = scheduler(h);
    await s.tick();
    await b.send();
    h.advance(1);
    await resumeMonitors(h.storage, [b.id]);
    h.advance(1000);
    await s.tick();
    h.advance(window);
    await s.tick();
    await s.idle();
    const [check] = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(check?.reason).toBe(reasons.heartbeat_late);
  });

  test("a heartbeat that arrives while its window is being evaluated counts once, for the next window", async () => {
    const h = await harness();
    const b = await beat(h);
    const token = await h.storage.monitors.heartbeatTokenOf(b.id);
    let injected = false;
    // The tick reads the latest heartbeats every second; only the evaluation's read, once the window is due, is the one the heartbeat races.
    const race: { due: boolean } = { due: false };
    // The heartbeat lands after the tick took its time and before the evaluation reads.
    const racing: Storage = {
      ...h.storage,
      heartbeats: {
        ...h.storage.heartbeats,
        latest: async (ids, before) => {
          if (
            race.due &&
            !injected &&
            token !== undefined &&
            ids.length === 1
          ) {
            injected = true;
            await h.storage.heartbeats.record(token, h.io.now() + 2, undefined);
          }
          return h.storage.heartbeats.latest(ids, before);
        },
      },
    };
    const s = createScheduler(racing, h.io, {
      installKey: key,
      monotonic: h.monotonic,
      onEvent: (event) => h.events.push(event),
    });
    await s.tick();
    race.due = true;
    h.advance(window);
    await s.tick();
    await s.idle();
    h.advance(1000);
    await s.tick();
    await s.idle();
    h.advance(window);
    await s.tick();
    await s.idle();
    const checks = await h.storage.checks.range(
      b.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(checks.map((check) => check.result)).toEqual(["down", "up", "down"]);
  });

  test("a stored cron schedule that never fires reads as a monitor this version cannot read, logged by its id, not dropped in silence", async () => {
    const h = await harness();
    const never = await h.storage.monitors.create(
      input("Never", {
        schedule: { expression: "0 0 29 2 *", kind: "cron" },
        type: "heartbeat",
      })
    );
    // A row an older grammar let through: 30 February parses and never fires.
    await runSql(
      h.location,
      `UPDATE monitors SET config = '${JSON.stringify({ schedule: { expression: "0 0 30 2 *", kind: "cron" }, type: "heartbeat" })}' WHERE id = '${never.id}'`
    );
    const written: string[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const s = scheduler(h);
      await s.tick();
      await s.idle();
    } finally {
      spy.mockRestore();
    }
    expect(written.some((line) => line.includes(never.id))).toBe(true);
  });
});

describe("external alert monitors", () => {
  /** Axiom's custom webhook notifier, as its default body says it. */
  const axiom: MonitorInput["config"] = {
    downValues: ["Open"],
    keyPath: "event.monitorID",
    messagePaths: ["event.title"],
    statePath: "action",
    type: "webhook",
    upValues: ["Closed"],
  };

  /** An external alert monitor and its tool: each call goes through the ingest, with this scheduler asked for the check. */
  async function tool(h: Harness, s: ReturnType<typeof scheduler>) {
    const monitor = await h.storage.monitors.create(input("Mail", axiom));
    const token = await h.storage.monitors.heartbeatTokenOf(monitor.id);
    const says = async (
      action: string,
      monitorID = "CabI3w142069etTgd0",
      answered = 200
    ) => {
      const response = await receiveAlertCall(
        {
          boot: { installKey: key },
          scheduler: s,
          storage: h.storage,
        },
        token ?? "",
        new Request("http://raaqeb.test/", {
          body: JSON.stringify({
            action,
            event: { monitorID, title: "Sign-in mail is failing" },
          }),
          method: "POST",
        }),
        undefined
      );
      expect(response.status).toBe(answered);
    };
    return { id: monitor.id, says };
  }

  test("Axiom's open call opens the outage with the alert's title, and its closed call closes it", async () => {
    const h = await harness();
    const s = scheduler(h);
    const mail = await tool(h, s);
    await s.tick();
    await s.idle();
    await mail.says("Open");
    h.advance(1000);
    await s.tick();
    await s.idle();
    const checks = await h.storage.checks.range(
      mail.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(checks.at(-1)?.reason).toBe(reasons.alert_open);
    const detail = await h.storage.checks.detail(
      mail.id,
      checks.at(-1)?.startedAt ?? 0
    );
    expect(detail?.error).toBe("Sign-in mail is failing");
    expect((await h.storage.outages.ongoing()).map((o) => o.monitorId)).toEqual(
      [mail.id]
    );
    expect(
      h.events.map((event) => [
        event.kind,
        "failure" in event ? event.failure?.message : undefined,
      ])
    ).toEqual([["down", "Sign-in mail is failing"]]);
    await mail.says("Closed");
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.storage.outages.ongoing()).toEqual([]);
    expect(h.events.map((event) => event.kind)).toEqual(["down", "recovered"]);
  });

  test("a call that lands while the monitor's check is running gets one more check after it", async () => {
    const h = await harness();
    const s = scheduler(h);
    const mail = await tool(h, s);
    await s.tick();
    await s.idle();
    h.advance(20_000);
    // The check of this tick has read the monitor's alerts by the time the call opens one.
    await s.tick();
    await mail.says("Open");
    await s.idle();
    expect(await h.storage.outages.ongoing()).toEqual([]);
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect((await h.storage.outages.ongoing()).map((o) => o.monitorId)).toEqual(
      [mail.id]
    );
  });

  test("an external alert monitor has no check, so is not up, until its tool's first good call", async () => {
    const h = await harness();
    const s = scheduler(h);
    const mail = await tool(h, s);
    for (let run = 0; run < 3; run += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each tick follows the one before
      await s.tick();
      await s.idle();
      h.advance(spreadWindowMs);
    }
    expect(await h.count(mail.id)).toBe(0);
    // A call it refuses is no first call.
    await mail.says("Triggered", "CabI3w142069etTgd0", 422);
    h.advance(spreadWindowMs);
    await s.tick();
    await s.idle();
    expect(await h.count(mail.id)).toBe(0);
  });

  test("silence is never late: after a good call the monitor is checked up, interval after interval", async () => {
    const h = await harness();
    const s = scheduler(h);
    const mail = await tool(h, s);
    await mail.says("Closed");
    for (let run = 0; run < 3; run += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each tick follows the one before
      await s.tick();
      await s.idle();
      h.advance(spreadWindowMs);
    }
    const checks = await h.storage.checks.range(
      mail.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(checks.length).toBeGreaterThan(1);
    expect(new Set(checks.map((check) => check.result))).toEqual(
      new Set(["up"])
    );
    expect(h.events).toEqual([]);
  });

  test("the outage stays open while any alert is open, and closes with the last", async () => {
    const h = await harness();
    const s = scheduler(h);
    const mail = await tool(h, s);
    await s.tick();
    await s.idle();
    await mail.says("Open", "a");
    await mail.says("Open", "b");
    h.advance(1000);
    await s.tick();
    await s.idle();
    await mail.says("Closed", "a");
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.storage.outages.ongoing()).toHaveLength(1);
    await mail.says("Closed", "b");
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.storage.outages.ongoing()).toEqual([]);
    expect(h.events.map((event) => event.kind)).toEqual(["down", "recovered"]);
  });
});

describe("the nightly sealing job on the scheduler's loop", () => {
  const dayMs = 86_400_000;
  const hourMs = 3_600_000;
  /** A UTC day's start, ten days from the real clock, whatever the clock says. */
  const d = Math.floor(Date.now() / dayMs) * dayMs + 10 * dayMs;

  /** A paused monitor, so the ticks run no check of their own, with three checks of day `d` in the head. */
  async function yesterday(h: Harness) {
    const monitor = await h.storage.monitors.create(
      input("Site", http(h.port))
    );
    await h.storage.monitors.pause([monitor.id]);
    for (let index = 0; index < 3; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: rows in order, as the scheduler writes them
      await h.storage.checks.record({
        capture: undefined,
        check: {
          attempts: 1,
          bytes: 10,
          monitorId: monitor.id,
          reason: reasons.ok,
          responseMs: 100,
          result: "up",
          startedAt: d + index * hourMs,
          statusCode: 200,
        },
        detail: undefined,
      });
    }
    return monitor;
  }

  test("seals yesterday once the day is safely closed, and not before", async () => {
    const h = await harness();
    const monitor = await yesterday(h);
    h.advance(d + dayMs + sealingDelayMs - 1000 - h.io.now());
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    expect(await h.storage.checks.unsealed(d + dayMs)).toHaveLength(1);
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.storage.checks.unsealed(d + dayMs)).toEqual([]);
    const [daily] = await h.storage.checks.rollups(
      monitor.id,
      "day",
      d,
      d + dayMs
    );
    expect(daily?.checks).toBe(3);
    expect(await h.count(monitor.id)).toBe(3);
  });

  test("stopping waits for the day the nightly job is sealing, so it lands whole before the storage closes", async () => {
    const h = await harness();
    await yesterday(h);
    h.advance(d + dayMs + sealingDelayMs - h.io.now());
    const sealing = Promise.withResolvers<undefined>();
    let landed = false;
    const storage: Storage = {
      ...h.storage,
      checks: {
        ...h.storage.checks,
        seal: async (...args) => {
          sealing.resolve(undefined);
          await Bun.sleep(60);
          const sealed = await h.storage.checks.seal(...args);
          landed = true;
          return sealed;
        },
      },
    };
    const s = createScheduler(storage, h.io, {
      installKey: key,
      monotonic: h.monotonic,
    });
    await s.tick();
    await sealing.promise;
    await s.stop();
    expect(landed).toBe(true);
    expect(await h.storage.checks.unsealed(d + dayMs)).toEqual([]);
  });
});

describe("retention and the reserve on the scheduler's loop", () => {
  const dayMs = 86_400_000;
  const hourMs = 3_600_000;
  /** A UTC day's start, ten days from the real clock, whatever the clock says. */
  const d = Math.floor(Date.now() / dayMs) * dayMs + 10 * dayMs;

  /** A paused monitor with one check on each of the ten days up to `d`, every closed day sealed as the nightly job would. */
  async function tenDays(h: Harness, overrides: Partial<MonitorInput> = {}) {
    const monitor = await h.storage.monitors.create(
      input("Site", http(h.port), overrides)
    );
    await h.storage.monitors.pause([monitor.id]);
    for (let index = 9; index >= 0; index -= 1) {
      const day = d - index * dayMs;
      // biome-ignore lint/performance/noAwaitInLoops: rows in order, as the scheduler writes them
      await h.storage.checks.record({
        capture: undefined,
        check: {
          attempts: 1,
          bytes: 10,
          monitorId: monitor.id,
          reason: reasons.ok,
          responseMs: 100,
          result: "up",
          startedAt: day + hourMs,
          statusCode: 200,
        },
        detail: undefined,
      });
      await h.storage.checks.seal(monitor.id, day, steadyLimit(2 * dayMs), []);
    }
    return monitor;
  }

  const days = async (h: Harness, monitorId: string) =>
    (await h.storage.checks.range(monitorId, 0, d + dayMs)).map(
      (check) => (check.startedAt - hourMs - d) / dayMs
    );

  test("lowering the retention deletes past the new value at the next nightly job, each monitor by its own retention, and moves the change counter", async () => {
    const h = await harness();
    const site = await tenDays(h);
    const own = await tenDays(h, { name: "Own", retentionDays: 5 });
    // The morning after d, once the sealing job may run.
    h.advance(d + dayMs + sealingDelayMs - h.io.now());
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    expect(await days(h, site.id)).toHaveLength(10);
    expect(await days(h, own.id)).toEqual([-4, -3, -2, -1, 0]);
    await h.storage.settings.set(retentionDays, 3);
    const counter = await h.storage.changeCounter();
    h.advance(hourMs);
    await s.tick();
    await s.idle();
    // Lowering takes effect at the next job, not at once.
    expect(await days(h, site.id)).toHaveLength(10);
    h.advance(dayMs - hourMs);
    await s.tick();
    await s.idle();
    expect(await days(h, site.id)).toEqual([-1, 0]);
    expect(await days(h, own.id)).toEqual([-3, -2, -1, 0]);
    const hours = await h.storage.checks.rollups(site.id, "hour", 0, d + dayMs);
    expect(hours.every((row) => row.at >= d - dayMs)).toBe(true);
    const daily = await h.storage.checks.rollups(site.id, "day", 0, d + dayMs);
    expect(daily.map((row) => (row.at - d) / dayMs)).toEqual([-1, 0]);
    expect(await h.storage.changeCounter()).toBeGreaterThan(counter);
  });

  test("over the size budget, the oldest history goes before the check's row is written", async () => {
    const h = await harness();
    const old = await tenDays(h, { name: "Old" });
    const site = await h.storage.monitors.create(
      input("Site", http(h.port), { retries: 0 })
    );
    await h.storage.settings.set(sizeBudgetBytes, 64 * 1024 * 1024);
    h.advance(d + dayMs + sealingDelayMs - h.io.now());
    // The used size reads over the budget until one day has gone.
    const order: string[] = [];
    const storage: Storage = {
      ...h.storage,
      checks: {
        ...h.storage.checks,
        dropOldest: (before) => {
          order.push("delete");
          return h.storage.checks.dropOldest(before);
        },
        record: (outcome) => {
          order.push("record");
          return h.storage.checks.record(outcome);
        },
      },
      size: {
        ...h.storage.size,
        used: () =>
          Promise.resolve(order.includes("delete") ? 1 : 65 * 1024 * 1024),
      },
    };
    const s = createScheduler(storage, h.io, {
      installKey: key,
      monotonic: h.monotonic,
    });
    await s.tick();
    await s.idle();
    expect(order).toEqual(["delete", "record"]);
    expect(await h.count(site.id)).toBe(1);
    expect(await days(h, old.id)).toHaveLength(9);
  });

  test("the reserve's refusal is logged at most once a minute", async () => {
    const h = await harness({ freeBytes: () => Promise.resolve(1024 * 1024) });
    if (h.location.backend !== "sqlite") {
      return;
    }
    await h.storage.monitors.create(
      input("Site", http(h.port), { retries: 0 })
    );
    const errors = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    const refusals = () =>
      errors.mock.calls.filter((call) => String(call[0]).includes("reserve"))
        .length;
    try {
      const s = scheduler(h, { measurePeriodMs: 0 });
      for (const step of [0, 20_000, 20_000, 20_000]) {
        h.advance(step);
        // biome-ignore lint/performance/noAwaitInLoops: one tick at a time, each after the last settled
        await s.tick();
        await s.idle();
      }
      expect(
        await h.count((await h.storage.monitors.list())[0]?.id ?? "")
      ).toBe(0);
      expect(refusals()).toBe(2);
    } finally {
      errors.mockRestore();
    }
  });

  test("a check refused while another program reads the database file: the log names that cause", async () => {
    const h = await harness({ freeBytes: () => Promise.resolve(1024 * 1024) });
    if (h.location.backend !== "sqlite") {
      return;
    }
    const old = await tenDays(h);
    await h.storage.monitors.create(
      input("Site", http(h.port), { retries: 0 })
    );
    h.advance(d + dayMs + sealingDelayMs - h.io.now());
    const reader = openSqlite(h.location.file).client;
    reader.run("BEGIN");
    reader.query("SELECT COUNT(*) FROM checks").get();
    const errors = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      const s = scheduler(h);
      await s.tick();
      await s.idle();
      expect(await days(h, old.id)).toHaveLength(9);
      const refusals = errors.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("was not recorded"));
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toContain("another program is using the database");
    } finally {
      errors.mockRestore();
      reader.close();
    }
  });

  test("a check the reserve refuses writes no row on SQLite, and its outage still opens; Postgres has no reserve", async () => {
    const h = await harness({ freeBytes: () => Promise.resolve(1024 * 1024) });
    const site = await h.storage.monitors.create(
      input("Site", http(h.port), { retries: 0 })
    );
    h.setMode("error");
    const errors = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      const s = scheduler(h);
      await s.tick();
      await s.idle();
      const sqlite = h.location.backend === "sqlite";
      expect(await h.count(site.id)).toBe(sqlite ? 0 : 1);
      expect(
        (await h.storage.outages.ongoing()).map((outage) => outage.monitorId)
      ).toEqual([site.id]);
      expect(h.events.map((event) => event.kind)).toEqual(["down"]);
      expect(
        errors.mock.calls.some((call) => String(call[0]).includes("reserve"))
      ).toBe(sqlite);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("the scheduler drains the notification queue", () => {
  test("a pending notification is delivered on the tick, through the channel, and recorded as sent", async () => {
    const h = await harness();
    const channel = await h.storage.channels.create(
      {
        appliesToNew: false,
        config: {},
        locale: undefined,
        name: "ops",
        type: "webhook",
      },
      await encrypt(
        key,
        JSON.stringify({
          secret: newSigningSecret(),
          url: `http://127.0.0.1:${h.port}/hook`,
        })
      )
    );
    const [queued] = await h.storage.notifications.enqueue(
      [channel.id],
      "operator",
      {
        data: { channel: { id: channel.id, name: "ops" } },
        timestamp: "2026-09-25T10:00:00.000Z",
        type: "channel.test",
      },
      h.io.now()
    );
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    const [sent] = await h.storage.notifications.recent(channel.id, 1);
    expect(sent).toMatchObject({ attempts: 1, id: queued?.id, status: "sent" });
    expect(h.seen.map((headers) => headers.get("webhook-id"))).toContain(
      queued?.id ?? ""
    );
    await s.stop();
  });
});

describe("the notification queue beside a failing monitors read", () => {
  test("notifications still go out on a tick whose monitors read fails", async () => {
    const h = await harness();
    const channel = await h.storage.channels.create(
      {
        appliesToNew: false,
        config: {},
        locale: undefined,
        name: "ops",
        type: "webhook",
      },
      await encrypt(
        key,
        JSON.stringify({
          secret: newSigningSecret(),
          url: `http://127.0.0.1:${h.port}/hook`,
        })
      )
    );
    await h.storage.notifications.enqueue(
      [channel.id],
      "operator",
      {
        data: { channel: { id: channel.id, name: "ops" } },
        timestamp: "2026-09-25T10:00:00.000Z",
        type: "channel.test",
      },
      h.io.now()
    );
    const failing = () => Promise.reject(new Error("database gone"));
    const s = createScheduler(
      {
        ...h.storage,
        monitors: { ...h.storage.monitors, listSealed: failing },
      },
      h.io,
      { installKey: key, monotonic: h.monotonic }
    );
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await s.tick();
      await s.idle();
    } finally {
      quiet.mockRestore();
    }
    const [sent] = await h.storage.notifications.recent(channel.id, 1);
    expect(sent?.status).toBe("sent");
    await s.stop();
  });
});

/** A webhook channel at the local target, for the notifications the scheduler queues. */
async function webhookChannel(
  h: Harness,
  events: readonly MonitorEventKind[] = monitorEventKinds
): Promise<string> {
  const channel = await h.storage.channels.create(
    {
      appliesToNew: false,
      config: {},
      events: [...events],
      locale: undefined,
      name: "ops",
      type: "webhook",
    },
    await encrypt(
      key,
      JSON.stringify({
        secret: newSigningSecret(),
        url: `http://127.0.0.1:${h.port}/hook`,
      })
    )
  );
  return channel.id;
}

/** What the scheduler queued for the channel, oldest first: by its ids, since a clock step moves the times. */
async function queuedFor(h: Harness, channelId: string) {
  return (await h.storage.notifications.recent(channelId, 50)).toSorted(
    (a, b) => (a.id < b.id ? -1 : 1)
  );
}

describe("with thresholds above 1 a monitor may be told later, never not at all, and never a recovered without a down", () => {
  type Thresholds = Pick<MonitorInput, "failureThreshold" | "successThreshold">;
  interface Play {
    channel: string;
    h: Harness;
    id: string;
    s: ReturnType<typeof scheduler>;
  }
  type Step = string | ((play: Play) => Promise<unknown>);

  const tick = async ({ h, s }: Play, ms: number) => {
    h.advance(ms);
    await s.tick();
    await s.idle();
  };
  const pause = async (at: Play) => {
    await pauseMonitors(at.h.storage, [at.id]);
    await tick(at, 1000);
    at.h.advance(14 * 86_400_000);
    await resumeMonitors(at.h.storage, [at.id]);
  };
  const shortPause = async (at: Play) => {
    await pauseMonitors(at.h.storage, [at.id]);
    await tick(at, 1000);
    await resumeMonitors(at.h.storage, [at.id]);
  };
  const restart = async (at: Play) => {
    await at.s.stop();
    at.s = scheduler(at.h);
  };
  const hold = ({ h }: Play) =>
    h.storage.settings.set(notificationHold, h.io.now());
  const resume = ({ h }: Play) => h.storage.settings.remove(notificationHold);
  const stopTwoMinutes = async (at: Play) => {
    await restart(at);
    at.h.advance(120_000);
  };
  /** The recovered it took is no longer kept, as after fifty newer sends: another send stands in its row. */
  const forgetRecovery = async ({ channel, h }: Play) => {
    await runSql(
      h.location,
      "UPDATE notifications SET payload = ? WHERE payload LIKE '%monitor.recovered%'",
      [
        JSON.stringify({
          data: { channel: { id: channel, name: "ops" } },
          timestamp: new Date(0).toISOString(),
          type: "channel.test",
        }),
      ]
    );
  };
  const set =
    (failureThreshold: number, successThreshold: number) =>
    async ({ h, id }: Play) => {
      const monitor = await h.storage.monitors.find(id);
      if (monitor && isReadable(monitor)) {
        await h.storage.monitors.update(id, {
          ...monitor,
          failureThreshold,
          successThreshold,
        });
        await h.storage.bump();
      }
    };
  /** A maintenance window over the monitor for its next `checks` checks, three at least: one shorter than a minute may be refused. */
  const cover =
    (checks: number, after = 0) =>
    async ({ h, id }: Play) => {
      const { id: component } = await h.storage.components.create({
        description: undefined,
        monitorIds: [id],
        name: { ar: "Web" },
        status: "operational",
      });
      const now = h.io.now() + after * 20_000;
      const made = await createWindow(
        h.storage,
        {
          componentIds: [component],
          endsAt: now + checks * 20_000 + 10_000,
          message: { ar: "ترقية" },
          startsAt: now + 1000,
          title: { ar: "ترقية" },
        },
        now
      );
      expect(made.ok).toBe(true);
    };
  const loseOneWrite = ({ h }: Play) => {
    const { outages } = h.storage;
    const { announce } = outages;
    const lost = spyOn(outages, "announce").mockImplementationOnce(() =>
      Promise.reject(new Error("connection lost"))
    );
    lost.mockImplementation(announce);
    return Promise.resolve();
  };
  /** The end of the next trouble is written, or not, and its answer lost. */
  const loseRecovery =
    (lands: boolean) =>
    ({ h }: Play) => {
      const { outages } = h.storage;
      const { recover } = outages;
      const lost = spyOn(outages, "recover").mockImplementationOnce(
        async (...args) => {
          if (lands) {
            await recover(...args);
          }
          throw new Error("connection lost");
        }
      );
      lost.mockImplementation(recover);
      return Promise.resolve();
    };
  const hourMs = 3_600_000;
  const move =
    (ms: number) =>
    ({ h }: Play) => {
      h.step(ms);
      return Promise.resolve();
    };
  const refuseRows = ({ h }: Play) => {
    spyOn(h.storage.checks, "record").mockImplementation(() =>
      Promise.reject(new Error("read-only"))
    );
    return Promise.resolve();
  };
  const refuseChecks = ({ h }: Play) => {
    spyOn(h.storage.checks, "record").mockResolvedValue(undefined);
    return Promise.resolve();
  };

  const letters: Record<string, string> = {
    "monitor.degraded_ended": "E",
    "monitor.degraded_started": "S",
    "monitor.down": "D",
    "monitor.recovered": "R",
    "monitor.reminder": "r",
  };

  /**
   * The checks as they ran, `x` failing, `s` slow and `.` good, 20 seconds apart, each with what it sent:
   * D a down, R a recovered and its seconds, r a reminder, S and E a slow period's start and end.
   */
  async function play(
    steps: readonly Step[],
    thresholds: Thresholds,
    reminderMs?: number
  ): Promise<string> {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), {
        ...thresholds,
        channels: [channel],
        degradedMs: 100,
        reminderMs,
        retries: 0,
      })
    );
    const now: Play = { channel, h, id, s: scheduler(h) };
    const told = new Set<string>();
    let ran = "";
    await tick(now, 0);
    for (const step of steps) {
      if (typeof step !== "string") {
        // biome-ignore lint/performance/noAwaitInLoops: one step after another
        await step(now);
        ran += " ";
        continue;
      }
      for (const check of step) {
        const mode = { s: "slow", x: "error" } as const;
        h.setMode(check === "s" || check === "x" ? mode[check] : "ok", 500);
        // biome-ignore lint/performance/noAwaitInLoops: one check after another
        await tick(now, 20_000);
        // What a tick makes due goes at the one after.
        await tick(now, 0);
        await tick(now, 0);
        // One a window holds waits in the queue.
        const sent = (await queuedFor(h, channel)).filter(
          ({ id: each, status }) => status !== "pending" && !told.has(each)
        );
        for (const { id: each } of sent) {
          told.add(each);
        }
        ran += `${check}${sent
          .map(({ payload }) =>
            payload.type === "monitor.recovered"
              ? `R${Math.round(payload.data.downtimeMs / 1000)}`
              : letters[payload.type]
          )
          .join("")}`;
      }
    }
    await now.s.stop();
    return ran;
  }

  const threeTwo = { failureThreshold: 3, successThreshold: 2 };
  const cases: [
    title: string,
    steps: Step[],
    /** What a monitor told at every check sent. */
    one: string,
    held: string,
    thresholds?: Thresholds,
    reminderMs?: number,
  ][] = [
    [
      "a down at the third failure in a row, a recovered at the second good one",
      ["xxxx..."],
      "xDxxx.R80..",
      "xxxDx..R80.",
    ],
    [
      "nothing for an outage shorter than three checks, however often one opens",
      ["xx.xx.xx."],
      "xDx.R40xDx.R40xDx.R40",
      "xx.xx.xx.",
    ],
    [
      "a clock set back in a run of failures: the run goes on, and its outage counts from the step",
      ["xx", move(-hourMs), "xx.."],
      "xDx xx.R40.",
      "xx xDx..R40",
    ],
    [
      "a clock set on in a run of failures: the run goes on",
      ["xx", move(hourMs), "xx.."],
      "xDx xx.R3680.",
      "xx xDx..R3680",
    ],
    [
      "a clock set back and on in a run of good checks: one recovered, at the second in a row",
      ["xxx.", move(-hourMs), ".", "xxx.", move(hourMs), ".."],
      "xDxx.R60 .xDxx.R60 ..",
      "xxxD. .R60xxxD. .R60.",
    ],
    [
      "checks the database refuses in a run of failures: each counts once",
      ["xx", refuseRows, "xx.."],
      "xDx xx.R80.",
      "xx xDx..R80",
    ],
    [
      "a recovery, the clock set back, a second outage: its recovered goes as well",
      ["xxx..", move(-600_000), "xxx.."],
      "xDxx.R60. xDxx.R60.",
      "xxxD..R60 xxxD..R60",
    ],
    [
      "a longer outage before the clock was set back: the second recovered has its own length",
      ["xxxxxx..", move(-hourMs), "xxx.."],
      "xDxxxxx.R120. xDxx.R60.",
      "xxxDxxx..R120 xxxD..R60",
    ],
    [
      "the same inside a window at the second recovery: its recovered goes when the window ends",
      ["xxx..", move(-600_000), "xxx", cover(4), "....."],
      "xDxx.R60. xDxx .....R60",
      "xxxD..R60 xxxD .....R60",
    ],
    [
      "a trouble over a clock set back: told once, and its reminders go on",
      ["xxx.", move(-hourMs), "xxxxxx"],
      "xDxx.R60 xDxxxrxx",
      "xxxD. xxrxxxrx",
      threeTwo,
      60_000,
    ],
    [
      "one down and one recovered for a trouble that flaps, over its whole length",
      ["xxx.x.x.."],
      "xDxx.R60xD.R20xD.R20.",
      "xxxD.x.x..R140",
    ],
    [
      "reminders through a trouble that flaps, from its down",
      ["xxx.xxxxx"],
      "xDxxr.R60xDxxrxxr",
      "xxxD.xrxxrxxr",
      threeTwo,
      40_000,
    ],
    [
      "reminders at the same pace when the first failure is told at once",
      ["xxx.xxxxx"],
      "xDxxr.R60xDxxrxxr",
      "xDxxr.xrxxrxxr",
      { successThreshold: 2 },
      40_000,
    ],
    [
      "no reminder right after a down that took longer than the reminder's interval",
      ["xxxxxx"],
      "xDxxrxxrx",
      "xxxxDxxr",
      { failureThreshold: 4 },
      40_000,
    ],
    [
      "a new down after a pause in the outage",
      ["xxx", pause, "xxxx"],
      "xDxx xDxxx",
      "xxxD xxxDx",
    ],
    [
      "a new down after a pause while it recovers",
      ["xxx.", pause, "xxx.."],
      "xDxx.R60 xDxx.R60.",
      "xxxD. xxxD..R60",
    ],
    [
      "the recovered it still owes when a short outage follows a pause",
      ["xxx.", pause, "x.."],
      "xDxx.R60 xD.R20.",
      "xxxD. x..R60",
    ],
    [
      "one down and its recovered when thresholds go up in the outage",
      ["x", set(3, 2), "xxx..."],
      "xD xxx..R80.",
      "xD xxx..R80.",
      {},
    ],
    [
      "a down at the next failure when thresholds go down in the outage",
      ["xx", set(1, 1), "xx."],
      "xDx xx.R80",
      "xx xDx.R80",
    ],
    [
      "the recovered at the next good check when thresholds go down while it recovers",
      ["xxx.", set(1, 1), "."],
      "xDxx.R60 .",
      "xxxD. .R60",
    ],
    [
      "a down for the outage that follows one a window held",
      [cover(5), "xxxx.", "xxxx"],
      " xxxx.xDxxx",
      " xxxx.xxxDx",
    ],
    [
      "nothing for an outage a window held from its start to its end",
      [cover(5), "xxxx.", "..."],
      " xxxx....",
      " xxxx....",
    ],
    [
      "a down once a window ends over an outage with failures enough",
      ["x", cover(3), "xxxx..."],
      "xD xxxxD.R100..",
      "x xxxxD..R100.",
    ],
    [
      "the recovered of an outage that ended inside a window, when it ends",
      ["xxx", cover(4), "....."],
      "xDxx .....R60",
      "xxxD .....R60",
    ],
    [
      "the recovered of an outage that ended inside a window, over a restart in it",
      ["xxx", cover(6), "..", restart, "....."],
      "xDxx .. .....R60",
      "xxxD .. .....R60",
    ],
    [
      "the same over a restart at every point of the window",
      [
        "xxx",
        cover(6),
        restart,
        ".",
        restart,
        ".",
        restart,
        "...",
        restart,
        "..",
      ],
      "xDxx  . . ... ..R60",
      "xxxD  . . ... ..R60",
    ],
    [
      "the recovered of an outage a window saw end, a short one after it, a restart",
      ["xxx", cover(7), "..x", restart, "....."],
      "xDxx ..x .....R60",
      "xxxD ..x .....R60",
    ],
    [
      "the recovered a window held, a short outage open as it ends, a restart",
      ["xxx", cover(6), "..", restart, "...xx..."],
      "xDxx .. ...xxD.R40..",
      "xxxD .. ...xxR60...",
    ],
    [
      "nothing at a window's end for an outage a pause ended in it, over a restart",
      ["xxx", cover(4), (at) => tick(at, 5000), shortPause, restart, "....."],
      "xDxx    .....",
      "xxxD    .....",
    ],
    [
      "nothing at a window's end for a recovered that went before it, over a restart",
      ["xxx..", cover(4), ".", restart, "...."],
      "xDxx.R60. . ....",
      "xxxD..R60 . ....",
    ],
    [
      "nothing at a window's end for an outage over before it and never told so, over a restart",
      ["xxx..", forgetRecovery, cover(4), ".", restart, "...."],
      "xDxx.R60.  . ....",
      "xxxD..R60  . ....",
    ],
    [
      "nothing at a later window's end for a recovered no longer kept, over a restart",
      [
        "xxx",
        cover(3),
        ".....",
        forgetRecovery,
        cover(4),
        ".",
        restart,
        ".....",
      ],
      "xDxx ....R60.  . .....",
      "xxxD ....R60.  . .....",
    ],
    [
      "nothing at a later window's end for a recovery a hold dropped, over a restart",
      ["xxx", hold, cover(3), "....", resume, cover(4), ".", restart, "....."],
      "xDxx  ....  . .....",
      "xxxD  ....  . .....",
    ],
    [
      "the recovered of an outage over in the first of two windows that run into each other, a restart",
      ["xxx", cover(4), "..", cover(5), "..", restart, "....."],
      "xDxx .. .. ....R60.",
      "xxxD .. .. ....R60.",
    ],
    [
      "the recovered of an outage over in the first of two windows that both ended while it was stopped",
      ["xxx", cover(3), cover(3, 4), ".", stopTwoMinutes, "..."],
      "xDxx  . .R60..",
      "xxxD  . .R60..",
    ],
    [
      "one recovered for an outage over in a window, a restart in the next with a short one open",
      ["xxx", cover(3), ".....", cover(4), ".", restart, "..xx.."],
      "xDxx ....R60. . ..xxD.R40.",
      "xxxD ....R60. . ..xx..",
      { failureThreshold: 3 },
    ],
    [
      "the recovered whose last good check fell inside a window, when it ends",
      ["xxxx..", cover(6), "......."],
      "xDxxx.R80. .......",
      "xxxDx.. .......R80",
      { failureThreshold: 3, successThreshold: 5 },
    ],
    [
      "the recovered whose last good check fell inside a window, over a restart after it",
      ["xxxx..", cover(7), "....", restart, "....."],
      "xDxxx.R80. .... .....",
      "xxxDx.. .... ....R80.",
      { failureThreshold: 3, successThreshold: 5 },
    ],
    [
      "a window's recovered before the down of an outage right after it",
      ["xxx", cover(3), "....xxx"],
      "xDxx ....R60xDxx",
      "xxxD ....R60xxxD",
    ],
    [
      "one recovered when an outage came and went inside the window",
      ["xxx", cover(6), "..xx..."],
      "xDxx ..xx...R60",
      "xxxD ..xx...R60",
    ],
    [
      "a down once a hold ends over an outage it kept quiet, then its recovered",
      [hold, "xxxx", resume, "xx.."],
      " xxxx xDx.R120.",
      " xxxx xDx..R120",
    ],
    [
      "the same over a restart in the hold",
      [hold, "xx", restart, "xx", resume, "xx.."],
      " xx xx xDx.R120.",
      " xx xx xDx..R120",
    ],
    [
      "nothing for an outage a hold saw begin and end",
      [hold, "xxxx...", resume, "..."],
      " xxxx... ...",
      " xxxx... ...",
    ],
    [
      "no second down after a hold for an outage told before it, and its recovered",
      ["xxx", hold, "xx", resume, "x.."],
      "xDxx xx x.R120.",
      "xxxD xx x..R120",
    ],
    [
      "a slow start once a hold ends, and no end without one",
      [hold, "sss", resume, "ss.."],
      " sss sSs..E",
      " sss sSs..E",
      { failureThreshold: 3, successThreshold: 2 },
    ],
    [
      "no slow end for a slow period a hold saw begin and end",
      [hold, "sss...", resume, ".."],
      " sss... ..",
      " sss... ..",
    ],
    [
      "a down when the window ended while Raaqeb was stopped",
      [cover(3), "x", stopTwoMinutes, "xxxx"],
      " x xDxxx",
      " x xxDxx",
    ],
    [
      "the same after a restart at every point, read from storage",
      ["xx", restart, "x", restart, "x.", restart, "x.", restart, ".."],
      "xDx x x.R80 xD.R20 ..",
      "xx xD x. x. .R120.",
    ],
    [
      "the recovered still owed at a restart, once",
      ["xxx.", restart, "...", restart, ".."],
      "xDxx.R60 ... ..",
      "xxxD. .R60.. ..",
    ],
    [
      "no second down when it fails again after a restart",
      ["xxx.", restart, "xxxx.."],
      "xDxx.R60 xDxxx.R80.",
      "xxxD. xxxx..R160",
    ],
    [
      "nothing more after a restart when the recovered went",
      ["xxx..x.", restart, "..x", restart, ".."],
      "xDxx.R60.xD.R20 ..xD .R20.",
      "xxxD..R60x. ..x ..",
    ],
    [
      "nothing after a restart for an outage never told",
      ["xx.", restart, ".."],
      "xDx.R40 ..",
      "xx. ..",
    ],
    [
      "nothing after a restart for one a pause ended",
      ["xxx", pause, restart, "..."],
      "xDxx  ...",
      "xxxD  ...",
    ],
    [
      "the recovered owed from before a short outage, a pause and a restart",
      ["xxx.", pause, "x", restart, "..."],
      "xDxx.R60 xD .R20..",
      "xxxD. x ..R60.",
    ],
    [
      "a down a tick later when its first write is lost",
      [loseOneWrite, "xxxx.."],
      " xDxxx.R80.",
      " xxxDx..R80",
    ],
    [
      "a recovered at the next good check when its first write is lost",
      ["xxx.", loseRecovery(false), ".."],
      "xDxx.R60 ..",
      "xxxD. ..R60",
    ],
    [
      "a recovered after a restart when its write was lost with the process",
      ["xxx.", loseRecovery(false), ".", restart, ".."],
      "xDxx.R60 . ..",
      "xxxD. . .R60.",
    ],
    [
      "a new down after a restart right after the recovered",
      ["xxx..", restart, "xxx.."],
      "xDxx.R60. xDxx.R60.",
      "xxxD..R60 xxxD..R60",
    ],
    [
      "a new down after a restart, a short outage since the recovered",
      ["xxx..x.", restart, "xxx"],
      "xDxx.R60.xD.R20 xDxx",
      "xxxD..R60x. xxxD",
    ],
    [
      "one recovered when it was written and only the answer was lost",
      ["xxx.", loseRecovery(true), ".."],
      "xDxx.R60 ..",
      "xxxD. .R60.",
    ],
    [
      "a down when the disk has no room for the checks",
      [refuseChecks, "xxxx.."],
      " xDxxx.R80.",
      " xxxDx..R80",
    ],
    [
      "nothing for slow checks that come one at a time",
      ["s..s.s..s."],
      "s..s.s..s.",
      "s..s.s..s.",
    ],
    [
      "one start and one end for a slow period, at the second check of each at the earliest",
      ["ssss..."],
      "ssSss..E.",
      "sssSs..E.",
    ],
    [
      "one slow period through a fast check inside it",
      ["sss.ss.."],
      "ssSs.ss..E",
      "sssS.ss..E",
    ],
    [
      "the down alone for a slow monitor that goes down",
      ["sssxxx..."],
      "ssSsxDxx.R60..",
      "sssSxxxD..R60.",
    ],
    [
      "the end of a slow period whose failure was never told",
      ["sssx..."],
      "ssSsxD.R20..",
      "sssSx.E..",
    ],
    [
      "a slow period once through a restart at every point",
      ["s", restart, "s", restart, "s", restart, ".", restart, "..."],
      "s sS s . .E..",
      "s s sS . .E..",
    ],
    [
      "the end of a slow period that ended in a window, once the window is over",
      ["sss", cover(3), "s....."],
      "ssSs s...E..",
      "sssS s...E..",
    ],
    [
      "the down again alone, at a window's end, for a slow monitor whose trouble goes on",
      ["xxxsss", cover(3), "xxxxxx"],
      "xDxxsR60sSs xxxxDxx",
      "xDxxssSs xxxxDxx",
      { successThreshold: 5 },
    ],
    [
      "the down alone for a slow monitor, sent as a window ends between two checks",
      ["sss", cover(3), "xxx", (at) => tick(at, 15_000), "...."],
      "ssSs xxx .DR75...",
      "sssS xxx .D.R75..",
    ],
    [
      "the same down, though more good checks than failing ones are asked for",
      ["sss", cover(3), "xxx", (at) => tick(at, 15_000), "...."],
      "ssSs xxx .DR75...",
      "ssSs xxx .D..R75.",
      { failureThreshold: 1, successThreshold: 3 },
    ],
    [
      "the down alone for a slow monitor, the clock set back over a restart before it",
      ["sss", move(-hourMs), restart, "xxxx..."],
      "ssSs  xDxxx.R80..",
      "sssS  xxxDx..R80.",
    ],
    [
      "no end after the down, the clock set back while slow and a restart while down",
      ["sss", move(-hourMs), "xxxx", restart, "...."],
      "ssSs xDxxx .R80...",
      "sssS xxxDx ..R80..",
    ],
    [
      "a slow period whose first slow checks came before a pause",
      ["s", pause, "sss"],
      "s sSss",
      "s ssSs",
    ],
    [
      "the end of a slow period whose threshold was raised, over a restart",
      ["sss", set(5, 2), restart, "s.."],
      "ssSs  s..E",
      "sssS  s..E",
    ],
    [
      "one start for a slow period whose threshold was raised, over a restart",
      ["sss", set(5, 2), restart, "ssssss"],
      "ssSs  ssssss",
      "sssS  ssssss",
    ],
    [
      "the start a window held, over a restart in it, once the window is over",
      [cover(3), "sss", restart, "sss"],
      " sss sSss",
      " sss sSss",
    ],
    [
      "the start of a slow period that began in a window, once the window is over",
      [cover(3), "sssss"],
      " ssssSs",
      " ssssSs",
    ],
  ];

  /** The play with what its steps make the scheduler log kept off the run's output. */
  async function quietly(...story: Parameters<typeof play>): Promise<string> {
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      return await play(...story);
    } finally {
      quiet.mockRestore();
    }
  }

  for (const [title, steps, one, held, thresholds, reminderMs] of cases) {
    test(title, async () => {
      expect(await quietly(steps, thresholds ?? threeTwo, reminderMs)).toBe(
        held
      );
    });

    test(`the same checks with no thresholds, told at each: ${title}`, async () => {
      expect(await quietly(steps, {}, reminderMs)).toBe(one);
    });
  }

  test("a recovery inside a long window, a restart an hour later: its recovered has the time it recovered", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { channels: [channel], retries: 0 })
    );
    const now: Play = { channel, h, id, s: scheduler(h) };
    await tick(now, 0);
    h.setMode("error");
    await tick(now, 20_000);
    await cover(400)(now);
    h.setMode("ok");
    await tick(now, 20_000);
    const recoveredAt = h.io.now();
    for (let check = 0; check < 180; check += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one check after another
      await tick(now, 20_000);
    }
    await restart(now);
    for (let check = 0; check < 240; check += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one check after another
      await tick(now, 20_000);
    }
    await now.s.stop();
    expect(
      (await queuedFor(h, channel)).map(({ payload }) => payload)
    ).toMatchObject([
      { type: "monitor.down" },
      {
        data: { downtimeMs: 20_000 },
        timestamp: new Date(recoveredAt).toISOString(),
        type: "monitor.recovered",
      },
    ]);
  });

  /** One outage told, and over inside a window that ended; what a channel busy with others took after it stands where it was. */
  async function toldInAWindow() {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { channels: [channel], retries: 0 })
    );
    const now: Play = { channel, h, id, s: scheduler(h) };
    const run = async (mode: Mode, checks: number) => {
      h.setMode(mode);
      for (let check = 0; check < checks; check += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one check after another
        await tick(now, 20_000);
      }
    };
    await tick(now, 0);
    await run("error", 2);
    await cover(3)(now);
    await run("ok", 6);
    const kept = async (storage = h.storage) =>
      (await storage.notifications.recent(channel, 100))
        .map(({ payload }) => payload.type)
        .filter((type) => type !== "channel.test");
    expect(await kept()).toEqual(["monitor.recovered", "monitor.down"]);
    return { channel, h, kept, now, run };
  }

  test("a weekly window over a busy channel, a restart in each: no recovered of the first again", async () => {
    const { channel, h, kept, now, run } = await toldInAWindow();
    for (let week = 0; week < 3; week += 1) {
      for (let send = 0; send < sendsKept; send += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one send after another
        await h.storage.notifications.record({
          channelId: channel,
          kind: "test",
          payload: {
            data: { channel: { id: channel, name: "ops" } },
            timestamp: new Date(h.io.now()).toISOString(),
            type: "channel.test",
          },
          queuedAt: h.io.now(),
          settlement: { at: h.io.now(), attempts: 1, status: "sent" },
        });
      }
      await h.storage.notifications.prune(channel, sendsKept);
      expect(await kept()).toEqual([]);
      h.advance(7 * 86_400_000);
      await tick(now, 0);
      await cover(4)(now);
      await run("ok", 2);
      await restart(now);
      await run("ok", 4);
      expect(await kept()).toEqual([]);
    }
    await now.s.stop();
  });

  test.each([false, true])(
    "an import between two windows, notifications held: %p: nothing of what the first saw end",
    async (held) => {
      const { h, kept, now } = await toldInAWindow();
      await now.s.stop();
      const file = await exportInstall(h.storage, key, "full", h.io.now());
      if (!file.ok) {
        throw new Error(file.reason);
      }
      const lines = (await linesOf(file.body)).map((line) =>
        JSON.stringify(line)
      );
      const target = await targetInstall();
      target.at(h.io.now());
      try {
        expect(
          await importInstall(
            target.storage,
            target.key,
            fileOf(lines),
            h.io.now(),
            held
          )
        ).toMatchObject({ ok: true });
        const there: Play = {
          ...now,
          h: { ...h, storage: target.storage },
          s: createScheduler(target.storage, h.io, {
            installKey: target.key,
            monotonic: h.monotonic,
            refreshPeriodMs: Number.POSITIVE_INFINITY,
          }),
        };
        await tick(there, 20_000);
        await target.storage.settings.remove(notificationHold);
        await cover(3)(there);
        for (let check = 0; check < 5; check += 1) {
          // biome-ignore lint/performance/noAwaitInLoops: one check after another
          await tick(there, 20_000);
        }
        await there.s.stop();
        expect(await kept(target.storage)).toEqual([]);
      } finally {
        await target.cleanup();
      }
    }
  );

  const receiverDies = ({ h }: Play) => Promise.resolve(h.refuseHook(true));
  const receiverIsBack = ({ h }: Play) => Promise.resolve(h.refuseHook(false));
  const quarterHour = ({ h }: Play) => Promise.resolve(h.advance(900_000));
  /** What the channel took, in order: as `play` writes it, and B for the one that says a down and its recovery. */
  const heard: [title: string, steps: Step[], took: string][] = [
    [
      "a dead channel back while the trouble goes on: the down, then the recovered",
      [receiverDies, "xxx.xxxx", receiverIsBack, quarterHour, "x", ".."],
      "DR",
    ],
    [
      "a dead channel back while good checks are counted: the down, then the recovered",
      [receiverDies, "xxx.", receiverIsBack, (at) => tick(at, 10_000), "."],
      "DR",
    ],
    [
      "a dead channel back after the trouble: one message for both",
      [receiverDies, "xxx.xxxx..", receiverIsBack, quarterHour, "."],
      "B",
    ],
    [
      "a success threshold lowered to one over a restart, a down waiting: one message for both",
      [
        receiverDies,
        "xxx.",
        set(1, 1),
        restart,
        ".",
        receiverIsBack,
        quarterHour,
        ".",
      ],
      "B",
    ],
    [
      "a clock set back after the first good check, a restart: the down, then the recovered",
      ["xxx.", move(-hourMs), restart, ".."],
      "DR",
    ],
    [
      "a dead channel and a restart in the trouble: one message for both",
      [
        receiverDies,
        "xxx.x",
        restart,
        ".",
        restart,
        ".",
        receiverIsBack,
        quarterHour,
        ".",
      ],
      "B",
    ],
    [
      "a recovery inside a window, a dead channel back after it: one message for both",
      [
        receiverDies,
        "xxx",
        cover(4),
        ".....",
        receiverIsBack,
        quarterHour,
        ".",
      ],
      "B",
    ],
    [
      "no thresholds, a recovery inside a window, a dead channel back after it: one message for both",
      [
        set(1, 1),
        receiverDies,
        "x",
        cover(4),
        ".....",
        receiverIsBack,
        quarterHour,
        ".",
      ],
      "B",
    ],
    [
      "a recovery inside a window, a dead channel back, a restart before it ends: one message for both",
      [
        receiverDies,
        "xxx",
        cover(14),
        "...",
        restart,
        receiverIsBack,
        "...........",
        quarterHour,
        ".",
      ],
      "B",
    ],
    [
      "a recovery inside a window, a dead channel back before it ends: one message for both",
      [
        receiverDies,
        "xxx",
        cover(14),
        "..",
        receiverIsBack,
        "............",
        quarterHour,
        ".",
      ],
      "B",
    ],
    [
      "no thresholds, an outage a dead channel missed, another open: the down of the one that is",
      [set(1, 1), receiverDies, "x.x", receiverIsBack, quarterHour, "x"],
      "D",
    ],
    [
      "thresholds removed as a trouble goes on, its down due before the next check: the down",
      [receiverDies, "xxx.", set(1, 1), "x", receiverIsBack, quarterHour, "x"],
      "D",
    ],
    [
      "thresholds removed between two outages, a dead channel back: one down, not one for each",
      [
        receiverDies,
        "xxx.",
        (at) => tick(at, 1000),
        set(1, 1),
        "x",
        receiverIsBack,
        quarterHour,
        "x",
      ],
      "D",
    ],
    [
      "thresholds removed in the second outage of a trouble, a dead channel back: the down",
      [
        receiverDies,
        "xxx.xx",
        set(1, 1),
        "xx",
        receiverIsBack,
        quarterHour,
        "xx",
      ],
      "D",
    ],
    [
      "one good check made enough in a trouble, a dead channel back: the down, then the recovered",
      [receiverDies, "xxx.xx", set(3, 1), receiverIsBack, quarterHour, "xx."],
      "DR",
    ],
    [
      "a down the channel took, a short pause while it recovers: the recovered still goes",
      ["xxx.", shortPause, "x.xx..."],
      "DR",
    ],
    [
      "a dead channel and a pause while it recovers: nothing of the trouble before it",
      [receiverDies, "xxx.", pause, receiverIsBack, quarterHour, "x."],
      "",
    ],
  ];
  for (const [title, steps, took] of heard) {
    test(title, async () => {
      const quiet = spyOn(process.stderr, "write").mockImplementation(
        () => true
      );
      let at: Play | undefined;
      const keep = (played: Play) => {
        at = played;
        return Promise.resolve();
      };
      try {
        await play([keep, ...steps], threeTwo);
      } finally {
        quiet.mockRestore();
      }
      const sent = at
        ? (await queuedFor(at.h, at.channel)).filter(
            ({ status }) => status === "sent"
          )
        : [];
      expect(
        sent
          .map(({ payload }) =>
            payload.type === "monitor.recovered" && payload.data.down
              ? "B"
              : letters[payload.type]
          )
          .join("")
      ).toBe(took);
    });
  }

  test.each([
    ["at once", 1, 1],
    ["after more good checks", 3, 2],
  ])(
    "a recovery that speaks for its down, %s: it says what the failed check saw",
    async (_, failureThreshold, successThreshold) => {
      const h = await harness();
      const channel = await webhookChannel(h);
      const { id } = await h.storage.monitors.create(
        input("Site", http(h.port), {
          channels: [channel],
          failureThreshold,
          retries: 0,
          successThreshold,
        })
      );
      const now = { channel, h, id, s: scheduler(h) };
      h.refuseHook(true);
      h.setMode("error");
      for (const ms of [0, 20_000, 20_000]) {
        // biome-ignore lint/performance/noAwaitInLoops: one check after another
        await tick(now, ms);
      }
      h.setMode("ok");
      await tick(now, 20_000);
      await tick(now, 20_000);
      expect(
        (await queuedFor(h, channel)).map(({ payload }) => payload)
      ).toMatchObject([
        {
          data: { down: { observed: "500", reason: "unexpected_status" } },
          type: "monitor.recovered",
        },
      ]);
      await now.s.stop();
    }
  );

  test("a recovered a window held: carries when the monitor recovered, not when the window ended", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { channels: [channel], retries: 0 })
    );
    const now: Play = { channel, h, id, s: scheduler(h) };
    h.setMode("error");
    await tick(now, 0);
    await cover(4)(now);
    h.setMode("ok");
    await tick(now, 20_000);
    const recoveredAt = h.io.now();
    await tick(now, 20_000);
    await tick(now, 60_000);
    expect(
      (await queuedFor(h, channel)).map(({ payload }) => [
        payload.type,
        payload.timestamp,
      ])
    ).toEqual([
      ["monitor.down", expect.any(String)],
      ["monitor.recovered", new Date(recoveredAt).toISOString()],
    ]);
    await now.s.stop();
  });
  test("the same, with one channel that never took the down: it gets the one message for both", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id: deaf } = await h.storage.channels.create(
      {
        appliesToNew: false,
        config: {},
        locale: undefined,
        name: "deaf",
        type: "webhook",
      },
      await encrypt(
        key,
        JSON.stringify({
          secret: newSigningSecret(),
          url: "http://127.0.0.1:1/hook",
        })
      )
    );
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { channels: [channel, deaf], retries: 0 })
    );
    const now: Play = { channel, h, id, s: scheduler(h) };
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      h.setMode("error");
      await tick(now, 0);
      await cover(4)(now);
      h.setMode("ok");
      await tick(now, 20_000);
      const recoveredAt = h.io.now();
      await unreadable(h, id);
      await h.storage.bump();
      await tick(now, 20_000);
      await tick(now, 60_000);
      await tick(now, 20_000);
      const told = async (to: string) =>
        (await queuedFor(h, to))
          .map(({ payload }) => payload)
          .filter(({ type }) => type !== "monitor.unreadable");
      expect((await told(channel)).map(({ type }) => type)).toEqual([
        "monitor.down",
        "monitor.recovered",
      ]);
      expect(await told(deaf)).toMatchObject([
        {
          data: {
            down: { observed: "500", reason: "unexpected_status" },
            monitor: { checkType: "http", id },
          },
          timestamp: new Date(recoveredAt).toISOString(),
          type: "monitor.recovered",
        },
      ]);
    } finally {
      quiet.mockRestore();
      await now.s.stop();
    }
  });

  test("a recovered a window held, its monitor unreadable since: sent once, when the window ends", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const site = input("Site", http(h.port), {
      channels: [channel],
      retries: 0,
    });
    const { id } = await h.storage.monitors.create(site);
    const now: Play = { channel, h, id, s: scheduler(h) };
    h.setMode("error");
    const downAt = h.io.now();
    await tick(now, 0);
    await cover(4)(now);
    h.setMode("ok");
    await tick(now, 20_000);
    const recoveredAt = h.io.now();
    await unreadable(h, id);
    await h.storage.bump();
    await tick(now, 20_000);
    const told = async () =>
      (await queuedFor(h, channel))
        .filter(({ status }) => status === "sent")
        .map(({ payload }) => payload)
        .filter(({ type }) => type !== "monitor.unreadable");
    expect((await told()).map(({ type }) => type)).toEqual(["monitor.down"]);
    await tick(now, 60_000);
    await tick(now, 20_000);
    expect((await told()).slice(1)).toEqual([
      {
        data: {
          downtimeMs: recoveredAt - downAt,
          monitor: expect.objectContaining({ checkType: "http", id }),
        },
        timestamp: new Date(recoveredAt).toISOString(),
        type: "monitor.recovered",
      },
    ]);
    await h.storage.monitors.update(id, site);
    await h.storage.bump();
    await tick(now, 20_000);
    await tick(now, 20_000);
    expect((await told()).map(({ type }) => type)).toEqual([
      "monitor.down",
      "monitor.recovered",
      "monitor.readable",
    ]);
    await now.s.stop();
  });

  /** The line as the release before wrote it: it told each outage as it opened, and does not say to whom. */
  const asVersion2 = (line: Record<string, unknown>) => {
    const header = z
      .looseObject({
        configuration: z.looseObject({
          monitorChannels: z.array(z.looseObject({})),
        }),
      })
      .safeParse(line);
    if (!header.success) {
      return { ...line, announcedAt: undefined };
    }
    const { configuration, ...rest } = header.data;
    return {
      ...rest,
      configuration: {
        ...configuration,
        monitorChannels: configuration.monitorChannels.map((row) => ({
          ...row,
          toldDown: undefined,
          toldSlow: undefined,
        })),
      },
      version: 2,
    };
  };

  /** Runs `before` on one install and `after` on another that imported its export, with a hold up to a `|` in it; answers what each sent. */
  async function moved(before: string, after: string, older = false) {
    const h = await harness();
    const channel = await webhookChannel(h);
    await h.storage.monitors.create(
      input("Site", http(h.port), {
        ...threeTwo,
        channels: [channel],
        degradedMs: 100,
        retries: 0,
      })
    );
    const types = async (storage: Storage) =>
      (await storage.notifications.recent(channel, 50))
        .toReversed()
        .map(({ payload }) => payload.type);
    const run = async (
      s: ReturnType<typeof scheduler>,
      checks: string,
      { settings }: Storage
    ) => {
      for (const check of checks) {
        if (check === "|") {
          // biome-ignore lint/performance/noAwaitInLoops: one step after another
          await settings.remove(notificationHold);
          continue;
        }
        if (check === "(" || check === ")") {
          h.refuseHook(check === "(");
          continue;
        }
        const mode = { s: "slow", x: "error" } as const;
        h.setMode(check === "s" || check === "x" ? mode[check] : "ok", 500);
        h.advance(20_000);
        await s.tick();
        await s.idle();
      }
      await s.stop();
    };
    const first = scheduler(h);
    await first.tick();
    await run(first, before, h.storage);
    const file = await exportInstall(h.storage, key, "full", h.io.now());
    if (!file.ok) {
      throw new Error(file.reason);
    }
    const lines = (await linesOf(file.body)).map((line) =>
      JSON.stringify(older ? asVersion2(line) : line)
    );
    // Read before the import: on Postgres both installs use one database, emptied for the second.
    const sent = await types(h.storage);
    const target = await targetInstall();
    target.at(h.io.now());
    try {
      expect(
        await importInstall(
          target.storage,
          target.key,
          fileOf(lines),
          h.io.now(),
          after.includes("|")
        )
      ).toMatchObject({ ok: true });
      await run(
        createScheduler(target.storage, h.io, {
          installKey: target.key,
          monotonic: h.monotonic,
          refreshPeriodMs: Number.POSITIVE_INFINITY,
        }),
        after,
        target.storage
      );
      return [sent, await types(target.storage)];
    } finally {
      await target.cleanup();
    }
  }

  test("an outage exported before it was announced: told once on the new install", async () => {
    expect(await moved("xx", "xx..")).toEqual([
      [],
      ["monitor.down", "monitor.recovered"],
    ]);
  });

  test("an outage imported with notifications held: its down once they go, then its recovered", async () => {
    expect(await moved("xx", "xx|xx..")).toEqual([
      [],
      ["monitor.down", "monitor.recovered"],
    ]);
  });

  test("an outage imported and over while notifications are held: nothing of it", async () => {
    expect(await moved("xx", "xx..|..")).toEqual([[], []]);
  });

  test("an outage told before the export and over while notifications are held: nothing of its end", async () => {
    expect(await moved("xxx", "..|...")).toEqual([["monitor.down"], []]);
  });

  test("an outage exported after it was announced: only its recovered on the new install", async () => {
    expect(await moved("xxx", "xx..")).toEqual([
      ["monitor.down"],
      ["monitor.recovered"],
    ]);
  });

  test("an outage exported while its down waited for a dead channel: the down, then its recovered", async () => {
    expect(await moved("(xxx", ")xx..")).toEqual([
      ["monitor.down"],
      ["monitor.down", "monitor.recovered"],
    ]);
  });

  test("the same, held as it is imported: the down once the notifications go, then its recovered", async () => {
    expect(await moved("(xxx", ")x|x..")).toEqual([
      ["monitor.down"],
      ["monitor.down", "monitor.recovered"],
    ]);
  });

  test("a trouble exported while good checks are counted: its recovered on the new install", async () => {
    expect(await moved("xxx.", "..")).toEqual([
      ["monitor.down"],
      ["monitor.recovered"],
    ]);
  });

  test("an outage over before the export, its recovered waiting for a dead channel: the recovered", async () => {
    expect(await moved("xxx(..", ")..")).toEqual([
      ["monitor.down", "monitor.recovered"],
      ["monitor.recovered"],
    ]);
  });

  test("a slow period told before the export and over on the new install: its end", async () => {
    expect(await moved("sss", "ss...")).toEqual([
      ["monitor.degraded_started"],
      ["monitor.degraded_ended"],
    ]);
  });

  test("a slow period whose start waited for a dead channel at the export: its start, then its end", async () => {
    expect(await moved("(sss", ")s...")).toEqual([
      ["monitor.degraded_started"],
      ["monitor.degraded_started", "monitor.degraded_ended"],
    ]);
  });

  test("a slow period from a file older than what channels were told: its start again, as before", async () => {
    expect(await moved("sss", "s...", true)).toEqual([
      ["monitor.degraded_started"],
      ["monitor.degraded_started", "monitor.degraded_ended"],
    ]);
  });

  test("a recovery told before the export: nothing of it on the new install", async () => {
    expect(await moved("xxx..", "...")).toEqual([
      ["monitor.down", "monitor.recovered"],
      [],
    ]);
  });

  test("an outage from a file older than announcements: read as announced", async () => {
    expect(await moved("xxx", "xx..", true)).toEqual([
      ["monitor.down"],
      ["monitor.recovered"],
    ]);
  });

  /** What each check of a slow monitor queued, by channel, kind and order; their receiver answers until it is `dead`. */
  async function slowThen(
    modes: readonly (
      | "alive"
      | "dead"
      | "error"
      | "ok"
      | "pause"
      | "pause and resume"
      | "restart"
      | "slow"
    )[],
    events: readonly (readonly MonitorEventKind[])[] = [monitorEventKinds],
    successThreshold = 1
  ) {
    const h = await harness();
    const channels: string[] = [];
    for (const taken of events) {
      // biome-ignore lint/performance/noAwaitInLoops: created in order
      channels.push(await webhookChannel(h, taken));
    }
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels,
        degradedMs: 100,
        retries: 0,
        successThreshold,
      })
    );
    const [channel = ""] = channels;
    const now: Play = { channel, h, id, s: scheduler(h) };
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const mode of modes) {
        if (mode === "pause") {
          // biome-ignore lint/performance/noAwaitInLoops: one step after another
          await pause(now);
        } else if (mode === "pause and resume") {
          await pauseMonitors(h.storage, [id]);
          await resumeMonitors(h.storage, [id]);
        } else if (mode === "restart") {
          await restart(now);
        } else if (mode === "alive" || mode === "dead") {
          h.refuseHook(mode === "dead");
          h.advance(900_000);
        } else {
          h.setMode(mode, 500);
          await tick(now, 20_000);
          // What the check made due goes at the tick after.
          await tick(now, 0);
        }
      }
      await now.s.stop();
    } finally {
      quiet.mockRestore();
    }
    return await Promise.all(
      channels.map(async (each) =>
        (await queuedFor(h, each)).map(({ payload }) => payload.type)
      )
    );
  }

  test("a channel that takes Degraded and not Down, a slow monitor that goes down: its alert ends", async () => {
    const slowOnly = ["degraded_started", "degraded_ended"] as const;
    expect(
      await slowThen(
        ["slow", "slow", "error", "error", "ok", "ok"],
        [slowOnly, monitorEventKinds]
      )
    ).toEqual([
      ["monitor.degraded_started", "monitor.degraded_ended"],
      ["monitor.degraded_started", "monitor.down", "monitor.recovered"],
    ]);
  });

  test.each([
    ["a restart", restart, 1],
    ["an edit", set(1, 1), 1],
    ["a restart, three good checks asked for", restart, 3],
    ["an edit, three good checks asked for", set(1, 3), 3],
  ])(
    "a chat that dropped its slow start beside a quiet pager, %s: one end, and no second start",
    async (_, change, successThreshold) => {
      for (const [checks, told] of [
        ["....", ["monitor.degraded_ended"]],
        ["ssss", []],
      ] as const) {
        // biome-ignore lint/performance/noAwaitInLoops: one install after another
        const h = await harness();
        const chat = await webhookChannel(h);
        const pager = await webhookChannel(h, ["down"]);
        const { id } = await h.storage.monitors.create(
          input("Site", http(h.port), {
            channels: [chat, pager],
            degradedMs: 100,
            retries: 0,
            successThreshold,
          })
        );
        const at: Play = { channel: chat, h, id, s: scheduler(h) };
        const run = async (steps: string) => {
          for (const check of steps) {
            const mode = { s: "slow", x: "error" } as const;
            h.setMode(check === "s" || check === "x" ? mode[check] : "ok", 500);
            // biome-ignore lint/performance/noAwaitInLoops: one check after another
            await tick(at, 20_000);
          }
        };
        await run("x...sss");
        const now = h.io.now();
        await Promise.all(
          Array.from({ length: sendsKept }, () =>
            h.storage.notifications.record({
              channelId: chat,
              kind: "test",
              payload: {
                data: { channel: { id: chat, name: "ops" } },
                timestamp: new Date(now).toISOString(),
                type: "channel.test",
              },
              queuedAt: now,
              settlement: { at: now, attempts: 1, status: "sent" },
            })
          )
        );
        await h.storage.notifications.prune(chat, sendsKept);
        await change(at);
        await run(checks);
        const types = (await queuedFor(h, chat)).map(
          ({ payload }) => payload.type
        );
        expect(types.filter((type) => type !== "channel.test")).toEqual([
          ...told,
        ]);
        await at.s.stop();
        await closeOpen();
      }
    }
  );

  test("a down that waited through its reminders, a restart: the slow period before reads as ended", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        degradedMs: 100,
        reminderMs: 900_000,
        retries: 0,
      })
    );
    const now: Play = { channel, h, id, s: scheduler(h) };
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    const run = async (mode: Mode, checks: number) => {
      h.setMode(mode, 500);
      for (let each = 0; each < checks; each += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one check after another
        await tick(now, 20_000);
      }
    };
    const kept = async () =>
      (await queuedFor(h, channel)).map(
        ({ payload, status }) => `${payload.type} ${status}`
      );
    try {
      await run("slow", 3);
      h.refuseHook(true);
      await run("error", 47);
      h.refuseHook(false);
      await now.s.retryChannel(channel);
      await now.s.idle();
      const told = ["monitor.degraded_started sent", "monitor.down sent"];
      expect(await kept()).toEqual(told);
      await restart(now);
      await run("error", 2);
      expect(await kept()).toEqual(told);
      await run("ok", 3);
      await run("slow", 3);
      expect(await kept()).toEqual([
        ...told,
        "monitor.recovered sent",
        "monitor.degraded_started sent",
      ]);
      await now.s.stop();
    } finally {
      quiet.mockRestore();
    }
  });

  test("a down that waits as its monitor recovers: the message in its place ends the slow period too", async () => {
    expect(
      await slowThen([
        "slow",
        "slow",
        "dead",
        "error",
        "ok",
        "restart",
        "ok",
        "ok",
      ])
    ).toEqual([["monitor.degraded_started", "monitor.recovered"]]);
  });

  test("a down that waits as its monitor is paused: the slow period ends once good checks say so", async () => {
    expect(
      await slowThen(["slow", "slow", "dead", "error", "pause", "ok", "ok"])
    ).toEqual([["monitor.degraded_started", "monitor.degraded_ended"]]);
  });

  test("a down that waits, its monitor paused and resumed at once: good checks end the slow period", async () => {
    expect(
      await slowThen([
        "slow",
        "slow",
        "dead",
        "error",
        "pause and resume",
        "ok",
        "ok",
      ])
    ).toEqual([["monitor.degraded_started", "monitor.degraded_ended"]]);
  });

  test.each([
    ["fast again: nothing of it", "ok", []],
    [
      "slow on: its start, after that message",
      "slow",
      ["monitor.degraded_started"],
    ],
  ] as const)(
    "slow since a down its channel missed, which one message speaks for, a restart, %s",
    async (_, then, told) => {
      expect(
        await slowThen(
          [
            "slow",
            "slow",
            "dead",
            ...(["error", "slow", "slow", "slow"] as const),
            "restart",
            then,
            then,
            then,
            "alive",
            then,
            then,
          ],
          undefined,
          3
        )
      ).toEqual([["monitor.degraded_started", "monitor.recovered", ...told]]);
    }
  );

  test("a slow monitor back from an outage its channel missed: one message for both, then its start", async () => {
    expect(
      await slowThen(
        [
          "dead",
          ...(["error", "slow", "slow", "slow", "slow"] as const),
          "alive",
          "slow",
          "slow",
        ],
        undefined,
        3
      )
    ).toEqual([["monitor.recovered", "monitor.degraded_started"]]);
  });

  test("a slow start on its way as the monitor turns fast: its end follows, once it was taken", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        degradedMs: 100,
        intervalMs: 60_000,
        retries: 0,
      })
    );
    const now: Play = { channel, h, id: "", s: scheduler(h) };
    const types = async () =>
      (await queuedFor(h, channel)).map(({ payload, status }) => [
        payload.type,
        status,
      ]);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      h.refuseHook(true);
      h.setMode("slow", 500);
      await tick(now, 0);
      await tick(now, 60_000);
      await tick(now, 0);
      expect(await types()).toEqual([["monitor.degraded_started", "pending"]]);
      h.refuseHook(false);
      h.setMode("held");
      h.advance(30_000);
      const seen = h.seen.length;
      await now.s.tick();
      await until(() => h.seen.length > seen);
      h.setMode("ok");
      await until(async () => {
        h.advance(60_000);
        await now.s.tick();
        return (await types()).length === 0;
      });
      h.release();
      await now.s.idle();
      await tick(now, 60_000);
      await tick(now, 0);
      expect(await types()).toEqual([["monitor.degraded_ended", "sent"]]);
    } finally {
      quiet.mockRestore();
    }
    await now.s.stop();
  });

  test("slow and fast again behind a dead channel: nothing of it", async () => {
    expect(await slowThen(["dead", "slow", "slow", "ok", "ok", "ok"])).toEqual([
      [],
    ]);
  });

  test("fast and slow again before the end is taken: nothing more of it", async () => {
    expect(
      await slowThen(["slow", "slow", "dead", "ok", "ok", "slow", "slow"])
    ).toEqual([["monitor.degraded_started"]]);
  });

  test("a channel given to a monitor that is slow: its start, and none again to the others", async () => {
    const h = await harness();
    const first = await webhookChannel(h);
    const second = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [first],
        degradedMs: 100,
        retries: 0,
      })
    );
    const now: Play = { channel: first, h, id, s: scheduler(h) };
    const run = async (mode: Mode) => {
      h.setMode(mode, 500);
      await tick(now, 20_000);
      await tick(now, 20_000);
      await tick(now, 0);
    };
    const told = async () =>
      await Promise.all(
        [first, second].map(async (each) =>
          (await queuedFor(h, each)).map(({ payload }) => payload.type)
        )
      );
    await run("slow");
    await h.storage.monitors.addChannel([id], second);
    await h.storage.bump();
    await run("slow");
    expect(await told()).toEqual([
      ["monitor.degraded_started"],
      ["monitor.degraded_started"],
    ]);
    await run("ok");
    expect(await told()).toEqual([
      ["monitor.degraded_started", "monitor.degraded_ended"],
      ["monitor.degraded_started", "monitor.degraded_ended"],
    ]);
    await now.s.stop();
  });

  test("a slow monitor's page: the slow checks counted so far, until its notification goes", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        degradedMs: 100,
        failureThreshold: 3,
        retries: 0,
      })
    );
    const now: Play = { channel, h, id, s: scheduler(h) };
    const counted: unknown[] = [];
    const slowCheck = async () => {
      h.setMode("slow", 500);
      await tick(now, 20_000);
      const read = await readMonitorDetail(h.storage, id, {
        now: h.io.now(),
        range: "24h",
        requestOrigin: undefined,
        slowCount: now.s.slowCount,
      });
      counted.push(read.ok && read.detail.telling);
    };
    await slowCheck();
    await restart(now);
    await slowCheck();
    expect(await queuedFor(h, channel)).toEqual([]);
    await slowCheck();
    expect(counted).toEqual([
      { kind: "counting_slow", needed: 3, seen: 1 },
      { kind: "counting_slow", needed: 3, seen: 2 },
      undefined,
    ]);
    expect(
      (await queuedFor(h, channel)).map(({ payload }) => payload.type)
    ).toEqual(["monitor.degraded_started"]);
    await now.s.stop();
  });

  test("the late down says what the check that let it go saw", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        failureThreshold: 2,
        retries: 0,
      })
    );
    const s = scheduler(h);
    const now = { channel, h, id, s };
    h.setMode("error");
    await tick(now, 0);
    await open?.server.stop(true);
    await tick(now, 20_000);
    expect(
      (await queuedFor(h, channel)).map(({ payload }) => payload)
    ).toMatchObject([
      { data: { reason: "connection_refused" }, type: "monitor.down" },
    ]);
    await s.stop();
  });

  test("a degraded period that turns into an outage of a trouble already told is told to have ended", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        degradedMs: 1,
        retries: 0,
        successThreshold: 3,
      })
    );
    const now = { channel, h, id, s: scheduler(h) };
    for (const mode of [
      "error",
      "slow",
      "slow",
      "error",
      "error",
      "error",
    ] as const) {
      h.setMode(mode);
      // biome-ignore lint/performance/noAwaitInLoops: one check after another
      await tick(now, 20_000);
    }
    expect(
      (await queuedFor(h, channel)).map(({ payload }) => payload.type)
    ).toEqual([
      "monitor.down",
      "monitor.degraded_started",
      "monitor.degraded_ended",
    ]);
    await now.s.stop();
  });
});

describe("a channel saved for the monitors that have none, while the scheduler runs", () => {
  /** A monitor over a target of its own, which the test stops. */
  async function mortal(h: Harness, name: string) {
    const target = Bun.serve({
      fetch: () => new Response("up"),
      hostname: "127.0.0.1",
      port: 0,
    });
    const monitor = await h.storage.monitors.create(
      input(name, http(target.port ?? 0), { retries: 0 })
    );
    return { id: monitor.id, stop: () => target.stop(true) };
  }

  /** Saves a webhook channel at the local target with the form's switch on. */
  async function savedForSilent(h: Harness): Promise<string> {
    const saved = await createChannel(
      h.storage,
      key,
      {
        appliesToNew: false,
        locale: undefined,
        name: "First",
        type: "webhook",
        values: { url: `http://127.0.0.1:${h.port}/hook` },
      },
      { forSilentMonitors: true }
    );
    if (!saved.ok) {
      throw new Error(saved.reason);
    }
    return saved.channel.id;
  }

  /** One interval later: the checks, then the messages they queued. */
  async function nextRound(h: Harness, s: ReturnType<typeof scheduler>) {
    h.advance(20_000);
    await s.tick();
    await s.idle();
    await s.tick();
    await s.idle();
  }

  test("a target that dies after the save: its message arrives at the channel", async () => {
    const h = await harness();
    const site = await mortal(h, "Site");
    const s = scheduler(h);
    await nextRound(h, s);
    const channel = await savedForSilent(h);
    await site.stop();
    await nextRound(h, s);
    const [sent] = await queuedFor(h, channel);
    expect(sent).toMatchObject({
      payload: { data: { monitor: { id: site.id } }, type: "monitor.down" },
      status: "sent",
    });
    expect(h.seen.map((headers) => headers.get("webhook-id"))).toEqual([
      sent?.id ?? "",
    ]);
    await s.stop();
  });

  test("a monitor given a channel since the form opened: each death is told to its own channel", async () => {
    const h = await harness();
    const taken = await mortal(h, "Taken");
    const silent = await mortal(h, "Silent");
    const other = await webhookChannel(h);
    const s = scheduler(h);
    await nextRound(h, s);
    await changeMonitors(h.storage, [taken.id], {
      channel: other,
      kind: "add_channel",
    });
    await nextRound(h, s);
    const channel = await savedForSilent(h);
    await Promise.all([taken.stop(), silent.stop()]);
    await nextRound(h, s);
    const told = async (id: string) =>
      (await queuedFor(h, id)).map(({ payload, status }) => [
        payload.type === "monitor.down" ? payload.data.monitor.id : undefined,
        status,
      ]);
    expect(await told(other)).toEqual([[taken.id, "sent"]]);
    expect(await told(channel)).toEqual([[silent.id, "sent"]]);
    await s.stop();
  });
});

describe("a channel deleted while the scheduler runs", () => {
  test("a monitor that also notifies another channel: its next Down reaches the one left", async () => {
    const h = await harness();
    const gone = await webhookChannel(h);
    const left = await webhookChannel(h);
    await h.storage.monitors.create(
      input("Site", http(h.port), { channels: [gone, left], retries: 0 })
    );
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    expect(await deleteChannel(h.storage, gone)).toEqual({ ok: true });
    h.setMode("error");
    h.advance(20_000);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await s.tick();
      await s.idle();
    } finally {
      quiet.mockRestore();
    }
    expect(
      (await queuedFor(h, left)).map(({ payload }) => payload.type)
    ).toEqual(["monitor.down"]);
    await s.stop();
  });
});

describe("the scheduler hands monitor events to the operator notifications", () => {
  test("a flapping monitor queues one notification per state change, with the stored public address's links", async () => {
    const h = await harness();
    await h.storage.settings.set(publicAddress, "https://status.example.test");
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { channels: [channel], retries: 0 })
    );
    const s = scheduler(h);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await s.tick();
      await s.idle();
      for (const mode of ["error", "ok", "error", "ok"] as const) {
        h.setMode(mode);
        h.advance(20_000);
        // biome-ignore lint/performance/noAwaitInLoops: each check follows the one before
        await s.tick();
        await s.idle();
      }
    } finally {
      quiet.mockRestore();
    }
    const queued = await queuedFor(h, channel);
    expect(queued.map((each) => each.payload.type)).toEqual([
      "monitor.down",
      "monitor.recovered",
      "monitor.down",
      "monitor.recovered",
    ]);
    expect(queued[0]?.payload).toMatchObject({
      data: {
        incidentUrl: `https://status.example.test/admin/incidents/new?monitor=${id}`,
        monitor: {
          adminUrl: `https://status.example.test/admin/monitors/${id}`,
          id,
          name: "Site",
        },
        reason: "unexpected_status",
      },
    });
    const first = (await h.storage.outages.list(id)).at(-1);
    expect((first?.endedAt ?? 0) - (first?.startedAt ?? 0)).toBe(20_000);
    expect(queued[1]?.payload).toMatchObject({
      data: { downtimeMs: 20_000 },
    });
    await s.stop();
  });

  test("an event the monitor switched off queues nothing; the ones switched on still go", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        events: ["recovered"],
        retries: 0,
      })
    );
    const s = scheduler(h);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      h.setMode("error");
      await s.tick();
      await s.idle();
      h.setMode("ok");
      h.advance(20_000);
      await s.tick();
      await s.idle();
    } finally {
      quiet.mockRestore();
    }
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.type)
    ).toEqual(["monitor.recovered"]);
    await s.stop();
  });

  test("under a notification hold a monitor's down, reminder and recovered queue nothing, and once the hold ends its next event is queued", async () => {
    const h = await harness();
    await h.storage.settings.set(notificationHold, h.io.now());
    const channel = await webhookChannel(h);
    await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        reminderMs: 5 * 60_000,
        retries: 0,
      })
    );
    const s = scheduler(h);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      h.setMode("error");
      await s.tick();
      await s.idle();
      h.advance(5 * 60_000 + 1000);
      await s.tick();
      await s.idle();
      h.setMode("ok");
      h.advance(20_000);
      await s.tick();
      await s.idle();
      expect(await queuedFor(h, channel)).toEqual([]);
      await endNotificationHold(h.storage);
      h.setMode("error");
      h.advance(20_000);
      await s.tick();
      await s.idle();
    } finally {
      quiet.mockRestore();
    }
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.type)
    ).toEqual(["monitor.down"]);
    await s.stop();
  });

  test('a reminder repeats "still down" at its interval while the monitor stays down', async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        reminderMs: 5 * 60_000,
        retries: 0,
      })
    );
    const s = scheduler(h);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      h.setMode("error");
      await s.tick();
      await s.idle();
      h.advance(5 * 60_000 - 1000);
      await s.tick();
      await s.idle();
      expect(
        (await queuedFor(h, channel)).map((each) => each.payload.type)
      ).toEqual(["monitor.down"]);
      h.advance(2000);
      await s.tick();
      await s.idle();
    } finally {
      quiet.mockRestore();
    }
    const queued = await queuedFor(h, channel);
    expect(queued.map((each) => each.payload.type)).toEqual([
      "monitor.down",
      "monitor.reminder",
    ]);
    expect(queued[1]?.payload).toMatchObject({
      data: { reason: "unexpected_status" },
    });
    await s.stop();
  });

  test("an outage acknowledged while the scheduler runs reminds no more, its checks go on, and its recovery is sent", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        reminderMs: 5 * 60_000,
        retries: 0,
      })
    );
    const s = scheduler(h);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      h.setMode("error");
      await s.tick();
      await s.idle();
      const [outage] = await h.storage.outages.ongoing();
      if (!outage) {
        throw new Error("the outage did not open");
      }
      const acknowledgedAt = h.io.now();
      await h.storage.outages.acknowledge(id, outage.startedAt, acknowledgedAt);
      s.acknowledge({ ...outage, acknowledgedAt });
      h.advance(11 * 60_000);
      await s.tick();
      await s.idle();
      h.setMode("ok");
      h.advance(60_000);
      await s.tick();
      await s.idle();
    } finally {
      quiet.mockRestore();
    }
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.type)
    ).toEqual(["monitor.down", "monitor.recovered"]);
    expect((await h.storage.checks.recent(id, 10)).length).toBeGreaterThan(2);
    await s.stop();
  });

  test("monitors that appear with their history while the scheduler runs, as an import writes them, keep their state and their open outage's reminders", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const s = scheduler(h);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await s.tick();
      await s.idle();
      const slow = await h.storage.monitors.create(
        input("Slow", http(h.port), { degradedMs: 1, retries: 0 })
      );
      const down = await h.storage.monitors.create(
        input(
          "Down",
          { ...http(h.port), assertions: [{ codes: ["404"], kind: "status" }] },
          { channels: [channel], reminderMs: 5 * 60_000, retries: 0 }
        )
      );
      // Their latest checks and the open outage, written as an import writes them, then one move of the counter.
      const at = h.io.now() - 60_000;
      const check = {
        attempts: 1,
        bytes: 5,
        responseMs: 400,
        startedAt: at,
        statusCode: 200,
      };
      await h.storage.transfer.writeChecks([
        {
          ...check,
          monitorId: slow.id,
          reason: reasons.slow,
          result: "degraded",
        },
        {
          ...check,
          monitorId: down.id,
          reason: reasons.unexpected_status,
          result: "down",
        },
      ]);
      await h.storage.transfer.writeOutages([
        {
          endedAt: undefined,
          monitorId: down.id,
          reason: reasons.unexpected_status,
          startedAt: at - 60_000,
        },
      ]);
      await h.storage.bump();
      h.setMode("slow");
      for (const step of [0, spreadWindowMs, 5 * 60_000]) {
        h.advance(step);
        // biome-ignore lint/performance/noAwaitInLoops: each tick follows the one before
        await s.tick();
        await s.idle();
      }
      expect(
        h.events
          .filter((event) => event.monitorId === slow.id)
          .map((event) => event.kind)
      ).not.toContain("degraded_started");
      expect(
        (await queuedFor(h, channel)).map((each) => each.payload.type)
      ).toContain("monitor.reminder");
    } finally {
      quiet.mockRestore();
    }
    await s.stop();
  });

  test("a monitor that appears keeps the others as the scheduler knows them: their state and their reminders' rhythm", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const site = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        reminderMs: 5 * 60_000,
        retries: 0,
      })
    );
    const s = scheduler(h);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await s.tick();
      await s.idle();
      h.setMode("error");
      h.advance(20_000);
      await s.tick();
      await s.idle();
      // The size guard's refused row: the newest stored check is older than the one the scheduler knows.
      await runSql(
        h.location,
        "DELETE FROM checks WHERE monitor_id = ? AND result = 2",
        [site.id]
      );
      // It appears just as the reminder falls due, so reading the outages again must not move that reminder on.
      h.advance(5 * 60_000 + 1000);
      await h.storage.monitors.create(input("New", http(h.port)));
      await h.storage.bump();
      for (const step of [0, 20_000]) {
        h.advance(step);
        // biome-ignore lint/performance/noAwaitInLoops: each tick follows the one before
        await s.tick();
        await s.idle();
      }
    } finally {
      quiet.mockRestore();
    }
    expect(
      h.events.filter(
        (event) => event.monitorId === site.id && event.kind === "down"
      )
    ).toHaveLength(1);
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.type)
    ).toEqual(["monitor.down", "monitor.reminder"]);
    await s.stop();
  });

  test("an https monitor's certificate within its threshold queues one warning, and a restart does not queue it again", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input(
        "Secure",
        { ...http(1), tlsExpiryDays: 14, url: "https://127.0.0.1:1/" },
        { channels: [channel], events: ["certificate_expiring"] }
      )
    );
    const now = h.io.now();
    await h.storage.certificates.replace({
      fingerprint: "61:53",
      issuer: "CN=Issuer",
      lastSeenAt: now,
      monitorId: id,
      names: ["127.0.0.1"],
      subject: "CN=127.0.0.1",
      validFrom: now - 80 * 86_400_000,
      // A minute past ten days, so the milliseconds the harness clock moves never round the days left down.
      validTo: now + 10 * 86_400_000 + 60_000,
    });
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (let boot = 0; boot < 2; boot += 1) {
        const s = scheduler(h);
        // biome-ignore lint/performance/noAwaitInLoops: two boots, one after the other
        await s.tick();
        await s.idle();
        await s.stop();
      }
    } finally {
      quiet.mockRestore();
    }
    const queued = await queuedFor(h, channel);
    expect(queued.map((each) => each.payload.type)).toEqual([
      "monitor.certificate_expiring",
    ]);
    expect(queued[0]?.payload).toMatchObject({
      data: { certificate: { daysLeft: 10 } },
    });
  });

  test("a monitor whose domain registration expires within 30 days queues one warning, a restart does not queue it again, and its registry is asked once that day", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const expiresAt = h.io.now() + 10 * 86_400_000 + 60_000;
    const asked: string[] = [];
    // A fake registry world: IANA's bootstrap file, raaqeb.dev's RDAP server, and the check's own target.
    const registry = ((request: string | URL | Request) => {
      const url = String(request);
      asked.push(url);
      if (url === "https://data.iana.org/rdap/dns.json") {
        return Promise.resolve(
          Response.json({
            services: [[["dev"], ["https://rdap.registry.test/"]]],
          })
        );
      }
      if (url === "https://rdap.registry.test/domain/raaqeb.dev") {
        return Promise.resolve(
          Response.json({
            events: [
              {
                eventAction: "expiration",
                eventDate: new Date(expiresAt).toISOString(),
              },
            ],
            ldhName: "raaqeb.dev",
          })
        );
      }
      if (url.startsWith("https://rdap.registry.test/")) {
        return Promise.resolve(new Response("{}", { status: 404 }));
      }
      return Promise.resolve(new Response("hello"));
    }) as typeof fetch;
    const io: LiveIo = {
      ...h.io,
      fetch: registry,
      whois: () => Promise.reject(new Error("no WHOIS in this test")),
    };
    const { id } = await h.storage.monitors.create(
      input(
        "Status",
        { ...http(1), url: "https://status.raaqeb.dev/" },
        { channels: [channel], events: ["domain_expiring"] }
      )
    );
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (let boot = 0; boot < 2; boot += 1) {
        const s = createScheduler(h.storage, io, {
          installKey: key,
          monotonic: h.monotonic,
          onEvent: (event) => h.events.push(event),
          refreshPeriodMs: Number.POSITIVE_INFINITY,
        });
        // biome-ignore lint/performance/noAwaitInLoops: two boots, one after the other
        await s.tick();
        await s.idle();
        await s.stop();
      }
    } finally {
      quiet.mockRestore();
    }
    const queued = await queuedFor(h, channel);
    expect(queued.map((each) => each.payload.type)).toEqual([
      "monitor.domain_expiring",
    ]);
    expect(queued[0]?.payload).toMatchObject({
      data: { domain: { daysLeft: 10, name: "raaqeb.dev" } },
    });
    expect(await h.storage.registrations.find(id)).toMatchObject({
      domain: "raaqeb.dev",
      expiresAt,
      warned: true,
    });
    expect(
      asked.filter((url) => url.startsWith("https://rdap.registry.test/"))
    ).toEqual(["https://rdap.registry.test/domain/raaqeb.dev"]);
  });
});

describe("a monitor that depends on another", () => {
  /** Monitors whose targets the test takes down by name, all notifying one channel; a dependent is checked every 20 seconds and a parent every minute, so a dependent's check fails first. */
  async function service(h: Harness) {
    const dead = new Set<string>();
    /** A target whose answer waits until the test lets it go. */
    const slow = new Map<string, Promise<void>>();
    /** The targets a check now waits on, among the slow ones. */
    const waited = new Set<string>();
    /** A target whose answer takes this long on the test's clock. */
    const lag = new Map<string, number>();
    const fetchByName = (async (url: string) => {
      const name = new URL(url).pathname.slice(1);
      // What the target was when the request left is what it answers.
      const status = dead.has(name) ? 500 : 200;
      h.advance(lag.get(name) ?? 0);
      if (slow.has(name)) {
        waited.add(name);
        await slow.get(name);
        waited.delete(name);
      }
      return new Response("", { status });
    }) as unknown as typeof fetch;
    const channel = await webhookChannel(h);
    const make = async (
      name: string,
      dependsOn: string[] = [],
      intervalMs = 60_000,
      more: Partial<MonitorInput> = {}
    ) =>
      (
        await h.storage.monitors.create(
          input(name, http(1, `/${name}`), {
            channels: [channel],
            intervalMs,
            retries: 0,
            ...(dependsOn.length > 0 && { dependsOn }),
            ...more,
          })
        )
      ).id;
    /** The checks of each monitor that settled: each opens or closes an outage last, if there is one to. */
    const settledChecks = new Map<string, number>();
    const settles =
      <Rest extends unknown[], Answer>(
        write: (monitorId: string, ...rest: Rest) => Promise<Answer>
      ) =>
      async (monitorId: string, ...rest: Rest) => {
        const answer = await write(monitorId, ...rest);
        settledChecks.set(monitorId, (settledChecks.get(monitorId) ?? 0) + 1);
        return answer;
      };
    const { outages } = h.storage;
    Object.assign(outages, {
      close: settles(outages.close.bind(outages)),
      open: settles(outages.open.bind(outages)),
    });
    const start = () =>
      createScheduler(
        h.storage,
        { ...h.io, fetch: fetchByName },
        {
          installKey: key,
          monotonic: h.monotonic,
          onEvent: (event) => h.events.push(event),
          refreshPeriodMs: Number.POSITIVE_INFINITY,
        }
      );
    const s = start();
    /** Resolves once an event of this kind was raised, for a test that cannot wait for every check in flight. */
    const raised = (kind: MonitorEvent["kind"]) =>
      until(() => h.events.some((event) => event.kind === kind));
    /** Resolves once a check waits on this slow target. */
    const hangs = (name: string) => until(() => waited.has(name));
    const stepOf = (running: typeof s) => async (ms: number) => {
      h.advance(ms);
      await running.tick();
      await running.idle();
    };
    const after = stepOf(s);
    /** The install started again on the same storage: a scheduler that remembers nothing. */
    const again = () => {
      const next = start();
      return { after: stepOf(next), s: next };
    };
    /** Every monitor notification queued so far, as its type and its monitor's name. */
    const sent = async () =>
      (await queuedFor(h, channel)).flatMap(({ payload }) =>
        "monitor" in payload.data
          ? [`${payload.type} ${payload.data.monitor.name}`]
          : []
      );
    /** A maintenance window over these monitors from `start` for `length`. */
    const windowOver = async (
      monitorIds: string[],
      from: number,
      length: number
    ) => {
      const component = await h.storage.components.create({
        description: undefined,
        monitorIds,
        name: { ar: "الخدمة" },
        status: "operational",
      });
      const created = await createWindow(
        h.storage,
        {
          componentIds: [component.id],
          endsAt: from + length,
          message: { ar: "صيانة" },
          startsAt: from,
          title: { ar: "صيانة" },
        },
        h.io.now()
      );
      if (!created.ok) {
        throw new Error(created.reason);
      }
      return component;
    };
    /** Resolves once this many checks of the monitor, a dependent, have settled, so a tick can start the next. */
    const counted = (monitorId: string, wanted: number) =>
      until(() => (settledChecks.get(monitorId) ?? 0) >= wanted);
    /** Each monitor's first check has run. */
    const settled = async () => {
      await after(0);
      await after(spreadWindowMs);
    };
    return {
      after,
      again,
      channel,
      counted,
      dead,
      hangs,
      lag,
      make,
      raised,
      s,
      sent,
      settled,
      slow,
      windowOver,
    };
  }

  test("a parent back up between the clock being set on and the next tick: its dependent is told at once", async () => {
    const h = await harness();
    const { after, dead, make, s, sent, settled, slow } = await service(h);
    const database = await make("database");
    await make("site", [database], 20_000);
    await settled();
    dead.add("database").add("site");
    await after(20_000);
    dead.delete("database");
    const { promise, resolve } = Promise.withResolvers<void>();
    slow.set("database", promise);
    h.advance(60_000);
    await s.tick();
    h.step(3_600_000);
    resolve();
    await s.idle();
    await after(1000);
    await after(1000);
    expect(await sent()).toEqual([
      "monitor.down database",
      "monitor.recovered database",
      "monitor.down site",
    ]);
  });

  test("a dependent that fails before its parent sends nothing: the parent is checked first", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    const database = await make("database");
    const site = await make("site", [database], 20_000);
    await settled();
    dead.add("database").add("site");
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down database"]);
    // The dependent's history stays true: its check is down and its outage open.
    expect(
      (await h.storage.outages.ongoing())
        .map((each) => each.monitorId)
        .toSorted(byText)
    ).toEqual([database, site].toSorted(byText));
    expect(h.events.map((event) => event.kind)).toEqual(["down", "down"]);
  });

  test("a dependent whose parent is up when checked notifies as any monitor does", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    const database = await make("database");
    await make("site", [database], 20_000);
    await settled();
    dead.add("site");
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down site"]);
  });

  test("a parent's recovery: a dependent that recovered with it is silent, one still down notifies", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    const database = await make("database");
    await make("with-it", [database], 20_000);
    await make("still-down", [database], 20_000);
    await settled();
    dead.add("database").add("with-it").add("still-down");
    await after(20_000);
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down database"]);
    dead.delete("database");
    dead.delete("with-it");
    await after(60_000);
    await after(1000);
    // Which of the two is queued first is not promised: on a clock the test holds still, the dependent's check counts as begun at the recovery.
    expect((await sent()).toSorted(byText)).toEqual([
      "monitor.down database",
      "monitor.down still-down",
      "monitor.recovered database",
    ]);
    dead.delete("still-down");
    await after(20_000);
    expect((await sent()).at(-1)).toBe("monitor.recovered still-down");
  });

  /** What the page of a monitor says of its open outage's notification, asked of the scheduler that decides it. */
  async function telling(h: Harness, s: Scheduler, id: string) {
    const read = await readMonitorDetail(h.storage, id, {
      holdOf: s.holdOf,
      now: h.io.now(),
      range: "24h",
      requestOrigin: undefined,
    });
    if (!read.ok) {
      throw new Error(read.reason);
    }
    return read.detail.telling;
  }

  test("a dependent held behind its parent: its page names the parent, and who was told once it recovers", async () => {
    const h = await harness();
    const { after, dead, make, s, sent, settled } = await service(h);
    const database = await make("database");
    const site = await make("site", [database], 20_000);
    await settled();
    dead.add("database").add("site");
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down database"]);
    expect(await telling(h, s, site)).toEqual({
      id: database,
      kind: "parent",
      name: "database",
    });
    dead.delete("database");
    await after(60_000);
    await after(1000);
    expect(await sent()).toContain("monitor.down site");
    expect(await telling(h, s, site)).toMatchObject({
      kind: "sends",
      sends: [{ name: "ops" }],
    });
  });

  test("a monitor told after 3 failed checks: its page counts them, and nothing is sent before the third", async () => {
    const h = await harness();
    const { after, dead, make, s, sent, settled } = await service(h);
    const site = await make("site", [], 20_000, { failureThreshold: 3 });
    await settled();
    dead.add("site");
    await after(20_000);
    expect(await sent()).toEqual([]);
    expect(await telling(h, s, site)).toEqual({
      kind: "counting",
      needed: 3,
      seen: 1,
    });
    await after(20_000);
    expect(await sent()).toEqual([]);
    expect(await telling(h, s, site)).toMatchObject({ seen: 2 });
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down site"]);
    expect(await telling(h, s, site)).toMatchObject({ kind: "sends" });
  });

  test("a down that failed and goes again within twenty minutes: its page says when, not that it failed", async () => {
    const h = await harness();
    const { after, dead, make, s, settled } = await service(h);
    const site = await make("site", [], 60_000);
    await settled();
    dead.add("hook").add("site");
    await after(60_000);
    for (const wait of [30_000, 120_000, 600_000]) {
      // biome-ignore lint/performance/noAwaitInLoops: one attempt after another
      await after(wait);
    }
    expect(await telling(h, s, site)).toMatchObject({
      kind: "sends",
      sends: [
        {
          at: h.io.now() + 1_200_000,
          failure: { reason: "unexpected_status" },
          status: "pending",
        },
      ],
    });
  });

  // SQLite has one writer at a time, so only Postgres can show the two at once.
  test.if(fixtureBackend() === "postgres")(
    "a recovery as its down's last attempt is stored: the channel gets the message that says both",
    async () => {
      const h = await harness();
      const { after, channel, dead, make, s, settled, slow } = await service(h);
      await make("site", [], 60_000);
      await settled();
      dead.add("hook").add("site");
      for (const wait of [60_000, 30_000, 120_000]) {
        // biome-ignore lint/performance/noAwaitInLoops: one attempt after another
        await after(wait);
      }
      await runSql(
        h.location,
        "CREATE FUNCTION linger() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(1); RETURN NEW; END'"
      );
      await runSql(
        h.location,
        "CREATE TRIGGER linger BEFORE UPDATE ON notifications FOR EACH ROW WHEN (NEW.reason IS NOT NULL) EXECUTE FUNCTION linger()"
      );
      dead.delete("site");
      const { promise, resolve } = Promise.withResolvers<void>();
      slow.set("site", promise);
      h.advance(600_000);
      await s.tick();
      await until(
        async () =>
          (
            await runSql(
              h.location,
              "SELECT 1 FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND datname = current_database()"
            )
          ).length > 0
      );
      resolve();
      await s.idle();
      expect(
        (await queuedFor(h, channel)).map(({ payload, status }) => [
          payload.type,
          status,
          "down" in payload.data,
        ])
      ).toEqual([["monitor.recovered", "pending", true]]);
    }
  );

  test("a down that waits as the clock is set back, reminders due: the down, then a reminder", async () => {
    const h = await harness();
    const { after, channel, dead, make, settled } = await service(h);
    await make("site", [], 60_000, { reminderMs: 900_000 });
    await settled();
    dead.add("hook").add("site");
    for (const wait of [60_000, 30_000, 120_000, 600_000, 180_000]) {
      // biome-ignore lint/performance/noAwaitInLoops: one attempt after another
      await after(wait);
    }
    h.step(-10_800_000);
    await after(1000);
    dead.delete("hook");
    for (let hour = 0; hour < 2; hour += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(3_600_000);
      await after(1000);
    }
    expect(
      (await queuedFor(h, channel)).map(({ payload, status }) => [
        payload.type,
        status,
      ])
    ).toEqual([
      ["monitor.down", "sent"],
      ["monitor.reminder", "sent"],
    ]);
  });

  test("a waiting down withdrawn by a pause: the next outage's page speaks of its own alone", async () => {
    const h = await harness();
    const { after, dead, make, s, settled } = await service(h);
    const site = await make("site", [], 60_000);
    await settled();
    dead.add("hook").add("site");
    await after(60_000);
    await pauseMonitors(h.storage, [site]);
    await after(1000);
    expect(await telling(h, s, site)).toBeUndefined();
    await resumeMonitors(h.storage, [site]);
    dead.delete("hook");
    await after(60_000);
    const said = await telling(h, s, site);
    expect(said?.kind === "sends" && said.sends).toMatchObject([
      { failure: undefined, status: "sent" },
    ]);
  });

  test("a waiting down dropped as its channel left the monitor: its page names the new one alone", async () => {
    const h = await harness();
    const { after, dead, make, s, settled } = await service(h);
    const site = await make("site", [], 60_000);
    const other = await webhookChannel(h);
    await settled();
    dead.add("hook").add("site");
    await after(60_000);
    const monitor = await h.storage.monitors.find(site);
    if (!(monitor && isReadable(monitor))) {
      throw new Error("no monitor");
    }
    await h.storage.monitors.update(site, { ...monitor, channels: [other] });
    await h.storage.bump();
    await after(60_000);
    expect(await telling(h, s, site)).toMatchObject({
      kind: "sends",
      sends: [{ channelId: other, status: "pending" }],
    });
  });

  test("an outage its channel missed, and the next one: its page speaks of its own down alone", async () => {
    const h = await harness();
    const { after, channel, dead, make, s, settled } = await service(h);
    const site = await make("site", [], 60_000);
    await settled();
    dead.add("hook").add("site");
    await after(60_000);
    dead.delete("site");
    await after(60_000);
    dead.add("site");
    await after(60_000);
    expect(
      (await queuedFor(h, channel)).map(({ payload, status }) => [
        payload.type,
        status,
      ])
    ).toEqual([["monitor.down", "pending"]]);
    expect(await telling(h, s, site)).toMatchObject({
      kind: "sends",
      sends: [{ name: "ops", status: "pending" }],
    });
  });

  test("an outage inside a trouble already told: its page says who was told, and counts no checks", async () => {
    const h = await harness();
    const { after, dead, make, s, sent, settled } = await service(h);
    const site = await make("site", [], 20_000, {
      failureThreshold: 3,
      successThreshold: 2,
    });
    await settled();
    dead.add("site");
    await after(20_000);
    await after(20_000);
    await after(20_000);
    dead.delete("site");
    await after(20_000);
    dead.add("site");
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down site"]);
    expect(await telling(h, s, site)).toMatchObject({
      kind: "sends",
      sends: [{ name: "ops", status: "sent" }],
    });
  });

  test("a monitor that goes down inside a window: its page says until when nothing is sent", async () => {
    const h = await harness();
    const { after, dead, make, s, sent, settled, windowOver } =
      await service(h);
    const site = await make("site", [], 20_000);
    await settled();
    const from = h.io.now() + 20_000;
    await windowOver([site], from, 120_000);
    await after(20_000);
    dead.add("site");
    await after(20_000);
    expect(await sent()).toEqual([]);
    expect(await telling(h, s, site)).toEqual({
      kind: "window",
      until: from + 120_000,
    });
    await after(100_000);
    expect(await sent()).toEqual(["monitor.down site"]);
    expect(await telling(h, s, site)).toMatchObject({ kind: "sends" });
  });

  test("a dependent that notified before its parent failed is not announced again when the parent recovers", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    const database = await make("database", [], 20_000);
    await make("site", [database], 20_000);
    await settled();
    dead.add("site");
    // The parent's own check of this tick answers for it: a second one at the same moment could not be recorded.
    const logged = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await after(20_000);
      expect(logged.mock.calls.map(([line]) => String(line))).toEqual([]);
    } finally {
      logged.mockRestore();
    }
    dead.add("database");
    await after(20_000);
    dead.delete("database");
    await after(20_000);
    await after(1000);
    expect(await sent()).toEqual([
      "monitor.down site",
      "monitor.down database",
      "monitor.recovered database",
    ]);
  });

  test("a dependent's check begun before its parent recovered announces nothing, and the next one does", async () => {
    const h = await harness();
    const { after, dead, make, raised, s, sent, settled, slow } =
      await service(h);
    const database = await make("database", [], 100_000);
    await make("site", [database], 20_000);
    await settled();
    dead.add("database").add("site");
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down database"]);
    // The dependent's next check leaves while the database is down and not due, and its answer is slow to come.
    const answer = Promise.withResolvers<void>();
    slow.set("site", answer.promise);
    h.advance(20_000);
    await s.tick();
    dead.delete("database");
    h.advance(60_000);
    await s.tick();
    await raised("recovered");
    slow.delete("site");
    answer.resolve();
    await s.idle();
    expect(await sent()).toEqual([
      "monitor.down database",
      "monitor.recovered database",
    ]);
    await after(1000);
    expect((await sent()).at(-1)).toBe("monitor.down site");
  });

  test("a parent paused while it holds a dependent lets go: still down, the dependent notifies", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    const database = await make("database");
    await make("site", [database], 20_000);
    await settled();
    dead.add("database").add("site");
    await after(20_000);
    await pauseMonitors(h.storage, [database]);
    await after(1000);
    await after(1000);
    expect(await sent()).toEqual([
      "monitor.down database",
      "monitor.down site",
    ]);
  });

  test("two monitors that depend on each other silence nothing", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    const first = await make("first");
    const second = await make("second", [first]);
    const before = await h.storage.monitors.find(first);
    if (!(before && isReadable(before))) {
      throw new Error("the first monitor is gone");
    }
    await h.storage.monitors.update(first, { ...before, dependsOn: [second] });
    await h.storage.bump();
    await settled();
    dead.add("first").add("second");
    await after(60_000);
    expect((await sent()).toSorted(byText)).toEqual([
      "monitor.down first",
      "monitor.down second",
    ]);
  });

  test("a restart while a dependent is held keeps it held, and it notifies after its parent recovers", async () => {
    const h = await harness();
    const { after, again, dead, make, s, sent, settled } = await service(h);
    const database = await make("database");
    await make("site", [database], 20_000, { reminderMs: 300_000 });
    await settled();
    dead.add("database").add("site");
    await after(20_000);
    await s.stop();
    const next = again();
    await next.after(1000);
    for (let step = 0; step < 20; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await next.after(20_000);
    }
    expect(await sent()).toEqual(["monitor.down database"]);
    dead.delete("database");
    for (let step = 0; step < 4; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await next.after(20_000);
    }
    expect(await sent()).toEqual([
      "monitor.down database",
      "monitor.recovered database",
      "monitor.down site",
    ]);
    dead.delete("site");
    await next.after(20_000);
    expect((await sent()).at(-1)).toBe("monitor.recovered site");
    await next.s.stop();
  });

  test("an outage opened as the install stopped is announced by the next run's first down check", async () => {
    const h = await harness();
    const { again, dead, make, raised, s, sent, settled, slow } =
      await service(h);
    const database = await make("database", [], 600_000);
    await make("site", [database], 20_000);
    await settled();
    const answer = Promise.withResolvers<void>();
    slow.set("database", answer.promise);
    dead.add("site");
    h.advance(20_000);
    await s.tick();
    await raised("down");
    // Stopped while the database is being checked: nothing is sent on a guess.
    await s.stop();
    answer.resolve();
    slow.delete("database");
    expect(await sent()).toEqual([]);
    const next = again();
    await next.after(1000);
    await next.after(20_000);
    expect(await sent()).toEqual(["monitor.down site"]);
    await next.s.stop();
  });

  test("a window over a parent and its dependent ending while the parent is down announces the parent only", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled, windowOver } = await service(h);
    const database = await make("database");
    const site = await make("site", [database], 20_000);
    await settled();
    await windowOver([database, site], h.io.now() + 20_000, 300_000);
    await after(20_000);
    dead.add("database").add("site");
    for (let step = 0; step < 13; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(20_000);
    }
    expect(await sent()).toEqual([]);
    for (let step = 0; step < 4; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(20_000);
    }
    expect(await sent()).toEqual(["monitor.down database"]);
    dead.clear();
    for (let step = 0; step < 6; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(20_000);
    }
    expect(await sent()).toEqual([
      "monitor.down database",
      "monitor.recovered database",
    ]);
  });

  test("a window over the dependent alone ending while its parent is down announces nothing", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled, windowOver } = await service(h);
    const database = await make("database");
    const site = await make("site", [database], 20_000);
    await settled();
    dead.add("database").add("site");
    await after(20_000);
    await windowOver([site], h.io.now() + 20_000, 120_000);
    for (let step = 0; step < 10; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(20_000);
    }
    expect(await sent()).toEqual(["monitor.down database"]);
    dead.delete("database");
    for (let step = 0; step < 6; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(20_000);
    }
    expect(await sent()).toEqual([
      "monitor.down database",
      "monitor.recovered database",
      "monitor.down site",
    ]);
  });

  test("a parent checked from a probe holds its dependent only while the probe's result is fresh", async () => {
    const h = await harness();
    const { after, dead, make, s, sent, settled } = await service(h);
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const database = await make("database", [], 60_000, {
      locations: [probe.id],
    });
    await make("site", [database], 20_000);
    await settled();
    h.advance(1000);
    s.report(probe.id, [probeSaw(database, "up")]);
    await after(20_000);
    s.report(probe.id, [probeSaw(database, "down")]);
    await after(1000);
    dead.add("site");
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down database"]);
    // The probe says nothing more: its result ages past what counts as known.
    for (let step = 0; step < 10; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(20_000);
    }
    expect(await sent()).toEqual([
      "monitor.down database",
      "monitor.down site",
    ]);
  });

  test("a parent checked from a probe alone is not checked for its dependent's sake", async () => {
    const h = await harness();
    const { after, dead, make, s, sent, settled } = await service(h);
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const database = await make("database", [], 60_000, {
      locations: [probe.id],
    });
    await make("site", [database], 20_000);
    await settled();
    h.advance(1000);
    s.report(probe.id, [probeSaw(database, "up")]);
    await after(1000);
    const checks = await h.count(database);
    dead.add("site");
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down site"]);
    // A run would only write the probe's old answer again.
    expect(await h.count(database)).toBe(checks);
  });

  test("a heartbeat parent that was down, then paused and resumed, holds nothing until judged again", async () => {
    const h = await harness();
    const { after, channel, dead, make, sent, settled } = await service(h);
    const { id: nightly } = await h.storage.monitors.create(
      input(
        "nightly",
        { schedule: { everyMs: 86_400_000, kind: "every" }, type: "heartbeat" },
        { channels: [channel] }
      )
    );
    await make("site", [nightly], 20_000);
    await settled();
    await after(2 * 86_400_000);
    await pauseMonitors(h.storage, [nightly]);
    await after(1000);
    await resumeMonitors(h.storage, [nightly]);
    await after(1000);
    dead.add("site");
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down nightly", "monitor.down site"]);
  });

  test("a probe-run dependent is announced only by a result begun after its parent recovered", async () => {
    const h = await harness();
    const { after, dead, make, s, sent, settled } = await service(h);
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const database = await make("database");
    const site = await make("site", [database], 60_000, {
      locations: [probe.id],
    });
    await settled();
    const saw = (result: "up" | "down") =>
      s.report(probe.id, [probeSaw(site, result)]);
    h.advance(1000);
    saw("up");
    await after(60_000);
    dead.add("database");
    await after(60_000);
    saw("down");
    await after(1000);
    dead.delete("database");
    await after(60_000);
    for (let step = 0; step < 5; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(1000);
    }
    const recovered = ["monitor.down database", "monitor.recovered database"];
    expect(await sent()).toEqual(recovered);
    saw("down");
    await after(60_000);
    expect(await sent()).toEqual([...recovered, "monitor.down site"]);
  });

  test("the change counter moves when a dependent's outage opens, before its parent is checked", async () => {
    const h = await harness();
    const { dead, make, raised, s, sent, settled, slow } = await service(h);
    const database = await make("database", [], 600_000);
    await make("site", [database], 20_000);
    await settled();
    const answer = Promise.withResolvers<void>();
    slow.set("database", answer.promise);
    dead.add("site");
    const before = await h.storage.changeCounter();
    h.advance(20_000);
    await s.tick();
    await raised("down");
    expect(await h.storage.changeCounter()).toBe(before + 1);
    expect(await sent()).toEqual([]);
    answer.resolve();
    await s.idle();
    expect(await sent()).toEqual(["monitor.down site"]);
  });

  test("a held dependent's certificate warning waits for its parent's recovery, unlogged", async () => {
    const h = await harness();
    const { after, channel, dead, make, settled } = await service(h);
    const database = await make("database");
    const { id: secure } = await h.storage.monitors.create(
      input(
        "secure",
        { ...http(1), tlsExpiryDays: 14, url: "https://127.0.0.1:1/secure" },
        {
          channels: [channel],
          dependsOn: [database],
          intervalMs: 20_000,
          retries: 0,
        }
      )
    );
    const now = h.io.now();
    const expiresIn = (days: number) =>
      h.storage.certificates.replace({
        fingerprint: `61:${days}`,
        issuer: "CN=Issuer",
        lastSeenAt: now,
        monitorId: secure,
        names: ["127.0.0.1"],
        subject: "CN=127.0.0.1",
        validFrom: now - 80 * 86_400_000,
        validTo: now + days * 86_400_000 + 3_600_000,
      });
    await expiresIn(20);
    await settled();
    dead.add("database").add("secure");
    await after(60_000);
    // Inside its threshold only now, with its parent down.
    await expiresIn(10);
    const warnings = () =>
      h.events.filter((event) => event.kind === "certificate_expiring");
    const lines: string[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation((text) => {
      lines.push(String(text));
      return true;
    });
    try {
      for (let step = 0; step < 15; step += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one tick after another
        await after(20_000);
      }
      expect(warnings()).toEqual([]);
      dead.delete("database");
      for (let step = 0; step < 15; step += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one tick after another
        await after(20_000);
      }
    } finally {
      stderr.mockRestore();
    }
    expect(warnings()).toHaveLength(1);
    expect(lines.filter((line) => line.includes("notification"))).toEqual([]);
  });

  test("a dependent announced before its parent failed sends its recovered notification behind it", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    const database = await make("database", [], 20_000);
    await make("site", [database], 20_000);
    await settled();
    dead.add("site");
    await after(20_000);
    dead.add("database");
    await after(20_000);
    dead.delete("site");
    await after(20_000);
    expect(await sent()).toEqual([
      "monitor.down site",
      "monitor.down database",
      "monitor.recovered site",
    ]);
  });

  test("a held dependent that comes back degraded sends degraded started, and ended when fast again", async () => {
    const h = await harness();
    const { after, dead, lag, make, sent, settled } = await service(h);
    const database = await make("database", [], 20_000);
    await make("site", [database], 60_000, { degradedMs: 100 });
    await settled();
    dead.add("database").add("site");
    await after(60_000);
    dead.clear();
    lag.set("site", 500);
    await after(20_000);
    await after(1000);
    await after(60_000);
    expect(await sent()).toEqual([
      "monitor.down database",
      "monitor.recovered database",
      "monitor.degraded_started site",
    ]);
    lag.delete("site");
    await after(60_000);
    await after(60_000);
    expect((await sent()).at(-1)).toBe("monitor.degraded_ended site");
  });

  test("two monitors whose dependency is turned around mid-wait do not wait for each other", async () => {
    const h = await harness();
    const { after, again, counted, dead, hangs, make, s, sent, settled, slow } =
      await service(h);
    const third = await make("third", [], 600_000);
    const second = await make("second", [third], 600_000);
    const first = await make("first", [second], 20_000);
    await settled();
    dead.add("first").add("second").add("third");
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down third"]);
    // After a restart nothing is known: the first, still down, waits for the second's check, which hangs.
    await s.stop();
    const next = again();
    const answer = Promise.withResolvers<void>();
    slow.set("second", answer.promise);
    const checks = await h.count(first);
    for (let passed = 0; passed <= spreadWindowMs; passed += 1000) {
      h.advance(1000);
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await next.s.tick();
    }
    await counted(first, checks + 1);
    await hangs("second");
    const [one, two] = await Promise.all([
      h.storage.monitors.find(first),
      h.storage.monitors.find(second),
    ]);
    if (!(one && isReadable(one) && two && isReadable(two))) {
      throw new Error("a monitor is gone");
    }
    await h.storage.monitors.update(first, { ...one, dependsOn: undefined });
    await h.storage.monitors.update(second, { ...two, dependsOn: [first] });
    await h.storage.bump();
    await next.s.tick();
    answer.resolve();
    // Two that waited for each other would end at the test's timeout.
    await next.s.idle();
    // The second now stands behind the first, which is down: it is held, as any dependent of a down parent.
    expect((await sent()).toSorted(byText)).toEqual([
      "monitor.down first",
      "monitor.down third",
    ]);
    await next.s.stop();
  });

  test("a dependent checked from here and a probe is not announced by the probe's older result", async () => {
    const h = await harness();
    const { after, dead, make, s, sent, settled } = await service(h);
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const database = await make("database", [], 20_000);
    const site = await make("site", [database], 60_000, {
      locations: [mainLocation, probe.id],
    });
    await settled();
    const saw = (result: "up" | "down") =>
      s.report(probe.id, [probeSaw(site, result)]);
    h.advance(1000);
    saw("up");
    await after(1000);
    dead.add("database").add("site");
    await after(60_000);
    saw("down");
    await after(21_000);
    dead.clear();
    // Both targets answer again, and the probe has not checked since.
    for (let step = 0; step < 25; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(1000);
    }
    saw("up");
    await after(1000);
    expect(await sent()).toEqual([
      "monitor.down database",
      "monitor.recovered database",
    ]);
  });

  test("a parent's old down does not hold a dependent that fails later: the parent is checked again", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    const database = await make("database", [], 3_600_000);
    await make("site", [database], 20_000);
    await settled();
    dead.add("database").add("site");
    await after(20_000);
    // Both are back within two minutes, and the database's next check of its own is an hour away.
    dead.clear();
    for (let step = 0; step < 6; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(20_000);
    }
    dead.add("site");
    await after(20_000);
    expect(await sent()).toEqual([
      "monitor.down database",
      "monitor.recovered database",
      "monitor.down site",
    ]);
  });

  test("a dependent whose failing check was in flight as its parent recovered is checked again at once", async () => {
    const h = await harness();
    const { after, dead, make, raised, s, sent, settled, slow } =
      await service(h);
    const database = await make("database", [], 20_000);
    const site = await make("site", [database], 3_600_000);
    await settled();
    dead.add("database");
    await after(20_000);
    const answer = Promise.withResolvers<void>();
    slow.set("site", answer.promise);
    dead.add("site");
    s.checkNow(site);
    h.advance(1000);
    await s.tick();
    // The database is seen back while the site's check hangs.
    dead.delete("database");
    h.advance(20_000);
    await s.tick();
    await raised("recovered");
    slow.delete("site");
    answer.resolve();
    await s.idle();
    const recovered = ["monitor.down database", "monitor.recovered database"];
    expect(await sent()).toEqual(recovered);
    await after(1000);
    expect(await sent()).toEqual([...recovered, "monitor.down site"]);
  });

  test("a parent checked from a probe holds its dependent until its own run settles up", async () => {
    const h = await harness();
    const { after, dead, make, s, sent, settled, slow } = await service(h);
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const database = await make("database", [], 60_000, {
      locations: [probe.id],
    });
    await make("site", [database], 20_000);
    await settled();
    const saw = (result: "up" | "down") =>
      s.report(probe.id, [probeSaw(database, result)]);
    h.advance(1000);
    saw("up");
    await after(1000);
    saw("down");
    await after(1000);
    dead.add("site");
    await after(20_000);
    const answer = Promise.withResolvers<void>();
    slow.set("site", answer.promise);
    h.advance(20_000);
    await s.tick();
    // The probe reports the database up between two ticks, while the site's older check settles.
    dead.delete("site");
    h.advance(500);
    saw("up");
    slow.delete("site");
    answer.resolve();
    await s.idle();
    expect(await sent()).toEqual(["monitor.down database"]);
    await after(500);
    await after(1000);
    expect(await sent()).toEqual([
      "monitor.down database",
      "monitor.recovered database",
    ]);
  });

  test("a window's end and a check settling at the same moment send one down for each monitor", async () => {
    const h = await harness();
    const {
      after,
      counted,
      dead,
      hangs,
      make,
      s,
      sent,
      settled,
      slow,
      windowOver,
    } = await service(h);
    const first = await make("first", [], 20_000);
    const second = await make("second", [], 20_000);
    await settled();
    await windowOver([first, second], h.io.now() + 25_000, 100_000);
    await after(20_000);
    dead.add("first").add("second");
    for (let step = 0; step < 4; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(20_000);
    }
    const answer = Promise.withResolvers<void>();
    slow.set("second", answer.promise);
    const checks = await h.count(second);
    h.advance(24_000);
    await s.tick();
    await hangs("second");
    // The second monitor's check settles while the window's end is writing the first one's announcement.
    const announce = h.storage.outages.announce.bind(h.storage.outages);
    let written = false;
    Object.assign(h.storage.outages, {
      announce: async (...args: Parameters<typeof announce>) => {
        if (!written) {
          written = true;
          answer.resolve();
          await counted(second, checks + 1);
        }
        return await announce(...args);
      },
    });
    h.advance(1000);
    await s.tick();
    await s.idle();
    slow.delete("second");
    await after(20_000);
    expect((await sent()).toSorted(byText)).toEqual([
      "monitor.down first",
      "monitor.down second",
    ]);
  });

  test("a check settles as a window's end is written: one down", async () => {
    const h = await harness();
    const {
      after,
      counted,
      dead,
      hangs,
      make,
      s,
      sent,
      settled,
      slow,
      windowOver,
    } = await service(h);
    const site = await make("site", [], 20_000);
    await settled();
    await windowOver([site], h.io.now() + 20_000, 100_000);
    await after(20_000);
    dead.add("site");
    for (let step = 0; step < 4; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(20_000);
    }
    const answer = Promise.withResolvers<void>();
    slow.set("site", answer.promise);
    const checks = await h.count(site);
    h.advance(19_000);
    await s.tick();
    await hangs("site");
    const { advance } = h.storage.maintenance;
    const read = spyOn(h.storage.maintenance, "advance").mockImplementation(
      async (now) => {
        const moved = await advance(now);
        answer.resolve();
        await counted(site, checks + 1);
        // Time for what the check would send.
        await Bun.sleep(50);
        return moved;
      }
    );
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(read).toHaveBeenCalled();
    slow.delete("site");
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down site"]);
  });

  test("an announcement that could not be recorded is tried again at the next tick", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    await make("site", [await make("database")], 3_600_000);
    await settled();
    const announce = h.storage.outages.announce.bind(h.storage.outages);
    const database: { answers: boolean } = { answers: false };
    Object.assign(h.storage.outages, {
      announce: (...args: Parameters<typeof announce>) =>
        database.answers
          ? announce(...args)
          : Promise.reject(new Error("the database did not answer")),
    });
    dead.add("site");
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await after(3_600_000);
    } finally {
      stderr.mockRestore();
    }
    expect(await sent()).toEqual([]);
    database.answers = true;
    await after(1000);
    expect(await sent()).toEqual(["monitor.down site"]);
  });

  test("a monitor taken off a window's component while down is announced at the next tick", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled, windowOver } = await service(h);
    const site = await make("site", [], 3_600_000);
    await settled();
    const component = await windowOver([site], h.io.now() + 20_000, 36_000_000);
    await after(20_000);
    dead.add("site");
    await after(3_600_000);
    expect(await sent()).toEqual([]);
    await h.storage.components.update(component.id, {
      description: undefined,
      monitorIds: [],
      name: { ar: "الخدمة" },
      status: "operational",
    });
    await h.storage.bump();
    await after(1000);
    await after(1000);
    expect(await sent()).toEqual(["monitor.down site"]);
  });

  test("a down that waits, held by a window its monitor is then taken off: it goes at the next tick", async () => {
    const h = await harness();
    const { after, channel, dead, make, settled, windowOver } =
      await service(h);
    const statuses = async () =>
      (await queuedFor(h, channel)).map(({ status }) => status);
    const site = await make("site", [], 3_600_000);
    await settled();
    const start = h.io.now() + 3_600_000 + 40_000;
    const component = await windowOver([site], start, 36_000_000);
    dead.add("site").add("hook");
    await after(3_600_000);
    await after(60_000);
    dead.delete("hook");
    await after(600_000);
    expect(await statuses()).toEqual(["pending"]);
    await h.storage.components.update(component.id, {
      description: undefined,
      monitorIds: [],
      name: { ar: "الخدمة" },
      status: "operational",
    });
    await h.storage.bump();
    await after(1000);
    expect(await statuses()).toEqual(["sent"]);
  });

  test("a dead channel its monitor no longer uses: nothing of the outage goes to it", async () => {
    const h = await harness();
    const { after, channel, dead, make, sent, settled } = await service(h);
    const { id: other } = await h.storage.channels.create(
      {
        appliesToNew: false,
        config: {
          secret: newSigningSecret(),
          url: `http://127.0.0.1:${h.port}/other`,
        },
        locale: undefined,
        name: "other",
        type: "webhook",
      },
      undefined
    );
    const site = await make("site");
    await make("api");
    const moved = await make("shop");
    await settled();
    dead.add("hook").add("site").add("shop");
    // Long enough for both to be lost, and to be due again within the hour.
    for (let minutes = 0; minutes < 30; minutes += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(60_000);
    }
    for (const id of [site, moved]) {
      // biome-ignore lint/performance/noAwaitInLoops: one edit after another
      const monitor = await h.storage.monitors.find(id);
      if (!(monitor && isReadable(monitor))) {
        throw new Error("the monitor is gone");
      }
      await h.storage.monitors.update(id, { ...monitor, channels: [other] });
    }
    await h.storage.bump();
    dead.delete("hook");
    dead.add("api");
    await after(60_000);
    // One recovers before its down is due again, the other after.
    dead.delete("shop");
    for (let minutes = 0; minutes < 70; minutes += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(60_000);
    }
    dead.delete("site");
    await after(60_000);
    const taken = (await queuedFor(h, channel)).filter(
      ({ status }) => status !== "failed"
    );
    expect(taken.map(({ payload }) => payload.type)).toEqual(["monitor.down"]);
    expect((await sent()).at(-1)).toBe("monitor.down api");
  });

  test("a monitor paused while its down waits behind another's: the down never goes", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    await make("site");
    const api = await make("api");
    await settled();
    dead.add("hook").add("site");
    await after(60_000);
    dead.add("api");
    await after(60_000);
    await pauseMonitors(h.storage, [api]);
    dead.delete("hook");
    await after(60_000);
    await after(600_000);
    expect(await sent()).toEqual(["monitor.down site"]);
  });

  test("a down that waited through a reminder: the channel gets the down, then the next reminder", async () => {
    const h = await harness();
    const { after, channel, dead, make, sent, settled } = await service(h);
    await make("site", [], 60_000, { reminderMs: 900_000 });
    await settled();
    dead.add("hook").add("site");
    await after(60_000);
    for (const wait of [30_000, 120_000, 600_000]) {
      // biome-ignore lint/performance/noAwaitInLoops: one attempt after another
      await after(wait);
    }
    dead.delete("hook");
    for (let minutes = 0; minutes < 70; minutes += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(60_000);
    }
    const [first, second, ...others] = await sent();
    expect([first, second]).toEqual([
      "monitor.down site",
      "monitor.reminder site",
    ]);
    expect(others).not.toContain("monitor.down site");
    expect((await queuedFor(h, channel))[0]?.status).toBe("sent");
  });

  test("a channel repaired by a save, or proven by a test: everything it holds is sent at once", async () => {
    const h = await harness();
    const { after, channel, dead, make, s, settled } = await service(h);
    await make("site");
    await make("api");
    await settled();
    const saved = {
      appliesToNew: false,
      name: "ops",
      type: "webhook" as const,
      values: { url: `http://127.0.0.1:${h.port}/hook` },
    };
    const statuses = async () =>
      (await queuedFor(h, channel)).map(
        ({ payload, status }) => `${payload.type} ${status}`
      );
    dead.add("hook").add("site");
    await after(60_000);
    for (const wait of [30_000, 120_000, 600_000]) {
      // biome-ignore lint/performance/noAwaitInLoops: one attempt after another
      await after(wait);
    }
    dead.add("api");
    await after(60_000);
    const held = ["monitor.down pending", "monitor.down pending"];
    expect(await statuses()).toEqual(held);

    // A test the receiver refuses says nothing is repaired.
    await sendTest(h.storage, key, { ...h.io, fetch: refusing }, channel, s);
    await s.idle();
    expect((await statuses()).toSorted(byText)).toEqual([
      "channel.test failed",
      ...held,
    ]);

    dead.delete("hook");
    expect(
      await editChannel(h.storage, key, channel, saved, { scheduler: s })
    ).toMatchObject({ ok: true });
    await s.idle();
    expect(
      (await statuses()).filter((each) => each.includes("pending"))
    ).toEqual([]);

    dead.add("hook").delete("site");
    await after(60_000);
    expect(await statuses()).toContain("monitor.recovered pending");
    dead.delete("hook");
    await sendTest(h.storage, key, h.io, channel, s);
    await s.idle();
    expect(await statuses()).toContain("monitor.recovered sent");
  });

  test("the clock set on an hour after a channel's first refusal: it is not called failing", async () => {
    const h = await harness();
    const { after, dead, make, s, settled } = await service(h);
    await make("site");
    await settled();
    dead.add("hook").add("site");
    await after(60_000);
    h.step(3_600_000);
    await after(30_000);
    await after(1000);
    expect(s.failingChannels()).toEqual([]);
  });

  test("a dead channel proven by a test, with nothing waiting: the other channel hears it is back", async () => {
    const h = await harness();
    const { after, channel, dead, make, s, settled } = await service(h);
    const { id: other } = await h.storage.channels.create(
      {
        appliesToNew: false,
        config: {
          secret: newSigningSecret(),
          url: `http://127.0.0.1:${h.port}/other`,
        },
        locale: undefined,
        name: "other",
        type: "webhook",
      },
      undefined
    );
    await make("site");
    await settled();
    dead.add("hook").add("site");
    await after(60_000);
    dead.delete("site");
    for (const wait of [60_000, 30_000, 120_000, 600_000, 1000]) {
      // biome-ignore lint/performance/noAwaitInLoops: one attempt after another
      await after(wait);
    }
    const heard = async () =>
      (await queuedFor(h, other)).map(({ payload }) => payload.type);
    expect(await heard()).toEqual(["channel.failing"]);
    dead.delete("hook");
    await sendTest(h.storage, key, h.io, channel, s);
    await s.idle();
    await after(1000);
    expect(await heard()).toEqual(["channel.failing", "channel.recovered"]);
  });

  test("a stop as an outage opens: its notification is kept, and a recovery before it left says both", async () => {
    const h = await harness();
    const { again, channel, dead, make, s, sent, settled } = await service(h);
    await make("site", [], 20_000);
    await settled();
    dead.add("site");
    const opening = h.storage.outages.open.bind(h.storage.outages);
    const stopping = Promise.withResolvers<void>();
    Object.assign(h.storage.outages, {
      open: async (...args: Parameters<typeof opening>) => {
        const opened = await opening(...args);
        stopping.resolve(s.stop());
        return opened;
      },
    });
    h.advance(20_000);
    await s.tick();
    await stopping.promise;
    expect(await sent()).toEqual(["monitor.down site"]);
    // The channel answers only after the recovery, so the down notification cannot leave as the check runs.
    dead.delete("site");
    dead.add("hook");
    const next = again();
    await next.after(1000);
    dead.delete("hook");
    await next.after(30_000);
    const [both, ...others] = await queuedFor(h, channel);
    expect(others).toEqual([]);
    expect(both?.payload).toMatchObject({
      data: {
        down: { reason: "unexpected_status" },
        monitor: { name: "site" },
      },
      type: "monitor.recovered",
    });
    await next.s.stop();
  });

  test("a parent's hanging check does not hold the tick that ends another monitor's window", async () => {
    const h = await harness();
    const { after, dead, hangs, make, s, sent, settled, slow, windowOver } =
      await service(h);
    const database = await make("database", [], 600_000);
    await make("site", [database], 20_000);
    const other = await make("other", [], 20_000);
    await settled();
    await windowOver([other], h.io.now() + 1000, 60_000);
    await after(1000);
    await after(20_000);
    await after(20_000);
    const answer = Promise.withResolvers<void>();
    slow.set("database", answer.promise);
    dead.add("site");
    // The site fails, and its announcement waits for the database's check, which hangs.
    h.advance(19_000);
    await s.tick();
    await hangs("database");
    h.advance(500);
    await s.tick();
    h.advance(500);
    // A tick that waited for the check would end at the test's timeout.
    await s.tick();
    answer.resolve();
    await s.idle();
    expect(await sent()).toEqual(["monitor.down site"]);
  });

  test("a parent's hanging check does not hold another monitor's reminders", async () => {
    const h = await harness();
    const { after, dead, hangs, make, s, sent, settled, slow } =
      await service(h);
    const database = await make("database", [], 3_600_000);
    await make("site", [database], 20_000);
    await make("other", [], 20_000, { reminderMs: 300_000 });
    await settled();
    dead.add("other");
    await after(20_000);
    const answer = Promise.withResolvers<void>();
    slow.set("database", answer.promise);
    dead.add("site");
    h.advance(20_000);
    await s.tick();
    await hangs("database");
    for (let step = 0; step < 20; step += 1) {
      h.advance(20_000);
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await s.tick();
    }
    await until(async () => (await sent()).includes("monitor.reminder other"));
    answer.resolve();
    await s.idle();
  });

  test("an announcement that cannot be recorded does not check the parent again at every tick", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    const database = await make("database", [], 600_000);
    await make("site", [database], 60_000);
    await settled();
    await after(30_000);
    const announce = h.storage.outages.announce.bind(h.storage.outages);
    const disk: { full: boolean } = { full: true };
    Object.assign(h.storage.outages, {
      announce: (...args: Parameters<typeof announce>) =>
        disk.full ? Promise.reject(new Error("disk full")) : announce(...args),
    });
    dead.add("site");
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await after(60_000);
      const checks = await h.count(database);
      for (let step = 0; step < 30; step += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one tick after another
        await after(1000);
      }
      // At most the one check the site's own next check asks for, not one a second.
      expect((await h.count(database)) - checks).toBeLessThanOrEqual(1);
    } finally {
      stderr.mockRestore();
    }
    disk.full = false;
    await after(1000);
    expect(await sent()).toEqual(["monitor.down site"]);
  });

  test("a held heartbeat dependent paused and resumed between two ticks costs its parent no extra checks", async () => {
    const h = await harness();
    const { after, channel, dead, make, settled } = await service(h);
    const database = await make("database", [], 20_000);
    const { id: nightly } = await h.storage.monitors.create(
      input(
        "nightly",
        { schedule: { everyMs: 86_400_000, kind: "every" }, type: "heartbeat" },
        { channels: [channel], dependsOn: [database] }
      )
    );
    await settled();
    await after(86_400_000);
    dead.add("database");
    await after(20_000);
    for (let step = 0; step < 40; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another, until the heartbeat's window ends
      if ((await h.storage.outages.ongoing()).length === 2) {
        break;
      }
      await after(600_000);
    }
    // The pause closes the outage in the database between two ticks, while the notifications still hold it.
    await pauseMonitors(h.storage, [nightly]);
    await resumeMonitors(h.storage, [nightly]);
    dead.clear();
    await after(20_000);
    await after(20_000);
    const checks = await h.count(database);
    for (let step = 0; step < 60; step += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await after(1000);
    }
    expect((await h.count(database)) - checks).toBeLessThanOrEqual(3);
  });

  test("a degraded dependent that gets fast again behind a down parent sends its degraded ended", async () => {
    const h = await harness();
    const { after, dead, lag, make, sent, settled } = await service(h);
    const database = await make("database", [], 20_000);
    await make("site", [database], 20_000, { degradedMs: 100 });
    await settled();
    lag.set("site", 500);
    await after(20_000);
    await after(20_000);
    dead.add("database");
    await after(20_000);
    lag.delete("site");
    await after(20_000);
    await after(20_000);
    expect(await sent()).toEqual([
      "monitor.degraded_started site",
      "monitor.down database",
      "monitor.degraded_ended site",
    ]);
  });

  test("every degraded alert an operator was told of is closed by a message they receive", async () => {
    const h = await harness();
    const { after, counted, dead, lag, make, raised, s, sent, settled, slow } =
      await service(h);
    const database = await make("database", [], 600_000);
    const site = await make("site", [database], 20_000, { degradedMs: 100 });
    await settled();
    lag.set("site", 500);
    await after(20_000);
    await after(20_000);
    lag.delete("site");
    const checks = await h.count(site);
    // The site fails once and is fast again, all while its healthy parent's check is out.
    const answer = Promise.withResolvers<void>();
    slow.set("database", answer.promise);
    dead.add("site");
    h.advance(20_000);
    await s.tick();
    await counted(site, checks + 1);
    dead.delete("site");
    h.advance(20_000);
    await s.tick();
    await counted(site, checks + 2);
    await raised("recovered");
    slow.delete("database");
    answer.resolve();
    await s.idle();
    expect(await sent()).toEqual([
      "monitor.degraded_started site",
      "monitor.degraded_ended site",
    ]);
  });

  test("a degraded dependent that goes down behind its parent has its degraded period ended", async () => {
    const h = await harness();
    const { after, dead, lag, make, sent, settled } = await service(h);
    const database = await make("database", [], 20_000);
    await make("site", [database], 20_000, { degradedMs: 100 });
    await settled();
    lag.set("site", 500);
    await after(20_000);
    await after(20_000);
    lag.delete("site");
    dead.add("database").add("site");
    await after(20_000);
    await after(20_000);
    dead.clear();
    await after(20_000);
    await after(20_000);
    expect(await sent()).toEqual([
      "monitor.degraded_started site",
      "monitor.down database",
      "monitor.degraded_ended site",
      "monitor.recovered database",
    ]);
  });

  test("a dependent keeps being checked while its parent's check is out, and its recovery is recorded", async () => {
    const h = await harness();
    const { after, counted, dead, hangs, make, s, sent, settled, slow } =
      await service(h);
    const database = await make("database", [], 600_000);
    const site = await make("site", [database], 20_000);
    await settled();
    const answer = Promise.withResolvers<void>();
    slow.set("database", answer.promise);
    dead.add("site");
    h.advance(20_000);
    await s.tick();
    await hangs("database");
    const checks = await h.count(site);
    dead.delete("site");
    for (let step = 1; step <= 6; step += 1) {
      h.advance(20_000);
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another, each check recorded before the next
      await s.tick();
      await counted(site, checks + step);
    }
    expect((await h.count(site)) - checks).toBe(6);
    expect(await h.storage.outages.ongoing()).toEqual([]);
    answer.resolve();
    await s.idle();
    await after(20_000);
    expect(await sent()).toEqual([]);
  });

  test("a parent found down by a check that was out as its dependent failed is not checked a second time", async () => {
    const h = await harness();
    const { counted, dead, make, s, sent, settled, slow } = await service(h);
    const database = await make("database", [], 600_000);
    const site = await make("site", [database], 20_000);
    await settled();
    const checks = await h.count(database);
    const own = await h.count(site);
    const answer = Promise.withResolvers<void>();
    slow.set("database", answer.promise);
    dead.add("database").add("site");
    for (let step = 1; step <= 3; step += 1) {
      h.advance(20_000);
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another, each check recorded before the next
      await s.tick();
      // The site's checks go on, each asking for the database's, while the first one is still out.
      await counted(site, own + step);
    }
    slow.delete("database");
    answer.resolve();
    await s.idle();
    expect((await h.count(database)) - checks).toBe(1);
    expect(await sent()).toEqual(["monitor.down database"]);
  });

  test("an announcement written whose answer was lost is still sent, and its recovery too", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    await make("site", [await make("database")], 20_000);
    await settled();
    const announce = h.storage.outages.announce.bind(h.storage.outages);
    const connection: { drops: boolean } = { drops: true };
    Object.assign(h.storage.outages, {
      announce: async (...args: Parameters<typeof announce>) => {
        const written = await announce(...args);
        if (connection.drops) {
          connection.drops = false;
          throw new Error("connection closed");
        }
        return written;
      },
    });
    dead.add("site");
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await after(20_000);
    } finally {
      stderr.mockRestore();
    }
    // The second try finds its own time written and takes it for its own.
    expect(await sent()).toEqual(["monitor.down site"]);
    dead.delete("site");
    await after(20_000);
    expect(await sent()).toEqual([
      "monitor.down site",
      "monitor.recovered site",
    ]);
  });

  test("an outage opened with the answer lost: it is told at once, reminded, and announced when released", async () => {
    const h = await harness();
    const { after, channel, dead, make, sent, settled } = await service(h);
    const database = await make("database", [], 20_000);
    await make("site", [], 20_000, { reminderMs: 60_000 });
    await make("held", [database], 20_000);
    await settled();
    const opening = h.storage.outages.open.bind(h.storage.outages);
    const lost = new Set<string>();
    Object.assign(h.storage.outages, {
      open: async (...args: Parameters<typeof opening>) => {
        const opened = await opening(...args);
        if (!lost.has(args[0])) {
          lost.add(args[0]);
          throw new Error("connection closed");
        }
        return opened;
      },
    });
    dead.add("site").add("held");
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await after(20_000);
    } finally {
      stderr.mockRestore();
    }
    expect(await sent()).toEqual(["monitor.down site"]);
    expect((await queuedFor(h, channel))[0]?.status).toBe("sent");
    await after(20_000);
    expect(await sent()).toEqual(["monitor.down site", "monitor.down held"]);
    await after(20_000);
    await after(20_000);
    expect((await sent()).at(-1)).toBe("monitor.reminder site");
  });

  test("a held heartbeat dependent notifies when the last of its parents recovers", async () => {
    const h = await harness();
    const { after, dead, make, sent, settled } = await service(h);
    const database = await make("database");
    const storage = await make("storage");
    const [channel] = (await h.storage.monitors.find(database))?.channels ?? [];
    await h.storage.monitors.create(
      input(
        "backup",
        { schedule: { everyMs: 60_000, kind: "every" }, type: "heartbeat" },
        {
          channels: channel ? [channel] : [],
          dependsOn: [database, storage],
        }
      )
    );
    await settled();
    dead.add("database").add("storage");
    await after(60_000);
    // The backup's first window ends with no heartbeat while both are down.
    await after(72_000);
    const downs = ["monitor.down database", "monitor.down storage"];
    expect((await sent()).toSorted(byText)).toEqual(downs);
    // One parent back is not enough: the other still holds it.
    dead.delete("database");
    await after(60_000);
    expect((await sent()).toSorted(byText)).toEqual(
      [...downs, "monitor.recovered database"].toSorted(byText)
    );
    dead.delete("storage");
    await after(60_000);
    await after(0);
    // The backup's goes at the last parent's recovery; which of the two is queued first is not promised.
    expect((await sent()).slice(3).toSorted(byText)).toEqual([
      "monitor.down backup",
      "monitor.recovered storage",
    ]);
  });
});

describe("edges of the operator notifications on the scheduler", () => {
  test("a public address saved while running reaches the next notification's links", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { channels: [channel], retries: 0 })
    );
    const s = scheduler(h);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await s.tick();
      await s.idle();
      // The general page saves the address and moves the counter, as the general page does.
      await h.storage.settings.set(
        publicAddress,
        "https://status.example.test"
      );
      await h.storage.bump();
      h.setMode("error");
      h.advance(20_000);
      await s.tick();
      await s.idle();
    } finally {
      quiet.mockRestore();
    }
    const [sent] = await queuedFor(h, channel);
    expect(sent?.payload).toMatchObject({
      data: {
        monitor: {
          adminUrl: `https://status.example.test/admin/monitors/${id}`,
        },
      },
    });
    await s.stop();
  });

  test("a degraded monitor with a threshold queues degraded started and ended; one going down queues down alone", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        degradedMs: 100,
        retries: 0,
      })
    );
    const s = scheduler(h);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const mode of [
        "slow",
        "slow",
        "ok",
        "ok",
        "slow",
        "slow",
        "error",
      ] as const) {
        // An answer well past the threshold, while a fast one stays well under it on a busy machine.
        h.setMode(mode, 150);
        // biome-ignore lint/performance/noAwaitInLoops: each check follows the one before
        await s.tick();
        await s.idle();
        h.advance(20_000);
      }
    } finally {
      quiet.mockRestore();
    }
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.type)
    ).toEqual([
      "monitor.degraded_started",
      "monitor.degraded_ended",
      "monitor.degraded_started",
      "monitor.down",
    ]);
    await s.stop();
  });
});

describe("a certificate warning whose notification cannot be queued", () => {
  test("is not remembered on the record, so the next pass raises it again", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input(
        "Secure",
        { ...http(1), tlsExpiryDays: 14, url: "https://127.0.0.1:1/" },
        { channels: [channel], events: ["certificate_expiring"] }
      )
    );
    const now = h.io.now();
    await h.storage.certificates.replace({
      fingerprint: "61:53",
      issuer: "CN=Issuer",
      lastSeenAt: now,
      monitorId: id,
      names: ["127.0.0.1"],
      subject: "CN=127.0.0.1",
      validFrom: now - 80 * 86_400_000,
      validTo: now + 10 * 86_400_000,
    });
    const failing = () =>
      Promise.reject(new Error("the database did not answer"));
    const s = createScheduler(
      {
        ...h.storage,
        notifications: { ...h.storage.notifications, enqueue: failing },
      },
      h.io,
      { installKey: key, monotonic: h.monotonic }
    );
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await s.tick();
      await s.idle();
      await s.stop();
    } finally {
      quiet.mockRestore();
    }
    // The record must still be there, or a missing one would pass as unwarned.
    const record = await h.storage.certificates.find(id);
    expect(record?.fingerprint).toBe("61:53");
    expect(record?.warned).toBeUndefined();
  });
});

describe("a certificate warning with no channel selected", () => {
  test("is neither raised nor remembered, logs nothing pass after pass, and goes at the next pass once a channel is selected", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const secure = (channels: string[]) =>
      input(
        "Secure",
        { ...http(1), tlsExpiryDays: 14, url: "https://127.0.0.1:1/" },
        { channels, events: ["certificate_expiring"] }
      );
    const { id } = await h.storage.monitors.create(secure([]));
    const now = h.io.now();
    await h.storage.certificates.replace({
      fingerprint: "61:53",
      issuer: "CN=Issuer",
      lastSeenAt: now,
      monitorId: id,
      names: ["127.0.0.1"],
      subject: "CN=127.0.0.1",
      validFrom: now - 80 * 86_400_000,
      validTo: now + 10 * 86_400_000 + 60_000,
    });
    const s = scheduler(h, { certificatePeriodMs: 60_000 });
    const written: string[] = [];
    const quiet = spyOn(process.stderr, "write").mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    try {
      for (let pass = 0; pass < 3; pass += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one pass a minute, one after the other
        await s.tick();
        await s.idle();
        h.advance(60_000);
      }
      expect(
        h.events.filter((event) => event.kind === "certificate_expiring")
      ).toEqual([]);
      expect(written.filter((line) => line.includes("certificate"))).toEqual(
        []
      );
      expect((await h.storage.certificates.find(id))?.warned).toBeUndefined();
      await h.storage.monitors.update(id, secure([channel]));
      await h.storage.bump();
      await s.tick();
      await s.idle();
    } finally {
      quiet.mockRestore();
      await s.stop();
    }
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.type)
    ).toEqual(["monitor.certificate_expiring"]);
    expect((await h.storage.certificates.find(id))?.warned).toBe("threshold");
  });
});

describe("an expiry warning no selected channel takes", () => {
  test("a phone that takes outages alone: neither warning goes until it takes them, then both do", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const taking = (events: MonitorEventKind[]) =>
      h.storage.channels.update(channel, {
        appliesToNew: false,
        config: {},
        events,
        locale: undefined,
        name: "phone",
        type: "webhook",
      });
    await taking(["down", "recovered"]);
    const { id } = await h.storage.monitors.create(
      input(
        "Secure",
        { ...http(1), tlsExpiryDays: 14, url: "https://status.raaqeb.dev/" },
        { channels: [channel] }
      )
    );
    const now = h.io.now();
    const day = 86_400_000;
    await h.storage.certificates.replace({
      fingerprint: "61:53",
      issuer: "CN=Issuer",
      lastSeenAt: now,
      monitorId: id,
      names: ["status.raaqeb.dev"],
      subject: "CN=status.raaqeb.dev",
      validFrom: now - 80 * day,
      validTo: now + 10 * day + 60_000,
    });
    await h.storage.registrations.replace({
      domain: "raaqeb.dev",
      expiresAt: now + 10 * day,
      monitorId: id,
      readAt: now,
    });
    const answers = (() =>
      Promise.resolve(new Response("hello"))) as unknown as typeof fetch;
    const s = createScheduler(
      h.storage,
      { ...h.io, fetch: answers },
      {
        certificatePeriodMs: 60_000,
        installKey: key,
        monotonic: h.monotonic,
      }
    );
    const pass = async () => {
      await s.tick();
      await s.idle();
      h.advance(60_000);
    };
    const written: string[] = [];
    const quiet = spyOn(process.stderr, "write").mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    const warned = async () => [
      (await h.storage.certificates.find(id))?.warned,
      (await h.storage.registrations.find(id))?.warned,
    ];
    try {
      await pass();
      await pass();
      expect(await warned()).toEqual([undefined, false]);
      expect(written.filter((line) => line.includes("warning"))).toEqual([]);
      await taking(["certificate_expiring", "domain_expiring"]);
      await pass();
    } finally {
      quiet.mockRestore();
      await s.stop();
    }
    expect(await warned()).toEqual(["threshold", true]);
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.type).toSorted()
    ).toEqual(["monitor.certificate_expiring", "monitor.domain_expiring"]);
  });
});

describe("a monitor row unreadable at boot, then repaired", () => {
  test.each([
    [
      "its channel back before the repair: the down goes, then the recovered",
      true,
      ["monitor.down", "monitor.unreadable"],
      ["monitor.readable", "monitor.recovered"],
    ],
    [
      "its channel dead until after the repair: one message for both",
      false,
      [],
      ["monitor.unreadable", "monitor.readable", "monitor.recovered down"],
    ],
  ])(
    "a waiting down, its monitor unreadable since, %s",
    async (_, before, first, then) => {
      const h = await harness();
      const channel = await webhookChannel(h);
      const site = input("Site", http(h.port), {
        channels: [channel],
        retries: 0,
      });
      const { id } = await h.storage.monitors.create(site);
      const s = scheduler(h);
      const quiet = spyOn(process.stderr, "write").mockImplementation(
        () => true
      );
      const pass = async (ms: number) => {
        for (let gone = 0; gone < ms; gone += 10_000) {
          h.advance(10_000);
          // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
          await s.tick();
          await s.idle();
        }
      };
      const took = async () =>
        (await queuedFor(h, channel))
          .filter(({ status }) => status === "sent")
          .map(({ payload }) =>
            payload.type === "monitor.recovered" && payload.data.down
              ? `${payload.type} down`
              : payload.type
          );
      try {
        h.refuseHook(true);
        h.setMode("error");
        await pass(10_000);
        await unreadable(h, id);
        await h.storage.bump();
        await pass(60_000);
        if (before) {
          h.refuseHook(false);
        }
        await pass(15 * 60_000);
        expect((await took()).toSorted()).toEqual(first);
        expect(await h.storage.outages.ongoing()).toHaveLength(1);

        h.setMode("ok");
        await h.storage.monitors.update(id, site);
        await h.storage.bump();
        await pass(60_000);
        expect(await h.storage.outages.ongoing()).toEqual([]);
        h.refuseHook(false);
        await pass(15 * 60_000);
        expect((await took()).slice(first.length)).toEqual(then);
      } finally {
        quiet.mockRestore();
        await s.stop();
      }
    }
  );

  test("a monitor down, then unreadable, then repaired still down: reminded again", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const site = input("Site", http(h.port), {
      channels: [channel],
      reminderMs: 5 * 60_000,
      retries: 0,
    });
    const { id } = await h.storage.monitors.create(site);
    const s = scheduler(h);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    const reminders = async () => {
      h.advance(10 * 60_000);
      await s.tick();
      await s.idle();
      const sent = await queuedFor(h, channel);
      return sent.filter(({ payload }) => payload.type === "monitor.reminder")
        .length;
    };
    try {
      h.setMode("error");
      await s.tick();
      await s.idle();
      expect(await reminders()).toBe(1);
      await unreadable(h, id);
      await h.storage.bump();
      expect(await reminders()).toBe(1);
      await h.storage.monitors.update(id, site);
      await h.storage.bump();
      await reminders();
      expect(await reminders()).toBeGreaterThan(1);
    } finally {
      quiet.mockRestore();
      await s.stop();
    }
  });

  test("a monitor row unreadable at boot, then repaired, gets its open outage's reminders back", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        reminderMs: 5 * 60_000,
        retries: 0,
      })
    );
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      h.setMode("error");
      const first = scheduler(h);
      await first.tick();
      await first.idle();
      await first.stop();
      const [row] = await runSql(
        h.location,
        "SELECT config FROM monitors WHERE id = ?",
        [id]
      );
      await runSql(h.location, "UPDATE monitors SET config = ? WHERE id = ?", [
        '{"type":"ping"}',
        id,
      ]);
      const second = scheduler(h);
      await second.tick();
      await second.idle();
      // The operator repairs the row, which moves the counter.
      await runSql(h.location, "UPDATE monitors SET config = ? WHERE id = ?", [
        String(row?.config),
        id,
      ]);
      await h.storage.bump();
      h.advance(1000);
      await second.tick();
      await second.idle();
      h.advance(10 * 60_000);
      await second.tick();
      await second.idle();
      await second.stop();
    } finally {
      quiet.mockRestore();
    }
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.type)
    ).toContain("monitor.reminder");
  });
});

describe("maintenance windows on the scheduler", () => {
  /** A monitor at the local target, linked to a component, notifying a channel. */
  async function covered(h: Harness, overrides: Partial<MonitorInput> = {}) {
    await h.storage.settings.set(publicAddress, "https://status.example.test");
    const channel = await webhookChannel(h);
    const monitor = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        retries: 0,
        ...overrides,
      })
    );
    const web = await h.storage.components.create({
      description: undefined,
      monitorIds: [monitor.id],
      name: { ar: "Web" },
      status: "operational",
    });
    return { channel, monitor, web };
  }

  /** Schedules a window on the component from `start` for `length`, as the operator would. */
  async function schedule(
    h: Harness,
    componentId: string,
    start: number,
    length: number
  ): Promise<MaintenanceWindow> {
    const created = await createWindow(
      h.storage,
      {
        componentIds: [componentId],
        endsAt: start + length,
        message: { ar: "ننقل قاعدة البيانات إلى خادم أحدث." },
        startsAt: start,
        title: { ar: "ترقية قاعدة البيانات" },
      },
      h.io.now()
    );
    if (!created.ok) {
      throw new Error(created.reason);
    }
    return created.window;
  }

  test("scenario 3: under maintenance wins over the outage it overlaps, the window is not observed time, and the monitor still down at its end sends its down notification then", async () => {
    const h = await harness();
    const { channel, monitor, web } = await covered(h);
    const moved: MaintenanceWindow[] = [];
    const s = scheduler(h, { onMaintenance: (each) => moved.push(each) });
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await s.tick();
      await s.idle();
      const first = h.io.now();
      const start = first + 40_000;
      const window = await schedule(h, web.id, start, 2 * 60_000);
      // Every 20 seconds, the monitor's interval, down from the window's start on.
      for (let step = 1; step <= 8; step += 1) {
        h.setMode(step >= 2 ? "error" : "ok");
        h.advance(20_000);
        // biome-ignore lint/performance/noAwaitInLoops: each tick follows the one before
        await s.tick();
        await s.idle();
        if (step === 4) {
          const during = await readComponentStatuses(h.storage);
          expect(during.statuses.get(web.id)).toBe("under_maintenance");
          expect(await queuedFor(h, channel)).toEqual([]);
        }
      }
      expect(moved.map((each) => [each.id, each.stage])).toEqual([
        [window.id, "in_progress"],
        [window.id, "completed"],
      ]);
      const after = await readComponentStatuses(h.storage);
      expect(after.statuses.get(web.id)).toBe("major_outage");
      const queued = await queuedFor(h, channel);
      expect(queued.map((each) => each.payload.type)).toEqual(["monitor.down"]);
      expect(queued[0]?.payload).toMatchObject({
        data: {
          incidentUrl: `https://status.example.test/admin/incidents/new?monitor=${monitor.id}`,
          reason: "unexpected_status",
        },
      });
      const now = h.io.now();
      const detail = await readMonitorDetail(h.storage, monitor.id, {
        now,
        range: "24h",
        requestOrigin: "https://status.example.test",
      });
      if (!detail.ok) {
        throw new Error(detail.reason);
      }
      const [day] = detail.detail.uptime;
      // Only the 40 seconds before the window, and the moments since its end, are observed; the outage inside it is no downtime.
      expect(day?.observedMs).toBeLessThan(now - first - 115_000);
      expect(day?.observedMs).toBeGreaterThanOrEqual(40_000);
      expect(day?.downtimeMs).toBeLessThan(5000);
    } finally {
      stderr.mockRestore();
    }
  });

  test("a monitor that went down and recovered inside the window sends nothing, then or at its end", async () => {
    const h = await harness();
    const { channel, web } = await covered(h);
    const s = scheduler(h);
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await s.tick();
      await s.idle();
      await schedule(h, web.id, h.io.now(), 2 * 60_000);
      for (const mode of [
        "error",
        "error",
        "ok",
        "ok",
        "ok",
        "ok",
        "ok",
      ] as const) {
        h.setMode(mode);
        h.advance(20_000);
        // biome-ignore lint/performance/noAwaitInLoops: each tick follows the one before
        await s.tick();
        await s.idle();
      }
      expect(await queuedFor(h, channel)).toEqual([]);
    } finally {
      stderr.mockRestore();
    }
  });

  test("a read of the windows that fails is tried again at the next tick, so the window still starts", async () => {
    const h = await harness();
    const { web } = await covered(h);
    let failures = 1;
    const flaky: Storage = {
      ...h.storage,
      maintenance: {
        ...h.storage.maintenance,
        unfinished: () => {
          failures -= 1;
          return failures >= 0
            ? Promise.reject(new Error("the database did not answer"))
            : h.storage.maintenance.unfinished();
        },
      },
    };
    const s = createScheduler(flaky, h.io, {
      installKey: key,
      monotonic: h.monotonic,
    });
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      const window = await schedule(h, web.id, h.io.now(), 60_000);
      await s.tick();
      await s.idle();
      await s.tick();
      await s.idle();
      expect((await h.storage.maintenance.find(window.id))?.stage).toBe(
        "in_progress"
      );
    } finally {
      stderr.mockRestore();
    }
  });

  test("a monitor this version cannot read does not stop the windows from starting", async () => {
    const h = await harness();
    const { web } = await covered(h);
    const broken = await h.storage.monitors.create(
      input("Broken", http(h.port))
    );
    await runSql(h.location, "UPDATE monitors SET config = ? WHERE id = ?", [
      "{}",
      broken.id,
    ]);
    const s = scheduler(h);
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      const window = await schedule(h, web.id, h.io.now(), 60_000);
      await s.tick();
      await s.idle();
      expect((await h.storage.maintenance.find(window.id))?.stage).toBe(
        "in_progress"
      );
    } finally {
      stderr.mockRestore();
    }
  });

  test("stop waits for a window's move under way, so its bump and notifications land before the storage closes", async () => {
    const h = await harness();
    const { web } = await covered(h);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let advancing = false;
    const gated: Storage = {
      ...h.storage,
      maintenance: {
        ...h.storage.maintenance,
        advance: async (now) => {
          advancing = true;
          await gate;
          return h.storage.maintenance.advance(now);
        },
      },
    };
    const s = createScheduler(gated, h.io, {
      installKey: key,
      monotonic: h.monotonic,
    });
    await schedule(h, web.id, h.io.now(), 60_000);
    const ticking = s.tick();
    await until(() => advancing);
    let stopped = false;
    const stopping = s.stop().then(() => {
      stopped = true;
    });
    await Bun.sleep(20);
    expect(stopped).toBe(false);
    release();
    await ticking;
    await stopping;
    expect(stopped).toBe(true);
  });

  test("the change counter moves when a window starts and again when it completes", async () => {
    const h = await harness();
    const { web } = await covered(h);
    const s = scheduler(h);
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await s.tick();
      await s.idle();
      await schedule(h, web.id, h.io.now() + 30_000, 60_000);
      await s.tick();
      await s.idle();
      const before = await h.storage.changeCounter();
      h.advance(30_000);
      await s.tick();
      await s.idle();
      const started = await h.storage.changeCounter();
      expect(started).toBeGreaterThan(before);
      h.advance(60_000);
      await s.tick();
      await s.idle();
      expect(await h.storage.changeCounter()).toBeGreaterThan(started);
    } finally {
      stderr.mockRestore();
    }
  });

  test("a covered monitor sends no reminder, and its reminders go on from the down notification its window's end sent", async () => {
    const h = await harness();
    const { channel, web } = await covered(h, { reminderMs: 60_000 });
    const s = scheduler(h);
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await s.tick();
      await s.idle();
      await schedule(h, web.id, h.io.now(), 3 * 60_000);
      h.setMode("error");
      for (let step = 1; step <= 9; step += 1) {
        h.advance(20_000);
        // biome-ignore lint/performance/noAwaitInLoops: each tick follows the one before
        await s.tick();
        await s.idle();
      }
      // Three minutes down under the window: no reminder, then the down notification at its end.
      expect(
        (await queuedFor(h, channel)).map((each) => each.payload.type)
      ).toEqual(["monitor.down"]);
      for (let step = 1; step <= 3; step += 1) {
        h.advance(20_000);
        // biome-ignore lint/performance/noAwaitInLoops: each tick follows the one before
        await s.tick();
        await s.idle();
      }
      expect(
        (await queuedFor(h, channel)).map((each) => each.payload.type)
      ).toEqual(["monitor.down", "monitor.reminder"]);
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("the five-minute refresh of the public figures", () => {
  test("with nothing else changing the counter moves once every five minutes, so today's cell reaches a memoised page", async () => {
    const h = await harness();
    const s = scheduler(h, { refreshPeriodMs: undefined });
    await s.tick();
    await s.idle();
    const c0 = await h.storage.changeCounter();
    h.advance(refreshPeriodMs - 1000);
    await s.tick();
    await s.idle();
    expect(await h.storage.changeCounter()).toBe(c0);
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.storage.changeCounter()).toBe(c0 + 1);
    h.advance(1000);
    await s.tick();
    await s.idle();
    expect(await h.storage.changeCounter()).toBe(c0 + 1);
    h.advance(refreshPeriodMs);
    await s.tick();
    await s.idle();
    expect(await h.storage.changeCounter()).toBe(c0 + 2);
  });

  test("its own move never makes the scheduler read the monitors again", async () => {
    const h = await harness();
    await threeMonitors(h);
    let reads = 0;
    const counting = {
      ...h.storage,
      monitors: {
        ...h.storage.monitors,
        listSealed: () => {
          reads += 1;
          return h.storage.monitors.listSealed();
        },
      },
    };
    const s = createScheduler(counting, h.io, {
      installKey: key,
      monotonic: h.monotonic,
      refreshPeriodMs: 60_000,
    });
    await s.tick();
    await s.idle();
    const first = reads;
    for (let minute = 1; minute <= 3; minute += 1) {
      h.advance(60_000);
      // biome-ignore lint/performance/noAwaitInLoops: ticks run one after another, as the loop runs them
      await s.tick();
      await s.idle();
    }
    expect(reads).toBe(first);
    await s.stop();
  });
});

describe("subscriber notifications on the scheduler", () => {
  const author = "owner@example.com";
  const internet = () => Promise.resolve(["93.184.216.34"]);

  let mailServer: FakeSmtp | undefined;

  // The notification texts come from the generated catalogs; without them every send fails and each test reports an empty mailbox instead of the cause.
  beforeAll(async () => {
    for (const locale of ["ar", "en"]) {
      const catalog = `${import.meta.dir}/../../../locales/${locale}/messages.ts`;
      // biome-ignore lint/performance/noAwaitInLoops: two files
      if (!(await Bun.file(catalog).exists())) {
        throw new Error(`${catalog} is missing: run \`bun run catalog\``);
      }
    }
  });

  afterEach(() => {
    mailServer?.stop();
    mailServer = undefined;
  });

  /** The emails one address got over the channel's SMTP server. */
  const mailed = (address: string): string[] =>
    (mailServer?.messages ?? []).filter((each) =>
      parse(each).headers.to?.includes(address)
    );

  /** Everything the queue posts to a subscriber's webhook. */
  function receiver() {
    const requests: { body: string; url: string }[] = [];
    const fetcher = ((resource: string | URL | Request, init?: RequestInit) => {
      // The POST connects to the checked address and names the webhook's host in its Host header.
      const url = new URL(String(resource));
      url.host = new Headers(init?.headers).get("host") ?? url.host;
      requests.push({ body: String(init?.body ?? ""), url: url.href });
      return Promise.resolve(new Response(""));
    }) as typeof fetch;
    return {
      fetch: fetcher,
      /** The events a webhook got, by the body's name for them. */
      hooked: (url: string) =>
        requests
          .filter((each) => each.url === url)
          .map((each) => {
            const body = JSON.parse(each.body);
            return body.type ?? body.meta.event;
          }),
      requests,
    };
  }

  /** A component on a page with a subscriber in every state on both channels, and the SMTP channel that sends sign-in mail. */
  async function subscribed(h: Harness) {
    await h.storage.settings.set(publicAddress, "https://status.example.test");
    mailServer = fakeSmtp();
    const mail = await h.storage.channels.create(
      {
        appliesToNew: false,
        config: {
          from: "status@example.test",
          host: "127.0.0.1",
          port: String(mailServer.port),
          security: "none",
          to: "ops@example.test",
        },
        locale: undefined,
        name: "mail",
        type: "email",
      },
      undefined
    );
    await h.storage.settings.set(authEmailChannel, mail.id);
    const web = await h.storage.components.create({
      description: undefined,
      monitorIds: [],
      name: { ar: "Web" },
      status: "operational",
    });
    const page = await h.storage.pages.create({
      customDomain: undefined,
      customization: defaultCustomization,
      isDefault: true,
      published: true,
      locale: "en",
      slug: "main",
      title: { ar: "Example status" },
    });
    await h.storage.pages.save(
      page.id,
      {
        customDomain: undefined,
        customization: defaultCustomization,
        isDefault: true,
        published: true,
        locale: "en",
        slug: "main",
        title: { ar: "Example status" },
      },
      [{ componentId: web.id, kind: "component" }]
    );
    const at = h.io.now();
    const signUp = async (
      channel: "email" | "webhook",
      name: string,
      state: "pending" | "confirmed" | "unsubscribed"
    ) => {
      const stored = await h.storage.subscriptions.request({
        address:
          channel === "email" ? `${name}@example.test` : `hash-of-${name}`,
        channel,
        credentials:
          channel === "webhook"
            ? await encrypt(key, `https://hooks.example.com/${name}`)
            : undefined,
        locale: "en",
        pageId: page.id,
        quietSince: at - 1,
        requestedAt: at,
      });
      if (!stored) {
        throw new Error("expected a subscription");
      }
      if (state !== "pending") {
        await h.storage.subscriptions.confirm(stored.token, at, at - 1);
      }
      if (state === "unsubscribed") {
        await h.storage.subscriptions.unsubscribe(stored.token);
      }
      return stored;
    };
    for (const [channel, name, state] of [
      ["webhook", "confirmed", "confirmed"],
      ["webhook", "pending", "pending"],
      ["webhook", "left", "unsubscribed"],
      ["email", "reader", "confirmed"],
      ["email", "waiting", "pending"],
    ] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: the sign-ups go in order
      await signUp(channel, name, state);
    }
    return { web: web.id };
  }

  /** Ticks every 20 seconds for `ms`, settling each tick. */
  async function run(
    h: Harness,
    s: ReturnType<typeof createScheduler>,
    ms: number
  ) {
    for (let passed = 0; passed < ms; passed += 20_000) {
      h.advance(20_000);
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other, as the scheduler runs
      await s.tick();
      await s.idle();
    }
  }

  test("every subscriber event reaches a confirmed subscriber and none reaches a pending or unsubscribed one (the step's done-when)", async () => {
    const h = await harness();
    const { web } = await subscribed(h);
    const net = receiver();
    const io = { ...h.io, fetch: net.fetch, lookup: internet };
    const s = createScheduler(h.storage, io, {
      installKey: key,
      monotonic: h.monotonic,
      refreshPeriodMs: Number.POSITIVE_INFINITY,
    });
    const announce = (event: SubscriberEvent) =>
      s.subscribers.announce(event, io.now());
    await s.tick();
    await s.idle();
    const opened = await createIncident(
      h.storage,
      {
        impact: "major",
        message: { ar: "Checkout fails for some visitors." },
        stage: "investigating",
        statuses: [{ componentId: web, status: "major_outage" }],
        title: { ar: "Checkout failures" },
      },
      author,
      announce
    );
    if (!opened.ok) {
      throw new Error(opened.reason);
    }
    await run(h, s, 20_000);
    const identified = await postUpdate(
      h.storage,
      opened.incident.id,
      {
        message: { ar: "A bad deploy; rolling back." },
        stage: "identified",
        statuses: [{ componentId: web, status: "partial_outage" }],
      },
      author,
      announce
    );
    expect(identified.ok).toBe(true);
    await run(h, s, 20_000);
    const resolved = await postUpdate(
      h.storage,
      opened.incident.id,
      { keep: false, message: { ar: "Rolled back." }, stage: "resolved" },
      author,
      announce
    );
    expect(resolved.ok).toBe(true);
    const scheduled = await createWindow(
      h.storage,
      {
        componentIds: [web],
        endsAt: io.now() + 3 * 60_000,
        message: { ar: "Moving the database." },
        startsAt: io.now() + 60_000,
        title: { ar: "Database move" },
      },
      io.now(),
      announce
    );
    expect(scheduled.ok).toBe(true);
    await run(h, s, 5 * 60_000);
    const every = [
      "incident.published",
      "incident.updated",
      "incident.updated",
      "maintenance.scheduled",
      "maintenance.started",
      "maintenance.completed",
    ];
    expect(net.hooked("https://hooks.example.com/confirmed")).toEqual(every);
    expect(mailed("reader@example.test")).toHaveLength(every.length);
    expect(net.hooked("https://hooks.example.com/pending")).toEqual([]);
    expect(net.hooked("https://hooks.example.com/left")).toEqual([]);
    expect(mailed("waiting@example.test")).toEqual([]);
    await s.stop();
  });

  test("an occurrence the tick schedules for a series is scheduled with no notice, then reaches a subscriber as started and completed", async () => {
    const h = await harness();
    const { web } = await subscribed(h);
    const net = receiver();
    const io = { ...h.io, fetch: net.fetch, lookup: internet };
    const s = createScheduler(h.storage, io, {
      installKey: key,
      monotonic: h.monotonic,
      refreshPeriodMs: Number.POSITIVE_INFINITY,
    });
    await s.tick();
    await s.idle();
    // Weekly on today's weekday, two minutes from now, scheduled until a minute from now: the tick schedules this one alone.
    const start = new Date(io.now() + 2 * 60_000);
    await h.storage.maintenance.createSeries(
      {
        componentIds: [web],
        message: { ar: "Rotating the keys." },
        recurrence: {
          days: { repeat: "weekly", weekdays: [start.getUTCDay()] },
          minutes: 2,
          time: start.toISOString().slice(11, 16),
          timeZone: "UTC",
        },
        title: { ar: "Key rotation" },
      },
      [],
      io.now() + 60_000
    );
    await h.storage.bump();
    await run(h, s, 5 * 60_000);
    // As this one starts, next week's is a week away and is scheduled at that tick, with no notice either.
    const every = ["maintenance.started", "maintenance.completed"];
    expect(net.hooked("https://hooks.example.com/confirmed")).toEqual(every);
    expect(mailed("reader@example.test")).toHaveLength(every.length);
    expect(net.hooked("https://hooks.example.com/pending")).toEqual([]);
    await s.stop();
  });

  test("under a notification hold a window's events reach no subscriber, while a new subscription's confirmation still goes", async () => {
    const h = await harness();
    const { web } = await subscribed(h);
    await h.storage.settings.set(notificationHold, h.io.now());
    const net = receiver();
    const io = { ...h.io, fetch: net.fetch, lookup: internet };
    const s = createScheduler(h.storage, io, {
      installKey: key,
      monotonic: h.monotonic,
      refreshPeriodMs: Number.POSITIVE_INFINITY,
    });
    await s.tick();
    await s.idle();
    const created = await createWindow(
      h.storage,
      {
        componentIds: [web],
        endsAt: io.now() + 3 * 60_000,
        message: { ar: "Moving the database." },
        startsAt: io.now() + 60_000,
        title: { ar: "Database move" },
      },
      io.now(),
      (event) => s.subscribers.announce(event, io.now())
    );
    expect(created.ok).toBe(true);
    const [page] = await h.storage.pages.list();
    const late = await h.storage.subscriptions.request({
      address: "hash-of-late",
      channel: "webhook",
      credentials: await encrypt(key, "https://hooks.example.com/late"),
      locale: "en",
      pageId: page?.id ?? "",
      quietSince: io.now() - 1,
      requestedAt: io.now(),
    });
    expect(await s.subscribers.confirm(late?.id ?? "", io.now())).toBe(true);
    await run(h, s, 5 * 60_000);
    expect(net.hooked("https://hooks.example.com/confirmed")).toEqual([]);
    expect(mailed("reader@example.test")).toEqual([]);
    expect(net.hooked("https://hooks.example.com/late")).toEqual([
      "subscription.confirmation",
    ]);
    await s.stop();
  });

  test("a window scheduled to start in the current minute reaches a subscriber once as started, by webhook and email alike", async () => {
    const h = await harness();
    const { web } = await subscribed(h);
    const net = receiver();
    const io = { ...h.io, fetch: net.fetch, lookup: internet };
    const s = createScheduler(h.storage, io, {
      installKey: key,
      monotonic: h.monotonic,
      refreshPeriodMs: Number.POSITIVE_INFINITY,
    });
    await s.tick();
    await s.idle();
    const now = io.now();
    const created = await createWindow(
      h.storage,
      {
        componentIds: [web],
        endsAt: now + 10 * 60_000,
        message: { ar: "Moving the database." },
        startsAt: now - (now % 60_000),
        title: { ar: "Database move" },
      },
      now,
      (event) => s.subscribers.announce(event, io.now())
    );
    expect(created.ok).toBe(true);
    await run(h, s, 60_000);
    expect(net.hooked("https://hooks.example.com/confirmed")).toEqual([
      "maintenance.started",
    ]);
    expect(mailed("reader@example.test")).toHaveLength(1);
    await s.stop();
  });

  test("a window whose start and end both passed between two ticks announces completed alone", async () => {
    const h = await harness();
    const { web } = await subscribed(h);
    const net = receiver();
    const io = { ...h.io, fetch: net.fetch, lookup: internet };
    const s = createScheduler(h.storage, io, {
      installKey: key,
      monotonic: h.monotonic,
      refreshPeriodMs: Number.POSITIVE_INFINITY,
    });
    await s.tick();
    await s.idle();
    await createWindow(
      h.storage,
      {
        componentIds: [web],
        endsAt: io.now() + 2 * 60_000,
        message: { ar: "Short." },
        startsAt: io.now() + 60_000,
        title: { ar: "Short window" },
      },
      io.now()
    );
    h.advance(3 * 60_000);
    await s.tick();
    await s.idle();
    await run(h, s, 60_000);
    expect(net.hooked("https://hooks.example.com/confirmed")).toEqual([
      "maintenance.completed",
    ]);
    await s.stop();
  });

  test("a confirmation asked through the scheduler goes out to the pending subscriber at the next tick", async () => {
    const h = await harness();
    await subscribed(h);
    const net = receiver();
    const io = { ...h.io, fetch: net.fetch, lookup: internet };
    const s = createScheduler(h.storage, io, {
      installKey: key,
      monotonic: h.monotonic,
      refreshPeriodMs: Number.POSITIVE_INFINITY,
    });
    const [pending] = (
      await h.storage.subscriptions.list(
        (await h.storage.pages.list())[0]?.id ?? ""
      )
    ).filter((each) => each.address === "hash-of-pending");
    if (!pending) {
      throw new Error("expected the pending subscription");
    }
    expect(await s.subscribers.confirm(pending.id, io.now())).toBe(true);
    await s.tick();
    await s.idle();
    expect(net.hooked("https://hooks.example.com/pending")).toEqual([
      "subscription.confirmation",
    ]);
    await s.stop();
  });

  test("the nightly job deletes the pending subscriptions whose link is 48 hours old, and nothing else", async () => {
    const dayMs = 86_400_000;
    const h = await harness();
    const d = Math.floor(Date.now() / dayMs) * dayMs + 10 * dayMs;
    await subscribed(h);
    const pageId = (await h.storage.pages.list())[0]?.id ?? "";
    await runSql(h.location, "UPDATE subscriptions SET requested_at = ?", [
      d + dayMs - 2 * dayMs - 1,
    ]);
    const recent = await h.storage.subscriptions.request({
      address: "recent@example.test",
      channel: "email",
      credentials: undefined,
      locale: "en",
      pageId,
      quietSince: 0,
      requestedAt: d + dayMs,
    });
    h.advance(d + dayMs + sealingDelayMs - h.io.now());
    const s = scheduler(h);
    await s.tick();
    await s.idle();
    const left = (await h.storage.subscriptions.list(pageId)).map(
      (each) => each.address
    );
    expect(left.toSorted(byText)).toEqual(
      [
        "hash-of-confirmed",
        "hash-of-left",
        "reader@example.test",
        recent?.address ?? "",
      ].toSorted(byText)
    );
  });
});

/** A probe's result as it would push it, its check started `ageMs` before the push. */
const probeSaw = (
  monitorId: string,
  result: "up" | "down",
  ageMs = 0
): ProbeResult => ({
  ageMs,
  attempts: 1,
  bytes: result === "up" ? 5 : 0,
  monitorId,
  reason: result === "up" ? "ok" : "connection_refused",
  responseMs: result === "up" ? 42 : undefined,
  result,
  statusCode: result === "up" ? 200 : undefined,
});

describe("the scheduler over a monitor checked from several locations", () => {
  async function located(h: Harness, overrides: Partial<MonitorInput> = {}) {
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const site = await h.storage.monitors.create(
      input("Site", http(h.port), {
        confirmations: 2,
        locations: [mainLocation, probe.id],
        ...overrides,
      })
    );
    // The probes' results below are of checks that ran after the monitor was saved.
    h.advance(60_000);
    return { probe, site };
  }

  async function run(s: ReturnType<typeof scheduler>) {
    await s.tick();
    await s.idle();
  }

  test("one location seeing it down opens no outage while two must agree, and the check carries the agreeing probe's figures", async () => {
    const h = await harness();
    const { probe, site } = await located(h);
    const s = scheduler(h);
    await run(s);
    h.setMode("error");
    s.report(probe.id, [probeSaw(site.id, "up")]);
    h.advance(20_000);
    await run(s);
    const checks = await h.storage.checks.range(
      site.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(checks.at(-1)).toMatchObject({ responseMs: 42, result: "up" });
    expect(await h.storage.outages.ongoing()).toEqual([]);
    expect(h.events.filter((event) => event.kind === "down")).toEqual([]);
  });

  test("a second location agreeing brings the next check forward and opens the outage, naming both locations", async () => {
    const h = await harness();
    const { probe, site } = await located(h);
    const s = scheduler(h);
    await run(s);
    h.setMode("error");
    h.advance(20_000);
    s.report(probe.id, [probeSaw(site.id, "up")]);
    await run(s);
    expect(await h.storage.outages.ongoing()).toEqual([]);
    h.advance(1000);
    s.report(probe.id, [probeSaw(site.id, "down")]);
    await run(s);
    const [outage] = await h.storage.outages.ongoing();
    expect(outage?.monitorId).toBe(site.id);
    const down = h.events.find((event) => event.kind === "down");
    expect(down?.kind === "down" && down.locations).toEqual([
      { id: mainLocation, name: undefined },
      { id: probe.id, name: "Frankfurt" },
    ]);
  });

  test("the outage closes once fewer locations than needed still see it down", async () => {
    const h = await harness();
    const { probe, site } = await located(h);
    const s = scheduler(h);
    await run(s);
    h.setMode("error");
    h.advance(20_000);
    s.report(probe.id, [probeSaw(site.id, "down")]);
    await run(s);
    expect((await h.storage.outages.ongoing()).length).toBe(1);
    h.setMode("ok");
    h.advance(20_000);
    await run(s);
    expect(await h.storage.outages.ongoing()).toEqual([]);
    expect(h.events.map((event) => event.kind)).toContain("recovered");
  });

  test("after a restart, the main location alone opens no outage that the confirmation count was holding back, until its probes had their time to answer", async () => {
    const h = await harness();
    const { probe, site } = await located(h);
    h.setMode("error");
    const s = scheduler(h);
    await run(s);
    expect(await h.storage.outages.ongoing()).toEqual([]);
    expect(h.events.filter((event) => event.kind === "down")).toEqual([]);
    // The probe answers within its interval and disagrees: still no outage.
    h.advance(5000);
    s.report(probe.id, [probeSaw(site.id, "up")]);
    h.advance(20_000);
    await run(s);
    expect(await h.storage.outages.ongoing()).toEqual([]);
  });

  test("a silent probe leaves the main location to decide alone, so a real outage still opens", async () => {
    const h = await harness();
    const { site } = await located(h);
    const s = scheduler(h);
    h.setMode("error");
    await run(s);
    // Past the wait after boot, in which the probe would have answered.
    h.advance(60_000);
    await run(s);
    const [outage] = await h.storage.outages.ongoing();
    expect(outage?.monitorId).toBe(site.id);
    const down = h.events.find((event) => event.kind === "down");
    expect(down?.kind === "down" && down.locations).toEqual([
      { id: mainLocation, name: undefined },
    ]);
  });

  test("a monitor checked from probes alone is never requested by the install, and its check is the probes' verdict", async () => {
    const h = await harness();
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const site = await h.storage.monitors.create(
      input("Site", http(h.port), { locations: [probe.id] })
    );
    h.advance(60_000);
    const s = scheduler(h);
    await run(s);
    expect(await h.count(site.id)).toBe(0);
    s.report(probe.id, [probeSaw(site.id, "down", 3000)]);
    await run(s);
    expect(h.seen.length).toBe(0);
    const [check] = await h.storage.checks.range(
      site.id,
      0,
      Number.MAX_SAFE_INTEGER
    );
    expect(check).toMatchObject({
      reason: reasons.connection_refused,
      result: "down",
    });
    expect((await h.storage.outages.ongoing())[0]?.monitorId).toBe(site.id);
  });

  test("a result for a monitor the probe is not assigned is dropped", async () => {
    const h = await harness();
    const { site } = await located(h);
    const other = await h.storage.probes.create("Riyadh", "e".repeat(64));
    const s = scheduler(h);
    await run(s);
    s.report(other.id, [probeSaw(site.id, "down")]);
    expect(
      s.locationStates(site.id)?.find((state) => state.location === other.id)
    ).toBeUndefined();
    expect(
      s
        .locationStates(site.id)
        ?.find((state) => state.location !== mainLocation)?.result
    ).toBeUndefined();
  });

  test("a check written from results already held: measured when the oldest of them was", async () => {
    const h = await harness();
    const { probe, site } = await located(h);
    const s = scheduler(h);
    const read = async () => {
      const [latest] = await h.storage.checks.recent(site.id, 1);
      return {
        latest,
        measured: s.measuredAt(site.id, latest?.startedAt ?? 0),
      };
    };
    await run(s);
    h.advance(20_000);
    s.report(probe.id, [probeSaw(site.id, "up", 5000)]);
    const probed = h.io.now() - 5000;
    await run(s);
    const first = await read();
    expect(first.latest?.startedAt).toBeGreaterThan(probed);
    expect(first.measured).toBe(probed);
    // The target breaks, and "check now" runs before the probe looks again.
    h.setMode("error");
    h.advance(10_000);
    const { from } = s.checkNow(site.id);
    await run(s);
    const asked = await read();
    expect(asked.latest).toMatchObject({ result: "up" });
    expect(asked.latest?.startedAt).toBeGreaterThanOrEqual(from);
    expect(asked.measured).toBe(probed);
    h.advance(1000);
    s.report(probe.id, [probeSaw(site.id, "down")]);
    await run(s);
    const seen = await read();
    expect(seen.latest?.result).toBe("down");
    expect(seen.measured).toBeGreaterThanOrEqual(from);
  });

  test("a check of a monitor no probe checks, or of a run before this one: no measurement is known", async () => {
    const h = await harness();
    const { probe, site } = await located(h);
    const alone = await h.storage.monitors.create(input("Alone", http(h.port)));
    const s = scheduler(h);
    s.report(probe.id, [probeSaw(site.id, "up")]);
    await run(s);
    const [latest] = await h.storage.checks.recent(site.id, 1);
    const startedAt = latest?.startedAt ?? 0;
    expect(s.measuredAt(site.id, startedAt)).toBeDefined();
    expect(s.measuredAt(site.id, startedAt - 1)).toBeUndefined();
    expect(scheduler(h).measuredAt(site.id, startedAt)).toBeUndefined();
    const [own] = await h.storage.checks.recent(alone.id, 1);
    expect(s.measuredAt(alone.id, own?.startedAt ?? 0)).toBeUndefined();
  });

  test("a result no newer than the one held is dropped", async () => {
    const h = await harness();
    const { probe, site } = await located(h);
    const s = scheduler(h);
    await run(s);
    const now = h.io.now();
    s.report(probe.id, [probeSaw(site.id, "up", 1000)]);
    s.report(probe.id, [probeSaw(site.id, "down", 5000)]);
    s.report(probe.id, [probeSaw(site.id, "down", 1000)]);
    expect(
      s.locationStates(site.id)?.find((state) => state.location === probe.id)
    ).toMatchObject({ result: "up", startedAt: now - 1000 });
  });

  test("a result of a check that started as the monitor last changed counts", async () => {
    const h = await harness();
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const site = await h.storage.monitors.create(
      input("Site", http(h.port), { locations: [mainLocation, probe.id] })
    );
    const s = scheduler(h);
    await run(s);
    const now = h.io.now();
    s.report(probe.id, [probeSaw(site.id, "up", now - site.updatedAt)]);
    expect(
      s.locationStates(site.id)?.find((state) => state.location === probe.id)
        ?.result
    ).toBe("up");
  });

  test("each location's state shows on the monitor, named, and becomes unknown once it is old", async () => {
    const h = await harness();
    const { probe, site } = await located(h);
    const s = scheduler(h);
    await run(s);
    s.report(probe.id, [probeSaw(site.id, "up", 2000)]);
    const states = s.locationStates(site.id);
    expect(
      states?.map((state) => [state.location, state.name, state.result])
    ).toEqual([
      [mainLocation, undefined, "up"],
      [probe.id, "Frankfurt", "up"],
    ]);
    expect(states?.[1]?.responseMs).toBe(42);
    h.advance(10 * 60_000);
    const later = s.locationStates(site.id);
    expect(later?.map((state) => state.result)).toEqual([undefined, undefined]);
    expect(later?.[1]?.startedAt).toBeDefined();
  });

  test("a monitor checked from the main location alone has no location states", async () => {
    const h = await harness();
    const site = await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    await run(s);
    expect(s.locationStates(site.id)).toBeUndefined();
  });

  test("a probe's assignments are its own unpaused monitors, with credentials only where they are shared", async () => {
    const h = await harness();
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const other = await h.storage.probes.create("Riyadh", "e".repeat(64));
    const sealed = await sealCredentials(key, {
      auth: { kind: "bearer", token: "secret-token" },
      headers: [],
    });
    const shared = await h.storage.monitors.create(
      input("Shared", http(h.port), {
        locations: [mainLocation, probe.id],
        shareCredentials: true,
      }),
      sealed
    );
    const kept = await h.storage.monitors.create(
      input("Kept", http(h.port), { locations: [mainLocation, probe.id] }),
      sealed
    );
    const paused = await h.storage.monitors.create(
      input("Paused", http(h.port), { locations: [probe.id] })
    );
    await h.storage.monitors.pause([paused.id]);
    await h.storage.monitors.create(
      input("Elsewhere", http(h.port), { locations: [other.id] })
    );
    const s = scheduler(h);
    expect(s.assignmentsOf(probe.id, true)).toBeUndefined();
    await run(s);
    const assigned = s.assignmentsOf(probe.id, true);
    expect(assigned?.protocol).toBe(1);
    expect(
      assigned?.monitors.map((monitor) => monitor.id).sort(byText)
    ).toEqual([kept.id, shared.id].sort(byText));
    const byId = new Map(assigned?.monitors.map((each) => [each.id, each]));
    expect(byId.get(shared.id)?.credentials?.auth).toEqual({
      kind: "bearer",
      token: "secret-token",
    });
    expect(byId.get(kept.id)?.credentials).toBeUndefined();
    expect(byId.get(shared.id)).toMatchObject({
      intervalMs: 20_000,
      retries: 1,
      timeoutMs: 5000,
    });
  });

  test("a shared monitor's assignment carries only the credentials its check type sends", async () => {
    const h = await harness();
    const privateKey =
      "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n";
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const site = await h.storage.monitors.create(
      input("Site", http(h.port), {
        locations: [mainLocation, probe.id],
        shareCredentials: true,
      }),
      await sealCredentials(key, {
        auth: { kind: "bearer", token: "secret-token" },
        clientKey: { key: privateKey, passphrase: "pass" },
        headers: [{ name: "X-Key", value: "k" }],
        proxyAuth: { password: "pp", user: "pu" },
        url: "postgres://u:p@db.example.test/x",
      })
    );
    const grant = {
      clientId: "raaqeb",
      clientSecret: "client-secret-9",
      kind: "oauth2" as const,
      method: "basic" as const,
      tokenUrl: "https://idp.example.test/token",
    };
    const api = await h.storage.monitors.create(
      input("Api", http(h.port), {
        locations: [probe.id],
        shareCredentials: true,
      }),
      await sealCredentials(key, { auth: grant, headers: [] })
    );
    const database = await h.storage.monitors.create(
      input(
        "Database",
        { type: "postgres" },
        { locations: [probe.id], shareCredentials: true }
      ),
      await sealCredentials(key, {
        auth: { kind: "bearer", token: "secret-token" },
        headers: [],
        url: "postgres://u:p@db.example.test/x",
      })
    );
    const port = await h.storage.monitors.create(
      input(
        "Port",
        { host: "127.0.0.1", port: h.port, type: "tcp" },
        { locations: [probe.id], shareCredentials: true }
      ),
      await sealCredentials(key, {
        headers: [],
        url: "postgres://u:p@db.example.test/x",
      })
    );
    const keyless = await h.storage.monitors.create(
      input(
        "Keyless",
        { type: "postgres" },
        { locations: [probe.id], shareCredentials: true }
      ),
      await sealCredentials(key, {
        auth: { kind: "bearer", token: "secret-token" },
        headers: [],
      })
    );
    const s = scheduler(h);
    await run(s);
    const byId = new Map(
      s.assignmentsOf(probe.id, true)?.monitors.map((each) => [each.id, each])
    );
    expect(byId.get(port.id)).toBeDefined();
    expect(byId.get(port.id)?.credentials).toBeUndefined();
    expect(byId.get(keyless.id)).toBeDefined();
    expect(byId.get(keyless.id)?.credentials).toBeUndefined();
    expect(byId.get(site.id)?.credentials).toEqual({
      auth: { kind: "bearer", token: "secret-token" },
      clientKey: { key: privateKey, passphrase: "pass" },
      headers: [{ name: "X-Key", value: "k" }],
      proxyAuth: { password: "pp", user: "pu" },
    });
    expect(byId.get(api.id)?.credentials).toEqual({ auth: grant, headers: [] });
    expect(byId.get(database.id)?.credentials).toEqual({
      headers: [],
      url: "postgres://u:p@db.example.test/x",
    });
  });

  test("a probe silent for two minutes tells the channels of the monitors it checks once, and again when it reports", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { probe, site } = await located(h, { channels: [channel] });
    const s = scheduler(h);
    await run(s);
    s.report(probe.id, [probeSaw(site.id, "up")]);
    h.advance(probeSilentAfterMs + 1000);
    await run(s);
    h.advance(10_000);
    await run(s);
    const types = async () =>
      (await queuedFor(h, channel)).map((each) => each.payload.type);
    expect((await types()).filter((type) => type === "probe.silent")).toEqual([
      "probe.silent",
    ]);
    s.report(probe.id, [probeSaw(site.id, "up")]);
    await run(s);
    expect(
      (await types()).filter((type) => type === "probe.reporting")
    ).toEqual(["probe.reporting"]);
  });

  test("a probe that never reported is told silent to the channels of the unpaused monitors it checks, and to no others", async () => {
    const h = await harness();
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const watching = await webhookChannel(h);
    const stopped = await webhookChannel(h);
    const elsewhere = await webhookChannel(h);
    await h.storage.monitors.create(
      input("Watched", http(h.port), {
        channels: [watching],
        locations: [mainLocation, probe.id],
      })
    );
    const paused = await h.storage.monitors.create(
      input("Stopped", http(h.port), {
        channels: [stopped],
        locations: [probe.id],
      })
    );
    await h.storage.monitors.pause([paused.id]);
    await h.storage.monitors.create(
      input("Local", http(h.port), { channels: [elsewhere] })
    );
    h.advance(60_000);
    const s = scheduler(h);
    await run(s);
    h.advance(probeSilentAfterMs + 1000);
    await run(s);
    const told = async (channel: string) =>
      (await queuedFor(h, channel)).filter(
        (each) => each.payload.type === "probe.silent"
      ).length;
    expect([
      await told(watching),
      await told(stopped),
      await told(elsewhere),
    ]).toEqual([1, 0, 0]);
  });

  test("a pattern monitor kept from an old probe: channels told once, page marked, ended by an upgrade", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const elsewhere = await webhookChannel(h);
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const plain = await h.storage.monitors.create(
      input("Plain", http(h.port), {
        channels: [elsewhere],
        locations: [mainLocation, probe.id],
      })
    );
    const matching = (name: string, channels: string[]) => {
      const config = http(h.port);
      return h.storage.monitors.create(
        input(
          name,
          {
            ...config,
            assertions: [
              { kind: "json_matches", path: "version", pattern: "^2" },
            ],
          },
          { channels, locations: [probe.id] }
        )
      );
    };
    const site = await matching("Matching", [channel]);
    h.advance(60_000);
    const s = scheduler(h);
    await run(s);
    const given = (linear: boolean) =>
      s
        .assignmentsOf(probe.id, linear)
        ?.monitors.map(({ id }) => id)
        .sort(byText);
    const outdatedAt = (id: string) =>
      s.locationStates(id)?.find(({ location }) => location === probe.id)
        ?.outdated;
    const told = async (id: string) =>
      (await queuedFor(h, id)).map(({ payload }) => [
        payload.type,
        "outdated" in payload.data && payload.data.outdated,
      ]);
    expect(given(false)).toEqual([plain.id]);
    expect(given(false)).toEqual([plain.id]);
    await run(s);
    expect(await told(channel)).toEqual([["probe.silent", true]]);
    expect(await told(elsewhere)).toEqual([]);
    expect([outdatedAt(site.id), outdatedAt(plain.id)]).toEqual([true, false]);

    // One made while the probe is old tells its own channels, and no channel twice.
    const later = await webhookChannel(h);
    await matching("Later", [later]);
    await h.storage.bump();
    await run(s);
    expect(given(false)).toEqual([plain.id]);
    await run(s);
    expect(await told(later)).toEqual([["probe.silent", true]]);
    expect(await told(channel)).toHaveLength(1);

    expect(given(true)).toHaveLength(3);
    await run(s);
    expect(await told(channel)).toEqual([
      ["probe.silent", true],
      ["probe.reporting", true],
    ]);
    expect(await told(elsewhere)).toEqual([]);
    expect(outdatedAt(site.id)).toBe(false);
  });

  test("a paused monitor kept from an old probe tells no channel until it runs again", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const site = await h.storage.monitors.create(
      input(
        "Matching",
        {
          ...http(h.port),
          assertions: [{ kind: "json_matches", path: "v", pattern: "^2" }],
        },
        { channels: [channel], locations: [probe.id] }
      )
    );
    await h.storage.monitors.pause([site.id]);
    const s = scheduler(h);
    await run(s);
    s.assignmentsOf(probe.id, false);
    await run(s);
    expect(await queuedFor(h, channel)).toEqual([]);
    await h.storage.monitors.resume([site.id]);
    await h.storage.bump();
    await run(s);
    s.assignmentsOf(probe.id, false);
    await run(s);
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.type)
    ).toEqual(["probe.silent"]);
    for (const change of ["pause", "resume"] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: the pause comes before the resume
      await h.storage.monitors[change]([site.id]);
      await h.storage.bump();
      await run(s);
      s.assignmentsOf(probe.id, false);
      await run(s);
    }
    expect(await queuedFor(h, channel)).toHaveLength(1);
  });

  test("a probe's result from before a pause opens no outage after the resume", async () => {
    const h = await harness();
    const { probe, site } = await located(h, { confirmations: 1 });
    const s = scheduler(h);
    await run(s);
    h.advance(1000);
    s.report(probe.id, [probeSaw(site.id, "down")]);
    await run(s);
    expect((await h.storage.outages.ongoing()).length).toBe(1);
    h.advance(1000);
    await h.storage.monitors.pause([site.id]);
    await h.storage.bump();
    await run(s);
    h.advance(1000);
    await h.storage.monitors.resume([site.id]);
    await h.storage.bump();
    h.advance(1000);
    await run(s);
    expect(await h.storage.outages.ongoing()).toEqual([]);
  });

  test("a deleted probe's results count for nothing once the monitors are read again", async () => {
    const h = await harness();
    const { probe, site } = await located(h, { confirmations: 1 });
    const s = scheduler(h);
    await run(s);
    s.report(probe.id, [probeSaw(site.id, "down")]);
    await h.storage.probes.remove(probe.id);
    await h.storage.bump();
    await run(s);
    expect(await h.storage.outages.ongoing()).toEqual([]);
  });
});

describe("the machine's clock being set", () => {
  const hour = 3_600_000;

  for (const [name, step] of [
    ["a second", 1000],
    ["an hour", hour],
    ["a day", 24 * hour],
  ] as const) {
    test(`set back ${name}, the next check still runs one interval after the last`, async () => {
      const h = await harness();
      const { id } = await h.storage.monitors.create(
        input("Site", http(h.port))
      );
      h.advance(2 * 24 * hour);
      const s = scheduler(h);
      await s.tick();
      await s.idle();
      h.step(-step);
      h.advance(19_999);
      await s.tick();
      await s.idle();
      expect(await h.count(id)).toBe(1);
      h.advance(1);
      await s.tick();
      await s.idle();
      expect(await h.count(id)).toBe(2);
    });
  }

  test("set forward ten minutes, the watchdog does not take the last tick for an old one", async () => {
    const h = await harness();
    const stale: number[] = [];
    const s = scheduler(h, { onStale: (since) => stale.push(since) });
    await s.tick();
    h.step(600_000);
    s.watch();
    expect(stale).toEqual([]);
  });

  /** One tick and everything it started. */
  const run = async (s: ReturnType<typeof scheduler>) => {
    await s.tick();
    await s.idle();
  };

  test("set on by an hour and back again, the checks go on at their interval", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    h.advance(2 * hour);
    const s = scheduler(h);
    await run(s);
    h.step(hour);
    h.advance(20_000);
    await run(s);
    expect(await h.count(id)).toBe(2);
    h.step(-hour);
    h.advance(19_999);
    await run(s);
    expect(await h.count(id)).toBe(2);
    h.advance(1);
    await run(s);
    expect(await h.count(id)).toBe(3);
  });

  test("drift that adds up to half a second is followed like a step", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(input("Site", http(h.port)));
    h.advance(hour);
    const s = scheduler(h);
    await run(s);
    for (const ms of [499, 1]) {
      h.step(-ms);
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
      await run(s);
    }
    h.advance(20_000);
    await run(s);
    expect(await h.count(id)).toBe(2);
  });

  for (const [name, step] of [
    ["back", -hour],
    ["on", hour],
  ] as const) {
    test(`set ${name} an hour while a check runs, the hour is no response time`, async () => {
      const h = await harness();
      const { id } = await h.storage.monitors.create(
        input("Site", http(h.port), { degradedMs: 1000 })
      );
      h.advance(2 * hour);
      const s = scheduler(h);
      h.setMode("held");
      await s.tick();
      h.step(step);
      h.advance(70);
      h.release();
      await s.idle();
      const [check] = await h.storage.checks.latest();
      expect(check).toMatchObject({
        monitorId: id,
        responseMs: 70,
        result: "up",
      });
    });
  }

  test("set back an hour: a monitor changed inside that hour still opens its outage and is told", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { channels: [channel] })
    );
    const s = scheduler(h);
    await run(s);
    h.step(-hour);
    h.setMode("error");
    h.advance(20_000);
    await run(s);
    expect(
      (await h.storage.outages.ongoing()).map((outage) => outage.monitorId)
    ).toEqual([id]);
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.type)
    ).toEqual(["monitor.down"]);
  });

  test("started after the clock was set back, a monitor changed later than now still opens its outage", async () => {
    const h = await harness();
    await h.storage.monitors.create(input("Site", http(h.port)));
    h.step(-hour);
    h.setMode("error");
    await run(scheduler(h));
    expect(await h.storage.outages.ongoing()).toHaveLength(1);
  });

  test("an hour that happened twice: both passes kept, the status the second's, no outage ending early", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { channels: [channel], intervalMs: 60_000 })
    );
    h.advance(2 * hour);
    const first = h.io.now();
    const s = scheduler(h);
    for (let minute = 0; minute < 60; minute += 1) {
      if (minute === 59) {
        h.setMode("error");
      }
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
      await run(s);
      h.advance(60_000);
    }
    expect(await h.count(id)).toBe(60);
    // To the same milliseconds, so each check of the second pass meets one of the first.
    h.step(-hour);
    h.setMode("ok");
    for (let minute = 0; minute < 30; minute += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
      await run(s);
      h.advance(60_000);
    }
    const times = (await h.storage.checks.range(id, first, first + hour)).map(
      (check) => check.startedAt
    );
    expect(times).toEqual(
      Array.from({ length: 60 }, (_, index) => first + index * 60_000)
    );
    expect((await h.storage.checks.latest())[0]).toMatchObject({
      result: "up",
      startedAt: first + 29 * 60_000,
    });
    const [outage] = await h.storage.outages.list(id);
    expect(outage).toMatchObject({ endedAt: first, startedAt: first });
    expect((await queuedFor(h, channel)).at(-1)?.payload).toMatchObject({
      data: { downtimeMs: 0 },
      type: "monitor.recovered",
    });
  });

  test("set back over a sealed midnight: the new checks join the sealed ones, each time once", async () => {
    const day = 24 * hour;
    const midnight = Math.ceil(Date.now() / day) * day + day;
    const h = await harness({}, midnight - 2 * hour);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { intervalMs: 600_000 })
    );
    const s = scheduler(h);
    const tickTo = async (time: number) => {
      while (h.io.now() < time) {
        // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
        await run(s);
        h.advance(600_000);
      }
      await run(s);
    };
    await tickTo(midnight + 20 * 60_000);
    expect(await h.storage.checks.unsealed(midnight)).toEqual([]);
    const before = await h.storage.checks.range(id, midnight - day, midnight);
    h.step(-hour + 1000);
    await tickTo(midnight + 20 * 60_000);
    expect(await h.storage.checks.unsealed(midnight)).toEqual([]);
    const after = (
      await h.storage.checks.range(id, midnight - day, midnight)
    ).map((check) => check.startedAt);
    expect(after.length).toBeGreaterThan(before.length);
    expect(new Set(after).size).toBe(after.length);
    const [daily] = await h.storage.checks.rollups(
      id,
      "day",
      midnight - day,
      midnight
    );
    expect(daily?.checks).toBe(after.length);
    expect(daily?.observedMs).toBeLessThanOrEqual(2 * hour);
  });

  test("over the end of daylight saving nothing happens: the checks go on at their interval", async () => {
    // Twenty minutes before Berlin's clocks go back, on 25 October 2026 at 01:00 UTC.
    const h = await harness({}, Date.UTC(2026, 9, 25, 0, 40));
    await h.storage.settings.set(timeZone, "Europe/Berlin");
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { intervalMs: 600_000 })
    );
    const s = scheduler(h);
    const stdout = spyOn(process.stdout, "write").mockImplementation(
      () => true
    );
    try {
      for (let index = 0; index < 6; index += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
        await run(s);
        h.advance(600_000);
      }
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
    }
    expect(await h.count(id)).toBe(6);
  });

  test("a probe: not told silent when the clock is set on, and its results count once it is set back", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const site = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        locations: [probe.id],
      })
    );
    h.advance(2 * hour);
    const s = scheduler(h);
    await run(s);
    s.report(probe.id, [probeSaw(site.id, "up")]);
    h.step(hour);
    h.advance(20_000);
    await run(s);
    expect(await queuedFor(h, channel)).toEqual([]);
    expect(s.locationStates(site.id)?.[0]?.result).toBe("up");
    h.step(-hour);
    h.advance(20_000);
    await run(s);
    s.report(probe.id, [probeSaw(site.id, "down")]);
    await run(s);
    expect(await h.storage.outages.ongoing()).toHaveLength(1);
  });

  /** A monitor checked from one probe alone, two hours after the monitor was made. */
  async function probed() {
    const h = await harness();
    const channel = await webhookChannel(h);
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const site = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        locations: [probe.id],
      })
    );
    h.advance(2 * hour);
    const s = scheduler(h);
    await run(s);
    const saw = (result: "down" | "up") =>
      s.report(probe.id, [probeSaw(site.id, result)]);
    return { channel, h, probe, s, saw };
  }

  test("a probe's result between the clock being set on and the next tick: the next one still counts", async () => {
    const { h, s, saw } = await probed();
    h.step(hour);
    saw("up");
    h.advance(1000);
    await run(s);
    h.advance(20_000);
    saw("down");
    await run(s);
    expect(await h.storage.outages.ongoing()).toHaveLength(1);
  });

  for (const heard of ["a result", "a pull"] as const) {
    test(`${heard} of a probe between the clock being set back and the next tick: it is not told silent`, async () => {
      const { channel, h, probe, s, saw } = await probed();
      saw("up");
      h.step(-hour);
      if (heard === "a pull") {
        s.assignmentsOf(probe.id, true);
      } else {
        saw("up");
      }
      h.advance(1000);
      await run(s);
      expect(await queuedFor(h, channel)).toEqual([]);
    });
  }

  test("an old probe's pull as the clock is set back: its monitor is withheld, and it is not told silent", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    const config = http(h.port);
    await h.storage.monitors.create(
      input(
        "Site",
        {
          ...config,
          assertions: [
            ...config.assertions,
            { kind: "json_matches", path: "$.a", pattern: "^b$" },
          ],
        },
        { channels: [channel], locations: [probe.id] }
      )
    );
    h.advance(2 * hour);
    const s = scheduler(h);
    await run(s);
    h.step(-hour);
    expect(s.assignmentsOf(probe.id, false)?.monitors).toEqual([]);
    h.advance(1000);
    await run(s);
    h.advance(1000);
    await run(s);
    expect(
      (await queuedFor(h, channel)).map(({ payload }) => [
        payload.type,
        "outdated" in payload.data && payload.data.outdated,
      ])
    ).toEqual([["probe.silent", true]]);
  });

  test("an outage open when the clock is set back: its downtime counts from then, and it reminds again", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        intervalMs: 60_000,
        reminderMs: 900_000,
      })
    );
    h.advance(2 * hour);
    const s = scheduler(h);
    const pass = async (minutes: number) => {
      for (let index = 0; index < minutes; index += 1) {
        h.advance(60_000);
        // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
        await run(s);
      }
    };
    h.setMode("error");
    await run(s);
    await pass(10);
    h.step(-hour);
    const from = h.io.now() + 60_000;
    await pass(44);
    expect(await h.storage.outages.ongoing()).toMatchObject([
      { startedAt: from },
    ]);
    h.setMode("ok");
    await pass(1);
    expect(await h.storage.outages.list(id)).toMatchObject([
      { endedAt: from + 44 * 60_000, startedAt: from },
    ]);
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload)
    ).toMatchObject([
      { type: "monitor.down" },
      { data: { downForMs: 900_000 }, type: "monitor.reminder" },
      { data: { downForMs: 1_800_000 }, type: "monitor.reminder" },
      { data: { downtimeMs: 44 * 60_000 }, type: "monitor.recovered" },
    ]);
  });

  test("an outage's start brought back to now: the pages read it, though no check is due", async () => {
    const h = await harness();
    await h.storage.monitors.create(
      input("Site", http(h.port), { intervalMs: 300_000 })
    );
    h.advance(2 * hour);
    const s = scheduler(h);
    h.setMode("error");
    await run(s);
    const counter = await h.storage.changeCounter();
    h.step(-hour);
    await run(s);
    expect(await h.storage.changeCounter()).toBe(counter + 1);
  });

  test("an outage older than the step back: it keeps its start, and its next reminder comes in one interval", async () => {
    const h = await harness();
    const channel = await webhookChannel(h);
    await h.storage.monitors.create(
      input("Site", http(h.port), {
        channels: [channel],
        reminderMs: 900_000,
      })
    );
    h.advance(24 * hour);
    const startedAt = h.io.now();
    const s = scheduler(h);
    h.setMode("error");
    await run(s);
    h.advance(3 * hour);
    await run(s);
    h.step(-2 * hour);
    h.advance(1000);
    await run(s);
    h.advance(900_000);
    await run(s);
    expect((await h.storage.outages.ongoing())[0]?.startedAt).toBe(startedAt);
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.type)
    ).toEqual(["monitor.down", "monitor.reminder", "monitor.reminder"]);
  });

  /** An hourly job's monitor, looked at 72 minutes after its window opens; its job's calls, and its checks so far. */
  async function hourlyJob(h: Harness) {
    const { id } = await h.storage.monitors.create(
      input("Backup", {
        schedule: { everyMs: hour, kind: "every" },
        type: "heartbeat",
      })
    );
    const token = await h.storage.monitors.heartbeatTokenOf(id);
    if (token === undefined) {
      throw new Error("a heartbeat monitor without a token");
    }
    const checks = () => h.storage.checks.range(id, 0, Number.MAX_SAFE_INTEGER);
    let before: readonly number[] = [];
    return {
      call: () => h.storage.heartbeats.record(token, h.io.now(), "203.0.113.7"),
      heard: async () => (await h.storage.heartbeats.recent(id, 10)).length,
      /** What its checks said since `started`, which leaves out the one the start wrote for the window it found ended. */
      results: async () =>
        (await checks())
          .filter(({ startedAt }) => !before.includes(startedAt))
          .map(({ result }) => result),
      started: async () => {
        before = (await checks()).map(({ startedAt }) => startedAt);
      },
    };
  }
  const minute = 60_000;

  for (const [name, step] of [
    ["on by a day", 24 * hour],
    ["back by an hour", -hour],
  ] as const) {
    test(`a job is no later for the clock being set ${name}: its window keeps the time it had left`, async () => {
      const h = await harness();
      const job = await hourlyJob(h);
      h.advance(2 * 24 * hour - 1);
      await job.call();
      h.advance(1);
      const s = scheduler(h);
      await run(s);
      await job.started();
      h.advance(30 * minute);
      h.step(step);
      await run(s);
      h.advance(42 * minute - 1);
      await run(s);
      expect(await job.results()).toEqual([]);
      h.advance(1);
      await run(s);
      expect(await job.results()).toEqual(["down"]);
    });
  }

  for (const [name, step] of [
    ["on", hour],
    ["back", -hour],
  ] as const) {
    test(`set ${name} an hour just after a start: a job missed by then is told a minute after it`, async () => {
      const h = await harness();
      const job = await hourlyJob(h);
      h.advance(2 * 24 * hour);
      const s = scheduler(h);
      await run(s);
      h.advance(30_000);
      h.step(step);
      await run(s);
      h.advance(29_999);
      await run(s);
      expect(await job.results()).toEqual([]);
      h.advance(1);
      await run(s);
      expect(await job.results()).toEqual(["down"]);
    });
  }

  test("a job heard before the clock is set back a day: not late, and heard for no later window", async () => {
    const h = await harness();
    const job = await hourlyJob(h);
    h.advance(2 * 24 * hour - 1);
    await job.call();
    h.advance(1);
    const s = scheduler(h);
    await run(s);
    await job.started();
    h.advance(50 * minute);
    await job.call();
    h.advance(minute);
    h.step(-24 * hour);
    await run(s);
    h.advance(72 * minute - 1);
    await run(s);
    expect(await job.results()).toEqual([]);
    h.advance(1);
    await run(s);
    expect(await job.results()).toEqual(["down"]);
  });

  for (const [name, step] of [
    ["on", hour],
    ["back", -hour],
  ] as const) {
    test(`set ${name} an hour while a job runs: its run is timed by neither clock but its own`, async () => {
      const h = await harness();
      const { id } = await h.storage.monitors.create(
        input("Backup", {
          maxRunMs: 20 * minute,
          schedule: { everyMs: 24 * hour, kind: "every" },
          type: "heartbeat",
        })
      );
      const token = (await h.storage.monitors.heartbeatTokenOf(id)) ?? "";
      h.advance(3 * hour);
      const s = scheduler(h);
      await run(s);
      await h.storage.heartbeats.start(token, h.io.now());
      h.advance(10 * minute);
      await run(s);
      h.step(step);
      h.advance(5 * minute);
      await run(s);
      expect(await h.storage.outages.ongoing()).toEqual([]);
      await h.storage.heartbeats.record(token, h.io.now(), undefined);
      const [heartbeat] = await h.storage.heartbeats.recent(id, 1);
      expect(heartbeat?.durationMs).toBe(15 * minute);
      h.advance(1000);
      await run(s);
      expect(await h.storage.outages.ongoing()).toEqual([]);
      // One that never ends is still caught at its limit.
      await h.storage.heartbeats.start(token, h.io.now());
      h.step(step);
      h.advance(19 * minute);
      await run(s);
      expect(await h.storage.outages.ongoing()).toEqual([]);
      h.advance(minute);
      await run(s);
      expect(await h.storage.outages.ongoing()).toHaveLength(1);
    });

    test(`a job that starts between the clock set ${name} an hour and the next tick: is timed from its start`, async () => {
      const h = await harness();
      const { id } = await h.storage.monitors.create(
        input("Backup", {
          maxRunMs: 20 * minute,
          schedule: { everyMs: 24 * hour, kind: "every" },
          type: "heartbeat",
        })
      );
      const token = (await h.storage.monitors.heartbeatTokenOf(id)) ?? "";
      h.advance(3 * hour);
      const s = scheduler(h);
      await run(s);
      h.advance(2 * hour);
      await run(s);
      h.step(step);
      h.advance(400);
      await h.storage.heartbeats.start(token, h.io.now());
      h.advance(600);
      await run(s);
      h.advance(5 * minute - 600);
      await run(s);
      expect(await h.storage.outages.ongoing()).toEqual([]);
      await h.storage.heartbeats.record(token, h.io.now(), undefined);
      const [heartbeat] = await h.storage.heartbeats.recent(id, 1);
      expect(heartbeat?.durationMs).toBe(5 * minute);
    });
  }

  test("a start with nothing dated later than now: writes nothing and keeps the latest heartbeat", async () => {
    const h = await harness();
    const job = await hourlyJob(h);
    await job.call();
    h.advance(1000);
    const counter = await h.storage.changeCounter();
    const pullBack = spyOn(h.storage.heartbeats, "pullBack");
    const s = scheduler(h);
    await run(s);
    await run(s);
    expect(await job.heard()).toBe(1);
    expect(await h.storage.changeCounter()).toBe(counter);
    expect(pullBack).toHaveBeenCalledTimes(1);
  });

  test("set back an hour, the figures that follow the clock still reach the pages within five minutes", async () => {
    const h = await harness();
    h.advance(2 * hour);
    const s = scheduler(h, { refreshPeriodMs });
    await run(s);
    const counter = await h.storage.changeCounter();
    h.step(-hour);
    h.advance(refreshPeriodMs - 1);
    await run(s);
    expect(await h.storage.changeCounter()).toBe(counter);
    h.advance(1);
    await run(s);
    expect(await h.storage.changeCounter()).toBe(counter + 1);
  });

  test("set back after a start: one location seeing down waits for the silent one no longer", async () => {
    const h = await harness();
    const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
    await h.storage.monitors.create(
      input("Site", http(h.port), {
        confirmations: 2,
        locations: [mainLocation, probe.id],
      })
    );
    h.advance(2 * hour);
    const s = scheduler(h);
    h.setMode("error");
    await run(s);
    h.step(-hour);
    h.advance(20_000);
    await run(s);
    expect(await h.storage.outages.ongoing()).toEqual([]);
    h.advance(5 * minute);
    await run(s);
    expect(await h.storage.outages.ongoing()).toHaveLength(1);
  });

  test("a database refusing writes: later dates are brought back once it takes them, tried each minute", async () => {
    const h = await harness();
    await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    await run(s);
    const pullBack = spyOn(h.storage.monitors, "pullBack");
    const accept = await refuseWrites(h, ["monitors"]);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    h.step(-hour);
    h.setMode("error");
    try {
      h.advance(20_000);
      await run(s);
      h.advance(minute - 1);
      await run(s);
      expect(await h.storage.outages.ongoing()).toEqual([]);
      expect(pullBack).toHaveBeenCalledTimes(1);
    } finally {
      quiet.mockRestore();
    }
    await accept();
    h.advance(1);
    await run(s);
    h.advance(20_000);
    await run(s);
    expect(await h.storage.outages.ongoing()).toHaveLength(1);
  });
});

describe("an outage whose write is lost", () => {
  const minute = 60_000;
  const hour = 60 * minute;

  /** What becomes of the next write that opens or closes an outage: refused, stored with its answer lost, or never answered as the process dies. */
  type Fault = "dies" | "lost" | "refused";

  function lose(h: Harness, write: "close" | "open", fault: Fault) {
    const { outages } = h.storage;
    const before = outages[write] as (...args: unknown[]) => Promise<unknown>;
    const calls = { count: 0 };
    Object.assign(outages, {
      [write]: async (...args: unknown[]) => {
        calls.count += 1;
        Object.assign(outages, { [write]: before });
        if (fault === "dies") {
          return await new Promise(() => undefined);
        }
        if (fault === "lost") {
          await before(...args);
        }
        throw new Error("the database did not answer");
      },
    });
    return calls;
  }

  /** Another process on the same database: it knows only what is stored. */
  async function startAgain(h: Harness) {
    await h.storage.close();
    const opened = await openStorage(h.location, { now: h.io.now });
    if (!(opened.ok && open)) {
      throw new Error("the storage did not open again");
    }
    h.storage = opened.storage;
    open.storage = opened.storage;
    return scheduler(h);
  }

  /** A quarterly job of an hour's grace, up since 1 July 2026 and read on 1 October at 02:00. */
  async function quarterly(overrides: Partial<MonitorInput> = {}) {
    const h = await harness({}, Date.UTC(2026, 8, 30, 12));
    await h.storage.settings.set(timeZone, "UTC");
    const channel = await webhookChannel(h);
    const { id } = await h.storage.monitors.create(
      input(
        "Drill",
        {
          graceMs: hour,
          schedule: { expression: "0 3 1 */3 *", kind: "cron" },
          type: "heartbeat",
        },
        { channels: [channel], ...overrides }
      )
    );
    const token = (await h.storage.monitors.heartbeatTokenOf(id)) ?? "";
    let s = scheduler(h);
    const live = async (ms: number, step = hour) => {
      const quiet = spyOn(process.stderr, "write").mockImplementation(
        () => true
      );
      try {
        for (let gone = 0; gone < ms; gone += step) {
          h.advance(step);
          // biome-ignore lint/performance/noAwaitInLoops: one tick after another
          await s.tick();
          await Promise.race([s.idle(), Bun.sleep(50)]);
        }
      } finally {
        quiet.mockRestore();
      }
    };
    await live(2 * hour);
    return {
      call: (failure?: HeartbeatFailure) =>
        h.storage.heartbeats.record(token, h.io.now(), undefined, failure),
      channel,
      h,
      id,
      live,
      outage: async () => (await h.storage.outages.list(id))[0],
      /** The process dies, and another starts. */
      restart: async () => {
        s = await startAgain(h);
      },
      scheduler: () => s,
      /** The state its page shows. */
      shown: async () => {
        const page = await readMonitorDetail(h.storage, id, {
          now: h.io.now(),
          range: "24h",
          requestOrigin: undefined,
        });
        return page.ok ? page.detail.state : page;
      },
      state: async () => (await h.storage.checks.latest(id))[0]?.result,
      sent: async () =>
        (await queuedFor(h, channel)).flatMap(({ payload, status }) =>
          status === "sent" ? [payload.type] : []
        ),
      told: async () =>
        (await queuedFor(h, channel)).map(({ payload }) => payload.type),
    };
  }

  /** The job missed 1 October, was told down, and calls now, an hour later. */
  async function missed(overrides: Partial<MonitorInput> = {}) {
    const job = await quarterly(overrides);
    await job.live(24 * hour);
    expect(await job.told()).toEqual(["monitor.down"]);
    await job.call();
    return job;
  }

  for (const fault of ["refused", "lost", "dies"] as const) {
    test(`the close ${fault}: the outage ends at the good check within a minute, and recovered is told once`, async () => {
      const job = await missed();
      const calls = lose(job.h, "close", fault);
      await job.live(minute, minute);
      const at = job.h.io.now();
      expect(calls.count).toBe(1);
      if (fault === "dies") {
        await job.restart();
      }
      await job.live(minute, minute);
      expect((await job.outage())?.endedAt).toBe(at);
      expect(await job.state()).toBe("up");
      expect(await job.told()).toEqual(["monitor.down", "monitor.recovered"]);
      await job.live(24 * hour);
      expect(await job.told()).toEqual(["monitor.down", "monitor.recovered"]);
    });

    test(`the open ${fault}: the missed job is down from its check on, and told once`, async () => {
      const job = await quarterly();
      const calls = lose(job.h, "open", fault);
      for (let ticks = 0; calls.count === 0 && ticks < 30; ticks += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one hour after another
        await job.live(hour);
      }
      const at = job.h.io.now();
      if (fault === "dies") {
        await job.restart();
      }
      await job.live(minute, minute);
      expect(await job.outage()).toMatchObject({
        endedAt: undefined,
        startedAt: at,
      });
      await job.live(3 * minute, minute);
      expect(await job.told()).toEqual(["monitor.down"]);
    });
  }

  /** Six websites checked every hour, all down, whose next closes the database refuses while `refuses` says so. */
  async function sixDown(overrides: Partial<MonitorInput> = {}) {
    const h = await harness();
    const channel = await webhookChannel(h);
    const ids: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one monitor after another
      const { id } = await h.storage.monitors.create(
        input(`Site ${index}`, http(h.port), {
          channels: [channel],
          intervalMs: hour,
          retries: 0,
          ...overrides,
        })
      );
      ids.push(id);
    }
    let s = scheduler(h);
    /** One tick, which waits for no check. */
    const beat = async (ms: number) => {
      const quiet = spyOn(process.stderr, "write").mockImplementation(
        () => true
      );
      h.advance(ms);
      await s.tick();
      quiet.mockRestore();
    };
    const idle = async () => {
      const quiet = spyOn(process.stderr, "write").mockImplementation(
        () => true
      );
      await s.idle();
      quiet.mockRestore();
    };
    const tick = async (ms: number) => {
      await beat(ms);
      await idle();
    };
    await tick(0);
    await tick(spreadWindowMs);
    h.setMode("error");
    await tick(hour);
    expect(await h.storage.outages.ongoing()).toHaveLength(6);
    h.setMode("ok");
    const { close } = h.storage.outages;
    const database = {
      calls: 0,
      refuses: (_id: string): boolean => true,
    };
    Object.assign(h.storage.outages, {
      close: (...args: Parameters<typeof close>) => {
        database.calls += 1;
        return database.refuses(args[0])
          ? Promise.reject(new Error("read-only"))
          : close(...args);
      },
    });
    return {
      beat,
      channel,
      database,
      h,
      idle,
      ids,
      restart: async () => {
        s = await startAgain(h);
      },
      tick,
    };
  }

  test("closes the database refuses for a while: one write a tick, and none once all are stored", async () => {
    const { database, h, tick } = await sixDown();
    await tick(hour);
    database.calls = 0;
    await tick(1000);
    await tick(1000);
    expect(database.calls).toBe(2);
    database.refuses = () => false;
    await tick(1000);
    expect(await h.storage.outages.ongoing()).toEqual([]);
    database.calls = 0;
    await tick(1000);
    expect(database.calls).toBe(0);
  });

  test("a close that can never be stored holds back no other", async () => {
    const { database, h, ids, tick } = await sixDown();
    await tick(hour);
    database.refuses = (id) => id === ids[0];
    await tick(1000);
    await tick(1000);
    expect(
      (await h.storage.outages.ongoing()).map(({ monitorId }) => monitorId)
    ).toEqual(ids.slice(0, 1));
  });

  test("closes refused over three good checks, then a restart: each ends at its first, told at once", async () => {
    const { channel, database, h, ids, restart, tick } = await sixDown({
      successThreshold: 2,
    });
    const [first = ""] = ids;
    await tick(hour);
    const [closing] = await h.storage.checks.recent(first, 1);
    await tick(hour);
    await tick(hour);
    await restart();
    database.refuses = () => false;
    await tick(1000);
    expect((await h.storage.outages.list(first))[0]?.endedAt).toBe(
      closing?.startedAt ?? 0
    );
    expect(await h.storage.outages.ongoing()).toEqual([]);
    const told = (await queuedFor(h, channel)).map(
      ({ payload }) => payload.type
    );
    expect(told.filter((type) => type === "monitor.recovered")).toHaveLength(6);
    expect(told).toHaveLength(12);
  });

  test("renamed between the lost close and a restart: the outage still ends at the good check", async () => {
    const job = await missed();
    lose(job.h, "close", "dies");
    await job.live(minute, minute);
    const at = job.h.io.now();
    const before = await job.h.storage.monitors.find(job.id);
    if (!(before && isReadable(before))) {
      throw new Error("the monitor is gone");
    }
    await editMonitor(job.h.storage, key, job.id, {
      ...before,
      name: "Renamed",
    } as MonitorInput);
    await job.restart();
    await job.live(minute, minute);
    expect((await job.outage())?.endedAt).toBe(at);
    expect(await job.told()).toEqual(["monitor.down", "monitor.recovered"]);
  });

  for (const fault of ["refused", "lost", "dies"] as const) {
    test(`two good checks asked for, the first one's close ${fault}: recovered waits for the second`, async () => {
      const job = await missed({ successThreshold: 2 });
      lose(job.h, "close", fault);
      await job.live(minute, minute);
      const at = job.h.io.now();
      if (fault === "dies") {
        await job.restart();
      }
      await job.live(24 * hour);
      // An outage ends at its first good check, whatever the threshold; its message counts them.
      expect((await job.outage())?.endedAt).toBe(at);
      expect(await job.told()).toEqual(["monitor.down"]);
      // The call for 1 January, judged that day.
      job.h.advance(90 * 24 * hour);
      await job.call();
      await job.live(24 * hour);
      expect(await job.told()).toEqual(["monitor.down", "monitor.recovered"]);
    });
  }

  test("a second call before the close is tried again: closed once and told once", async () => {
    const job = await missed();
    lose(job.h, "close", "refused");
    await job.live(minute, minute);
    const at = job.h.io.now();
    job.h.advance(1000);
    await job.call();
    await job.live(3 * minute, minute);
    expect((await job.outage())?.endedAt).toBe(at);
    expect(await job.told()).toEqual(["monitor.down", "monitor.recovered"]);
  });

  test("under a maintenance window: the outage ends, and recovered is told when the window does", async () => {
    const job = await missed();
    const { id: component } = await job.h.storage.components.create({
      description: undefined,
      monitorIds: [job.id],
      name: { ar: "النسخ" },
      status: "operational",
    });
    const now = job.h.io.now();
    const made = await createWindow(
      job.h.storage,
      {
        componentIds: [component],
        endsAt: now + 5 * hour,
        message: { ar: "ترقية" },
        startsAt: now,
        title: { ar: "ترقية" },
      },
      now
    );
    expect(made.ok).toBe(true);
    lose(job.h, "close", "dies");
    await job.live(minute, minute);
    const at = job.h.io.now();
    await job.restart();
    await job.live(3 * hour);
    expect((await job.outage())?.endedAt).toBe(at);
    expect(await job.sent()).toEqual(["monitor.down"]);
    await job.live(4 * hour);
    expect(await job.sent()).toEqual(["monitor.down", "monitor.recovered"]);
  });

  test("behind a monitor that is down: the outage ends, and neither it nor its end is told", async () => {
    const job = await quarterly();
    const parent = await job.h.storage.monitors.create(
      input("Server", http(job.h.port), { intervalMs: hour, retries: 0 })
    );
    const before = await job.h.storage.monitors.find(job.id);
    if (!(before && isReadable(before))) {
      throw new Error("the monitor is gone");
    }
    await job.h.storage.monitors.update(job.id, {
      ...before,
      dependsOn: [parent.id],
    });
    await job.h.storage.bump();
    job.h.setMode("error");
    await job.live(24 * hour);
    expect((await job.outage())?.endedAt).toBeUndefined();
    await job.call();
    lose(job.h, "close", "refused");
    await job.live(minute, minute);
    const at = job.h.io.now();
    await job.live(3 * hour);
    expect((await job.outage())?.endedAt).toBe(at);
    expect(await job.told()).toEqual([]);
  });

  test("a down still waiting for its channel as the close is lost: one message says both", async () => {
    const job = await quarterly();
    job.h.refuseHook(true);
    const calls = lose(job.h, "close", "dies");
    // Until a minute past its grace, and before a dead channel would have failed for good.
    await job.live(14 * hour + 2 * minute, minute);
    expect(await job.told()).toEqual(["monitor.down"]);
    await job.call();
    await job.live(minute, minute);
    expect(calls.count).toBe(1);
    await job.restart();
    await job.live(minute, minute);
    job.h.refuseHook(false);
    await job.live(2 * hour, 10 * minute);
    const sent = (await queuedFor(job.h, job.channel)).map(
      ({ payload, status }) => [
        payload.type,
        status,
        payload.type === "monitor.recovered" && payload.data.down !== undefined,
      ]
    );
    expect(sent).toEqual([["monitor.recovered", "sent", true]]);
  });

  test.each([
    ["one good check asked for, one message says both", 1, ["both"]],
    // Its trouble goes on until the second.
    ["two asked for, the down", 2, ["monitor.down"]],
  ] as const)(
    "the channel answers while the database refuses the outage's end, nothing goes until it is stored: %s",
    async (_name, successThreshold, heard) => {
      const job = await quarterly({ successThreshold });
      job.h.refuseHook(true);
      await job.live(14 * hour + 2 * minute, minute);
      expect(await job.told()).toEqual(["monitor.down"]);
      const refuseCloses = () => {
        const { close } = job.h.storage.outages;
        Object.assign(job.h.storage.outages, {
          close: () => Promise.reject(new Error("read-only")),
        });
        return () => Object.assign(job.h.storage.outages, { close });
      };
      refuseCloses();
      await job.call();
      await job.live(minute, minute);
      job.h.refuseHook(false);
      await job.live(5 * minute, minute);
      expect(await job.sent()).toEqual([]);
      await job.restart();
      const accept = refuseCloses();
      await job.live(5 * minute, minute);
      expect(await job.sent()).toEqual([]);
      accept();
      await job.live(2 * minute, minute);
      const sent = (await queuedFor(job.h, job.channel)).flatMap(
        ({ payload, status }) => {
          if (status !== "sent") {
            return [];
          }
          return payload.type === "monitor.recovered" && payload.data.down
            ? ["both"]
            : [payload.type];
        }
      );
      expect(sent).toEqual([...heard]);
    }
  );

  test("the channel is tried as the outage's end is refused again: nothing goes", async () => {
    const job = await quarterly();
    job.h.refuseHook(true);
    await job.live(14 * hour + 2 * minute, minute);
    let tries = 0;
    Object.assign(job.h.storage.outages, {
      close: async () => {
        tries += 1;
        // A save or a test of the channel has everything it holds go at once.
        job.scheduler().retryChannel(job.channel, true);
        await Bun.sleep(20);
        throw new Error("read-only");
      },
    });
    await job.call();
    await job.live(minute, minute);
    job.h.refuseHook(false);
    await job.live(3 * minute, minute);
    expect(tries).toBeGreaterThan(1);
    expect(await job.sent()).toEqual([]);
  });

  test("a channel given to a job that is down: it hears so at once, and its recovered", async () => {
    const job = await quarterly();
    await job.live(24 * hour);
    const second = await webhookChannel(job.h);
    const told = async () =>
      (await queuedFor(job.h, second)).map(({ payload }) => payload.type);
    await job.h.storage.monitors.addChannel([job.id], second);
    await job.h.storage.bump();
    await job.live(2 * minute, minute);
    expect(await told()).toEqual(["monitor.down"]);
    await job.call();
    await job.live(minute, minute);
    expect(await told()).toEqual(["monitor.down", "monitor.recovered"]);
  });

  test("paused and resumed since it was down, then a restart: no outage spans the pause", async () => {
    const job = await quarterly();
    await job.live(24 * hour);
    const paused = job.h.io.now();
    await pauseMonitors(job.h.storage, [job.id]);
    await job.live(hour);
    const resumed = job.h.io.now();
    await job.h.storage.monitors.resume([job.id]);
    await job.h.storage.bump();
    await job.restart();
    await job.live(24 * hour);
    const [since, before] = await job.h.storage.outages.list(job.id);
    expect(before?.endedAt).toBe(paused);
    expect([since?.startedAt, since?.endedAt]).toEqual([resumed, undefined]);
    expect(await job.told()).toEqual(["monitor.down"]);
  });

  test.each([
    ["at once", false],
    ["after a restart", true],
  ])(
    "a down job that ran during its pause: up %s when resumed, and down at its next miss",
    async (_title, restarts) => {
      const job = await quarterly();
      await job.live(24 * hour);
      await pauseMonitors(job.h.storage, [job.id]);
      await job.live(hour);
      await job.call();
      await job.live(hour);
      expect(await job.shown()).toBe("down");
      await resumeMonitors(job.h.storage, [job.id]);
      if (restarts) {
        await job.restart();
      }
      await job.live(1000, 1000);
      expect(await job.shown()).toBe("up");
      expect(await job.h.storage.outages.ongoing()).toEqual([]);
      // As for any monitor: the pause closed the outage, and its end is not told.
      expect(await job.told()).toEqual(["monitor.down"]);
      await job.live(93 * 24 * hour, 6 * hour);
      expect(await job.shown()).toBe("down");
      expect(await job.told()).toEqual(["monitor.down", "monitor.down"]);
    }
  );

  test("a daily job that ran, then missed, with no run during its pause: still down when resumed", async () => {
    const job = await quarterly({
      config: {
        graceMs: hour,
        schedule: { everyMs: 24 * hour, kind: "every" },
        type: "heartbeat",
      },
    });
    await job.call();
    await job.live(24 * hour);
    expect(await job.shown()).toBe("up");
    await job.live(24 * hour);
    expect(await job.shown()).toBe("down");
    await pauseMonitors(job.h.storage, [job.id]);
    await job.live(hour);
    const resumed = job.h.io.now();
    await resumeMonitors(job.h.storage, [job.id]);
    await job.live(hour);
    expect(await job.shown()).toBe("down");
    expect(await job.outage()).toMatchObject({
      endedAt: undefined,
      startedAt: resumed,
    });
  });

  test("a down job that ran and then failed during its pause: still down when resumed", async () => {
    const job = await quarterly();
    await job.live(24 * hour);
    await pauseMonitors(job.h.storage, [job.id]);
    await job.call();
    await job.live(hour);
    await job.call({ exitCode: 1, message: undefined });
    await job.live(hour);
    await resumeMonitors(job.h.storage, [job.id]);
    await job.live(hour);
    expect(await job.shown()).toBe("down");
  });

  test("paused and resumed since it was down, then missed again: told down once more", async () => {
    const job = await quarterly();
    await job.live(24 * hour);
    await pauseMonitors(job.h.storage, [job.id]);
    await job.live(hour);
    await resumeMonitors(job.h.storage, [job.id]);
    await job.live(hour);
    const page = await readMonitorDetail(job.h.storage, job.id, {
      now: job.h.io.now(),
      range: "24h",
      requestOrigin: undefined,
    });
    expect(page.ok && page.detail.state).toBe("down");
    // Nothing is about to go before the job is judged again.
    expect(page.ok && page.detail.telling).toBeUndefined();
    await job.live(93 * 24 * hour, 6 * hour);
    expect(await job.told()).toEqual(["monitor.down", "monitor.down"]);
  });

  test("missed once of the two that tell, then paused and resumed: told at the second miss after it", async () => {
    const job = await quarterly({ failureThreshold: 2 });
    await job.live(24 * hour);
    await pauseMonitors(job.h.storage, [job.id]);
    await job.live(hour);
    await resumeMonitors(job.h.storage, [job.id]);
    await job.live(93 * 24 * hour, 6 * hour);
    expect(await job.told()).toEqual([]);
    await job.live(91 * 24 * hour, 6 * hour);
    expect(await job.told()).toEqual(["monitor.down"]);
  });

  test("down, and paused in the second its job ran: no outage opens at the resume", async () => {
    const job = await quarterly();
    await job.live(24 * hour);
    await job.call();
    job.h.advance(500);
    const paused = job.h.io.now();
    await pauseMonitors(job.h.storage, [job.id]);
    await job.live(hour);
    await resumeMonitors(job.h.storage, [job.id]);
    await job.live(hour);
    expect((await job.outage())?.endedAt).toBe(paused);
  });

  test.each([
    ["two runs in a row too long", true],
    ["a missed run, then one too long", false],
  ])(
    "down for %s, then paused and resumed: down from the resume",
    async (_title, ranFirst) => {
      const { h, id, live } = await quarterly({
        config: {
          graceMs: hour,
          maxRunMs: hour,
          schedule: { everyMs: 24 * hour, kind: "every" },
          type: "heartbeat",
        },
      });
      const token = (await h.storage.monitors.heartbeatTokenOf(id)) ?? "";
      const runTooLong = () =>
        h.storage.heartbeats.record(
          token,
          h.io.now(),
          undefined,
          undefined,
          2 * hour
        );
      await live(18 * hour);
      if (ranFirst) {
        await runTooLong();
      }
      await live(24 * hour);
      await runTooLong();
      await live(hour);
      const paused = h.io.now();
      await pauseMonitors(h.storage, [id]);
      await live(hour);
      const resumed = h.io.now();
      await resumeMonitors(h.storage, [id]);
      await live(hour);
      const [since, before] = await h.storage.outages.list(id);
      expect(before?.endedAt).toBe(paused);
      expect([since?.startedAt, since?.endedAt]).toEqual([resumed, undefined]);
    }
  );

  test("down since the clock was set back over good checks, then a restart: the outage stays open", async () => {
    const h = await harness();
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { intervalMs: minute, retries: 0 })
    );
    let s = scheduler(h);
    const live = async (minutes: number) => {
      for (let index = 0; index < minutes; index += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one tick after another
        await s.tick();
        await s.idle();
        h.advance(minute);
      }
    };
    await live(60);
    h.step(-30 * minute - 20_000);
    h.setMode("error");
    await live(10);
    await s.stop();
    s = await startAgain(h);
    await s.tick();
    await s.idle();
    expect(await h.storage.outages.list(id)).toHaveLength(1);
    expect(await h.storage.outages.ongoing()).toHaveLength(1);
  });

  /** The next good check is not stored, though its outage closes: a refused row, or a disk with no room for checks. */
  function loseGoodRow(h: Harness) {
    const { checks } = h.storage;
    const { record } = checks;
    Object.assign(checks, {
      record: (outcome: Parameters<typeof record>[0]) => {
        if (outcome.check.result === "down") {
          return record(outcome);
        }
        Object.assign(checks, { record });
        return Promise.reject(new Error("read-only"));
      },
    });
  }

  for (const misses of [1, 2]) {
    test(`up since a good check that was not stored, ${misses} missed before: a restart opens nothing`, async () => {
      const job = await quarterly();
      await job.live(24 * hour);
      if (misses === 2) {
        job.h.advance(91 * 24 * hour);
        await job.live(24 * hour);
      }
      loseGoodRow(job.h);
      await job.call();
      await job.live(minute, minute);
      const before = await job.h.storage.outages.list(job.id);
      expect(before).toHaveLength(1);
      expect(before[0]?.endedAt).toBeDefined();
      await job.restart();
      const opens = spyOn(job.h.storage.outages, "open");
      await job.live(24 * hour);
      expect(opens).not.toHaveBeenCalled();
      expect(await job.h.storage.outages.list(job.id)).toEqual(before);
      expect(await job.told()).toEqual(["monitor.down", "monitor.recovered"]);
    });
  }

  for (const back of [30, 90]) {
    test(`up since the clock was set back ${back} minutes over failed checks: a restart opens nothing`, async () => {
      const h = await harness();
      const channel = await webhookChannel(h);
      const { id } = await h.storage.monitors.create(
        input("Site", http(h.port), {
          channels: [channel],
          intervalMs: 20 * minute,
          retries: 0,
        })
      );
      let s = scheduler(h);
      const live = async (minutes: number) => {
        for (let index = 0; index < minutes; index += 1) {
          h.advance(minute);
          // biome-ignore lint/performance/noAwaitInLoops: one tick after another
          await s.tick();
          await s.idle();
        }
      };
      await live(121);
      h.setMode("error");
      await live(41);
      h.setMode("ok");
      h.step(-back * minute);
      await live(21);
      const before = await h.storage.outages.list(id);
      expect(before).toHaveLength(1);
      expect(before[0]?.endedAt).toBeDefined();
      // As the last failed check's time comes round again, and the good one after it is still to come.
      const failed = (await h.storage.checks.recent(id, 9)).find(
        ({ result }) => result === "down"
      );
      const again = (failed?.startedAt ?? 0) + minute;
      if (again > h.io.now() && back === 30) {
        await live(Math.ceil((again - h.io.now()) / minute));
      }
      s = await startAgain(h);
      await live(5);
      expect(await h.storage.outages.list(id)).toEqual(before);
      expect(
        (await queuedFor(h, channel)).map(({ payload }) => payload.type)
      ).toEqual(["monitor.down", "monitor.recovered"]);
    });
  }

  test("a job told down, the clock set back over it, then its call: a restart weeks later opens nothing", async () => {
    const job = await quarterly();
    await job.live(14 * hour + 2 * minute, minute);
    expect(await job.told()).toEqual(["monitor.down"]);
    job.h.step(-hour);
    await job.live(minute, minute);
    await job.call();
    await job.live(minute, minute);
    const before = await job.h.storage.outages.list(job.id);
    expect(before[0]?.endedAt).toBeDefined();
    await job.live(24 * hour);
    await job.restart();
    await job.live(24 * hour);
    expect(await job.h.storage.outages.list(job.id)).toEqual(before);
    expect(await job.told()).toEqual(["monitor.down", "monitor.recovered"]);
  });

  test("a job not told yet, the clock set back over it, then its call and a restart: nothing is opened", async () => {
    const job = await quarterly({ failureThreshold: 2 });
    await job.live(14 * hour + 2 * minute, minute);
    expect(await job.outage()).toMatchObject({ announcedAt: undefined });
    job.h.step(-hour);
    await job.live(minute, minute);
    await job.call();
    await job.live(minute, minute);
    const before = await job.h.storage.outages.list(job.id);
    await job.restart();
    await job.live(5 * minute, minute);
    expect(await job.h.storage.outages.list(job.id)).toEqual(before);
  });

  test("closes refused at three good checks with no restart: the outage ends at the first", async () => {
    const { database, h, ids, tick } = await sixDown();
    const [first = ""] = ids;
    await tick(hour);
    const [closing] = await h.storage.checks.recent(first, 1);
    await tick(hour);
    await tick(hour);
    database.refuses = () => false;
    database.calls = 0;
    await tick(1000);
    // One for each monitor, not one for each check it had waiting.
    expect(database.calls).toBe(ids.length);
    expect((await h.storage.outages.list(first))[0]?.endedAt).toBe(
      closing?.startedAt ?? 0
    );
  });

  test("a close refused, and the next check still out: that check writes it, at the first good one", async () => {
    const { beat, database, h, ids, idle, tick } = await sixDown();
    const [first = ""] = ids;
    await tick(hour);
    const [closing] = await h.storage.checks.recent(first, 1);
    h.setMode("held");
    await beat(hour);
    database.refuses = () => false;
    database.calls = 0;
    await beat(1000);
    expect(database.calls).toBe(0);
    h.release();
    await idle();
    expect((await h.storage.outages.list(first))[0]?.endedAt).toBe(
      closing?.startedAt ?? 0
    );
  });

  test("a close refused, and down again before it is stored: the first outage ends, and another begins", async () => {
    const { database, h, ids, tick } = await sixDown();
    const [first = ""] = ids;
    await tick(hour);
    const [good] = await h.storage.checks.recent(first, 1);
    h.setMode("error");
    await tick(hour);
    const [bad] = await h.storage.checks.recent(first, 1);
    database.refuses = () => false;
    await tick(1000);
    expect(await h.storage.outages.list(first)).toMatchObject([
      { endedAt: undefined, startedAt: bad?.startedAt },
      { endedAt: good?.startedAt },
    ]);
  });

  test("a failure over before the database takes writes again: only the first end is stored and told", async () => {
    const { channel, database, h, ids, tick } = await sixDown();
    const [first = ""] = ids;
    await tick(hour);
    const [good] = await h.storage.checks.recent(first, 1);
    h.setMode("error");
    await tick(hour);
    h.setMode("ok");
    await tick(hour);
    database.refuses = () => false;
    await tick(1000);
    await tick(1000);
    expect(await h.storage.outages.list(first)).toMatchObject([
      { endedAt: good?.startedAt },
    ]);
    const told = (await queuedFor(h, channel)).map(
      ({ payload }) => payload.type
    );
    expect(told).toHaveLength(12);
  });

  test("a close that is slow, with ticks meanwhile: it is written once, and its end is one event", async () => {
    const { database, h, ids } = await sixDown();
    database.refuses = () => false;
    const { close } = h.storage.outages;
    const answer = Promise.withResolvers<void>();
    const closes: string[] = [];
    Object.assign(h.storage.outages, {
      close: async (...args: Parameters<typeof close>) => {
        closes.push(args[0]);
        await answer.promise;
        return await close(...args);
      },
    });
    const s = scheduler(h);
    await s.tick();
    h.advance(hour);
    await s.tick();
    await until(() => closes.length === ids.length);
    h.advance(1000);
    await s.tick();
    h.advance(1000);
    await s.tick();
    answer.resolve();
    await s.idle();
    expect(closes.toSorted(byText)).toEqual(ids.toSorted(byText));
  });

  test("a monitor that is really down over a restart, its last good check before the outage: it stays down", async () => {
    const job = await quarterly();
    await job.live(24 * hour);
    await job.restart();
    await job.live(48 * hour);
    expect((await job.outage())?.endedAt).toBeUndefined();
    expect(await job.told()).toEqual(["monitor.down"]);
  });
});

/** Makes the database refuse each new row and change of these tables, as one that reads but takes no write does. */
async function refuseWrites(h: Harness, tables: readonly string[]) {
  const triggers = tables.flatMap((table) =>
    ["INSERT", "UPDATE"].map((event) => ({
      event,
      name: `refuse_${table}_${event.toLowerCase()}`,
      table,
    }))
  );
  if (h.location.backend === "postgres") {
    await runSql(
      h.location,
      "CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'read-only'; END $$"
    );
  }
  for (const { event, name, table } of triggers) {
    // biome-ignore lint/performance/noAwaitInLoops: one statement after the other
    await runSql(
      h.location,
      h.location.backend === "postgres"
        ? `CREATE TRIGGER ${name} BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse()`
        : `CREATE TRIGGER ${name} BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT, 'read-only'); END`
    );
  }
  return async () => {
    for (const { name, table } of triggers) {
      // biome-ignore lint/performance/noAwaitInLoops: one statement after the other
      await runSql(
        h.location,
        h.location.backend === "postgres"
          ? `DROP TRIGGER ${name} ON ${table}`
          : `DROP TRIGGER ${name}`
      );
    }
  };
}

describe("checks the database refuses", () => {
  /** A receiver of webhooks, which refuses the first `refused` posts, and the types it took with the id each carried. */
  function receiver(refused = 0) {
    const taken: { id: string | null; type: string }[] = [];
    let left = refused;
    const server = Bun.serve({
      fetch: async (request) => {
        const { type }: { type: string } = await request.json();
        if (left > 0) {
          left -= 1;
          return new Response(null, { status: 503 });
        }
        taken.push({ id: request.headers.get("webhook-id"), type });
        return new Response(null, { status: 204 });
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    return {
      port: server.port ?? 0,
      stop: () => server.stop(true),
      taken,
      types: () => taken.map((each) => each.type),
    };
  }

  /** A monitor checked every 20 s with a channel at the receiver, its first check recorded; `check` is one tick after `ms`, its errors kept off the screen. */
  async function watched(refused = 0) {
    const h = await harness();
    const hook = receiver(refused);
    const channel = await webhookChannel({ ...h, port: hook.port });
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { channels: [channel] })
    );
    const s = scheduler(h);
    const check = async (ms: number) => {
      h.advance(ms);
      const quiet = [
        spyOn(process.stderr, "write").mockImplementation(() => true),
        spyOn(process.stdout, "write").mockImplementation(() => true),
      ];
      try {
        await s.tick();
        await s.idle();
      } finally {
        for (const each of quiet) {
          each.mockRestore();
        }
      }
    };
    await check(0);
    return { channel, check, h, hook, id, s };
  }

  /** Every table a check, its events and the queue write to. */
  const everything = [
    "checks",
    "outages",
    "notifications",
    "change_counter",
  ] as const;

  test("two minutes with none recorded: /health says so, still 200, until two minutes of them are", async () => {
    const { check, h, hook, s } = await watched();
    const health = async () => {
      const response = healthResponse(
        await healthReport(h.storage, s, h.monotonic())
      );
      return [response.status, (await response.json()).checks];
    };
    expect(await health()).toEqual([200, "ok"]);
    const recordedAt = h.io.now();
    const accept = await refuseWrites(h, ["checks"]);
    await check(20_000);
    await check(119_999);
    expect(await health()).toEqual([200, "ok"]);
    await check(20_000);
    expect(await health()).toEqual([200, "failing"]);
    expect(s.recording()).toEqual({
      failing: true,
      lastRecordedAt: recordedAt,
    });
    await accept();
    await check(20_000);
    expect(await health()).toEqual([200, "failing"]);
    await check(120_000);
    expect(await health()).toEqual([200, "ok"]);
    expect(s.recording().lastRecordedAt).toBe(h.io.now());
    await hook.stop();
  });

  test("the channels: told once when it begins and once when it ends, with the last check before it", async () => {
    const { channel, check, h, hook } = await watched();
    const lastRecordedAt = new Date(h.io.now()).toISOString();
    const accept = await refuseWrites(h, ["checks"]);
    for (let index = 0; index < 20; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
      await check(20_000);
    }
    await accept();
    for (let index = 0; index < 9; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
      await check(20_000);
    }
    expect(hook.types()).toEqual(["checks.failing", "checks.recovered"]);
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.data)
    ).toEqual([{ lastRecordedAt }, { lastRecordedAt }]);
    await hook.stop();
  });

  test("a monitor going down is still told while only the checks are refused", async () => {
    const { check, h, hook, id } = await watched();
    await refuseWrites(h, ["checks"]);
    h.setMode("error");
    await check(20_000);
    await check(1000);
    expect(hook.types()).toEqual(["monitor.down"]);
    expect((await h.storage.outages.ongoing())[0]?.monitorId).toBe(id);
    await hook.stop();
  });

  test("with every write refused, the channels are told once without the queue, and of the end through it", async () => {
    const { channel, check, h, hook } = await watched();
    const accept = await refuseWrites(h, everything);
    for (let index = 0; index < 60; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
      await check(20_000);
    }
    expect(hook.types()).toEqual(["checks.failing"]);
    await accept();
    await check(20_000);
    await check(120_000);
    await check(1000);
    await check(1000);
    expect(hook.types()).toEqual(["checks.failing", "checks.recovered"]);
    expect(
      (await queuedFor(h, channel)).map((each) => each.payload.type)
    ).toEqual(["checks.recovered"]);
    await hook.stop();
  });

  test("sent without the queue: a refused attempt is tried again at the queue's backoff, four times", async () => {
    const { check, h, hook } = await watched(3);
    await refuseWrites(h, everything);
    await check(20_000);
    await check(120_000);
    await check(1000);
    await check(29_999);
    await check(1);
    await check(120_000);
    expect(hook.types()).toEqual([]);
    await check(599_999);
    expect(hook.types()).toEqual([]);
    await check(1);
    expect(hook.types()).toEqual(["checks.failing"]);
    await hook.stop();
  });

  test("a notification hold keeps it from being sent without the queue too", async () => {
    const { check, h, hook } = await watched();
    await h.storage.settings.set(notificationHold, h.io.now());
    await refuseWrites(h, everything);
    await check(20_000);
    await check(120_000);
    await check(30_000);
    expect(hook.types()).toEqual([]);
    await hook.stop();
  });

  test("one check recorded within the two minutes starts them over", async () => {
    const { check, h, hook, s } = await watched();
    const accept = await refuseWrites(h, ["checks"]);
    await check(20_000);
    await check(60_000);
    await accept();
    await check(20_000);
    await refuseWrites(h, ["checks"]);
    await check(20_000);
    await check(119_999);
    expect(s.recording().failing).toBe(false);
    await check(20_000);
    expect(s.recording().failing).toBe(true);
    await hook.stop();
  });

  test("one refused write on a five-minute monitor: nobody is told, and a second one tells", async () => {
    const { check, h, hook, id, s } = await watched();
    const site = await h.storage.monitors.find(id);
    if (!(site && isReadable(site))) {
      throw new Error("no monitor");
    }
    await h.storage.monitors.update(id, { ...site, intervalMs: 300_000 });
    await h.storage.bump();
    await check(20_000);
    const accept = await refuseWrites(h, ["checks"]);
    await check(300_000);
    await check(299_000);
    expect(s.recording().failing).toBe(false);
    await accept();
    await check(1000);
    await check(1000);
    expect(hook.types()).toEqual([]);
    await refuseWrites(h, ["checks"]);
    await check(300_000);
    await check(300_000);
    await check(1000);
    await check(1000);
    expect(hook.types()).toEqual(["checks.failing"]);
    await hook.stop();
  });

  test("a monitor deleted while its check runs: its unwritten check is no refused one", async () => {
    const { check, h, hook, id, s } = await watched();
    h.setMode("held");
    const asked = h.seen.length;
    const running = check(20_000);
    await until(() => h.seen.length > asked);
    await h.storage.monitors.remove([id]);
    h.release();
    await running;
    h.setMode("ok");
    await h.storage.monitors.create(input("Other", http(h.port)));
    await h.storage.bump();
    await refuseWrites(h, ["checks"]);
    await check(120_000);
    expect(s.recording().failing).toBe(false);
    await hook.stop();
  });

  test("writes refused and accepted by turns: one pair of messages, however many the turns", async () => {
    const { check, h, hook } = await watched();
    for (let turn = 0; turn < 3; turn += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one turn after the other
      const accept = await refuseWrites(h, ["checks"]);
      for (let index = 0; index < 7; index += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
        await check(20_000);
      }
      await accept();
      await check(20_000);
    }
    expect(hook.types()).toEqual(["checks.failing"]);
    for (let index = 0; index < 8; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
      await check(20_000);
    }
    expect(hook.types()).toEqual(["checks.failing", "checks.recovered"]);
    await hook.stop();
  });

  test("a due check that cannot start for want of a read counts, and none is missed while none is due", async () => {
    const { check, h, hook, s } = await watched();
    const failing = spyOn(h.storage, "changeCounter").mockImplementation(() =>
      Promise.reject(new Error("no answer"))
    );
    await check(19_999);
    await check(1);
    await check(119_999);
    expect(s.recording().failing).toBe(false);
    await check(1);
    expect(s.recording().failing).toBe(true);
    failing.mockRestore();
    await hook.stop();
  });

  test("with the last monitor paused, no check is missed any more", async () => {
    const { check, h, hook, id, s } = await watched();
    await refuseWrites(h, ["checks"]);
    await check(20_000);
    await check(120_000);
    expect(s.recording().failing).toBe(true);
    await pauseMonitors(h.storage, [id]);
    await check(1000);
    expect(s.recording().failing).toBe(false);
    await hook.stop();
  });

  test("a check the free-disk reserve refuses is not recorded either", async () => {
    const h = await harness({ freeBytes: () => Promise.resolve(1024) });
    if (h.location.backend === "postgres") {
      return;
    }
    await h.storage.monitors.create(input("Site", http(h.port)));
    const s = scheduler(h);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const ms of [0, 60_000, 60_000]) {
        h.advance(ms);
        // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
        await s.tick();
        await s.idle();
      }
    } finally {
      quiet.mockRestore();
    }
    expect(s.recording()).toEqual({ failing: true, lastRecordedAt: undefined });
  });

  test("after a restart the last check recorded is the one the database holds", async () => {
    const { h, hook } = await watched();
    const before = h.io.now();
    h.advance(5000);
    const again = scheduler(h);
    h.storage.checks.record = () => Promise.reject(new Error("read-only"));
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await again.tick();
      await again.idle();
    } finally {
      quiet.mockRestore();
    }
    expect(again.recording()).toEqual({
      failing: false,
      lastRecordedAt: before,
    });
    await hook.stop();
  });
});

describe("the heartbeat Raaqeb sends out", () => {
  const minute = 60_000;

  /** A service that watches the install: the calls it got, and how it answers. */
  function watcher(answer: () => Response | Promise<Response>) {
    const calls: { method: string; path: string }[] = [];
    const server = Bun.serve({
      fetch: async (request) => {
        const { pathname, search } = new URL(request.url);
        calls.push({ method: request.method, path: pathname + search });
        return await answer();
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    return {
      calls,
      stop: () => server.stop(true),
      url: `http://127.0.0.1:${server.port}/ping/a-secret-token`,
    };
  }

  /** A monitor checked every minute and the URL stored; `tick` is one tick after `ms`, answering what it wrote to standard error. */
  async function watchedFromOutside(
    answer: () => Response | Promise<Response> = () => new Response("ok")
  ) {
    const h = await harness();
    const service = watcher(answer);
    const { id } = await h.storage.monitors.create(
      input("Site", http(h.port), { intervalMs: minute })
    );
    await saveOutgoingHeartbeat(h.storage, key, service.url);
    const s = scheduler(h);
    const tick = async (ms: number) => {
      h.advance(ms);
      const written: string[] = [];
      const stderr = spyOn(process.stderr, "write").mockImplementation(
        (text) => {
          written.push(String(text));
          return true;
        }
      );
      try {
        await s.tick();
        await s.idle();
      } finally {
        stderr.mockRestore();
      }
      return written.join("");
    };
    return { h, id, s, service, tick };
  }

  test("goes as one GET a minute while checks are recorded, and not before the first one is", async () => {
    const { service, tick } = await watchedFromOutside();
    await tick(0);
    expect(service.calls).toEqual([]);
    await tick(1000);
    expect(service.calls).toEqual([
      { method: "GET", path: "/ping/a-secret-token" },
    ]);
    await tick(minute - 1);
    expect(service.calls).toHaveLength(1);
    await tick(1);
    expect(service.calls).toHaveLength(2);
    await service.stop();
  });

  test("stops once no check was recorded for as long as a gap may last, and goes on once one is", async () => {
    const { h, service, tick } = await watchedFromOutside();
    await tick(0);
    await tick(1000);
    const accept = await refuseWrites(h, ["checks"]);
    for (let index = 0; index < 4; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
      await tick(minute);
    }
    const sent = service.calls.length;
    await tick(5 * minute);
    await tick(5 * minute);
    expect(service.calls).toHaveLength(sent);
    await accept();
    await tick(minute);
    await tick(1000);
    expect(service.calls).toHaveLength(sent + 1);
    await service.stop();
  });

  test("with every monitor checked once an hour it still goes each minute between two checks", async () => {
    const h = await harness();
    const service = watcher(() => new Response("ok"));
    await h.storage.monitors.create(
      input("Site", http(h.port), { intervalMs: 60 * minute })
    );
    await saveOutgoingHeartbeat(h.storage, key, service.url);
    const s = scheduler(h);
    for (let index = 0; index <= 30; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
      await s.tick();
      await s.idle();
      h.advance(minute);
    }
    expect(service.calls).toHaveLength(30);
    await service.stop();
  });

  /** An install with only what `prepare` makes and the URL stored; `pass` ticks each minute. */
  async function quiet(prepare: (h: Harness) => Promise<unknown>) {
    const h = await harness();
    const service = watcher(() => new Response("ok"));
    await prepare(h);
    await saveOutgoingHeartbeat(h.storage, key, service.url);
    const s = scheduler(h);
    const pass = async (minutes: number) => {
      const stderr = spyOn(process.stderr, "write").mockImplementation(
        () => true
      );
      try {
        for (let index = 0; index < minutes; index += 1) {
          // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
          await s.tick();
          await s.idle();
          h.advance(minute);
        }
      } finally {
        stderr.mockRestore();
      }
    };
    return { h, pass, s, service };
  }

  test("a probe that went silent beside an hourly monitor: the calls go on, since the install is well", async () => {
    const { pass, service } = await quiet(async (h) => {
      const probe = await h.storage.probes.create("Frankfurt", "f".repeat(64));
      await h.storage.monitors.create(
        input("Hourly", http(h.port), { intervalMs: 60 * minute })
      );
      await h.storage.monitors.create(
        input("Afar", http(h.port), {
          intervalMs: minute,
          locations: [probe.id],
        })
      );
    });
    await pass(120);
    expect(service.calls.length).toBeGreaterThanOrEqual(118);
    await service.stop();
  });

  const daily = {
    schedule: { everyMs: 24 * 60 * minute, kind: "every" },
    type: "heartbeat",
  } as const;

  test("an install that watches a daily job alone calls from its start, before anything is due", async () => {
    const { pass, service } = await quiet((h) =>
      h.storage.monitors.create(input("Backup", daily))
    );
    await pass(30);
    expect(service.calls).toHaveLength(30);
    await service.stop();
  });

  test("a job that runs longer than its window records nothing meanwhile: the calls go on", async () => {
    const { h, pass, service } = await quiet((made) =>
      made.storage.monitors.create(
        input("Job", {
          graceMs: minute,
          maxRunMs: 120 * minute,
          schedule: { everyMs: 10 * minute, kind: "every" },
          type: "heartbeat",
        })
      )
    );
    const [job] = await h.storage.monitors.list();
    const token = await h.storage.monitors.heartbeatTokenOf(job?.id ?? "");
    await pass(5);
    await h.storage.heartbeats.record(token ?? "", h.io.now(), undefined);
    await pass(10);
    await h.storage.heartbeats.start(token ?? "", h.io.now());
    const sent = service.calls.length;
    await pass(100);
    expect(service.calls).toHaveLength(sent + 100);
    await service.stop();
  });

  test("the first job after a restart runs past its window: the calls go on", async () => {
    const { h, pass, service } = await quiet((made) =>
      made.storage.monitors.create(
        input("Job", {
          graceMs: 10 * minute,
          maxRunMs: 180 * minute,
          schedule: { everyMs: 60 * minute, kind: "every" },
          type: "heartbeat",
        })
      )
    );
    const [job] = await h.storage.monitors.list();
    const token = await h.storage.monitors.heartbeatTokenOf(job?.id ?? "");
    await pass(2);
    await h.storage.heartbeats.start(token ?? "", h.io.now());
    await pass(178);
    expect(service.calls).toHaveLength(180);
    await service.stop();
  });

  test("before anything is due it does not call while the database gives no answer", async () => {
    const { h, pass, service } = await quiet((made) =>
      made.storage.monitors.create(input("Backup", daily))
    );
    await pass(5);
    spyOn(h.storage, "changeCounter").mockImplementation(() =>
      Promise.reject(new Error("no answer"))
    );
    await pass(5);
    expect(service.calls).toHaveLength(5);
    await service.stop();
  });

  test("a first check that was due and not recorded ends the calls of the start", async () => {
    const { h, pass, service } = await quiet((made) =>
      made.storage.monitors.create(
        input("Job", {
          schedule: { everyMs: 10 * minute, kind: "every" },
          type: "heartbeat",
        })
      )
    );
    await refuseWrites(h, ["checks"]);
    await pass(60);
    const sent = service.calls.length;
    expect(sent).toBeGreaterThanOrEqual(10);
    // The job's window and its grace period, and no call for a later window.
    expect(sent).toBeLessThanOrEqual(20);
    await h.storage.bump();
    await pass(5);
    expect(service.calls).toHaveLength(sent);
    await service.stop();
  });

  test("a receiver that fails is one log line an hour, which names why and never the address", async () => {
    const { service, tick } = await watchedFromOutside(
      () => new Response("a-secret-token is unknown", { status: 404 })
    );
    await tick(0);
    const first = await tick(1000);
    expect(first).toContain("unexpected_status");
    let later = "";
    for (let index = 0; index < 59; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
      later += await tick(minute);
    }
    expect(service.calls).toHaveLength(60);
    expect(later).toBe("");
    const again = await tick(minute);
    expect(again).toContain("unexpected_status");
    for (const written of [first, again]) {
      expect(written).not.toContain("a-secret-token");
      expect(written).not.toContain("127.0.0.1");
    }
    await service.stop();
  });

  test("a redirect is not followed, so the token in the path goes nowhere else", async () => {
    const other = watcher(() => new Response("ok"));
    const { service, tick } = await watchedFromOutside(
      () =>
        new Response(null, { headers: { location: other.url }, status: 307 })
    );
    await tick(0);
    await tick(1000);
    expect(service.calls).toHaveLength(1);
    expect(other.calls).toEqual([]);
    await service.stop();
    await other.stop();
  });

  test("a receiver that does not answer holds no tick, and one call is out at a time", async () => {
    const hold = Promise.withResolvers<Response>();
    const { h, id, s, service, tick } = await watchedFromOutside(
      () => hold.promise
    );
    await tick(0);
    h.advance(1000);
    await s.tick();
    for (let index = 0; index < 3; index += 1) {
      h.advance(minute);
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
      await s.tick();
      // biome-ignore lint/performance/noAwaitInLoops: until the check beside the held call is recorded
      while ((await h.count(id)) < index + 2) {
        await Bun.sleep(1);
        await s.tick();
      }
    }
    expect(service.calls).toHaveLength(1);
    hold.resolve(new Response("ok"));
    await s.idle();
    await service.stop();
  });

  describe("an install that watches one cron job alone", () => {
    const tuesday = Date.UTC(2026, 11, 8, 10);

    /** The job called for each run; `run` plays minutes and answers in which of them the outgoing heartbeat went. */
    async function watchedJob(expression: string, start: number) {
      const h = await harness({}, start);
      await h.storage.settings.set(timeZone, "UTC");
      const service = watcher(() => new Response("ok"));
      const { id } = await h.storage.monitors.create(
        input("Job", {
          graceMs: 12_000,
          schedule: { expression, kind: "cron" },
          type: "heartbeat",
        })
      );
      const token = (await h.storage.monitors.heartbeatTokenOf(id)) ?? "";
      await saveOutgoingHeartbeat(h.storage, key, service.url);
      const s = scheduler(h);
      const run = async (minutes: number) => {
        const went: number[] = [];
        for (let index = 0; index < minutes; index += 1) {
          const before = service.calls.length;
          for (const ms of [13_000, minute - 13_000]) {
            // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
            await s.tick();
            await s.idle();
            h.advance(ms);
          }
          await h.storage.heartbeats.record(token, h.io.now(), "x");
          if (service.calls.length > before) {
            went.push(index);
          }
        }
        return went;
      };
      return { h, run, s, service };
    }

    test.each([
      ["* * * * 1-5", tuesday, 3],
      ["* * * 1 *", Date.UTC(2027, 0, 12, 10), 3],
      ["*/5 9-17 * * 1-5", tuesday, 12],
      ["*/15 * * * 1-5", tuesday, 32],
    ])(
      "%s, the database refusing its checks: silent once two runs went unrecorded",
      async (expression, start, within) => {
        const { h, run, service } = await watchedJob(expression, start);
        await run(35);
        const errors = spyOn(process.stderr, "write").mockImplementation(
          () => true
        );
        try {
          await refuseWrites(h, ["checks"]);
          expect((await run(60)).at(-1)).toBeLessThanOrEqual(within);
        } finally {
          errors.mockRestore();
          await service.stop();
        }
      }
    );

    /**
     * Nine days of a job due at 09:00 on weekdays, from a Monday past the next, ticked each hour: the days
     * observed and down, and the hours with no outgoing heartbeat. It calls until `dies`; `change` is at `at`.
     */
    async function nineDays(
      change?: { readonly at: number; readonly kind: "rename" | "restart" },
      dies = Number.POSITIVE_INFINITY
    ) {
      const hour = 60 * minute;
      const start = Date.UTC(2026, 11, 7);
      const h = await harness({}, start);
      await h.storage.settings.set(timeZone, "UTC");
      const service = watcher(() => new Response("ok"));
      const job = input("Job", {
        schedule: { expression: "0 9 * * 1-5", kind: "cron" },
        type: "heartbeat",
      });
      const { id } = await h.storage.monitors.create(job);
      const token = (await h.storage.monitors.heartbeatTokenOf(id)) ?? "";
      await saveOutgoingHeartbeat(h.storage, key, service.url);
      let s = scheduler(h);
      const silent: number[] = [];
      for (let at = 0; at < 9 * 24; at += 1) {
        const day = Math.floor(at / 24) % 7;
        if (at % 24 === 10 && day < 5 && at < dies) {
          // biome-ignore lint/performance/noAwaitInLoops: one hour after another
          await h.storage.heartbeats.record(token, h.io.now(), "x");
        }
        if (at === change?.at && change.kind === "rename") {
          await h.storage.monitors.update(id, { ...job, name: "Report" });
          await h.storage.bump();
        } else if (at === change?.at) {
          await s.stop();
          s = scheduler(h);
        }
        const before = service.calls.length;
        // The second is the tick a moment later, once what the first found due is recorded.
        await s.tick();
        await s.idle();
        await s.tick();
        await s.idle();
        if (service.calls.length === before) {
          silent.push(at);
        }
        h.advance(hour);
      }
      const read = await readMonitorDetail(h.storage, id, {
        now: h.io.now(),
        range: "24h",
        requestOrigin: undefined,
      });
      const figure = read.ok
        ? read.detail.uptime.find((each) => each.window === "90d")
        : undefined;
      await s.stop();
      await service.stop();
      await closeOpen();
      const days = (ms = 0) => Math.round((ms / (24 * hour)) * 10) / 10;
      return {
        down: days(figure?.downtimeMs),
        observed: days(figure?.observedMs),
        silent,
      };
    }

    test.each([
      ["Thursday", 3 * 24 + 12],
      ["Friday", 4 * 24 + 12],
    ])(
      "a job of weekdays renamed on %s before its grace ends: as if it was not",
      async (_, at) => {
        expect(await nineDays({ at, kind: "rename" })).toEqual(
          await nineDays()
        );
      }
    );

    test.each([
      ["Thursday", 3 * 24 + 12],
      ["Friday", 4 * 24 + 12],
    ])(
      "a dead job of weekdays, a restart on %s before its grace ends: as many days down",
      async (_, at) => {
        const dies = 24;
        expect(await nineDays({ at, kind: "restart" }, dies)).toEqual(
          await nineDays(undefined, dies)
        );
      }
    );

    test("a check whose write never answers: silent once the silence is a gap, though none was refused", async () => {
      const { h, run, s, service } = await watchedJob("* * * * 1-5", tuesday);
      await run(10);
      spyOn(h.storage.checks, "record").mockImplementation(
        () => new Promise(() => undefined)
      );
      let last = 0;
      for (let index = 0; index < 10; index += 1) {
        const before = service.calls.length;
        // biome-ignore lint/performance/noAwaitInLoops: one tick after the other, never idle while the write hangs
        await s.tick();
        await Bun.sleep(10);
        last = service.calls.length > before ? index : last;
        h.advance(minute);
      }
      expect(last).toBeGreaterThan(0);
      expect(last).toBeLessThanOrEqual(3);
      await service.stop();
    });

    test("days off: it goes on each minute", async () => {
      const friday = Date.UTC(2026, 11, 11, 23, 55);
      const { h, run, service } = await watchedJob("* * * * 1-5", friday);
      await run(10);
      h.advance(36 * 60 * minute);
      expect(await run(5)).toEqual([0, 1, 2, 3, 4]);
      await service.stop();
    });

    test("checks refused since its days off: silent on Monday once two runs went unrecorded", async () => {
      const friday = Date.UTC(2026, 11, 11, 23, 55);
      const { h, run, service } = await watchedJob("* * * * 1-5", friday);
      await run(10);
      const errors = spyOn(process.stderr, "write").mockImplementation(
        () => true
      );
      try {
        await refuseWrites(h, ["checks"]);
        h.advance(Date.UTC(2026, 11, 14) - h.io.now());
        expect((await run(30)).at(-1)).toBeLessThanOrEqual(4);
      } finally {
        errors.mockRestore();
        await service.stop();
      }
    });
  });

  test("with every monitor paused nothing is recorded, and it stops at once", async () => {
    const { h, id, service, tick } = await watchedFromOutside();
    await tick(0);
    await tick(1000);
    await pauseMonitors(h.storage, [id]);
    await tick(minute);
    expect(service.calls).toHaveLength(1);
    await service.stop();
  });

  test("sealed with another install key, it is said once and nothing is sent", async () => {
    const { h, service, tick } = await watchedFromOutside();
    await saveOutgoingHeartbeat(
      h.storage,
      await scratchInstallKey(),
      service.url
    );
    const said = await tick(0);
    expect(said).toContain("cannot be opened with this install key");
    await tick(minute);
    expect(service.calls).toEqual([]);
    await service.stop();
  });

  test("forgotten, it stops at the next tick", async () => {
    const { h, service, tick } = await watchedFromOutside();
    await tick(0);
    await tick(1000);
    await saveOutgoingHeartbeat(h.storage, key, null);
    await h.storage.bump();
    await tick(minute);
    await tick(minute);
    expect(service.calls).toHaveLength(1);
    await service.stop();
  });
});

describe("the install's own network gone", () => {
  const minute = 60_000;
  const references = ["192.0.2.1", "198.51.100.1:443"];
  /** An address out on the internet, which no test connects to. */
  const internet = "93.184.216.34";

  /** An install on a pretend internet: its references, its sites and its channels answer until they are cut. */
  async function online(
    options: { addresses?: readonly string[]; channels?: boolean } = {}
  ) {
    const h = await harness();
    const down = new Set<string>();
    const asked: string[] = [];
    const posts: { data: Record<string, unknown>; type: string }[] = [];
    let cut: false | "dropped" | "refused" = false;
    const refused = () =>
      Object.assign(new Error("Unable to connect"), {
        code: "ConnectionRefused",
      });
    const timedOut = () =>
      Object.assign(new Error("The operation timed out"), {
        name: "TimeoutError",
      });
    /** The requests a cut that drops packets left without an answer. */
    let hanging: ((error: Error) => void)[] = [];
    /** The hosts that never answer, cut or not. */
    const mute = new Set<string>();
    /** The hosts that take half a second to answer. */
    const slow = new Set<string>();
    const io: LiveIo = {
      ...h.io,
      connect: ({ host }) => {
        asked.push(host);
        return cut || down.has(host)
          ? Promise.reject(refused())
          : Promise.resolve("");
      },
      fetch: (async (target: string | URL | Request, init?: RequestInit) => {
        const { hostname } = new URL(String(target));
        if (cut === "dropped" || mute.has(hostname)) {
          return await new Promise((_, reject) => {
            hanging.push(reject);
          });
        }
        if (cut || down.has(hostname)) {
          throw refused();
        }
        if (init?.method === "POST") {
          posts.push(JSON.parse(String(init.body)));
        }
        h.advance(slow.has(hostname) ? 500 : 0);
        return await Promise.resolve(new Response("hello"));
      }) as typeof fetch,
    };
    await h.storage.settings.set(referenceAddresses, [
      ...(options.addresses ?? references),
    ]);
    const channel = await h.storage.channels.create(
      {
        appliesToNew: false,
        config: {},
        locale: undefined,
        name: "ops",
        type: "webhook",
      },
      await encrypt(
        key,
        JSON.stringify({
          secret: newSigningSecret(),
          url: "https://hooks.example.test/x",
        })
      )
    );
    const site = async (host: string, overrides: Partial<MonitorInput> = {}) =>
      (
        await h.storage.monitors.create(
          input(
            host,
            { ...http(80), url: `http://${host}/` },
            { channels: [channel.id], intervalMs: minute, ...overrides }
          )
        )
      ).id;
    const make = () =>
      createScheduler(h.storage, io, {
        installKey: key,
        lookup: (host) =>
          cut && !host.endsWith(".lan")
            ? Promise.reject(new Error("no answer"))
            : Promise.resolve([host.endsWith(".lan") ? "10.0.0.8" : internet]),
        monotonic: h.monotonic,
        refreshPeriodMs: Number.POSITIVE_INFINITY,
      });
    let s = make();
    /** Ticks each `step` for `ms`. */
    const pass = async (ms: number, step = 10_000) => {
      const quiet = [
        spyOn(process.stderr, "write").mockImplementation(() => true),
        spyOn(process.stdout, "write").mockImplementation(() => true),
      ];
      try {
        for (let gone = 0; gone < ms; gone += step) {
          h.advance(step);
          // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
          await s.tick();
          await s.idle();
        }
      } finally {
        for (const each of quiet) {
          each.mockRestore();
        }
      }
    };
    return {
      asked,
      channel: channel.id,
      cut: (gone: boolean | "dropped") => {
        cut = gone === true ? "refused" : gone;
      },
      /** The requests still without an answer reach their timeout. */
      timeOut: () => {
        for (const reject of hanging) {
          reject(timedOut());
        }
        hanging = [];
      },
      down,
      h,
      hang: (host: string) => mute.add(host),
      pass,
      posts,
      restart: async () => {
        await s.stop();
        s = make();
      },
      scheduler: () => s,
      site,
      slow,
      types: () => posts.map((each) => each.type),
    };
  }

  const downs = async (h: Harness) =>
    (await h.storage.outages.ongoing()).length;

  test("a cut over fifty monitors: no outage, nothing recorded, and one message when it is over", async () => {
    const net = await online();
    const ids: string[] = [];
    for (let index = 0; index < 50; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: created in order
      ids.push(await net.site(`site${index}.example.test`));
    }
    await net.pass(2 * minute);
    net.asked.length = 0;
    const from = net.h.io.now();
    net.cut(true);
    await net.pass(3 * minute);
    const to = net.h.io.now();
    // One question to the two references a tick, whatever the number of failing monitors.
    expect(net.asked.length).toBeLessThanOrEqual(18 * references.length);
    net.cut(false);
    await net.pass(3 * minute);
    expect(net.types()).toEqual(["network.recovered"]);
    expect(net.posts[0]?.data).toMatchObject({ monitorsNotJudged: 50 });
    expect(
      await net.h.storage.outages.matching({}, { limit: 1, offset: 0 })
    ).toMatchObject({ total: 0 });
    const during = await Promise.all(
      ids.map(
        async (id) =>
          (await net.h.storage.checks.range(id, from + 1, to)).length
      )
    );
    expect(during.every((count) => count === 0)).toBe(true);
    // What the status page reads its statuses from.
    expect(
      (await net.h.storage.checks.latest()).every(
        (check) => check.result === "up"
      )
    ).toBe(true);
  });

  test("a slow monitor cut off between its slow checks: the ones not judged count for nothing", async () => {
    const net = await online();
    net.slow.add("shop.example.test");
    const id = await net.site("shop.example.test", {
      degradedMs: 100,
      failureThreshold: 3,
    });
    const count = () => net.scheduler().slowCount(id);
    while (count()?.seen !== 2) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
      await net.pass(10_000);
    }
    net.cut(true);
    await net.pass(3 * minute);
    expect(count()).toEqual({ needed: 3, seen: 2 });
    expect(net.types()).toEqual([]);
    net.cut(false);
    await net.pass(3 * minute);
    expect(net.types().toSorted(byText)).toEqual([
      "monitor.degraded_started",
      "network.recovered",
    ]);
  });

  test("a real outage is judged at once while a reference answers", async () => {
    const net = await online();
    await net.site("a.example.test");
    await net.pass(2 * minute);
    net.down.add("a.example.test");
    net.down.add("192.0.2.1");
    await net.pass(minute);
    expect(await downs(net.h)).toBe(1);
  });

  test("with no reference named, a cut is judged as it was", async () => {
    const net = await online({ addresses: [] });
    await net.site("a.example.test");
    await net.pass(minute);
    net.cut(true);
    await net.pass(minute);
    expect(net.asked).toEqual([]);
    expect(await downs(net.h)).toBe(1);
  });

  test("references that never answered prove nothing, and one alone proves nothing", async () => {
    const net = await online();
    net.down.add("198.51.100.1");
    await net.site("a.example.test");
    await net.pass(2 * minute);
    net.cut(true);
    await net.pass(minute);
    expect(await downs(net.h)).toBe(1);
  });

  test("a target with a private address is judged during a cut, by its address or by the one its name has", async () => {
    const net = await online();
    const literal = await net.site("10.0.0.7");
    const named = await net.site("db.lan");
    await net.site("a.example.test");
    await net.pass(2 * minute);
    net.cut(true);
    await net.pass(minute);
    expect(
      (await net.h.storage.outages.ongoing()).map((each) => each.monitorId)
    ).toEqual([literal, named].toSorted(byText));
  });

  test("references down on their own: hold a real outage only until another site answers", async () => {
    const net = await online();
    const real = await net.site("a.example.test");
    await net.site("b.example.test");
    await net.pass(2 * minute);
    for (const host of ["a.example.test", "192.0.2.1", "198.51.100.1"]) {
      net.down.add(host);
    }
    await net.pass(3 * minute);
    expect(
      (await net.h.storage.outages.ongoing()).map((each) => each.monitorId)
    ).toEqual([real]);
    expect(net.types()).toEqual(["monitor.down"]);
    // Silent while the network worked, they count again only once they answer.
    net.down.add("b.example.test");
    await net.pass(2 * minute);
    expect(await downs(net.h)).toBe(2);
  });

  test("started without a network, the install still knows whose silence says so", async () => {
    const net = await online();
    await net.site("a.example.test");
    await net.pass(2 * minute);
    net.cut(true);
    await net.restart();
    await net.pass(3 * minute);
    expect(await downs(net.h)).toBe(0);
  });

  test("a monitor already down: stays down through a cut, and recovers after it", async () => {
    const net = await online();
    await net.site("a.example.test");
    await net.pass(minute);
    net.down.add("a.example.test");
    await net.pass(minute);
    expect(await downs(net.h)).toBe(1);
    net.cut(true);
    net.down.clear();
    await net.pass(2 * minute);
    expect(await downs(net.h)).toBe(1);
    net.cut(false);
    await net.pass(2 * minute);
    expect(await downs(net.h)).toBe(0);
  });

  type Online = Awaited<ReturnType<typeof online>>;
  const hook = "hooks.example.test";
  const shop = "a.example.test";
  /** A maintenance window over the monitor from a second on, for this long. */
  const windowOver = async (net: Online, id: string, ms: number) => {
    const { id: component } = await net.h.storage.components.create({
      description: undefined,
      monitorIds: [id],
      name: { ar: "Web" },
      status: "operational",
    });
    const now = net.h.io.now();
    const made = await createWindow(
      net.h.storage,
      {
        componentIds: [component],
        endsAt: now + ms,
        message: { ar: "ترقية" },
        startsAt: now + 1000,
        title: { ar: "ترقية" },
      },
      now
    );
    expect(made.ok).toBe(true);
  };
  /** What each monitor's channel took, D a down, R a recovered, B the one that says both, N the network's return; from two minutes up until all is well for long. */
  const cuts: readonly [
    title: string,
    play: (net: Online, id: string, told: number) => Promise<void>,
    took: string,
    /** Where the order depends on when the thresholds are met. */
    held?: string,
  ][] = [
    [
      "a down its dead channel is owed, and a recovery in the cut: one message for both",
      async (net, _, told) => {
        net.down.add(hook).add(shop);
        await net.pass(told);
        net.cut(true);
        await net.pass(5 * minute);
        net.down.clear();
        net.cut(false);
      },
      "B",
    ],
    [
      "a down its dead channel is owed, still down after the cut: the down, then the recovered",
      async (net, _, told) => {
        net.down.add(hook).add(shop);
        await net.pass(told);
        net.cut(true);
        await net.pass(5 * minute);
        net.down.delete(hook);
        net.cut(false);
        await net.pass(15 * minute);
        net.down.clear();
      },
      "DR",
    ],
    [
      "an outage the cut itself opened after its ten minutes: one message for both",
      async (net) => {
        net.cut(true);
        await net.pass(16 * minute);
        net.cut(false);
      },
      "BN",
    ],
    [
      "a site that fails for real as the network returns: the down, then the recovered",
      async (net) => {
        net.cut(true);
        await net.pass(5 * minute);
        net.down.add(shop);
        net.cut(false);
        await net.pass(5 * minute);
        net.down.clear();
      },
      "DNR",
      "NDR",
    ],
    [
      "a recovery as the cut ends inside a window: its recovered when the window ends",
      async (net, id, told) => {
        net.down.add(shop);
        await net.pass(told);
        await windowOver(net, id, 12 * minute);
        await net.pass(minute);
        net.cut(true);
        await net.pass(4 * minute);
        net.down.clear();
        net.cut(false);
        await net.pass(4 * minute);
        expect(net.types()).toEqual(["monitor.down"]);
      },
      "DR",
    ],
    [
      "a window that ends inside the cut: its second down is not told of what is over",
      async (net, id, told) => {
        net.down.add(shop);
        await net.pass(told);
        await windowOver(net, id, 6 * minute);
        await net.pass(2 * minute);
        net.cut(true);
        await net.pass(8 * minute);
        net.down.clear();
        net.cut(false);
      },
      "DB",
    ],
    [
      "an outage the cut opened and closed inside a window: nothing of the monitor",
      async (net, id) => {
        await windowOver(net, id, 20 * minute);
        await net.pass(minute);
        net.cut(true);
        await net.pass(15 * minute);
        net.cut(false);
      },
      "N",
    ],
  ];
  const letterOf = ({ data, type }: Online["posts"][number]) => {
    if (type === "monitor.recovered") {
      return data.down ? "B" : "R";
    }
    return type === "monitor.down" ? "D" : "N";
  };
  for (const [title, play, took, held = took] of cuts) {
    test.each<[string, Partial<MonitorInput>, string]>([
      ["no thresholds", {}, took],
      [
        "thresholds 3 and 2",
        { failureThreshold: 3, successThreshold: 2 },
        held,
      ],
    ])(`${title}, with %s`, async (_, thresholds, expected) => {
      const net = await online();
      const id = await net.site(shop, thresholds);
      await net.pass(2 * minute);
      const { failureThreshold = 1 } = thresholds;
      await play(net, id, (failureThreshold + 1) * minute);
      await net.pass(15 * minute);
      expect(net.posts.map(letterOf).join("")).toBe(expected);
    });
  }

  test("thresholds in a cut: held checks count for nothing, then the page counts the ones judged", async () => {
    const net = await online();
    const id = await net.site(shop, { failureThreshold: 3 });
    const telling = async () => {
      const read = await readMonitorDetail(net.h.storage, id, {
        holdOf: net.scheduler().holdOf,
        now: net.h.io.now(),
        range: "24h",
        requestOrigin: undefined,
      });
      return read.ok ? read.detail.telling : undefined;
    };
    await net.pass(2 * minute);
    net.cut(true);
    await net.pass(9 * minute);
    expect(await telling()).toBeUndefined();
    await net.pass(2 * minute);
    expect(await telling()).toEqual({ kind: "counting", needed: 3, seen: 1 });
    await net.pass(2 * minute);
    expect(await telling()).toMatchObject({
      kind: "sends",
      sends: [{ status: "pending" }],
    });
  });

  test("references taken away during a cut: every check is judged again", async () => {
    const net = await online();
    await net.site("a.example.test");
    await net.pass(2 * minute);
    net.cut(true);
    await net.pass(2 * minute);
    expect(await downs(net.h)).toBe(0);
    await net.h.storage.settings.set(referenceAddresses, []);
    await net.h.storage.bump();
    await net.pass(2 * minute);
    expect(await downs(net.h)).toBe(1);
  });

  test("a silent probe is told when fewer than two references have answered", async () => {
    const net = await online();
    net.down.add("198.51.100.1");
    const probe = await net.h.storage.probes.create(
      "Frankfurt",
      "f".repeat(64)
    );
    await net.site("a.example.test", { locations: [mainLocation, probe.id] });
    await net.pass(3 * minute);
    expect(net.types()).toEqual(["probe.silent"]);
  });

  test("references that have answered are written once, not at every question", async () => {
    const net = await online();
    const set = spyOn(net.h.storage.settings, "set");
    await net.site("a.example.test");
    await net.pass(minute);
    net.down.add("a.example.test");
    net.down.add("192.0.2.1");
    await net.pass(5 * minute);
    expect(net.asked.length).toBeGreaterThan(references.length);
    expect(set.mock.calls.length).toBeLessThanOrEqual(references.length);
  });

  test("a probe the cut kept from reporting is not told silent, and has its two minutes again after it", async () => {
    const net = await online();
    const probe = await net.h.storage.probes.create(
      "Frankfurt",
      "f".repeat(64)
    );
    await net.site("a.example.test", { locations: [mainLocation, probe.id] });
    for (let index = 0; index < 2; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one minute after the other
      await net.pass(minute);
      net.scheduler().report(probe.id, []);
    }
    net.cut(true);
    await net.pass(6 * minute);
    net.cut(false);
    await net.pass(minute);
    expect(net.types()).toEqual([]);
    await net.pass(2 * minute);
    expect(net.types().toSorted(byText)).toEqual([
      "network.recovered",
      "probe.silent",
    ]);
  });

  test("the clock set back as the network returns: a probe still has its two minutes", async () => {
    const net = await online();
    const probe = await net.h.storage.probes.create(
      "Frankfurt",
      "f".repeat(64)
    );
    await net.site("a.example.test", { locations: [mainLocation, probe.id] });
    await net.pass(minute);
    net.scheduler().report(probe.id, []);
    net.cut(true);
    await net.pass(6 * minute);
    net.cut(false);
    net.h.advance(10_000);
    const ticking = net.scheduler().tick();
    net.h.step(-60 * minute);
    await ticking;
    await net.scheduler().idle();
    await net.pass(minute);
    expect(await queuedFor(net.h, net.channel)).toEqual([]);
  });

  /** Takes these hosts and both references down for good. */
  const lose = (
    net: Awaited<ReturnType<typeof online>>,
    ...hosts: readonly string[]
  ) => {
    for (const host of [...hosts, "192.0.2.1", "198.51.100.1"]) {
      net.down.add(host);
    }
  };

  test("nothing at all answers: a real outage opens after ten minutes, whatever the interval", async () => {
    const net = await online();
    const site = await net.site("a.example.test", {
      intervalMs: 60 * minute,
    });
    // Its first check is at the start, and the next one hour later finds it down.
    await net.pass(59 * minute);
    lose(net, "a.example.test");
    await net.pass(10 * minute);
    expect(await downs(net.h)).toBe(0);
    await net.pass(2 * minute);
    expect(
      (await net.h.storage.outages.ongoing()).map((each) => each.monitorId)
    ).toEqual([site]);
    expect(net.types()).toEqual(["monitor.down"]);
  });

  test("a held monitor is checked at once when the network is back, not at its interval", async () => {
    const net = await online();
    const hourly = await net.site("a.example.test", {
      intervalMs: 60 * minute,
    });
    await net.pass(59 * minute);
    net.cut(true);
    await net.pass(3 * minute);
    net.down.add("a.example.test");
    net.cut(false);
    const back = net.h.io.now();
    await net.pass(minute);
    const [outage] = await net.h.storage.outages.ongoing();
    expect(outage?.monitorId).toBe(hourly);
    expect((outage?.startedAt ?? 0) - back).toBeLessThanOrEqual(20_000);
  });

  for (const retries of [0, 2]) {
    test(`packets dropped, not refused, with ${retries} retries: no check begun in the cut opens an outage`, async () => {
      const net = await online();
      await net.site("first.example.test");
      for (let index = 0; index < 20; index += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: created in order
        await net.site(`site${index}.example.test`, {
          intervalMs: 5 * minute,
          retries,
        });
      }
      await net.pass(4 * minute);
      // One monitor's check finds the network gone; the others begin in the cut and time out after it.
      net.cut(true);
      await net.pass(minute / 2);
      net.cut("dropped");
      const s = net.scheduler();
      net.h.advance(minute);
      await s.tick();
      await Bun.sleep(5);
      for (let attempt = 0; attempt < retries; attempt += 1) {
        net.timeOut();
        // biome-ignore lint/performance/noAwaitInLoops: the next attempt hangs before the network is back
        await Bun.sleep(20);
      }
      net.cut(false);
      net.h.advance(10_000);
      await s.tick();
      await Bun.sleep(5);
      net.timeOut();
      await s.idle();
      // Checked again on the next tick, not an interval later.
      net.h.advance(1000);
      await s.tick();
      await s.idle();
      expect(
        await net.h.storage.outages.matching({}, { limit: 1, offset: 0 })
      ).toMatchObject({ total: 0 });
      expect(
        (await net.h.storage.checks.latest()).every(
          ({ startedAt }) => net.h.io.now() - startedAt <= 1000
        )
      ).toBe(true);
    });
  }

  test("references silent on their own: asked again every five minutes, and the next cut is held again", async () => {
    const net = await online();
    await net.site("a.example.test");
    await net.site("b.example.test");
    await net.pass(2 * minute);
    lose(net, "a.example.test");
    await net.pass(3 * minute);
    expect(await downs(net.h)).toBe(1);
    net.down.clear();
    net.asked.length = 0;
    await net.pass(6 * minute);
    expect(net.asked.length).toBeGreaterThanOrEqual(references.length);
    expect(net.asked.length).toBeLessThanOrEqual(2 * references.length);
    net.cut(true);
    await net.pass(3 * minute);
    expect(await downs(net.h)).toBe(0);
  });

  test("references that all count are asked nothing while every check passes", async () => {
    const net = await online();
    await net.site("a.example.test");
    await net.pass(minute);
    net.asked.length = 0;
    await net.pass(60 * minute, 30_000);
    expect(net.asked).toEqual([]);
  });

  test("two references answer at once and the first write is slow: both are kept", async () => {
    const net = await online();
    const { settings } = net.h.storage;
    const set = settings.set.bind(settings);
    let slow = true;
    spyOn(settings, "set").mockImplementation(async (setting, value) => {
      if (slow) {
        slow = false;
        await Bun.sleep(20);
      }
      await set(setting, value);
    });
    await net.site("a.example.test");
    await net.pass(minute);
    expect((await settings.get(referencesCounted))?.toSorted(byText)).toEqual(
      references.toSorted(byText)
    );
  });

  test("a network that comes and goes every thirty seconds: one message, and a real outage is told", async () => {
    const net = await online();
    await net.site("a.example.test");
    await net.site("b.example.test");
    await net.pass(2 * minute);
    net.down.add("a.example.test");
    const from = net.h.io.now();
    let opened: number | undefined;
    for (let turn = 0; turn < 40; turn += 1) {
      net.cut(turn % 2 === 0);
      // biome-ignore lint/performance/noAwaitInLoops: one turn after the other
      await net.pass(minute / 2);
      if (opened === undefined && (await downs(net.h)) > 0) {
        opened = net.h.io.now() - from;
      }
    }
    expect(opened).toBeLessThanOrEqual(11 * minute);
    net.cut(false);
    await net.pass(3 * minute);
    expect(
      net.types().filter((type) => type === "network.recovered")
    ).toHaveLength(1);
    expect(net.types()).toContain("monitor.down");
  });

  test("a three-minute check on a link that blinks: a real outage opens once it was held ten minutes", async () => {
    const net = await online();
    // Down for good, and slow to say so; the other monitor's checks find each blink.
    const real = await net.site("a.example.test", { intervalMs: 5 * minute });
    await net.site("b.example.test", { intervalMs: 20_000 });
    await net.pass(2 * minute);
    const s = net.scheduler();
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    const stdout = spyOn(process.stdout, "write").mockImplementation(
      () => true
    );
    let opened: number | undefined;
    try {
      net.hang("a.example.test");
      for (let step = 0; opened === undefined && step < 60; step += 1) {
        net.h.advance(20_000);
        // The link is gone for one step in nine, and the check that hangs times out just after.
        net.cut(step % 9 === 7);
        if (step % 9 === 8) {
          net.timeOut();
        }
        // biome-ignore lint/performance/noAwaitInLoops: one tick after the other
        await s.tick();
        await Bun.sleep(5);
        if ((await downs(net.h)) > 0) {
          opened = step * 20_000;
        }
      }
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
    expect(opened).toBeLessThanOrEqual(16 * minute);
    expect((await net.h.storage.outages.ongoing())[0]?.monitorId).toBe(real);
    net.timeOut();
    await s.idle();
  });

  test("a monitor already down is still judged in a cut: its checks are recorded", async () => {
    const net = await online();
    const id = await net.site("a.example.test");
    await net.pass(minute);
    net.down.add("a.example.test");
    await net.pass(minute);
    net.cut(true);
    const from = net.h.io.now();
    await net.pass(3 * minute);
    expect(
      (await net.h.storage.checks.range(id, from, net.h.io.now())).map(
        ({ result }) => result
      )
    ).toEqual(["down", "down", "down"]);
  });

  /** A monitor told at its third failing check in a row, unless said otherwise, which has failed one of its own. */
  async function failedOnce(failureThreshold = 3) {
    const net = await online();
    const id = await net.site("a.example.test", {
      failureThreshold,
      successThreshold: failureThreshold === 1 ? 1 : 2,
    });
    await net.pass(minute);
    net.down.add("a.example.test");
    await net.pass(minute);
    const failing = async () =>
      (await net.h.storage.checks.recent(id, 50)).filter(
        ({ result }) => result === "down"
      ).length;
    expect(await failing()).toBe(1);
    return { failing, net };
  }

  test("one failed check, then a cut of five minutes: its failures do not count, and nothing is told", async () => {
    const { failing, net } = await failedOnce();
    net.down.clear();
    net.cut(true);
    await net.pass(5 * minute);
    expect(await failing()).toBe(1);
    net.cut(false);
    await net.pass(5 * minute);
    expect(net.types()).toEqual(["network.recovered"]);
    expect(await downs(net.h)).toBe(0);
  });

  for (const restarts of [false, true]) {
    test(`down before a cut and after it${restarts ? ", with a restart in it" : ""}: told at its third failure`, async () => {
      const { failing, net } = await failedOnce();
      net.cut(true);
      await net.pass(3 * minute);
      if (restarts) {
        await net.restart();
        await net.pass(minute);
      }
      net.cut(false);
      // Checked at once, and then at its interval.
      await net.pass(minute / 2);
      expect(await failing()).toBe(2);
      expect(net.types()).toEqual([]);
      await net.pass(minute);
      expect(await failing()).toBe(3);
      expect(net.types()).toEqual(["monitor.down"]);
    });
  }

  test("a target down before nothing answers any more: told after the ten minutes", async () => {
    const { net } = await failedOnce();
    lose(net, "a.example.test");
    await net.pass(10 * minute);
    expect(net.types()).toEqual([]);
    await net.pass(3 * minute);
    expect(net.types()).toEqual(["monitor.down"]);
  });

  for (const threshold of [1, 3]) {
    test(`told down at a threshold of ${threshold} before a cut: its checks are judged, after a restart too`, async () => {
      const { failing, net } = await failedOnce(threshold);
      await net.pass(2 * minute);
      expect(net.types()).toEqual(["monitor.down"]);
      net.cut(true);
      await net.pass(3 * minute);
      expect(await failing()).toBe(6);
      // The count is read from the stored checks after a restart.
      await net.restart();
      await net.pass(minute);
      expect(await failing()).toBeGreaterThan(6);
    });
  }

  test("in a cut the main location is unknown, so the probe that saw the outage decides alone", async () => {
    const net = await online();
    const probe = await net.h.storage.probes.create(
      "Frankfurt",
      "f".repeat(64)
    );
    const site = await net.site("a.example.test", {
      confirmations: 2,
      locations: [mainLocation, probe.id],
    });
    await net.pass(10 * minute);
    net.cut(true);
    net.scheduler().report(probe.id, [probeSaw(site, "down")]);
    await net.pass(minute);
    expect(await downs(net.h)).toBe(1);
  });

  test("the scheduler says since when the network is gone, and no longer once it is back", async () => {
    const net = await online();
    await net.site("a.example.test");
    await net.pass(2 * minute);
    const since = () => net.scheduler().recording().networkGoneSince;
    const from = net.h.io.now();
    const counter = await net.h.storage.changeCounter();
    net.cut(true);
    await net.pass(2 * minute);
    expect((since() ?? 0) - from).toBeLessThanOrEqual(minute);
    // The kept pages are made again when it begins, though no check is recorded.
    expect(await net.h.storage.changeCounter()).toBeGreaterThan(counter);
    await net.pass(10 * minute);
    expect((since() ?? 0) - from).toBeLessThanOrEqual(minute);
    net.cut(false);
    await net.pass(3 * minute);
    expect(since()).toBeUndefined();
    net.cut(true);
    await net.pass(2 * minute);
    expect(since()).toBeDefined();
    net.cut(false);
    await net.pass(minute);
    expect(since()).toBeUndefined();
  });

  /** A status page with one component a monitor; answers what a visitor reads now. */
  async function statusPage(
    net: Awaited<ReturnType<typeof online>>,
    monitorIds: readonly string[]
  ) {
    const { storage } = net.h;
    const components = await Promise.all(
      monitorIds.map((id) =>
        storage.components.create({
          description: undefined,
          monitorIds: [id],
          name: { en: id },
          status: "operational",
        })
      )
    );
    const page = await createPage(storage, {
      locale: "en",
      slug: "main",
      title: "Status",
    });
    const pageId = page.ok ? page.page.id : "";
    await savePage(storage, pageId, {
      customDomain: undefined,
      customization: defaultCustomization,
      isDefault: true,
      layout: components.map(({ id }) => ({
        componentId: id,
        kind: "component",
      })),
      locale: "en",
      published: true,
      slug: "main",
      title: { en: "Status" },
    });
    return async () => {
      const response = await overviewResponse(
        storage,
        pageId,
        net.h.io.now(),
        net.scheduler().recording().networkGoneSince
      );
      const { confirmedAt, detected, items, unconfirmed } =
        overviewDocumentSchema.parse(await response.json());
      return {
        age: net.h.io.now() - Date.parse(confirmedAt),
        detected: detected !== undefined,
        levels: items.map((item) =>
          item.kind === "component" ? item.component.status : item.status
        ),
        unconfirmed,
      };
    };
  }
  const allWell = (levels: number) => ({
    age: 0,
    detected: false,
    levels: Array.from({ length: levels }, (): StatusLevel => "operational"),
    unconfirmed: undefined,
  });
  /** What `/health` and the banner say, in step with the page. */
  const verdict = (net: Awaited<ReturnType<typeof online>>) =>
    checksVerdict(net.scheduler().recording());

  test("a cut of 75 minutes: the page confirms nothing all along, and shows what stood when it began", async () => {
    const net = await online();
    const shown = await statusPage(net, [
      await net.site("often.example.test", { intervalMs: minute / 2 }),
      await net.site("hourly.example.test", { intervalMs: 60 * minute }),
    ]);
    await net.pass(5 * minute);
    expect(await shown()).toEqual(allWell(2));
    net.cut(true);
    await net.pass(minute);
    for (let passed = 1; passed <= 75; passed += 2) {
      // biome-ignore lint/performance/noAwaitInLoops: one look after the other
      const { age, ...seen } = await shown();
      const { age: _, ...well } = allWell(2);
      expect(seen).toEqual({ ...well, unconfirmed: true });
      expect(age).toBeGreaterThanOrEqual((passed - 1) * minute);
      expect(verdict(net)).toBe("no_network");
      // As often as the quicker monitor is checked.
      await net.pass(2 * minute, minute / 2);
    }
    // Both were judged since the tenth minute, all the same.
    expect(await downs(net.h)).toBe(2);
    net.cut(false);
    await net.pass(minute / 2);
    expect(await shown()).toEqual(allWell(2));
    expect(verdict(net)).toBe("ok");
  });

  test("a private target that fails before a cut is noticed is checked at once after it too", async () => {
    const net = await online();
    await net.site("often.example.test", { intervalMs: 5 * minute });
    await net.site("db.lan", { intervalMs: 61 * minute });
    await net.pass(61 * minute);
    net.cut(true);
    await net.pass(minute);
    expect(await downs(net.h)).toBe(1);
    expect(verdict(net)).toBe("ok");
    await net.pass(5 * minute);
    expect(verdict(net)).toBe("no_network");
    net.cut(false);
    await net.pass(minute / 2);
    expect(await downs(net.h)).toBe(0);
  });

  test("a cut of 45 minutes: a monitor it was judged down in is checked at once after, not at its interval", async () => {
    const net = await online();
    const shown = await statusPage(net, [
      await net.site("often.example.test", { intervalMs: minute / 2 }),
      await net.site("half.example.test", { intervalMs: 30 * minute }),
      await net.site("hourly.example.test", { intervalMs: 60 * minute }),
      await net.site("db.lan", { intervalMs: 60 * minute }),
    ]);
    // The hourly checks fall due in the cut's thirtieth minute.
    await net.pass(30 * minute);
    net.cut(true);
    await net.pass(45 * minute);
    expect(await downs(net.h)).toBe(4);
    net.cut(false);
    await net.pass(minute / 2);
    expect(await downs(net.h)).toBe(0);
    expect(await shown()).toEqual(allWell(4));
  });

  test("references a firewall silenced, on an install that watches private addresses alone: no cut begins", async () => {
    const net = await online();
    const site = await net.site("db.lan");
    const shown = await statusPage(net, [site]);
    await net.pass(2 * minute);
    lose(net, "db.lan");
    await net.pass(2 * minute);
    expect((await shown()).unconfirmed).toBeUndefined();
    net.down.delete("db.lan");
    await net.pass(2 * minute);
    expect(await shown()).toEqual(allWell(1));
    expect(verdict(net)).toBe("ok");
  });

  test("the internet gone and the LAN there: a check that passes after the ten minutes ends the grey", async () => {
    const net = await online();
    const shown = await statusPage(net, [
      await net.site("web.example.test"),
      await net.site("db.lan"),
    ]);
    await net.pass(2 * minute);
    lose(net, "web.example.test");
    await net.pass(9 * minute);
    expect((await shown()).unconfirmed).toBe(true);
    await net.pass(4 * minute);
    expect(await shown()).toEqual({
      ...allWell(2),
      detected: true,
      levels: ["major_outage", "operational"],
    });
    expect(verdict(net)).toBe("ok");
    net.down.clear();
    await net.pass(2 * minute);
    expect(await shown()).toEqual(allWell(2));
  });

  test("a job that did not call in a cut is late, as it is without one", async () => {
    const net = await online();
    await net.h.storage.monitors.create(
      input(
        "Job",
        {
          graceMs: minute,
          schedule: { everyMs: 5 * minute, kind: "every" },
          type: "heartbeat",
        },
        { channels: [net.channel] }
      )
    );
    await net.pass(minute);
    net.cut(true);
    await net.pass(6 * minute);
    expect(await downs(net.h)).toBe(1);
  });
});

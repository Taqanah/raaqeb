import { describe, expect, spyOn, test } from "bun:test";
import type { MonitorEvent } from "@/server/scheduler/schedule.ts";
import type { Owed } from "@/server/storage/notifications.ts";
import { countOn, noChecks } from "@/shared/domain/announcements.ts";
import { type Monitor, monitorEventKinds } from "@/shared/schemas/monitor.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import type { Outage } from "@/shared/schemas/outage.ts";
import { type ReasonParams, reasons } from "@/shared/schemas/reason.ts";
import {
  createOperatorNotifications,
  nextReminderAt,
  notificationOf,
  reminderOf,
} from "./operator.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const t0 = Date.parse("2026-09-26T09:00:00.000Z");
const address = { publicAddress: "https://status.example.test" };

function monitor(overrides: Partial<Monitor> = {}): Monitor {
  return {
    channels: ["c1", "c2"],
    config: {
      assertions: [{ codes: ["2xx"], kind: "status" }],
      captureMode: "off",
      followRedirects: true,
      ignoreTlsErrors: false,
      method: "GET",
      tlsExpiryDays: 14,
      type: "http",
      url: "https://api.example.test/health",
    },
    createdAt: t0 - day,
    degradedMs: 800,
    description: undefined,
    events: [...monitorEventKinds],
    group: undefined,
    id: "0199",
    intervalMs: minute,
    name: "API",
    paused: false,
    reminderMs: undefined,
    retentionDays: undefined,
    retries: 2,
    tags: [],
    target: "https://api.example.test/health",
    timeoutMs: 10_000,
    updatedAt: t0 - day,
    ...overrides,
  };
}

/** The sample monitor's check on a host in a registered domain, so domain expiring can happen for it. */
const registeredSite: Monitor["config"] = {
  assertions: [{ codes: ["2xx"], kind: "status" }],
  captureMode: "off",
  followRedirects: true,
  ignoreTlsErrors: false,
  method: "GET",
  type: "http",
  url: "https://api.raaqeb.dev/health",
};

const opened: Outage = {
  endedAt: undefined,
  monitorId: "0199",
  reason: reasons.timeout,
  startedAt: t0,
};

/** The outage as a restart finds it once its down notification went. */
const announced: Outage = { ...opened, announcedAt: t0 };

const down: MonitorEvent = {
  at: t0,
  kind: "down",
  monitorId: "0199",
  outage: opened,
  reason: reasons.timeout,
};

const recovered: MonitorEvent = {
  at: t0 + 90 * minute,
  kind: "recovered",
  monitorId: "0199",
  outage: { ...announced, endedAt: t0 + 90 * minute },
  reason: reasons.ok,
};

/** The end of an outage a window kept from being told. */
const untold: MonitorEvent = {
  ...recovered,
  outage: { ...opened, endedAt: t0 + 90 * minute },
};

const sampleMonitorData = {
  adminUrl: "https://status.example.test/admin/monitors/0199",
  checkType: "http" as const,
  id: "0199",
  name: "API",
  target: "https://api.example.test/health",
};

describe("what a monitor event sends", () => {
  test("down sends the reason, the monitor with its admin link, and the prefilled open-incident link", () => {
    expect(notificationOf(down, monitor(), address)).toEqual({
      data: {
        incidentUrl:
          "https://status.example.test/admin/incidents/new?monitor=0199",
        monitor: sampleMonitorData,
        reason: "timeout",
      },
      timestamp: "2026-09-26T09:00:00.000Z",
      type: "monitor.down",
    });
  });

  test("a down notification and its reminder: what the check expected and saw, where it has a value", () => {
    const params: ReasonParams = {
      expected: ["200-299"],
      observed: 503,
      reason: "unexpected_status",
    };
    const refused: MonitorEvent = {
      ...down,
      detail: { assertion: undefined, params },
      reason: reasons.unexpected_status,
    };
    const seen = { expected: "200-299", observed: "503" };
    expect(notificationOf(refused, monitor(), address)?.data).toMatchObject(
      seen
    );
    expect(
      reminderOf(monitor(), opened, address, t0 + hour, {
        assertion: undefined,
        params,
      }).data
    ).toMatchObject(seen);
    const timedOut = notificationOf(
      {
        ...down,
        detail: {
          assertion: undefined,
          params: { reason: "timeout", timeoutMs: 1000 },
        },
      },
      monitor(),
      address
    );
    expect(timedOut?.data).toHaveProperty("reason", "timeout");
    expect(timedOut?.data).not.toHaveProperty("expected");
    expect(timedOut?.data).not.toHaveProperty("observed");
  });

  test("a job that ran too long: its limit and how long it took", () => {
    const params: ReasonParams = {
      limitMs: 30_000,
      observedMs: 40_000,
      reason: "heartbeat_overran",
    };
    const overran: MonitorEvent = {
      ...down,
      detail: { assertion: undefined, params },
      reason: reasons.heartbeat_overran,
    };
    expect(notificationOf(overran, monitor(), address)?.data).toMatchObject(
      params
    );
  });

  test("the monitor's description goes with its notifications, and an empty one is left out", () => {
    const described = monitor({ description: "Restart api, then page Sara" });
    const expected = {
      data: {
        monitor: {
          ...sampleMonitorData,
          description: "Restart api, then page Sara",
        },
      },
    };
    expect(notificationOf(down, described, address)).toMatchObject(expected);
    expect(reminderOf(described, opened, address, t0 + hour)).toMatchObject(
      expected
    );
    const empty = notificationOf(down, monitor({ description: "" }), address);
    expect(empty?.data).toHaveProperty("monitor.name");
    expect(empty?.data).not.toHaveProperty("monitor.description");
  });

  test("down of a monitor checked from several locations names the ones that saw it, the main location with no name", () => {
    const sent = notificationOf(
      {
        ...down,
        locations: [
          { id: "main", name: undefined },
          { id: "p1", name: "Frankfurt" },
        ],
      },
      monitor(),
      address
    );
    expect(sent?.type === "monitor.down" && sent.data.locations).toEqual([
      { id: "main", name: null },
      { id: "p1", name: "Frankfurt" },
    ]);
    expect(notificationOf(down, monitor(), address)?.data).not.toHaveProperty(
      "locations"
    );
  });

  test("down for a job that reported failure sends its exit code and message with the reason", () => {
    const failed: MonitorEvent = {
      ...down,
      failure: { exitCode: 28, message: "no space left on device" },
      reason: reasons.heartbeat_failed,
    };
    expect(notificationOf(failed, monitor(), address)).toEqual({
      data: {
        failure: { exitCode: 28, message: "no space left on device" },
        incidentUrl:
          "https://status.example.test/admin/incidents/new?monitor=0199",
        monitor: sampleMonitorData,
        reason: "heartbeat_failed",
      },
      timestamp: "2026-09-26T09:00:00.000Z",
      type: "monitor.down",
    });
  });

  test("a failure with neither exit code nor message sends none, and a down with no failure sends no field", () => {
    const bare: MonitorEvent = {
      ...down,
      failure: { exitCode: undefined, message: undefined },
      reason: reasons.heartbeat_failed,
    };
    expect(notificationOf(bare, monitor(), address)?.data).not.toHaveProperty(
      "failure"
    );
    expect(notificationOf(down, monitor(), address)?.data).not.toHaveProperty(
      "failure"
    );
  });

  test("a failure with only an exit code, or only a message, sends that part alone", () => {
    const only = (failure: { exitCode?: number; message?: string }) =>
      notificationOf(
        {
          ...down,
          failure: { exitCode: failure.exitCode, message: failure.message },
          reason: reasons.heartbeat_failed,
        },
        monitor(),
        address
      )?.data;
    expect(only({ exitCode: 2 })).toMatchObject({ failure: { exitCode: 2 } });
    expect(only({ exitCode: 2 })).not.toHaveProperty("failure.message");
    expect(only({ message: "disk full" })).toMatchObject({
      failure: { message: "disk full" },
    });
    expect(only({ message: "disk full" })).not.toHaveProperty(
      "failure.exitCode"
    );
  });

  test("recovered sends the downtime of the outage it closed", () => {
    expect(notificationOf(recovered, monitor(), address)).toEqual({
      data: { downtimeMs: 90 * minute, monitor: sampleMonitorData },
      timestamp: "2026-09-26T10:30:00.000Z",
      type: "monitor.recovered",
    });
  });

  test("down and recovered follow the outage record: with no outage opened or closed they send nothing", () => {
    expect(
      notificationOf({ ...down, outage: undefined }, monitor(), address)
    ).toBeUndefined();
    expect(
      notificationOf({ ...recovered, outage: undefined }, monitor(), address)
    ).toBeUndefined();
  });

  test("the degraded pair sends the reason and the times it saw when it starts and nothing more when it ends", () => {
    expect(
      notificationOf(
        {
          at: t0,
          kind: "degraded_started",
          monitorId: "0199",
          reason: reasons.ok,
          responseMs: 1250,
        },
        monitor(),
        address
      )
    ).toEqual({
      data: {
        limitMs: 800,
        monitor: sampleMonitorData,
        observedMs: 1250,
        reason: "slow",
      },
      timestamp: "2026-09-26T09:00:00.000Z",
      type: "monitor.degraded_started",
    });
    expect(
      notificationOf(
        {
          at: t0,
          kind: "degraded_ended",
          monitorId: "0199",
          reason: reasons.ok,
        },
        monitor(),
        address
      )
    ).toEqual({
      data: { monitor: sampleMonitorData },
      timestamp: "2026-09-26T09:00:00.000Z",
      type: "monitor.degraded_ended",
    });
  });

  test("certificate expiring sends the whole days left, rounded down, and when it expires", () => {
    const validTo = t0 + 13 * day + 5 * hour;
    expect(
      notificationOf(
        {
          at: t0,
          kind: "certificate_expiring",
          monitorId: "0199",
          validTo,
          warning: "threshold",
        },
        monitor(),
        address
      )
    ).toEqual({
      data: {
        certificate: {
          daysLeft: 13,
          notAfter: "2026-10-09T14:00:00.000Z",
        },
        monitor: sampleMonitorData,
      },
      timestamp: "2026-09-26T09:00:00.000Z",
      type: "monitor.certificate_expiring",
    });
  });

  test("an intermediate's expiry names it", () => {
    const sent = notificationOf(
      {
        at: t0,
        intermediate: "CN=R3",
        kind: "certificate_expiring",
        monitorId: "0199",
        validTo: t0 + day,
        warning: "last_day",
      },
      monitor(),
      address
    );
    expect(sent).toMatchObject({
      data: { certificate: { daysLeft: 1, intermediate: "CN=R3" } },
    });
  });

  test("domain expiring sends the registered domain, the whole days left, rounded down, and when it expires", () => {
    const site = monitor({
      config: registeredSite,
      target: "https://api.raaqeb.dev/health",
    });
    expect(
      notificationOf(
        {
          at: t0,
          domain: "raaqeb.dev",
          expiresAt: t0 + 29 * day + 23 * hour,
          kind: "domain_expiring",
          monitorId: "0199",
        },
        site,
        address
      )
    ).toEqual({
      data: {
        domain: {
          daysLeft: 29,
          expiresAt: "2026-10-26T08:00:00.000Z",
          name: "raaqeb.dev",
        },
        monitor: {
          ...sampleMonitorData,
          target: "https://api.raaqeb.dev/health",
        },
      },
      timestamp: "2026-09-26T09:00:00.000Z",
      type: "monitor.domain_expiring",
    });
  });

  test("domain expiring of a monitor whose host is in no registered domain sends nothing", () => {
    expect(
      notificationOf(
        {
          at: t0,
          domain: "example.test",
          expiresAt: t0 + day,
          kind: "domain_expiring",
          monitorId: "0199",
        },
        monitor(),
        address
      )
    ).toBeUndefined();
  });

  test("an event the monitor switched off sends nothing", () => {
    expect(
      notificationOf(down, monitor({ events: ["recovered"] }), address)
    ).toBeUndefined();
    expect(
      notificationOf(recovered, monitor({ events: ["down"] }), address)
    ).toBeUndefined();
  });

  test("an event that cannot happen for the monitor sends nothing: degraded without a threshold", () => {
    expect(
      notificationOf(
        {
          at: t0,
          kind: "degraded_ended",
          monitorId: "0199",
          reason: reasons.ok,
        },
        monitor({ degradedMs: undefined }),
        address
      )
    ).toBeUndefined();
  });

  test("with no public address stored, the notification carries no links", () => {
    const sent = notificationOf(down, monitor(), { publicAddress: undefined });
    expect(sent?.type).toBe("monitor.down");
    expect(sent && "monitor" in sent.data && sent.data.monitor).toEqual({
      checkType: "http",
      id: "0199",
      name: "API",
      target: "https://api.example.test/health",
    });
    expect(sent && "incidentUrl" in sent.data).toBe(false);
  });

  test("a heartbeat monitor is sent with no target", () => {
    const beat = monitor({
      config: {
        schedule: { everyMs: hour, kind: "every" },
        type: "heartbeat",
      },
      degradedMs: undefined,
      target: undefined,
    });
    const sent = notificationOf(
      { ...down, reason: reasons.heartbeat_late },
      beat,
      address
    );
    expect(sent).toMatchObject({
      data: { monitor: { checkType: "heartbeat", target: null } },
    });
  });
});

describe('a reminder (CONTEXT.md "Reminder")', () => {
  test("says the monitor is still down, why the outage opened, and for how long", () => {
    expect(reminderOf(monitor(), opened, address, t0 + 2 * hour)).toEqual({
      data: {
        downForMs: 2 * hour,
        monitor: sampleMonitorData,
        reason: "timeout",
      },
      timestamp: "2026-09-26T11:00:00.000Z",
      type: "monitor.reminder",
    });
  });

  test("falls at the outage's start plus whole multiples of the interval, the first after the last send", () => {
    expect(nextReminderAt(t0, hour, t0)).toBe(t0 + hour);
    expect(nextReminderAt(t0, hour, t0 + hour)).toBe(t0 + 2 * hour);
    expect(nextReminderAt(t0, hour, t0 + hour + 1)).toBe(t0 + 2 * hour);
    expect(nextReminderAt(t0, hour, t0 + 5 * hour - 1)).toBe(t0 + 5 * hour);
  });

  test("an interval changed while down counts from the outage's start with the new interval", () => {
    expect(nextReminderAt(t0, 15 * minute, t0 + hour)).toBe(
      t0 + hour + 15 * minute
    );
  });
});

/** A queue that records what it is asked to queue, and outages the test lists. */
const noSends = {
  tellSlow: () => Promise.resolve({ isQueued: false, isWhole: true }),
};

function world(ongoing: Outage[] = [], covered: Set<string> = new Set()) {
  const queued: {
    channelIds: readonly string[];
    payload: NotificationPayload;
    now: number;
  }[] = [];
  const outageReads = { count: 0 };
  let failQueue = false;
  /** The starts of the outages that ended, which are announced no more. */
  const ended = new Set<number>();
  /** What a test runs inside the open outages' read or a queue write, to land something while either is under way. */
  const hooks: {
    announce?: (at: number, again?: boolean) => Promise<boolean>;
    duringEnqueue?: (payload: NotificationPayload) => void;
    duringOngoing?: () => Promise<void>;
  } = {};
  /** What the storage does with what an outage's change owes. */
  const store = (owed: Owed) => {
    if (owed.tells !== "nothing" && owed.payload) {
      const { at: now, payload } = owed;
      queued.push({ channelIds: ["c1", "c2"], now, payload });
    }
  };
  let row = noChecks;
  /** What the channels were told of a slow period. */
  let holdsSlow = false;
  const notifications = createOperatorNotifications(
    {
      notifications: {
        tellSlow: (_monitorId, isSlow, payload, now) => {
          if (failQueue) {
            return Promise.reject(new Error("the database did not answer"));
          }
          const isQueued = payload !== undefined && isSlow !== holdsSlow;
          if (isQueued) {
            queued.push({ channelIds: ["c1", "c2"], now, payload });
          }
          holdsSlow = isSlow;
          return Promise.resolve({ isQueued, isWhole: true });
        },
      },
      outages: {
        acknowledge: () => Promise.resolve(undefined),
        announce: async (_monitorId, startedAt, owed, again) => {
          if (failQueue) {
            throw new Error("the database did not answer");
          }
          const stored =
            !ended.has(startedAt) &&
            ((await hooks.announce?.(owed.at, again)) ?? true);
          if (stored) {
            store(owed);
          }
          return stored;
        },
        matching: () => Promise.resolve({ outages: [], total: 0 }),
        close: () => Promise.resolve(undefined),
        list: () => Promise.resolve([]),
        since: () => Promise.resolve(new Map()),
        recover: () => Promise.resolve(),
        ask: () => Promise.resolve(false),
        owed: () => Promise.resolve(undefined),
        ongoing: async () => {
          outageReads.count += 1;
          await hooks.duringOngoing?.();
          return ongoing;
        },
        open: () => Promise.resolve(false),
        pullBack: () => Promise.resolve(0),
      },
    },
    {
      enqueue: (channelIds, payload, now) => {
        if (failQueue) {
          return Promise.reject(new Error("the database did not answer"));
        }
        queued.push({ channelIds, now, payload });
        hooks.duringEnqueue?.(payload);
        return Promise.resolve();
      },
      held: () => Promise.resolve(false),
      wake: () => undefined,
    },
    {
      context: () => address,
      covers: (id) => covered.has(id),
      inARow: () => row,
      isStopped: () => false,
    }
  );
  return {
    /** Two checks in a row that began at `at`, slow or not, each settled at `now`: what starts or ends a slow period. */
    checkedTwice: async (
      of: Monitor,
      result: "degraded" | "up",
      at: number,
      now = at
    ) => {
      const check = {
        attempts: 1,
        bytes: 0,
        monitorId: of.id,
        reason: reasons.ok,
        responseMs: 900,
        result,
        startedAt: at,
        statusCode: 200,
      };
      for (let count = 0; count < 2; count += 1) {
        row = countOn(row, result);
        notifications.saw(of, check);
        // biome-ignore lint/performance/noAwaitInLoops: one check after another
        await notifications.stillUp(of, at, now);
      }
    },
    failQueue: () => {
      failQueue = true;
    },
    hooks,
    notifications: {
      ...notifications,
      raise: async (
        event: Parameters<typeof notifications.raise>[0],
        of: Monitor,
        now: number,
        checkedAt?: number
      ) => {
        if (event.kind === "recovered") {
          // The scheduler has the outage's end store what it owes.
          ended.add(event.outage?.startedAt ?? 0);
          const owed = await notifications.owed(event, of, now);
          if (owed) {
            store(owed);
          }
        }
        return await notifications.raise(event, of, now, checkedAt);
      },
    },
    queueWorks: () => {
      failQueue = false;
    },
    outageReads,
    queued,
    types: () => queued.map((each) => each.payload.type),
  };
}

const allDown = () => true;

async function remindAt(
  w: ReturnType<typeof world>,
  now: number,
  monitors: readonly Monitor[],
  isDown: (id: string) => boolean = allDown
) {
  w.notifications.remind(now, monitors, isDown);
  await w.notifications.idle();
}

describe("the operator notifications a monitor event queues", () => {
  test("an event queues its notification once for each of the monitor's channels", async () => {
    const w = world();
    await w.notifications.raise(down, monitor(), t0 + 5);
    expect(w.queued).toEqual([
      {
        channelIds: ["c1", "c2"],
        now: t0 + 5,
        payload: notificationOf(
          down,
          monitor(),
          address
        ) as NotificationPayload,
      },
    ]);
  });

  test("an event the monitor does not send queues nothing", async () => {
    const w = world();
    await w.notifications.raise(down, monitor({ events: [] }), t0);
    expect(w.queued).toEqual([]);
  });

  test("a queue that fails is logged and never throws", async () => {
    const w = world();
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      w.failQueue();
      await w.notifications.raise(down, monitor(), t0);
      expect(String(stderr.mock.calls.at(-1)?.[0])).toContain("0199");
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("the reminders while a monitor stays down", () => {
  const reminding = monitor({ reminderMs: hour });

  test("repeat at the interval after the down notification, and not between", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    await remindAt(w, t0 + hour - 1, [reminding]);
    expect(w.types()).toEqual(["monitor.down"]);
    await remindAt(w, t0 + hour, [reminding]);
    await remindAt(w, t0 + hour + 30 * minute, [reminding]);
    expect(w.types()).toEqual(["monitor.down", "monitor.reminder"]);
    await remindAt(w, t0 + 2 * hour + 1, [reminding]);
    expect(w.types()).toEqual([
      "monitor.down",
      "monitor.reminder",
      "monitor.reminder",
    ]);
    expect(w.queued[2]?.payload).toEqual(
      reminderOf(reminding, opened, address, t0 + 2 * hour + 1)
    );
    expect(w.queued[2]?.channelIds).toEqual(["c1", "c2"]);
  });

  test("say what the check that opened the outage saw, which a restart forgets", async () => {
    const covered = new Set<string>();
    const w = world([], covered);
    const refused: MonitorEvent = {
      ...down,
      detail: {
        assertion: undefined,
        params: {
          expected: ["200-299"],
          observed: 503,
          reason: "unexpected_status",
        },
      },
      reason: reasons.unexpected_status,
    };
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(refused, reminding, t0);
    await remindAt(w, t0 + hour, [reminding]);
    await w.notifications.uncovered(["0199"], t0 + hour + 1, [reminding]);
    expect(
      w.queued.map(({ payload }) => [
        payload.type,
        "observed" in payload.data ? payload.data.observed : undefined,
      ])
    ).toEqual([
      ["monitor.down", "503"],
      ["monitor.reminder", "503"],
      ["monitor.down", "503"],
    ]);
    const restarted = world([announced]);
    await remindAt(restarted, t0 + 1, [reminding]);
    await remindAt(restarted, t0 + hour, [reminding]);
    expect(restarted.types()).toEqual(["monitor.reminder"]);
    expect(restarted.queued[0]?.payload.data).not.toHaveProperty("observed");
  });

  test("are off by default", async () => {
    const w = world();
    await remindAt(w, t0, [monitor()]);
    await w.notifications.raise(down, monitor(), t0);
    await remindAt(w, t0 + day, [monitor()]);
    expect(w.types()).toEqual(["monitor.down"]);
  });

  test("stop once the monitor recovers", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    await w.notifications.raise(recovered, reminding, t0 + 30 * minute);
    await remindAt(w, t0 + 3 * hour, [reminding]);
    expect(w.types()).toEqual(["monitor.down", "monitor.recovered"]);
  });

  test("stop for a monitor that is paused, deleted, or no longer down", async () => {
    for (const [monitors, isDown] of [
      [[{ ...reminding, paused: true }], allDown],
      [[], allDown],
      [[reminding], () => false],
    ] as const) {
      const w = world();
      // biome-ignore lint/performance/noAwaitInLoops: each case runs on its own world, one after the other
      await remindAt(w, t0, [reminding]);
      await w.notifications.raise(down, reminding, t0);
      await remindAt(w, t0 + 3 * hour, monitors, isDown);
      expect(w.types()).toEqual(["monitor.down"]);
    }
  });

  test("repeat only while the down event is on, since a reminder repeats it", async () => {
    const w = world();
    const quiet = { ...reminding, events: ["recovered" as const] };
    await remindAt(w, t0, [quiet]);
    await w.notifications.raise(down, quiet, t0);
    await remindAt(w, t0 + 3 * hour, [quiet]);
    expect(w.queued).toEqual([]);
  });

  test("after a restart, an outage still open reminds at its next multiple; the ones missed while stopped are not sent", async () => {
    const w = world([announced]);
    const boot = t0 + 5 * hour + 10 * minute;
    await remindAt(w, boot, [reminding]);
    expect(w.queued).toEqual([]);
    await remindAt(w, t0 + 6 * hour, [reminding]);
    expect(w.types()).toEqual(["monitor.reminder"]);
    expect(w.queued[0]?.payload).toMatchObject({
      data: { downForMs: 6 * hour },
    });
  });

  test("read the open outages once, at the first pass", async () => {
    const w = world([opened]);
    await remindAt(w, t0, [reminding]);
    await remindAt(w, t0 + minute, [reminding]);
    await remindAt(w, t0 + 2 * minute, [reminding]);
    expect(w.outageReads.count).toBe(1);
  });
});

describe("edges of the reminders", () => {
  const reminding = monitor({ reminderMs: hour });

  test("a recovery with no outage to close (a pause closed it) still ends the reminders", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    await w.notifications.raise(
      { ...recovered, outage: undefined },
      reminding,
      t0 + minute
    );
    await remindAt(w, t0 + 3 * hour, [reminding]);
    expect(w.types()).toEqual(["monitor.down"]);
  });

  test("a monitor down with no channel queues no reminder, and the reminders of the others go on", async () => {
    const w = world([announced, { ...announced, monitorId: "0200" }]);
    const lonely = { ...reminding, channels: [] };
    const other = { ...reminding, id: "0200" };
    await remindAt(w, t0, [lonely, other]);
    await remindAt(w, t0 + hour, [lonely, other]);
    expect(w.queued.map((each) => each.payload)).toEqual([
      reminderOf(other, { ...opened, monitorId: "0200" }, address, t0 + hour),
    ]);
  });

  test("once the scheduler stops, no reminder pass starts", async () => {
    let stopped = false;
    const queued: NotificationPayload[] = [];
    const notifications = createOperatorNotifications(
      {
        notifications: noSends,
        outages: {
          acknowledge: () => Promise.resolve(undefined),
          announce: () => Promise.resolve(true),
          matching: () => Promise.resolve({ outages: [], total: 0 }),
          close: () => Promise.resolve(undefined),
          list: () => Promise.resolve([]),
          since: () => Promise.resolve(new Map()),
          recover: () => Promise.resolve(),
          ask: () => Promise.resolve(false),
          owed: () => Promise.resolve(undefined),
          ongoing: () => Promise.resolve([opened]),
          open: () => Promise.resolve(false),
          pullBack: () => Promise.resolve(0),
        },
      },
      {
        enqueue: (_ids, payload) => {
          queued.push(payload);
          return Promise.resolve();
        },
        held: () => Promise.resolve(false),
        wake: () => undefined,
      },
      { context: () => address, isStopped: () => stopped }
    );
    notifications.remind(t0, [reminding], allDown);
    await notifications.idle();
    stopped = true;
    notifications.remind(t0 + 3 * hour, [reminding], allDown);
    await notifications.idle();
    expect(queued).toEqual([]);
  });

  test("an outage read that fails is tried again at the next pass", async () => {
    let reads = 0;
    const notifications = createOperatorNotifications(
      {
        notifications: noSends,
        outages: {
          acknowledge: () => Promise.resolve(undefined),
          announce: () => Promise.resolve(true),
          matching: () => Promise.resolve({ outages: [], total: 0 }),
          close: () => Promise.resolve(undefined),
          list: () => Promise.resolve([]),
          since: () => Promise.resolve(new Map()),
          recover: () => Promise.resolve(),
          ask: () => Promise.resolve(false),
          owed: () => Promise.resolve(undefined),
          ongoing: () => {
            reads += 1;
            return reads === 1
              ? Promise.reject(new Error("the database did not answer"))
              : Promise.resolve([]);
          },
          open: () => Promise.resolve(false),
          pullBack: () => Promise.resolve(0),
        },
      },
      {
        enqueue: () => Promise.resolve(),
        held: () => Promise.resolve(false),
        wake: () => undefined,
      },
      { context: () => address, isStopped: () => false }
    );
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      notifications.remind(t0, [], allDown);
      await notifications.idle();
      notifications.remind(t0 + minute, [], allDown);
      await notifications.idle();
    } finally {
      stderr.mockRestore();
    }
    expect(reads).toBe(2);
  });
});

describe("an outage that opens during the reminder pass's first read", () => {
  test("an outage that opened while the first pass read the open outages gets no reminder until its first interval ends", async () => {
    const reminding = monitor({ reminderMs: hour });
    // The check started at the tick and its outage opened while the seed read was answering.
    const w = world([{ ...announced, startedAt: t0 + 2 }]);
    await remindAt(w, t0, [reminding]);
    await remindAt(w, t0 + 1000, [reminding]);
    expect(w.queued).toEqual([]);
    await remindAt(w, t0 + 2 + hour, [reminding]);
    expect(w.types()).toEqual(["monitor.reminder"]);
  });
});

describe("a notification the queue refuses", () => {
  const reminding = monitor({ reminderMs: hour });
  const quietly = async (work: () => Promise<void>) => {
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await work();
    } finally {
      stderr.mockRestore();
    }
  };

  test("a reminder the queue refuses is tried again at the next pass, not an interval later", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    w.failQueue();
    await quietly(() => remindAt(w, t0 + hour, [reminding]));
    w.queueWorks();
    await remindAt(w, t0 + hour + 1000, [reminding]);
    expect(w.types()).toEqual(["monitor.down", "monitor.reminder"]);
  });

  test("a down told again as a window ends, refused by the queue: it goes at the next pass", async () => {
    const covered = new Set<string>();
    const w = world([], covered);
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    covered.add("0199");
    await remindAt(w, t0 + minute, [reminding]);
    covered.delete("0199");
    w.failQueue();
    await quietly(() =>
      w.notifications.uncovered(["0199"], t0 + 2 * minute, [reminding])
    );
    w.queueWorks();
    await remindAt(w, t0 + 2 * hour, [reminding]);
    expect(w.types()).toEqual([
      "monitor.down",
      "monitor.down",
      "monitor.reminder",
    ]);
  });

  test("a slow period the database refuses to tell is told at the next check that still finds it", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    w.failQueue();
    await quietly(async () => {
      await w.checkedTwice(reminding, "degraded", t0);
      await w.checkedTwice(reminding, "up", t0);
    });
    expect(w.queued).toEqual([]);
    w.queueWorks();
    await w.checkedTwice(reminding, "degraded", t0, t0 + 1000);
    await w.notifications.raise(down, reminding, t0 + hour);
    await remindAt(w, t0 + 3 * hour, [reminding]);
    expect(w.types()).toEqual([
      "monitor.degraded_started",
      "monitor.down",
      "monitor.reminder",
    ]);
  });

  test("a certificate warning the queue refuses is not kept: the pass raises it again, and it answers so", async () => {
    const w = world();
    w.failQueue();
    let accepted = true;
    await quietly(async () => {
      accepted = await w.notifications.raise(
        {
          at: t0,
          kind: "certificate_expiring",
          monitorId: "0199",
          validTo: t0 + 5 * day,
          warning: "threshold",
        },
        monitor(),
        t0
      );
    });
    expect(accepted).toBe(false);
    w.queueWorks();
    await remindAt(w, t0 + minute, [monitor()]);
    expect(w.queued).toEqual([]);
  });

  test("a domain expiring warning the queue refuses is not kept: the pass raises it again, and it answers so", async () => {
    const w = world();
    const site = monitor({
      config: registeredSite,
    });
    w.failQueue();
    let accepted = true;
    await quietly(async () => {
      accepted = await w.notifications.raise(
        {
          at: t0,
          domain: "raaqeb.dev",
          expiresAt: t0 + 5 * day,
          kind: "domain_expiring",
          monitorId: "0199",
        },
        site,
        t0
      );
    });
    expect(accepted).toBe(false);
    w.queueWorks();
    await remindAt(w, t0 + minute, [site]);
    expect(w.queued).toEqual([]);
  });

  test("a kept event goes out at the next pass even when nothing newer is raised, and before the reminder that repeats it", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    w.failQueue();
    await quietly(async () => {
      await w.notifications.raise(down, reminding, t0);
    });
    w.queueWorks();
    await remindAt(w, t0 + minute, [reminding]);
    expect(w.types()).toEqual(["monitor.down"]);
    await remindAt(w, t0 + hour, [reminding]);
    expect(w.types()).toEqual(["monitor.down", "monitor.reminder"]);
  });
});

describe("an open outage whose down notification never went", () => {
  const reminding = monitor({ reminderMs: hour });

  test("an unannounced outage sends no reminder until its next down check announces it", async () => {
    const w = world([opened]);
    await remindAt(w, t0 + hour, [reminding]);
    expect(w.queued).toEqual([]);
    await w.notifications.stillDown(reminding, t0 + hour, t0 + hour);
    await w.notifications.stillDown(reminding, t0 + hour, t0 + hour);
    await remindAt(w, t0 + 2 * hour, [reminding]);
    expect(w.types()).toEqual(["monitor.down", "monitor.reminder"]);
  });

  test("a down check before the first reminder pass announces an unannounced outage", async () => {
    const w = world([opened]);
    await w.notifications.stillDown(reminding, t0 + hour, t0 + hour);
    expect(w.types()).toEqual(["monitor.down"]);
  });

  test("an announcement that cannot be recorded is not sent, and the next down check tries again", async () => {
    const w = world([opened]);
    w.hooks.announce = () =>
      Promise.reject(new Error("the database did not answer"));
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await w.notifications.stillDown(reminding, t0 + hour, t0 + hour);
    } finally {
      stderr.mockRestore();
    }
    expect(w.queued).toEqual([]);
    w.hooks.announce = undefined;
    await w.notifications.stillDown(reminding, t0 + 2 * hour, t0 + 2 * hour);
    expect(w.types()).toEqual(["monitor.down"]);
  });

  test("an announcement the database refuses is not tried again until the next down check", async () => {
    const w = world([opened]);
    let writes = 0;
    w.hooks.announce = () => {
      writes += 1;
      return Promise.resolve(false);
    };
    await w.notifications.stillDown(reminding, t0 + hour, t0 + hour);
    await remindAt(w, t0 + hour + 1000, [reminding]);
    await remindAt(w, t0 + hour + 2000, [reminding]);
    expect(writes).toBe(1);
    await w.notifications.stillDown(reminding, t0 + 2 * hour, t0 + 2 * hour);
    expect(writes).toBe(2);
    expect(w.queued).toEqual([]);
  });

  test("an announcement under way is left alone by the retry", async () => {
    const w = world([opened]);
    let writes = 0;
    const written = Promise.withResolvers<boolean>();
    w.hooks.announce = () => {
      writes += 1;
      return written.promise;
    };
    const first = w.notifications.stillDown(reminding, t0 + hour, t0 + hour);
    await Bun.sleep(1);
    w.notifications.remind(t0 + hour + 1000, [reminding], allDown);
    await Bun.sleep(1);
    expect(writes).toBe(1);
    written.resolve(true);
    await first;
    await w.notifications.idle();
    expect(w.types()).toEqual(["monitor.down"]);
  });

  test("a check's own try leaves alone a retry already writing, so one down goes", async () => {
    const w = world();
    const database: { answers: boolean; written?: number } = { answers: false };
    const answered = Promise.withResolvers<void>();
    // As the database does it: a retry may find the time it wrote before, anyone else finds the outage announced.
    w.hooks.announce = async (at, again) => {
      if (!database.answers) {
        throw new Error("the database did not answer");
      }
      await answered.promise;
      if (
        database.written !== undefined &&
        !(again && database.written === at)
      ) {
        return false;
      }
      database.written = at;
      return true;
    };
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await w.notifications.raise(down, reminding, t0);
    } finally {
      stderr.mockRestore();
    }
    database.answers = true;
    w.notifications.remind(t0 + 1000, [reminding], allDown);
    await Bun.sleep(1);
    const own = w.notifications.stillDown(reminding, t0 + 1000, t0 + 1005);
    await Bun.sleep(1);
    answered.resolve();
    await own;
    await w.notifications.idle();
    expect(w.types()).toEqual(["monitor.down"]);
  });

  test("an unannounced outage sends no recovered notification, read at boot or not yet", async () => {
    const closed = { ...recovered, outage: { ...opened, endedAt: t0 + hour } };
    const read = world([opened]);
    await remindAt(read, t0, [reminding]);
    await read.notifications.raise(closed, reminding, t0 + hour);
    expect(read.queued).toEqual([]);
    const unread = world([opened]);
    await unread.notifications.raise(closed, reminding, t0 + hour);
    expect(unread.queued).toEqual([]);
  });

  test("an outage that ended before its announcement was recorded sends neither down nor recovered", async () => {
    const w = world();
    w.hooks.announce = () => Promise.resolve(false);
    await w.notifications.raise(down, reminding, t0);
    await w.notifications.raise(
      { ...recovered, outage: { ...opened, endedAt: t0 + hour } },
      reminding,
      t0 + hour
    );
    expect(w.queued).toEqual([]);
  });
});

describe("a monitor a maintenance window covers", () => {
  const reminding = monitor({ reminderMs: hour });

  test("a covered monitor's outage sends nothing, and its slow period is left to the queue", async () => {
    const w = world([], new Set(["0199"]));
    await w.notifications.raise(down, monitor(), t0);
    await w.notifications.raise(untold, monitor(), t0 + 90 * minute);
    expect(w.queued).toEqual([]);
    await w.checkedTwice(monitor(), "degraded", t0 + 2 * hour);
    expect(w.types()).toEqual(["monitor.degraded_started"]);
  });

  test("a covered monitor's slow checks: its page names the window, not how many more it waits for", async () => {
    const covered = new Set<string>();
    const w = world([], covered);
    const patient = monitor({ failureThreshold: 3 });
    await w.checkedTwice(patient, "degraded", t0);
    expect(w.notifications.slowCount(patient)).toEqual({ needed: 3, seen: 2 });
    covered.add("0199");
    expect(w.notifications.slowCount(patient)).toBeUndefined();
  });

  test("its reminders wait while it is covered", async () => {
    const covered = new Set<string>();
    const w = world([], covered);
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    covered.add("0199");
    await remindAt(w, t0 + 3 * hour, [reminding]);
    expect(w.types()).toEqual(["monitor.down"]);
  });

  test("once windows completing leave it uncovered while it is still down, its down notification goes then, with its open outage and the open-incident link", async () => {
    const covered = new Set(["0199"]);
    const w = world([], covered);
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    covered.delete("0199");
    const end = t0 + 2 * hour;
    await w.notifications.uncovered(["0199"], end, [reminding]);
    expect(w.queued).toEqual([
      {
        channelIds: ["c1", "c2"],
        now: end,
        payload: {
          data: {
            incidentUrl:
              "https://status.example.test/admin/incidents/new?monitor=0199",
            monitor: sampleMonitorData,
            reason: "timeout",
          },
          timestamp: new Date(end).toISOString(),
          type: "monitor.down",
        },
      },
    ]);
  });

  test("the down notification goes at the end even when one went before the window", async () => {
    const covered = new Set<string>();
    const w = world([], covered);
    await remindAt(w, t0, [monitor()]);
    await w.notifications.raise(down, monitor(), t0);
    covered.add("0199");
    covered.delete("0199");
    await w.notifications.uncovered(["0199"], t0 + hour, [monitor()]);
    expect(w.types()).toEqual(["monitor.down", "monitor.down"]);
  });

  test("a monitor whose outage closed inside the window, paused, deleted, or with the down event off gets nothing when uncovered", async () => {
    const recoveredInside = world([], new Set(["0199"]));
    await recoveredInside.notifications.raise(down, monitor(), t0);
    await recoveredInside.notifications.raise(untold, monitor(), t0 + hour);
    await recoveredInside.notifications.uncovered(["0199"], t0 + 2 * hour, [
      monitor(),
    ]);
    expect(recoveredInside.queued).toEqual([]);
    for (const monitors of [
      [monitor({ paused: true })],
      [],
      [monitor({ events: ["recovered"] })],
    ]) {
      const w = world([opened]);
      // biome-ignore lint/performance/noAwaitInLoops: each case runs on its own world, one after the other
      await w.notifications.uncovered(["0199"], t0 + hour, monitors);
      expect(w.queued).toEqual([]);
    }
  });

  test("after a restart, an outage still open when the window ends gets its down notification from the open outages", async () => {
    const w = world([opened]);
    await w.notifications.uncovered(["0199"], t0 + hour, [monitor()]);
    expect(w.types()).toEqual(["monitor.down"]);
    expect(w.outageReads.count).toBe(1);
  });

  test("the next reminder counts from the down notification the window's end sent", async () => {
    const covered = new Set(["0199"]);
    const w = world([], covered);
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    covered.delete("0199");
    const end = t0 + 2 * hour + 30 * minute;
    await w.notifications.uncovered(["0199"], end, [reminding]);
    await remindAt(w, t0 + 3 * hour - 1, [reminding]);
    expect(w.types()).toEqual(["monitor.down"]);
    await remindAt(w, t0 + 3 * hour, [reminding]);
    expect(w.types()).toEqual(["monitor.down", "monitor.reminder"]);
  });

  test("a down notification the queue refuses at the end is kept and queued at the next pass", async () => {
    const w = world([opened]);
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      w.failQueue();
      await w.notifications.uncovered(["0199"], t0 + hour, [monitor()]);
      expect(w.queued).toEqual([]);
      w.queueWorks();
      await remindAt(w, t0 + hour + 1, [monitor()]);
      expect(w.types()).toEqual(["monitor.down"]);
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("edges of a covered monitor's notifications", () => {
  test("a certificate warning of a covered monitor is not sent and answers not queued, so the pass raises it again", async () => {
    const w = world([], new Set(["0199"]));
    const warning: MonitorEvent = {
      at: t0,
      kind: "certificate_expiring",
      monitorId: "0199",
      validTo: t0 + 10 * day,
      warning: "threshold",
    };
    expect(await w.notifications.raise(warning, monitor(), t0)).toBe(false);
    expect(w.queued).toEqual([]);
  });

  test("a domain expiring warning of a covered monitor is not sent and answers not queued, so the pass raises it again", async () => {
    const w = world([], new Set(["0199"]));
    const site = monitor({
      config: registeredSite,
    });
    const warning: MonitorEvent = {
      at: t0,
      domain: "raaqeb.dev",
      expiresAt: t0 + 10 * day,
      kind: "domain_expiring",
      monitorId: "0199",
    };
    expect(await w.notifications.raise(warning, site, t0)).toBe(false);
    expect(w.queued).toEqual([]);
  });

  test("a window's end during the first reminder pass waits for it, so the open outages are read once", async () => {
    const w = world([opened]);
    w.notifications.remind(t0 + hour, [monitor()], allDown);
    await w.notifications.uncovered(["0199"], t0 + hour, [monitor()]);
    expect(w.outageReads.count).toBe(1);
    expect(w.types()).toEqual(["monitor.down"]);
  });
});

describe("a monitor that recovers and goes down again as a window ends", () => {
  test("a monitor that recovers and goes down again between a window's end and its notification sends one down, not two", async () => {
    const covered = new Set(["0199"]);
    const w = world([], covered);
    // The first pass reads the open outages, as the scheduler's does at boot.
    await remindAt(w, t0, [monitor()]);
    await w.notifications.raise(down, monitor(), t0);
    // A reminder pass under way holds the window's end until it finishes.
    w.notifications.remind(t0 + hour, [monitor()], allDown);
    covered.delete("0199");
    const ending = w.notifications.uncovered(["0199"], t0 + hour, [monitor()]);
    const again: Outage = { ...opened, startedAt: t0 + hour + 1 };
    await w.notifications.raise(
      { ...recovered, at: t0 + hour },
      monitor(),
      t0 + hour
    );
    await w.notifications.raise(
      { ...down, at: again.startedAt, outage: again },
      monitor(),
      t0 + hour + 1
    );
    await ending;
    await w.notifications.idle();
    expect(w.types().filter((type) => type === "monitor.down")).toHaveLength(1);
  });
});

describe("a window's end whose open outages cannot be read yet", () => {
  test("a window's end whose open outages cannot be read yet sends the down notification once they are, before any reminder", async () => {
    let reads = 0;
    const queued: NotificationPayload[] = [];
    const notifications = createOperatorNotifications(
      {
        notifications: noSends,
        outages: {
          acknowledge: () => Promise.resolve(undefined),
          announce: (_monitorId, _startedAt, owed) => {
            if (owed.tells === "down" && owed.payload) {
              queued.push(owed.payload);
            }
            return Promise.resolve(true);
          },
          matching: () => Promise.resolve({ outages: [], total: 0 }),
          close: () => Promise.resolve(undefined),
          list: () => Promise.resolve([]),
          since: () => Promise.resolve(new Map()),
          recover: () => Promise.resolve(),
          ask: () => Promise.resolve(false),
          owed: () => Promise.resolve(undefined),
          ongoing: () => {
            reads += 1;
            return reads === 1
              ? Promise.reject(new Error("the database did not answer"))
              : Promise.resolve([opened]);
          },
          open: () => Promise.resolve(false),
          pullBack: () => Promise.resolve(0),
        },
      },
      {
        enqueue: (_channelIds, payload) => {
          queued.push(payload);
          return Promise.resolve();
        },
        held: () => Promise.resolve(false),
        wake: () => undefined,
      },
      { context: () => address, isStopped: () => false }
    );
    const reminding = monitor({ reminderMs: minute });
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      // The outage predates this process, so only the read knows it.
      await notifications.uncovered(["0199"], t0 + hour, [reminding]);
      expect(queued).toEqual([]);
      notifications.remind(t0 + 2 * hour, [reminding], allDown);
      await notifications.idle();
    } finally {
      stderr.mockRestore();
    }
    expect(queued.map((payload) => payload.type)).toEqual(["monitor.down"]);
  });
});

describe('an acknowledged outage (CONTEXT.md "Acknowledge")', () => {
  const reminding = monitor({ reminderMs: hour });

  test("reminds no more from the moment it is acknowledged, and its recovered notification still goes", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    await remindAt(w, t0 + hour, [reminding]);
    w.notifications.acknowledge({ ...opened, acknowledgedAt: t0 + hour + 1 });
    await remindAt(w, t0 + 2 * hour, [reminding]);
    await remindAt(w, t0 + 5 * hour, [reminding]);
    await w.notifications.raise(
      { ...recovered, at: t0 + 6 * hour },
      reminding,
      t0 + 6 * hour
    );
    expect(w.types()).toEqual([
      "monitor.down",
      "monitor.reminder",
      "monitor.recovered",
    ]);
  });

  test("the next outage reminds again", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    w.notifications.acknowledge({ ...opened, acknowledgedAt: t0 + 1 });
    await w.notifications.raise(recovered, reminding, t0 + 90 * minute);
    const later = t0 + 2 * hour;
    await w.notifications.raise(
      { ...down, at: later, outage: { ...opened, startedAt: later } },
      reminding,
      later
    );
    await remindAt(w, later + hour, [reminding]);
    expect(w.types()).toEqual([
      "monitor.down",
      "monitor.recovered",
      "monitor.down",
      "monitor.reminder",
    ]);
  });

  test("after a restart, an outage acknowledged before reminds no more", async () => {
    const w = world([{ ...opened, acknowledgedAt: t0 + minute }]);
    await remindAt(w, t0 + 5 * hour + 10 * minute, [reminding]);
    await remindAt(w, t0 + 8 * hour, [reminding]);
    expect(w.queued).toEqual([]);
  });

  test("an acknowledgement of another outage than the one open leaves its reminders alone", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    w.notifications.acknowledge({
      ...opened,
      acknowledgedAt: t0 + 1,
      startedAt: t0 - day,
    });
    w.notifications.acknowledge({
      ...opened,
      acknowledgedAt: t0 + 1,
      monitorId: "another",
    });
    await remindAt(w, t0 + hour, [reminding]);
    expect(w.types()).toEqual(["monitor.down", "monitor.reminder"]);
  });

  test("a window's end still sends the down notification of an acknowledged outage, which stops only reminders", async () => {
    const covered = new Set(["0199"]);
    const w = world([], covered);
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    w.notifications.acknowledge({ ...opened, acknowledgedAt: t0 + 1 });
    covered.clear();
    await w.notifications.uncovered(["0199"], t0 + hour, [reminding]);
    await remindAt(w, t0 + 3 * hour, [reminding]);
    expect(w.types()).toEqual(["monitor.down"]);
  });
});

describe("an acknowledgement that lands while the reminder state is moving", () => {
  const reminding = monitor({ reminderMs: hour });
  const acknowledged = { ...opened, acknowledgedAt: t0 + minute };

  test("one made while the first pass reads the open outages, which read it as not yet acknowledged, still stops the reminders", async () => {
    const w = world([opened]);
    w.hooks.duringOngoing = () => {
      w.notifications.acknowledge(acknowledged);
      return Promise.resolve();
    };
    await remindAt(w, t0 + 5 * hour + 10 * minute, [reminding]);
    await remindAt(w, t0 + 8 * hour, [reminding]);
    expect(w.queued).toEqual([]);
  });

  test("one made between the outage opening and its down event still stops the reminders", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    w.notifications.acknowledge(acknowledged);
    await w.notifications.raise(down, reminding, t0);
    await remindAt(w, t0 + 3 * hour, [reminding]);
    expect(w.types()).toEqual(["monitor.down"]);
  });

  test("one of an outage that recovered before its down event is forgotten, so the next outage reminds", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    w.notifications.acknowledge(acknowledged);
    await w.notifications.raise(recovered, reminding, t0 + 90 * minute);
    const later = t0 + 2 * hour;
    await w.notifications.raise(
      { ...down, at: later, outage: { ...opened, startedAt: later } },
      reminding,
      later
    );
    await remindAt(w, later + hour, [reminding]);
    expect(w.types()).toEqual([
      "monitor.recovered",
      "monitor.down",
      "monitor.reminder",
    ]);
  });

  test("one made while a reminder is being queued stops the next reminder", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    w.hooks.duringEnqueue = (payload) => {
      if (payload.type === "monitor.reminder") {
        w.notifications.acknowledge(acknowledged);
      }
    };
    await remindAt(w, t0 + hour, [reminding]);
    await remindAt(w, t0 + 3 * hour, [reminding]);
    expect(w.types()).toEqual(["monitor.down", "monitor.reminder"]);
  });

  test("a recovery while a reminder is being queued is not undone by it: no reminder follows", async () => {
    const w = world();
    await remindAt(w, t0, [reminding]);
    await w.notifications.raise(down, reminding, t0);
    w.hooks.duringEnqueue = (payload) => {
      if (payload.type === "monitor.reminder") {
        w.notifications
          .raise(recovered, reminding, t0 + hour)
          .catch(() => undefined);
      }
    };
    await remindAt(w, t0 + hour, [reminding]);
    w.hooks.duringEnqueue = undefined;
    await remindAt(w, t0 + 3 * hour, [reminding]);
    expect(w.types()).toEqual([
      "monitor.down",
      "monitor.reminder",
      "monitor.recovered",
    ]);
  });
});

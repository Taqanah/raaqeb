import { afterEach, describe, expect, test } from "bun:test";
import { sampleDownOf } from "@/server/notify/fixture.ts";
import { notificationHold } from "@/server/settings/hold.ts";
import { scratchDatabase } from "@/server/storage/fixture.ts";
import type { NotificationSettlement } from "@/server/storage/notifications.ts";
import { openStorage, type Storage } from "@/server/storage/storage.ts";
import {
  isReadable,
  type MonitorEventKind,
  type MonitorInput,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { readTelling } from "./telling.ts";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

const minute = 60_000;

async function channel(
  storage: Storage,
  name: string,
  events?: MonitorEventKind[]
): Promise<string> {
  const made = await storage.channels.create({
    appliesToNew: false,
    config: {},
    ...(events && { events }),
    locale: undefined,
    name,
    type: "webhook",
  });
  return made.id;
}

/** A monitor down since `startedAt` on two channels, and what its page says of the notification. */
async function down(changes: Partial<MonitorInput> = {}) {
  const scratch = await scratchDatabase();
  let clock = Date.now();
  const opened = await openStorage(scratch.location, { now: () => clock });
  if (!opened.ok) {
    throw new Error(opened.message);
  }
  const { storage } = opened;
  close = async () => {
    await storage.close();
    await scratch.cleanup();
  };
  const channels = [
    await channel(storage, "Ops"),
    await channel(storage, "SMS"),
  ];
  const fields: MonitorInput = {
    channels,
    config: { host: "127.0.0.1", port: 1, type: "tcp" },
    events: [...monitorEventKinds],
    intervalMs: minute,
    name: "Site",
    retries: 0,
    tags: [],
    timeoutMs: 1000,
    ...changes,
  };
  const monitor = await storage.monitors.create(fields);
  const startedAt = monitor.updatedAt + minute;
  await storage.outages.open(monitor.id, startedAt, reasons.timeout);
  const [ops = "", sms = ""] = channels;
  return {
    announce: () =>
      storage.outages.announce(monitor.id, startedAt, {
        at: startedAt,
        channelIds: [],
        payload: undefined,
      }),
    /** Queues a down notification of a monitor on a channel and settles it. */
    send: async (
      channelId: string,
      at: number,
      settlement?: NotificationSettlement,
      monitorId = monitor.id
    ) => {
      const [queued] = await storage.notifications.enqueue(
        [channelId],
        "operator",
        sampleDownOf({ id: monitorId }),
        at
      );
      if (queued && settlement) {
        await storage.notifications.settle(queued.id, settlement);
      }
    },
    /** Saves the monitor changed, once the outage began. */
    edit: (now: Partial<MonitorInput>, at = startedAt + minute) => {
      clock = at;
      return storage.monitors.update(monitor.id, { ...fields, ...now });
    },
    ops,
    sms,
    startedAt,
    storage,
    telling: async () => {
      const [outage] = await storage.outages.list(monitor.id);
      const current = await storage.monitors.find(monitor.id);
      if (!(current && isReadable(current))) {
        throw new Error("no readable monitor");
      }
      return await readTelling(storage, current, outage, {
        coveredUntil: undefined,
        holdOf: () => undefined,
        slowCount: undefined,
      });
    },
  };
}

const failure = {
  error: "refused",
  params: { reason: "unknown" },
  reason: "unknown",
} as const;

describe("what a monitor's page says of its open outage's notification", () => {
  test("one channel told and one that failed: each by name, with when", async () => {
    const { announce, ops, send, sms, startedAt, telling } = await down();
    await announce();
    await send(ops, startedAt, {
      at: startedAt + 1000,
      attempts: 1,
      status: "sent",
    });
    await send(sms, startedAt, {
      at: startedAt + 2000,
      attempts: 4,
      failure,
      status: "failed",
    });
    const said = await telling();
    expect(said?.kind === "sends" && said.sends).toMatchObject([
      { at: startedAt + 1000, name: "Ops", status: "sent" },
      { at: startedAt + 2000, name: "SMS", status: "failed" },
    ]);
  });

  test("a channel told twice: when it was first told, not at a later reminder", async () => {
    const { announce, ops, send, startedAt, telling } = await down();
    await announce();
    await send(ops, startedAt, { at: startedAt, attempts: 1, status: "sent" });
    await send(ops, startedAt + minute, {
      at: startedAt + minute,
      attempts: 1,
      status: "sent",
    });
    await send(ops, startedAt + 2 * minute, {
      attempts: 1,
      failure,
      nextAttemptAt: startedAt + 3 * minute,
      status: "pending",
    });
    const said = await telling();
    expect(said?.kind === "sends" && said.sends).toMatchObject([
      { at: startedAt, name: "Ops", status: "sent" },
    ]);
  });

  test("a channel that failed for good, with reminders waiting behind: it says failed, not waiting", async () => {
    const { announce, send, sms, startedAt, telling } = await down();
    await announce();
    await send(sms, startedAt, {
      at: startedAt + 13 * minute,
      attempts: 4,
      failure,
      status: "failed",
    });
    await send(sms, startedAt + 5 * minute);
    await send(sms, startedAt + 10 * minute);
    const said = await telling();
    expect(said?.kind === "sends" && said.sends).toMatchObject([
      { at: startedAt + 13 * minute, name: "SMS", status: "failed" },
    ]);
  });

  test("a reminder tried ahead of a down still waiting, and refused: the failure shows", async () => {
    const { announce, ops, send, startedAt, telling } = await down();
    await announce();
    await send(ops, startedAt);
    await send(ops, startedAt + 5 * minute, {
      attempts: 1,
      failure,
      nextAttemptAt: startedAt + 6 * minute,
      status: "pending",
    });
    const said = await telling();
    expect(said?.kind === "sends" && said.sends).toMatchObject([
      { at: startedAt + 6 * minute, failure, status: "pending" },
    ]);
  });

  test("a send never tried carries no time, which would only be when it was due", async () => {
    const { announce, ops, send, startedAt, telling } = await down();
    await announce();
    await send(ops, startedAt);
    const said = await telling();
    expect(said?.kind === "sends" && said.sends).toStrictEqual([
      {
        at: undefined,
        channelId: ops,
        failure: undefined,
        name: "Ops",
        status: "pending",
      },
    ]);
  });

  test("a wide outage pushed the send out of what a channel keeps: the line says its record is gone", async () => {
    const { announce, ops, send, sms, startedAt, storage, telling } =
      await down();
    await announce();
    const sent = { at: startedAt, attempts: 1, status: "sent" } as const;
    await send(ops, startedAt, sent);
    await send(sms, startedAt, sent);
    for (let other = 0; other < 60; other += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: in queue order, as the outage of many monitors queues them
      await send(ops, startedAt, sent, `other-${other}`);
    }
    await storage.notifications.prune(ops, 50);
    const said = await telling();
    expect(said?.kind === "sends" && said.sends).toMatchObject([
      { name: "Ops", status: "not_kept" },
      { name: "SMS", status: "sent" },
    ]);
  });

  test("channels that take no Down: the line leaves it to the state row, and never names one", async () => {
    const { announce, edit, send, startedAt, storage, telling } = await down();
    await announce();
    const quiet = await channel(storage, "Quiet", ["recovered"]);
    await edit({ channels: [quiet] });
    expect(await telling()).toBeUndefined();
    const taker = await channel(storage, "Ops 2");
    await edit({ channels: [quiet, taker] });
    await send(taker, startedAt, {
      at: startedAt,
      attempts: 1,
      status: "sent",
    });
    for (let other = 0; other < 60; other += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: in queue order
      await storage.notifications.record({
        channelId: quiet,
        kind: "test",
        payload: sampleDownOf({ id: `other-${other}` }),
        queuedAt: startedAt,
        settlement: { at: startedAt, attempts: 1, status: "sent" },
      });
    }
    const said = await telling();
    expect(said?.kind === "sends" && said.sends).toMatchObject([
      { name: "Ops 2", status: "sent" },
    ]);
  });

  test("one channel, which takes no Down, while others cut their records: the state row alone speaks", async () => {
    const { announce, edit, ops, startedAt, storage, telling } = await down();
    await edit(
      { channels: [await channel(storage, "Quiet", ["recovered"])] },
      startedAt - 1
    );
    await announce();
    for (let other = 0; other < 60; other += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: in queue order
      await storage.notifications.record({
        channelId: ops,
        kind: "operator",
        payload: sampleDownOf({ id: `other-${other}` }),
        queuedAt: startedAt,
        settlement: { at: startedAt, attempts: 1, status: "sent" },
      });
    }
    expect(await telling()).toBeUndefined();
    await edit({ channels: [] });
    expect(await telling()).toEqual({ kind: "not_kept" });
  });

  test("channels replaced during the outage: the ones that were told are named", async () => {
    const { announce, edit, ops, send, startedAt, storage, telling } =
      await down();
    await announce();
    await send(ops, startedAt, { at: startedAt, attempts: 1, status: "sent" });
    await edit({ channels: [await channel(storage, "Mail")] });
    const said = await telling();
    expect(said?.kind === "sends" && said.sends).toMatchObject([
      { name: "Ops", status: "sent" },
    ]);
    await edit({ channels: [] });
    expect(await telling()).toEqual(said);
  });

  test("channels replaced and the old one's record gone: the page does not say no one was told", async () => {
    const { announce, edit, ops, send, startedAt, storage, telling } =
      await down();
    await announce();
    const sent = { at: startedAt, attempts: 1, status: "sent" } as const;
    await send(ops, startedAt, sent);
    for (let other = 0; other < 60; other += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: in queue order, as the outage of many monitors queues them
      await send(ops, startedAt, sent, `other-${other}`);
    }
    await storage.notifications.prune(ops, 50);
    await edit({ channels: [await channel(storage, "Mail")] });
    expect(await telling()).toEqual({ kind: "not_kept" });
    await edit({ channels: [], events: ["recovered"] });
    expect(await telling()).toEqual({ kind: "not_kept" });
  });

  test("another monitor's notification and an earlier outage's count for nothing", async () => {
    const { announce, ops, send, startedAt, telling } = await down();
    await announce();
    const sent = { at: startedAt, attempts: 1, status: "sent" } as const;
    await send(ops, startedAt, sent, "another");
    // A channel with fewer sends than it keeps has dropped none.
    expect(await telling()).toEqual({ kind: "no_record" });
    await send(ops, startedAt - 1, sent);
    expect(await telling()).toEqual({ kind: "no_record" });
  });

  test("a monitor with its down event off says so, and one with no channel leaves it to the state row", async () => {
    const silent = await down({ channels: [] });
    expect(await silent.telling()).toBeUndefined();
    await close?.();
    const off = await down({ events: ["recovered"] });
    await off.announce();
    expect(await off.telling()).toEqual({ kind: "event_off" });
  });

  test("while the import's hold withholds everything, the banner on every page says it", async () => {
    const { announce, storage, telling } = await down();
    await announce();
    expect(await telling()).toEqual({ kind: "no_record" });
    await storage.settings.set(notificationHold, 1);
    expect(await telling()).toBeUndefined();
  });
});

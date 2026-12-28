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
import { notificationPayloadSchema } from "@/shared/schemas/notification.ts";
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
  let startedAt = monitor.updatedAt + minute;
  await storage.outages.open(monitor.id, startedAt, reasons.timeout);
  const [ops = "", sms = ""] = channels;
  return {
    announce: () =>
      storage.outages.announce(monitor.id, startedAt, {
        at: startedAt,
        tells: "nothing",
      }),
    /** Stores a down notification the channel took of each of so many other monitors. */
    crowd: async (channelId: string, at: number, many = 60) => {
      for (let other = 0; other < many; other += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: in queue order, as the outage of many monitors queues them
        await storage.notifications.record({
          channelId,
          kind: "operator",
          payload: sampleDownOf({ id: `other-${other}` }),
          queuedAt: at,
          settlement: { at, attempts: 1, status: "sent" },
        });
      }
    },
    /** Queues a down notification of the monitor, or a reminder of it, on a channel and settles it. */
    send: async (
      channelId: string,
      at: number,
      settlement?: NotificationSettlement,
      type: "monitor.down" | "monitor.reminder" = "monitor.down"
    ) => {
      const payload = sampleDownOf({ id: monitor.id });
      const [queued] = await storage.notifications.enqueue(
        [channelId],
        "operator",
        notificationPayloadSchema.parse({
          ...payload,
          data: { ...payload.data, downForMs: 1 },
          type,
        }),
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
    /** A pause and a resume, after which an outage of its own opens. */
    pause: async () => {
      await storage.outages.announce(monitor.id, startedAt, {
        at: startedAt,
        tells: "nothing",
      });
      await storage.monitors.pause([monitor.id]);
      clock = startedAt;
      await storage.monitors.resume([monitor.id]);
      startedAt += minute;
      await storage.outages.open(monitor.id, startedAt, reasons.timeout);
    },
    /** The trouble before is over, and its channels took the end. */
    over: async (at: number) => {
      const { data } = sampleDownOf({ id: monitor.id });
      const ended = notificationPayloadSchema.parse({
        data: { ...data, downtimeMs: 1 },
        timestamp: new Date(at).toISOString(),
        type: "monitor.recovered",
      });
      if (ended.type !== "monitor.recovered") {
        throw new Error("not a recovery");
      }
      await storage.outages.recover(monitor.id, {
        at,
        missed: ended,
        payload: ended,
        tells: "recovered",
      });
      for (const { id } of await storage.notifications.due(at, 9, [])) {
        // biome-ignore lint/performance/noAwaitInLoops: one send after another
        await storage.notifications.settle(id, {
          at,
          attempts: 1,
          status: "sent",
        });
      }
    },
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
  test("one channel told and one that refuses: each by name, with when it went or is tried next", async () => {
    const { announce, ops, send, sms, startedAt, telling } = await down();
    await announce();
    await send(ops, startedAt, {
      at: startedAt + 1000,
      attempts: 1,
      status: "sent",
    });
    await send(sms, startedAt, {
      at: startedAt,
      attempts: 4,
      behind: true,
      failure,
      nextAttemptAt: startedAt + 60 * minute,
      status: "pending",
    });
    const said = await telling();
    expect(said?.kind === "sends" && said.sends).toMatchObject([
      { at: startedAt + 1000, name: "Ops", status: "sent" },
      { at: startedAt + 60 * minute, failure, name: "SMS", status: "pending" },
    ]);
  });

  test("a channel told twice: when it was first told, not at a later reminder", async () => {
    const { announce, ops, send, startedAt, telling } = await down();
    await announce();
    await send(ops, startedAt, { at: startedAt, attempts: 1, status: "sent" });
    const reminder = "monitor.reminder";
    await send(
      ops,
      startedAt + minute,
      { at: startedAt + minute, attempts: 1, status: "sent" },
      reminder
    );
    await send(
      ops,
      startedAt + 2 * minute,
      {
        at: startedAt,
        attempts: 1,
        failure,
        nextAttemptAt: startedAt + 3 * minute,
        status: "pending",
      },
      reminder
    );
    const said = await telling();
    expect(said?.kind === "sends" && said.sends).toMatchObject([
      { at: startedAt, name: "Ops", status: "sent" },
    ]);
  });

  test("a down that failed for good before an upgrade: it says so", async () => {
    const { announce, send, sms, startedAt, telling } = await down();
    await announce();
    await send(sms, startedAt, {
      at: startedAt + 13 * minute,
      attempts: 4,
      failure,
      status: "failed",
    });
    const said = await telling();
    expect(said?.kind === "sends" && said.sends).toMatchObject([
      { at: startedAt + 13 * minute, name: "SMS", status: "failed" },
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
    const { announce, crowd, ops, send, sms, startedAt, storage, telling } =
      await down();
    await announce();
    const sent = { at: startedAt, attempts: 1, status: "sent" } as const;
    await send(ops, startedAt, sent);
    await send(sms, startedAt, sent);
    await crowd(ops, startedAt);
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
    const { announce, crowd, edit, ops, send, startedAt, storage, telling } =
      await down();
    await announce();
    const sent = { at: startedAt, attempts: 1, status: "sent" } as const;
    await send(ops, startedAt, sent);
    await crowd(ops, startedAt);
    await storage.notifications.prune(ops, 50);
    await edit({ channels: [await channel(storage, "Mail")] });
    expect(await telling()).toEqual({ kind: "not_kept" });
    await edit({ channels: [], events: ["recovered"] });
    expect(await telling()).toEqual({ kind: "not_kept" });
  });

  test("another monitor's notification and an earlier outage's count for nothing", async () => {
    const { announce, crowd, ops, over, send, startedAt, telling } =
      await down();
    await send(ops, startedAt - 1, {
      at: startedAt - 1,
      attempts: 1,
      status: "sent",
    });
    await over(startedAt - 1);
    await announce();
    // A channel with fewer sends than it keeps has dropped none.
    await crowd(ops, startedAt, 1);
    expect(await telling()).toEqual({ kind: "no_record" });
  });

  test("told of an outage a pause ended, not of this one: the page names no send", async () => {
    const { announce, ops, pause, send, startedAt, telling } = await down();
    await send(ops, startedAt - 1, {
      at: startedAt - 1,
      attempts: 1,
      status: "sent",
    });
    await pause();
    await announce();
    expect(await telling()).toEqual({ kind: "no_record" });
  });

  test("a down that kept the place of an older message, sent: the page names it, whatever its date", async () => {
    const { announce, ops, send, startedAt, telling } = await down();
    await send(ops, startedAt - 60 * minute);
    await announce();
    await send(ops, startedAt, {
      at: startedAt + minute,
      attempts: 1,
      status: "sent",
    });
    const said = await telling();
    expect(said?.kind === "sends" && said.sends).toMatchObject([
      { at: startedAt + minute, name: "Ops", status: "sent" },
    ]);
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

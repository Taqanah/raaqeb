import { afterEach, describe, expect, test } from "bun:test";
import { site } from "@/server/pages/fixture.ts";
import type {
  NotificationPayload,
  SendFailure,
} from "@/shared/schemas/notification.ts";
import { defaultCustomization } from "@/shared/schemas/page.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import type { SubscriberPayload } from "@/shared/schemas/subscription.ts";
import { type ChannelsRepository, channelsRepository } from "./channels.ts";
import { type Connection, closeConnection, executor } from "./connection.ts";
import {
  connectTo,
  fixtureBackend,
  runSql,
  scratchDatabase,
  watchedBy,
} from "./fixture.ts";
import { migrateDatabase } from "./migrate.ts";
import { monitorsRepository } from "./monitors.ts";
import {
  forget,
  laneOf,
  NotificationShapeError,
  type NotificationsRepository,
  notificationsRepository,
  type Owed,
  tell,
} from "./notifications.ts";
import { outagesRepository } from "./outages.ts";
import { type PagesRepository, pagesRepository } from "./pages.ts";
import type { DatabaseLocation } from "./storage.ts";
import {
  type SubscriptionsRepository,
  subscriptionsRepository,
} from "./subscriptions.ts";

let open:
  | {
      connection: Connection;
      cleanup: () => Promise<void>;
      location: DatabaseLocation;
    }
  | undefined;

async function repositories(): Promise<{
  channels: ChannelsRepository;
  location: DatabaseLocation;
  notifications: NotificationsRepository;
  pages: PagesRepository;
  subscriptions: SubscriptionsRepository;
}> {
  const scratch = await scratchDatabase();
  const connection = await connectTo(scratch.location);
  open = { cleanup: scratch.cleanup, connection, location: scratch.location };
  await migrateDatabase(connection);
  const run = executor(connection);
  let nextId = 0;
  const newId = () => {
    nextId += 1;
    return `id-${String(nextId).padStart(3, "0")}`;
  };
  return {
    channels: channelsRepository(run, () => t0, newId),
    location: scratch.location,
    notifications: notificationsRepository(run, newId),
    pages: pagesRepository(run, () => t0, newId),
    subscriptions: subscriptionsRepository(run, newId, newId),
  };
}

afterEach(async () => {
  if (open) {
    await closeConnection(open.connection);
    await open.cleanup();
    open = undefined;
  }
});

const t0 = 1_700_000_000_000;

/** The value, or a failed test when there is none. */
function defined<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error("expected a value");
  }
  return value;
}

const down: Extract<NotificationPayload, { type: "monitor.down" }> = {
  data: {
    monitor: {
      checkType: "http",
      id: "m1",
      name: "الموقع",
      target: "https://example.test/",
    },
    reason: "timeout",
  },
  timestamp: "2023-11-14T22:13:20.000Z",
  type: "monitor.down",
};

/** One that tells no state of a monitor, so each waits in its own right. */
const notice: NotificationPayload = {
  data: {
    certificate: { daysLeft: 14, notAfter: "2023-11-28T22:13:20.000Z" },
    monitor: down.data.monitor,
  },
  timestamp: down.timestamp,
  type: "monitor.certificate_expiring",
};

/** That the channel of this name stopped delivering, which another is told. */
const failing = (name: string): NotificationPayload => ({
  data: {
    channel: { id: name, name },
    lost: { name: "m1", reason: "timeout", type: "monitor.down" },
    reason: "connection_refused",
  },
  timestamp: down.timestamp,
  type: "channel.failing",
});

const refused: SendFailure = {
  error: "Unable to connect",
  params: {
    host: "hooks.example.test",
    port: 443,
    reason: "connection_refused",
  },
  reason: "connection_refused",
};

async function twoChannels(repos: { channels: ChannelsRepository }) {
  const fields = {
    appliesToNew: false,
    config: {},
    locale: undefined,
    type: "webhook" as const,
  };
  const a = await repos.channels.create({ ...fields, name: "a" });
  const b = await repos.channels.create({ ...fields, name: "b" });
  return { a: a.id, b: b.id };
}

describe("the notification queue's table", () => {
  test("queues one pending notification per channel, due when asked", async () => {
    const repos = await repositories();
    const { a, b } = await twoChannels(repos);
    const queued = await repos.notifications.enqueue(
      [a, b],
      "operator",
      notice,
      t0
    );
    expect(queued.map(laneOf)).toEqual([a, b]);
    expect(queued[0]).toMatchObject({
      attempts: 0,
      failure: undefined,
      finishedAt: undefined,
      kind: "operator",
      nextAttemptAt: t0,
      payload: notice,
      queuedAt: t0,
      status: "pending",
    });
    expect(await repos.notifications.nextDueAt()).toBe(t0);
    expect(
      await repos.notifications.enqueue([], "operator", notice, t0)
    ).toEqual([]);
  });

  test("a channel deleted meanwhile is left out, and the others still get theirs", async () => {
    const { channels, notifications } = await repositories();
    const { a: gone, b: kept } = await twoChannels({ channels });
    await channels.remove(gone);
    const queued = await notifications.enqueue(
      [gone, kept],
      "operator",
      notice,
      t0
    );
    expect(queued.map(({ channelId }) => channelId)).toEqual([kept]);
  });

  test("nothing is due before its time, and an empty queue has no next due time", async () => {
    const repos = await repositories();
    expect(await repos.notifications.nextDueAt()).toBeUndefined();
    const { a } = await twoChannels(repos);
    await repos.notifications.enqueue([a], "operator", notice, t0 + 5000);
    expect(await repos.notifications.due(t0, 4, [])).toEqual([]);
    expect(await repos.notifications.due(t0 + 5000, 4, [])).toHaveLength(1);
  });

  test("a channel sends its notifications in queue order: only its oldest pending one is due, even when a newer one is due earlier", async () => {
    const repos = await repositories();
    const { a, b } = await twoChannels(repos);
    const [first] = await repos.notifications.enqueue(
      [a],
      "operator",
      notice,
      t0
    );
    await repos.notifications.enqueue([a], "operator", notice, t0 + 1);
    await repos.notifications.enqueue([b], "operator", notice, t0 + 2);
    await repos.notifications.settle(first?.id ?? "", {
      at: t0,
      attempts: 1,
      failure: refused,
      nextAttemptAt: t0 + 30_000,
      status: "pending",
    });
    const due = await repos.notifications.due(t0 + 10_000, 4, []);
    expect(due.map(laneOf)).toEqual([b]);
    const later = await repos.notifications.due(t0 + 30_000, 4, []);
    const [newestOfB] = await repos.notifications.recent(b, 1);
    // Earliest due first: the other channel's waited since t0 + 2.
    expect(later.map((each) => each.id)).toEqual([
      defined(newestOfB).id,
      defined(first).id,
    ]);
  });

  test("a due notification: it says whether another waits behind it, not one that stepped aside", async () => {
    const repos = await repositories();
    const { a, b } = await twoChannels(repos);
    await repos.notifications.enqueue([a, b], "operator", notice, t0);
    await repos.notifications.enqueue([a], "operator", notice, t0);
    await repos.notifications.enqueue([b], "operator", notice, t0 + 1);
    expect(
      (await repos.notifications.due(t0, 4, [])).map((each) => [
        laneOf(each),
        each.behind,
      ])
    ).toEqual([
      [a, true],
      [b, false],
    ]);
  });

  test("the next due time is that of each channel's oldest pending notification, not of one waiting behind it", async () => {
    const repos = await repositories();
    const { a } = await twoChannels(repos);
    const [first] = await repos.notifications.enqueue(
      [a],
      "operator",
      notice,
      t0
    );
    await repos.notifications.enqueue([a], "operator", notice, t0 + 1);
    await repos.notifications.settle(defined(first).id, {
      at: t0,
      attempts: 1,
      failure: refused,
      nextAttemptAt: t0 + 30_000,
      status: "pending",
    });
    expect(await repos.notifications.nextDueAt()).toBe(t0 + 30_000);
  });

  test("due answers at most the limit, earliest first, and leaves out the busy channels", async () => {
    const repos = await repositories();
    const { a, b } = await twoChannels(repos);
    await repos.notifications.enqueue([b], "operator", notice, t0);
    await repos.notifications.enqueue([a], "operator", notice, t0 + 1);
    const both = await repos.notifications.due(t0 + 1, 4, []);
    expect(both.map(laneOf)).toEqual([b, a]);
    const one = await repos.notifications.due(t0 + 1, 1, []);
    expect(one.map(laneOf)).toEqual([b]);
    const free = await repos.notifications.due(t0 + 1, 4, [b]);
    expect(free.map(laneOf)).toEqual([a]);
  });

  test("settling records a send, a retry with its failure and next time, and a failure for good", async () => {
    const repos = await repositories();
    const { a } = await twoChannels(repos);
    const [one, two, three] = await repos.notifications.enqueue(
      [a, a, a],
      "operator",
      notice,
      t0
    );
    expect(
      await repos.notifications.settle(one?.id ?? "", {
        at: t0 + 10,
        attempts: 1,
        status: "sent",
      })
    ).toBe(true);
    await repos.notifications.settle(two?.id ?? "", {
      at: t0,
      attempts: 2,
      failure: refused,
      nextAttemptAt: t0 + 150_000,
      status: "pending",
    });
    await repos.notifications.settle(three?.id ?? "", {
      at: t0 + 20,
      attempts: 4,
      failure: refused,
      status: "failed",
    });
    const byId = new Map(
      (await repos.notifications.recent(a, 10)).map((each) => [each.id, each])
    );
    expect(byId.get(one?.id ?? "")).toMatchObject({
      attempts: 1,
      failure: undefined,
      finishedAt: t0 + 10,
      nextAttemptAt: undefined,
      status: "sent",
    });
    expect(byId.get(two?.id ?? "")).toMatchObject({
      attempts: 2,
      failure: refused,
      finishedAt: undefined,
      nextAttemptAt: t0 + 150_000,
      status: "pending",
    });
    expect(byId.get(three?.id ?? "")).toMatchObject({
      attempts: 4,
      failure: refused,
      finishedAt: t0 + 20,
      nextAttemptAt: undefined,
      status: "failed",
    });
    expect(await repos.notifications.nextDueAt()).toBe(t0 + 150_000);
    expect(
      await repos.notifications.settle("gone", {
        at: t0,
        attempts: 1,
        status: "sent",
      })
    ).toBe(false);
  });

  test("the failure is stored as its reason code with its parameters and text", async () => {
    const repos = await repositories();
    const { a } = await twoChannels(repos);
    const [one] = await repos.notifications.enqueue(
      [a],
      "operator",
      notice,
      t0
    );
    await repos.notifications.settle(one?.id ?? "", {
      at: t0,
      attempts: 4,
      failure: refused,
      status: "failed",
    });
    const [row] = await runSql(
      repos.location,
      "SELECT reason, status, kind FROM notifications"
    );
    expect(row).toEqual({
      kind: "operator",
      reason: reasons.connection_refused,
      status: "failed",
    });
  });

  test("a finished test send is recorded without ever being pending", async () => {
    const repos = await repositories();
    const { a } = await twoChannels(repos);
    const recorded = await repos.notifications.record({
      channelId: a,
      kind: "test",
      payload: notice,
      queuedAt: t0,
      settlement: { at: t0 + 80, attempts: 1, status: "sent" },
    });
    expect(recorded).toMatchObject({
      attempts: 1,
      finishedAt: t0 + 80,
      kind: "test",
      queuedAt: t0,
      status: "sent",
    });
    expect(await repos.notifications.nextDueAt()).toBeUndefined();
    expect(await repos.notifications.due(t0 + 1000, 4, [])).toEqual([]);
  });

  test("recent sends are newest first, and each channel's newest is its latest", async () => {
    const repos = await repositories();
    const { a, b } = await twoChannels(repos);
    await repos.notifications.enqueue([a], "operator", notice, t0);
    const [newer] = await repos.notifications.enqueue(
      [a],
      "operator",
      notice,
      t0 + 1
    );
    const [onlyB] = await repos.notifications.enqueue(
      [b],
      "operator",
      notice,
      t0 + 2
    );
    const recent = await repos.notifications.recent(a, 10);
    expect(recent.map((each) => each.queuedAt)).toEqual([t0 + 1, t0]);
    expect(await repos.notifications.recent(a, 1)).toEqual([
      defined(recent[0]),
    ]);
    const latest = await repos.notifications.latest();
    expect(latest.get(a)?.id).toBe(newer?.id);
    expect(latest.get(b)?.id).toBe(onlyB?.id);
    expect(latest.size).toBe(2);
  });

  test("many sends after one about another channel: pruning keeps the one that says what was told", async () => {
    const repos = await repositories();
    const { a, b } = await twoChannels(repos);
    const about: NotificationPayload = {
      data: { channel: { id: b, name: "b" } },
      timestamp: new Date(t0).toISOString(),
      type: "channel.recovered",
    };
    for (const [at, payload] of [
      about,
      about,
      notice,
      notice,
      down,
    ].entries()) {
      // biome-ignore lint/performance/noAwaitInLoops: each send is recorded after the one before it
      await repos.notifications.record({
        channelId: a,
        kind: "operator",
        payload,
        queuedAt: t0 + at,
        settlement: { at: t0 + at, attempts: 1, status: "sent" },
      });
    }
    expect(await repos.notifications.prune(a, 1)).toBe(3);
    expect(
      (await repos.notifications.recent(a, 10)).map((each) => each.queuedAt)
    ).toEqual([t0 + 4, t0 + 1]);
  });

  test("a notification waiting behind a failed one: the channel's latest is the failed one", async () => {
    const repos = await repositories();
    const { a } = await twoChannels(repos);
    const [failed] = await repos.notifications.enqueue(
      [a],
      "operator",
      notice,
      t0
    );
    await repos.notifications.settle(defined(failed).id, {
      at: t0,
      attempts: 4,
      failure: refused,
      status: "failed",
    });
    await repos.notifications.enqueue([a], "operator", notice, t0 + 1);
    expect((await repos.notifications.latest()).get(a)).toMatchObject({
      id: failed?.id,
      status: "failed",
    });
  });

  test("the backlog: each channel's failures, and the oldest one still waiting", async () => {
    const repos = await repositories();
    expect(await repos.notifications.backlog(t0)).toEqual({
      channels: [],
      oldestPendingAt: undefined,
    });
    const { a, b } = await twoChannels(repos);
    for (const status of ["failed", "sent", "failed"] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: each send is recorded after the one before it
      await repos.notifications.record({
        channelId: a,
        kind: "operator",
        payload: notice,
        queuedAt: t0,
        settlement:
          status === "sent"
            ? { at: t0, attempts: 1, status }
            : { at: t0, attempts: 4, failure: refused, status },
      });
    }
    await repos.notifications.enqueue([a, b], "operator", notice, t0 + 2000);
    await repos.notifications.enqueue([b], "operator", notice, t0 + 1000);
    const { channels, oldestPendingAt } = await repos.notifications.backlog(t0);
    expect(oldestPendingAt).toBe(t0 + 1000);
    expect(channels.toSorted((x, y) => x.name.localeCompare(y.name))).toEqual([
      { failed: 2, id: a, name: "a" },
      { failed: 0, id: b, name: "b" },
    ]);
  });

  test("the backlog of one that stepped aside: as old as its first refusal, and failed", async () => {
    const repos = await repositories();
    const { a } = await twoChannels(repos);
    const [queued] = await repos.notifications.enqueue(
      [a],
      "operator",
      notice,
      t0
    );
    const refuse = (after: number, next: number, behind: boolean) =>
      repos.notifications.settle(defined(queued).id, {
        at: t0 + after,
        attempts: 1,
        behind,
        failure: refused,
        nextAttemptAt: t0 + next,
        status: "pending",
      });
    const backlog = async (spentBefore: number) => {
      const { channels, oldestPendingAt } =
        await repos.notifications.backlog(spentBefore);
      return [channels.find(({ id }) => id === a)?.failed, oldestPendingAt];
    };
    await refuse(10, 30_000, false);
    expect(await backlog(t0)).toEqual([0, t0]);
    // Refused for as long as four attempts take, whatever its own count says.
    expect(await backlog(t0 + 10)).toEqual([1, t0]);
    await refuse(750_000, 4_350_000, true);
    expect(await backlog(t0)).toEqual([1, t0 + 10]);
    // The clock set back an hour: it is refused from now on, not from a time ahead.
    const back = t0 - 3_600_000;
    await repos.notifications.pullBack(back, back + 1, back + 3_600_000);
    expect(await backlog(back)).toEqual([1, back]);
  });

  test("many messages about other channels: a channel's own sends are still all kept", async () => {
    const repos = await repositories();
    const { a, b } = await twoChannels(repos);
    const about: NotificationPayload = {
      data: { channel: { id: b, name: "b" } },
      timestamp: new Date(t0).toISOString(),
      type: "channel.recovered",
    };
    for (const payload of [notice, about, about]) {
      // biome-ignore lint/performance/noAwaitInLoops: each send is recorded after the one before it
      await repos.notifications.record({
        channelId: a,
        kind: "operator",
        payload,
        queuedAt: t0,
        settlement: { at: t0, attempts: 1, status: "sent" },
      });
    }
    const isCut = async (keep: number) =>
      (await repos.notifications.ofOutage("m1", t0, keep)).isCut;
    expect(await isCut(2)).toBe(false);
    expect(await isCut(1)).toBe(true);
  });

  test("pruning keeps the newest finished notifications and every pending one", async () => {
    const repos = await repositories();
    const { a, b } = await twoChannels(repos);
    for (let n = 0; n < 5; n += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each send is recorded after the one before it
      await repos.notifications.record({
        channelId: a,
        kind: "test",
        payload: notice,
        queuedAt: t0 + n,
        settlement: { at: t0 + n, attempts: 1, status: "sent" },
      });
    }
    await repos.notifications.enqueue([a], "operator", notice, t0 - 1);
    await repos.notifications.record({
      channelId: b,
      kind: "test",
      payload: notice,
      queuedAt: t0,
      settlement: { at: t0, attempts: 1, status: "sent" },
    });
    expect(await repos.notifications.prune(a, 2)).toBe(3);
    const left = await repos.notifications.recent(a, 10);
    expect(left.map((each) => [each.status, each.queuedAt])).toEqual([
      ["sent", t0 + 4],
      ["sent", t0 + 3],
      ["pending", t0 - 1],
    ]);
    expect(await repos.notifications.recent(b, 10)).toHaveLength(1);
  });

  test("a stored notification this version cannot read is named", async () => {
    const repos = await repositories();
    const { a } = await twoChannels(repos);
    const [one] = await repos.notifications.enqueue(
      [a],
      "operator",
      notice,
      t0
    );
    await runSql(repos.location, "UPDATE notifications SET payload = ?", [
      '{"type": "monitor.paused"}',
    ]);
    await expect(repos.notifications.recent(a, 10)).rejects.toBeInstanceOf(
      NotificationShapeError
    );
    await expect(repos.notifications.due(t0, 4, [])).rejects.toThrow(
      one?.id ?? ""
    );
  });
});

const confirmation: SubscriberPayload = {
  page: { id: "p1", name: "حالة المثال", url: "https://status.example.test" },
  timestamp: "2023-11-14T22:13:20.000Z",
  type: "subscription.confirmation",
};

/** Two confirmed subscriptions of one page, by id. */
async function twoSubscriptions(repos: {
  pages: PagesRepository;
  subscriptions: SubscriptionsRepository;
}) {
  const { id: pageId } = await repos.pages.create({
    customDomain: undefined,
    customization: defaultCustomization,
    isDefault: false,
    published: true,
    locale: "ar",
    slug: "main",
    title: { ar: "main" },
  });
  const request = (address: string) =>
    repos.subscriptions.request({
      address,
      channel: "email",
      credentials: undefined,
      locale: "ar",
      pageId,
      quietSince: t0 - 1,
      requestedAt: t0,
    });
  const x = defined(await request("x@example.test"));
  const y = defined(await request("y@example.test"));
  return { pageId, x: x.id, y: y.id };
}

describe("subscriber notifications in the queue's table", () => {
  test("queues one pending subscriber notification per subscription with its payload, due when asked", async () => {
    const repos = await repositories();
    const { x, y } = await twoSubscriptions(repos);
    const queued = await repos.notifications.enqueueSubscribers(
      [x, y],
      confirmation,
      t0
    );
    expect(queued.map(laneOf)).toEqual([x, y]);
    expect(queued[0]).toMatchObject({
      attempts: 0,
      kind: "subscriber",
      nextAttemptAt: t0,
      payload: confirmation,
      queuedAt: t0,
      status: "pending",
      subscriptionId: x,
    });
    expect(await repos.notifications.nextDueAt()).toBe(t0);
    const due = await repos.notifications.due(t0, 4, []);
    expect(due).toEqual(queued.map((each) => ({ ...each, behind: false })));
    expect(
      await repos.notifications.enqueueSubscribers([], confirmation, t0)
    ).toEqual([]);
  });

  test("a channel's due notification goes before subscriber ones due earlier, so the operator's alerts never wait behind subscribers", async () => {
    const repos = await repositories();
    const { x, y } = await twoSubscriptions(repos);
    const { a } = await twoChannels(repos);
    await repos.notifications.enqueueSubscribers([x, y], confirmation, t0);
    await repos.notifications.enqueue([a], "operator", notice, t0 + 1);
    expect((await repos.notifications.due(t0 + 1, 1, [])).map(laneOf)).toEqual([
      a,
    ]);
  });

  test("a busy subscription is left out and another subscription is not", async () => {
    const repos = await repositories();
    const { x, y } = await twoSubscriptions(repos);
    await repos.notifications.enqueueSubscribers([x, y], confirmation, t0);
    expect((await repos.notifications.due(t0, 4, [x])).map(laneOf)).toEqual([
      y,
    ]);
  });

  test("a subscription is a lane of its own: its oldest pending notification goes first, and a busy one is left out beside the channels", async () => {
    const repos = await repositories();
    const { x, y } = await twoSubscriptions(repos);
    const { a } = await twoChannels(repos);
    const [first] = await repos.notifications.enqueueSubscribers(
      [x],
      confirmation,
      t0
    );
    await repos.notifications.enqueueSubscribers([x], confirmation, t0 + 1);
    await repos.notifications.enqueueSubscribers([y], confirmation, t0 + 2);
    await repos.notifications.enqueue([a], "operator", notice, t0 + 3);
    await repos.notifications.settle(defined(first).id, {
      at: t0,
      attempts: 1,
      failure: refused,
      nextAttemptAt: t0 + 30_000,
      status: "pending",
    });
    // The channel's goes first, whatever its time; x waits behind its own retry.
    expect((await repos.notifications.due(t0 + 10, 4, [])).map(laneOf)).toEqual(
      [a, y]
    );
    expect(
      (await repos.notifications.due(t0 + 10, 4, [y])).map(laneOf)
    ).toEqual([a]);
    expect(await repos.notifications.nextDueAt()).toBe(t0 + 2);
  });

  test("the channels' reads never see a subscriber notification", async () => {
    const repos = await repositories();
    const { x } = await twoSubscriptions(repos);
    const { a } = await twoChannels(repos);
    await repos.notifications.enqueueSubscribers([x], confirmation, t0);
    await repos.notifications.enqueue([a], "operator", notice, t0 - 1);
    const latest = await repos.notifications.latest();
    expect([...latest.keys()]).toEqual([a]);
    expect(await repos.notifications.recent(a, 10)).toHaveLength(1);
  });

  test("each subscription's last finished send, and pruning to a subscription's newest finished ones", async () => {
    const repos = await repositories();
    const { x, y } = await twoSubscriptions(repos);
    const queued = await Promise.all(
      [0, 1, 2].map((n) =>
        repos.notifications.enqueueSubscribers([x], confirmation, t0 + n)
      )
    );
    for (const [n, [each]] of queued.entries()) {
      // biome-ignore lint/performance/noAwaitInLoops: each settles after the one before it
      await repos.notifications.settle(defined(each).id, {
        at: t0 + 10 + n,
        attempts: 1,
        status: "sent",
      });
    }
    await repos.notifications.enqueueSubscribers([x], confirmation, t0 + 5);
    await repos.notifications.enqueueSubscribers([y], confirmation, t0 + 6);
    const last = await repos.notifications.lastSends([x, y]);
    expect(last.get(x)).toMatchObject({ finishedAt: t0 + 12, status: "sent" });
    expect(last.has(y)).toBe(false);
    expect(await repos.notifications.prune(x, 1)).toBe(2);
    const left = await runSql(
      repos.location,
      "SELECT status, queued_at FROM notifications WHERE subscription_id = ? ORDER BY queued_at",
      [x]
    );
    expect(left.map((row) => [row.status, Number(row.queued_at)])).toEqual([
      ["sent", t0 + 2],
      ["pending", t0 + 5],
    ]);
  });

  test("a subscription's last send is its pending notification once an attempt has failed, and not before the first attempt", async () => {
    const repos = await repositories();
    const { x, y } = await twoSubscriptions(repos);
    const [tried] = await repos.notifications.enqueueSubscribers(
      [x],
      confirmation,
      t0
    );
    await repos.notifications.enqueueSubscribers([y], confirmation, t0);
    await repos.notifications.settle(tried?.id ?? "", {
      at: t0,
      attempts: 1,
      failure: refused,
      nextAttemptAt: t0 + 30_000,
      status: "pending",
    });
    const last = await repos.notifications.lastSends([x, y]);
    expect(last.get(x)).toMatchObject({
      attempts: 1,
      failure: refused,
      status: "pending",
    });
    expect(last.has(y)).toBe(false);
  });

  test("a failing retry is a subscription's last send even after an older one was sent", async () => {
    const repos = await repositories();
    const { x } = await twoSubscriptions(repos);
    const [newer] = await repos.notifications.enqueueSubscribers(
      [x],
      confirmation,
      t0 + 1
    );
    const [older] = await repos.notifications.enqueueSubscribers(
      [x],
      confirmation,
      t0
    );
    await repos.notifications.settle(older?.id ?? "", {
      at: t0 + 2,
      attempts: 1,
      status: "sent",
    });
    await repos.notifications.settle(newer?.id ?? "", {
      at: t0,
      attempts: 1,
      failure: refused,
      nextAttemptAt: t0 + 30_000,
      status: "pending",
    });
    const last = await repos.notifications.lastSends([x]);
    expect(last.get(x)).toMatchObject({ id: newer?.id, status: "pending" });
  });

  test("of two notifications queued at the same moment, the one with the greater id is a subscription's last send, whatever order the rows come back in", async () => {
    const repos = await repositories();
    const { x } = await twoSubscriptions(repos);
    const [retrying] = await repos.notifications.enqueueSubscribers(
      [x],
      confirmation,
      t0
    );
    const [sent] = await repos.notifications.enqueueSubscribers(
      [x],
      confirmation,
      t0
    );
    await repos.notifications.settle(retrying?.id ?? "", {
      at: t0,
      attempts: 1,
      failure: refused,
      nextAttemptAt: t0 + 30_000,
      status: "pending",
    });
    await repos.notifications.settle(sent?.id ?? "", {
      at: t0 + 1,
      attempts: 1,
      status: "sent",
    });
    // The retrying row is stored first and has the greater id, so a read that ranks by storage order alone picks the sent one.
    await runSql(
      repos.location,
      "UPDATE notifications SET id = ? WHERE id = ?",
      ["zzz-retrying", retrying?.id ?? ""]
    );
    await runSql(
      repos.location,
      "UPDATE notifications SET id = ? WHERE id = ?",
      ["aaa-sent", sent?.id ?? ""]
    );
    const last = await repos.notifications.lastSends([x]);
    expect(last.get(x)).toMatchObject({
      id: "zzz-retrying",
      status: "pending",
    });
  });

  test("dropping deletes a notification that will never go", async () => {
    const repos = await repositories();
    const { x } = await twoSubscriptions(repos);
    const [one] = await repos.notifications.enqueueSubscribers(
      [x],
      confirmation,
      t0
    );
    await repos.notifications.drop(defined(one).id);
    expect(await repos.notifications.due(t0, 4, [])).toEqual([]);
    expect(await repos.notifications.nextDueAt()).toBeUndefined();
  });

  test("a subscription removed takes its notifications with it", async () => {
    const repos = await repositories();
    const { pageId, x } = await twoSubscriptions(repos);
    await repos.notifications.enqueueSubscribers([x], confirmation, t0);
    await repos.subscriptions.remove(pageId, x);
    expect(await repos.notifications.due(t0, 4, [])).toEqual([]);
  });

  test("the database refuses a notification for both a channel and a subscription, or for neither", async () => {
    const repos = await repositories();
    const { x } = await twoSubscriptions(repos);
    const { a } = await twoChannels(repos);
    const insert = (
      id: string,
      channel: string | null,
      subscription: string | null
    ) =>
      runSql(
        repos.location,
        `INSERT INTO notifications (id, channel_id, subscription_id, kind, payload, status, attempts, queued_at) VALUES (?, ${channel === null ? "NULL" : "?"}, ${subscription === null ? "NULL" : "?"}, 'operator', '{}', 'pending', 0, 0)`,
        [
          id,
          ...(channel === null ? [] : [channel]),
          ...(subscription === null ? [] : [subscription]),
        ]
      );
    await expect(insert("both", a, x)).rejects.toThrow();
    await expect(insert("neither", null, null)).rejects.toThrow();
  });

  test("a stored subscriber payload this version cannot read is named", async () => {
    const repos = await repositories();
    const { x } = await twoSubscriptions(repos);
    const [one] = await repos.notifications.enqueueSubscribers(
      [x],
      confirmation,
      t0
    );
    await runSql(repos.location, "UPDATE notifications SET payload = ?", [
      '{"type": "incident.deleted"}',
    ]);
    await expect(repos.notifications.due(t0, 4, [])).rejects.toThrow(
      defined(one).id
    );
  });
});

describe("many subscribers at once", () => {
  test("an event queued for six thousand subscriptions is written whole, in batches under both backends' limit of 65,535 parameters a statement, and read back", async () => {
    const repos = await repositories();
    const { pageId } = await twoSubscriptions(repos);
    const ids = Array.from({ length: 6000 }, (_, n) => `many-${n}`);
    await runSql(
      repos.location,
      `INSERT INTO subscriptions (id, page_id, channel, address, locale, token, status, requested_at, created_at) VALUES ${ids
        .map(
          (id) =>
            `('${id}', '${pageId}', 'email', '${id}@example.test', 'ar', '${id}', 'confirmed', 0, 0)`
        )
        .join(", ")}`
    );
    const queued = await repos.notifications.enqueueSubscribers(
      ids,
      confirmation,
      t0
    );
    expect(queued).toHaveLength(6000);
    const [count] = await runSql(
      repos.location,
      "SELECT COUNT(*) AS n FROM notifications WHERE subscription_id IS NOT NULL"
    );
    expect(Number(count?.n)).toBe(6000);
    await runSql(
      repos.location,
      "UPDATE notifications SET status = 'sent', finished_at = 1, next_attempt_at = NULL, attempts = 1"
    );
    expect((await repos.notifications.lastSends(ids)).size).toBe(6000);
  });
});

/** The down notification's reminder, and the end of its outage. */
const reminder: NotificationPayload = {
  ...down,
  data: { ...down.data, downForMs: 1 },
  type: "monitor.reminder",
};
const recovered: Extract<NotificationPayload, { type: "monitor.recovered" }> = {
  data: { downtimeMs: 60_000, monitor: down.data.monitor },
  timestamp: "2023-11-14T22:14:20.000Z",
  type: "monitor.recovered",
};

/** The channel's messages, newest first, with what waits said to be a down or its end. */
const kept = async (notifications: NotificationsRepository, channel: string) =>
  (await notifications.recent(channel, 10)).map(({ payload, status }) => [
    payload.type === "monitor.recovered" && payload.data.down
      ? "both"
      : payload.type,
    status,
  ]);

describe("what waits to tell a channel of a monitor's outage", () => {
  const sent = { at: t0, attempts: 1, status: "sent" } as const;
  const over = {
    at: t0 + 60_000,
    missed: recovered,
    payload: recovered,
    tells: "recovered",
  } as const;
  /** Two channels of one monitor, and what tells them. */
  async function watched() {
    const repos = await repositories();
    const { a, b } = await twoChannels(repos);
    await watchedBy(repos.location, a, ["m1"]);
    await watchedBy(repos.location, b, ["m1"]);
    const run = executor(defined(open).connection);
    return {
      ...repos,
      a,
      b,
      enqueue: (payload: NotificationPayload, at: number, to = [a, b]) =>
        repos.notifications.enqueue(to, "operator", payload, at),
      run,
      says: (owed: Owed) => run.transaction((tx) => tell(tx, "m1", owed)),
      take: async (channel: string) => {
        const [first] = await repos.notifications.due(t0 + 3_600_000, 1, [
          channel === a ? b : a,
        ]);
        expect(first && laneOf(first)).toBe(channel);
        await repos.notifications.settle(defined(first).id, sent);
      },
    };
  }

  test("a newer one: it takes the older one's place in the line, under an id of its own", async () => {
    const { a, enqueue, notifications } = await watched();
    const [older] = await enqueue(down, t0, [a]);
    await notifications.enqueue([a], "operator", failing("b"), t0 + 1);
    const [newer] = await enqueue(down, t0 + 2, [a]);
    expect(newer?.id).not.toBe(defined(older).id);
    expect(await kept(notifications, a)).toEqual([
      ["channel.failing", "pending"],
      ["monitor.down", "pending"],
    ]);
    const [next] = await notifications.due(t0 + 2, 1, []);
    expect(next?.id).toBe(defined(newer).id);
  });

  test("a reminder: only where the down was taken, in place of the reminder before it", async () => {
    const { a, b, enqueue, notifications, says, take } = await watched();
    await enqueue(down, t0);
    await take(a);
    await enqueue(reminder, t0 + 1);
    await enqueue(reminder, t0 + 2);
    expect(await kept(notifications, a)).toEqual([
      ["monitor.reminder", "pending"],
      ["monitor.down", "sent"],
    ]);
    expect(await kept(notifications, b)).toEqual([["monitor.down", "pending"]]);
    // Told of the outage before, and not of this one yet.
    await says({ at: t0 + 3, payload: down, tells: "down" });
    await enqueue(reminder, t0 + 4);
    expect((await kept(notifications, a))[0]).toEqual([
      "monitor.down",
      "pending",
    ]);
  });

  test("a reminder on a channel given to the monitor while it was down: nothing", async () => {
    const { a, enqueue, notifications } = await watched();
    await enqueue(reminder, t0);
    expect(await kept(notifications, a)).toEqual([]);
  });

  test("the end of an outage: recovered where the down was taken, one for both where it waits, once", async () => {
    const { a, b, enqueue, notifications, says, take } = await watched();
    await enqueue(down, t0);
    await take(a);
    await enqueue(reminder, t0 + 1);
    // It names the monitor and its down, and tells of neither.
    await notifications.enqueue([b], "operator", failing(a), t0 + 2);
    await says(over);
    await says(over);
    expect(await kept(notifications, a)).toEqual([
      ["monitor.recovered", "pending"],
      ["monitor.down", "sent"],
    ]);
    expect(await kept(notifications, b)).toEqual([
      ["channel.failing", "pending"],
      ["both", "pending"],
    ]);
    expect((await notifications.recent(b, 2))[1]?.payload).toEqual({
      ...recovered,
      data: { ...recovered.data, down: { reason: "timeout" } },
    });
    await take(a);
    await take(b);
    await says(over);
    expect(await kept(notifications, a)).toHaveLength(2);
    expect(await kept(notifications, b)).toHaveLength(2);
  });

  test("the end under a notification hold: nothing waits, and nothing is owed after it", async () => {
    const { a, b, enqueue, notifications, says, take } = await watched();
    await enqueue(down, t0);
    await take(a);
    await says({ ...over, missed: undefined, payload: undefined });
    await says(over);
    expect(await kept(notifications, a)).toEqual([["monitor.down", "sent"]]);
    expect(await kept(notifications, b)).toEqual([]);
  });

  test("a channel that takes Recovered alone: the end of an outage it was not told of", async () => {
    const { a, location, notifications, says } = await watched();
    await runSql(location, "UPDATE channels SET events = ? WHERE id = ?", [
      '["recovered"]',
      a,
    ]);
    await says({ at: t0, payload: down, tells: "down" });
    expect(await kept(notifications, a)).toEqual([]);
    await says(over);
    expect(await kept(notifications, a)).toEqual([
      ["monitor.recovered", "pending"],
    ]);
  });

  test("an end is taken while a newer down took its place: the down still goes", async () => {
    const { a, enqueue, notifications, says, take } = await watched();
    await enqueue(down, t0, [a]);
    await take(a);
    await says(over);
    const [end] = await notifications.recent(a, 1);
    await says({ at: t0 + 70_000, payload: down, tells: "down" });
    expect(await notifications.settle(defined(end).id, sent)).toBe(false);
    expect((await kept(notifications, a))[0]).toEqual([
      "monitor.down",
      "pending",
    ]);
  });

  test("a message this version cannot read: the next down takes its place, and a pause takes it back", async () => {
    const { a, enqueue, location, notifications, run, says } = await watched();
    const damage = () =>
      runSql(
        location,
        "UPDATE notifications SET payload = '{}' WHERE status = 'pending'"
      );
    await enqueue(down, t0, [a]);
    await damage();
    await says({ at: t0 + 1, payload: down, tells: "down" });
    expect(await kept(notifications, a)).toEqual([["monitor.down", "pending"]]);
    await damage();
    await run.transaction((tx) => forget(tx, ["m1"], new Set(["m1"])));
    expect(await kept(notifications, a)).toEqual([]);
  });

  test("a message refused before a newer one takes its place: behind another's that waits, else in its place", async () => {
    const { a, b, enqueue, notifications } = await watched();
    await enqueue(down, t0);
    for (const channel of [a, b]) {
      // biome-ignore lint/performance/noAwaitInLoops: one channel after the other
      const [row] = await notifications.recent(channel, 1);
      await notifications.settle(defined(row).id, {
        at: t0 + 10,
        attempts: 1,
        failure: refused,
        nextAttemptAt: t0 + 30_000,
        status: "pending",
      });
    }
    await notifications.enqueue([a], "operator", failing(b), t0 + 20);
    await enqueue(down, t0 + 30);
    const firstOf = async (channel: string) =>
      (await notifications.recent(channel, 5)).at(-1);
    expect(await firstOf(a)).toMatchObject({
      payload: { type: "channel.failing" },
    });
    expect(await firstOf(b)).toMatchObject({
      attempts: 0,
      failingSince: t0 + 10,
      queuedAt: t0,
    });
  });

  test("an outage acknowledged: its waiting reminder goes, and a down not taken yet stays", async () => {
    const { a, b, enqueue, notifications, run, take } = await watched();
    const outages = outagesRepository(run);
    await outages.open("m1", t0, reasons.timeout);
    await enqueue(down, t0);
    await take(a);
    await enqueue(reminder, t0 + 1);
    expect((await kept(notifications, a))[0]).toEqual([
      "monitor.reminder",
      "pending",
    ]);
    await outages.acknowledge("m1", t0, t0 + 2);
    expect(await kept(notifications, a)).toEqual([["monitor.down", "sent"]]);
    expect(await kept(notifications, b)).toEqual([["monitor.down", "pending"]]);
  });

  test("a pause that ends the outage: nothing is owed to a channel told of it", async () => {
    const { a, enqueue, notifications, run, says, take } = await watched();
    await enqueue(down, t0, [a]);
    await take(a);
    const outages = outagesRepository(run);
    await outages.open("m1", t0, reasons.timeout, () =>
      Promise.resolve({ at: t0, tells: "nothing" })
    );
    await outages.close("m1", t0 + 1);
    await run.transaction((tx) => forget(tx, ["m1"], new Set()));
    expect(await outages.owed("m1")).toMatchObject({ startedAt: t0 });
    await run.transaction((tx) => forget(tx, ["m1"], new Set(["m1"])));
    expect(await outages.owed("m1")).toBeUndefined();
    await says(over);
    expect(await kept(notifications, a)).toEqual([["monitor.down", "sent"]]);
  });

  test("the backlog leaves out what a window holds, refused before it or not", async () => {
    const { a, enqueue, notifications } = await watched();
    await enqueue(down, t0, [a]);
    const backlog = async (held: readonly string[]) => {
      const { channels, oldestPendingAt } = await notifications.backlog(
        t0,
        held
      );
      return [channels.find(({ id }) => id === a)?.failed, oldestPendingAt];
    };
    expect(await backlog([])).toEqual([0, t0]);
    expect(await backlog(["m1"])).toEqual([0, undefined]);
    const [row] = await notifications.recent(a, 1);
    await notifications.settle(defined(row).id, {
      at: t0,
      attempts: 1,
      failure: refused,
      nextAttemptAt: t0 + 30_000,
      status: "pending",
    });
    expect(await backlog([])).toEqual([1, t0]);
    expect(await backlog(["m1"])).toEqual([0, undefined]);
  });

  const slow: NotificationPayload = {
    data: {
      limitMs: 1,
      monitor: down.data.monitor,
      observedMs: 2,
      reason: "slow",
    },
    timestamp: new Date(t0).toISOString(),
    type: "monitor.degraded_started",
  };
  const fast: NotificationPayload = {
    data: { monitor: down.data.monitor },
    timestamp: new Date(t0).toISOString(),
    type: "monitor.degraded_ended",
  };

  test("a slow period: its start once, and its end only where the start was taken", async () => {
    const { a, b, notifications, take } = await watched();
    await notifications.tellSlow("m1", true, slow, t0);
    await take(a);
    expect(await notifications.tellSlow("m1", true, slow, t0 + 1)).toEqual({
      isQueued: false,
      isWhole: true,
    });
    await notifications.tellSlow("m1", false, fast, t0 + 2);
    await notifications.tellSlow("m1", false, fast, t0 + 3);
    expect(await kept(notifications, a)).toEqual([
      ["monitor.degraded_ended", "pending"],
      ["monitor.degraded_started", "sent"],
    ]);
    expect(await kept(notifications, b)).toEqual([]);
    // Slow again before the end is taken: the channel still holds the start.
    await notifications.tellSlow("m1", true, slow, t0 + 4);
    expect(await kept(notifications, a)).toEqual([
      ["monitor.degraded_started", "sent"],
    ]);
  });

  test("a slow start that may have arrived, and was then refused: its end goes, and slow again its start", async () => {
    const { a, b, notifications } = await watched();
    await notifications.tellSlow("m1", true, slow, t0);
    await notifications.heardSlow({ channelId: a, payload: slow }, false);
    for (const channel of [a, b]) {
      // biome-ignore lint/performance/noAwaitInLoops: one channel after the other
      const [row] = await notifications.recent(channel, 1);
      await notifications.settle(defined(row).id, {
        at: t0,
        attempts: 1,
        failure: {
          error: undefined,
          params: {
            expected: ["2xx"],
            observed: 503,
            reason: "unexpected_status",
          },
          reason: "unexpected_status",
        },
        nextAttemptAt: t0 + 30_000,
        status: "pending",
      });
    }
    await notifications.tellSlow("m1", false, fast, t0 + 1);
    expect(await kept(notifications, a)).toEqual([
      ["monitor.degraded_ended", "pending"],
    ]);
    expect(await kept(notifications, b)).toEqual([]);
    // Slow again: whether the channel holds the start is not known still, so it goes.
    await notifications.tellSlow("m1", true, slow, t0 + 2);
    expect(await kept(notifications, a)).toEqual([
      ["monitor.degraded_started", "pending"],
    ]);
  });

  test.each([
    { first: slow, isSlow: true, name: "a start", next: fast },
    { first: fast, isSlow: false, name: "an end", next: slow },
  ])(
    "$name on its way as the monitor turns: the other goes once the channel has it",
    async ({ first, isSlow, next }) => {
      const { a, notifications, take } = await watched();
      if (!isSlow) {
        await notifications.tellSlow("m1", true, slow, t0);
        await take(a);
      }
      await notifications.tellSlow("m1", isSlow, first, t0 + 1);
      const [onItsWay] = await notifications.recent(a, 1);
      await notifications.tellSlow("m1", !isSlow, next, t0 + 2);
      const { id } = defined(onItsWay);
      expect(await notifications.settle(id, sent)).toBe(false);
      await notifications.heardSlow({ channelId: a, payload: first }, true);
      expect(
        await notifications.tellSlow("m1", !isSlow, next, t0 + 3)
      ).toMatchObject({ isQueued: true });
      expect((await kept(notifications, a))[0]).toEqual([next.type, "pending"]);
    }
  );

  test("a channel told slow, taken off its monitors and put back: it holds the start still", async () => {
    const { a, notifications, run, take } = await watched();
    const monitors = monitorsRepository(run, () => t0);
    await notifications.tellSlow("m1", true, slow, t0);
    await take(a);
    const putBack = async () => {
      await monitors.removeChannel(["m1"], a);
      await monitors.addChannel(["m1"], a);
    };
    await putBack();
    await notifications.tellSlow("m1", false, fast, t0 + 1);
    expect(await kept(notifications, a)).toEqual([
      ["monitor.degraded_ended", "pending"],
      ["monitor.degraded_started", "sent"],
    ]);
    await take(a);
    await putBack();
    expect(
      await notifications.tellSlow("m1", false, fast, t0 + 2)
    ).toMatchObject({ isQueued: false });
  });

  test("a down one ends a slow period, its start taken or not, and a recovered alone does not", async () => {
    const { a, enqueue, notifications, says, take } = await watched();
    const holdsSlow = async () => {
      await notifications.tellSlow("m1", false, fast, t0 + 50);
      return (await kept(notifications, a)).some(
        ([type]) => type === "monitor.degraded_ended"
      );
    };
    await notifications.tellSlow("m1", true, slow, t0);
    await enqueue(down, t0 + 1, [a]);
    expect(await kept(notifications, a)).toEqual([["monitor.down", "pending"]]);
    await take(a);
    expect(await holdsSlow()).toBe(false);
    // Slow in the good checks of the trouble it was told of.
    await notifications.tellSlow("m1", true, slow, t0 + 2);
    await take(a);
    await says(over);
    await take(a);
    expect(await holdsSlow()).toBe(true);
  });

  test("a slow start waits for the end of a trouble the channel never heard of", async () => {
    const { a, enqueue, notifications, says, take } = await watched();
    await enqueue(down, t0, [a]);
    const heldBack = async (at: number) => {
      const { isWhole } = await notifications.tellSlow("m1", true, slow, at);
      return !isWhole;
    };
    expect(await heldBack(t0 + 1)).toBe(true);
    expect((await kept(notifications, a)).length).toBe(1);
    // The message for both would end it as well, and may step aside behind it.
    await says(over);
    expect(await heldBack(t0 + 2)).toBe(true);
    expect(await kept(notifications, a)).toEqual([["both", "pending"]]);
    await take(a);
    expect(await heldBack(t0 + 3)).toBe(false);
    expect(await kept(notifications, a)).toEqual([
      ["monitor.degraded_started", "pending"],
      ["both", "sent"],
    ]);
  });

  test("a covered monitor's: it waits, and what is queued behind it goes", async () => {
    const { a, enqueue, notifications } = await watched();
    await enqueue(down, t0, [a]);
    await notifications.enqueue([a], "operator", failing("b"), t0 + 1);
    const at = t0 + 2;
    const goes = async (held: readonly string[]) =>
      (await notifications.due(at, 5, [], [], held)).map(
        ({ payload }) => payload.type
      );
    expect(await goes(["m1"])).toEqual(["channel.failing"]);
    expect(await notifications.nextDueAt(["m1"])).toBe(t0 + 1);
    expect(await goes(["m2"])).toEqual(["monitor.down"]);
    expect(await notifications.nextDueAt()).toBe(t0);
  });
});

/** This many notifications of another monitor wait for the channel. */
const waitingFor = (
  location: DatabaseLocation,
  channel: string,
  many: number
) =>
  runSql(
    location,
    `INSERT INTO notifications (id, channel_id, kind, payload, status, attempts, queued_at, next_attempt_at) SELECT 'f' || i, ?, 'operator', ?, 'pending', 0, i, i FROM generate_series(1, ${many}) AS i`,
    [channel, JSON.stringify(down).replace('"m1"', '"m2"')]
  );

/** Resolves once a write lingers over a row it has taken. */
async function holdsRow(location: DatabaseLocation) {
  let lingering: unknown[];
  do {
    // biome-ignore lint/performance/noAwaitInLoops: looks again until one does
    lingering = await runSql(
      location,
      "SELECT 1 FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND datname = current_database()"
    );
  } while (lingering.length === 0);
}

/** Each message and each pair of the channel a write has taken is held for a while, so two writes always meet. */
async function lingerOver(location: DatabaseLocation, channel: string) {
  await runSql(location, "ANALYZE notifications");
  await runSql(
    location,
    "CREATE FUNCTION linger() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(0.15); IF TG_OP = ''DELETE'' THEN RETURN OLD; END IF; RETURN NEW; END'"
  );
  for (const table of ["notifications", "monitor_channels"]) {
    // biome-ignore lint/performance/noAwaitInLoops: one table after the other
    await runSql(
      location,
      `CREATE TRIGGER linger BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW WHEN (OLD.channel_id = '${channel}') EXECUTE FUNCTION linger()`
    );
  }
}

// SQLite has one writer at a time, so only Postgres can show who waits for whom. The rows make it leave the index, which would give both writes one order.
describe.if(fixtureBackend() === "postgres")(
  "writes that meet in the queue, among many notifications that wait",
  () => {
    /** Four monitors down, each with a down that waits for the channel: the later the monitor, the lower the id of what waits for it. */
    async function fourDown() {
      const repos = await repositories();
      const { a, b } = await twoChannels(repos);
      const { location } = repos;
      const run = executor(defined(open).connection);
      const monitors = monitorsRepository(run, () => t0);
      const ids: string[] = [];
      for (const name of ["one", "two", "three", "four"]) {
        // biome-ignore lint/performance/noAwaitInLoops: created in order
        ids.push((await monitors.create({ ...site, channels: [a], name })).id);
      }
      await waitingFor(location, b, 5000);
      const waits = (index: number) => `w${9 - index}`;
      for (const [index, id] of ids.entries()) {
        const payload = JSON.stringify(down).replace('"m1"', `"${id}"`);
        // biome-ignore lint/performance/noAwaitInLoops: one row after another
        await runSql(
          location,
          "INSERT INTO notifications (id, channel_id, kind, payload, status, attempts, queued_at, next_attempt_at, monitor_id, topic) VALUES (?, ?, 'operator', ?, 'pending', 0, ?, ?, ?, 'down')",
          [waits(index), a, payload, t0, t0, id]
        );
      }
      await lingerOver(location, a);
      const over = (index: number) => {
        const id = ids[index] ?? "";
        const { data } = recovered;
        const end = {
          ...recovered,
          data: { ...data, monitor: { ...data.monitor, id } },
        };
        return run.transaction((tx) =>
          tell(tx, id, {
            at: t0 + 60_000,
            missed: end,
            payload: end,
            tells: "recovered",
          })
        );
      };
      const taken = (index: number) =>
        repos.notifications.settle(waits(index), {
          at: t0 + 40_000,
          attempts: 1,
          status: "sent",
        });
      return { ...repos, a, ids, monitors, over, run, taken };
    }
    type Four = Awaited<ReturnType<typeof fourDown>>;
    const all = (met: readonly PromiseSettledResult<unknown>[]) =>
      met.map((each) =>
        each.status === "rejected" ? String(each.reason) : "landed"
      );

    const writes: [title: string, write: (four: Four) => Promise<unknown>][] = [
      ["a down is stored as sent", ({ taken }) => taken(0)],
      [
        "the channel answers again",
        ({ a, notifications }) => notifications.hurry(a, t0 - 1),
      ],
      ["the channel is deleted", ({ a, channels }) => channels.remove(a)],
      [
        "the clock is set back",
        ({ notifications }) =>
          notifications.pullBack(
            t0 - 7_200_000,
            t0 - 7_100_000,
            t0 - 3_600_000
          ),
      ],
      [
        "the channel is taken off them",
        ({ a, ids, monitors }) => monitors.removeChannel(ids, a),
      ],
    ];
    test.each(writes)(
      "four monitors are paused as %s: both land, and none waits",
      async (_, write) => {
        const four = await fourDown();
        const met = await Promise.allSettled([
          four.monitors.pause(four.ids),
          holdsRow(four.location).then(async () => {
            await write(four);
          }),
        ]);
        expect(all(met)).toEqual(["landed", "landed"]);
        expect(
          (await four.notifications.recent(four.a, 10)).filter(
            ({ status }) => status === "pending"
          )
        ).toEqual([]);
      }
    );
    test.each(writes)("an outage ends as %s: both land", async (_, write) => {
      const four = await fourDown();
      const met = await Promise.allSettled([
        four.over(0),
        holdsRow(four.location).then(async () => {
          await write(four);
        }),
      ]);
      expect(all(met)).toEqual(["landed", "landed"]);
    });

    const deletions: [
      title: string,
      remove: (four: Four, id: string) => Promise<unknown>,
    ][] = [
      ["by hand", ({ monitors }, id) => monitors.remove([id])],
      [
        "by a file",
        ({ monitors }, id) =>
          monitors.applyManaged({
            create: [],
            remove: [{ id, seenAt: t0 }],
            update: [],
          }),
      ],
    ];
    test.each(deletions)(
      "a monitor is deleted %s as its outage opens, and one as its outage ends: no deadlock",
      async (_, remove) => {
        const four = await fourDown();
        const [opens = "", ends = ""] = four.ids;
        const outages = outagesRepository(four.run);
        const now = t0 + 1;
        await outages.open(ends, now, reasons.timeout);
        const owes = () =>
          Promise.resolve({
            at: now,
            payload: undefined,
            tells: "down",
          } as const);
        const met = await Promise.allSettled([
          remove(four, opens),
          holdsRow(four.location).then(() =>
            outages.open(opens, now, reasons.timeout, owes)
          ),
        ]);
        const later = await Promise.allSettled([
          remove(four, ends),
          holdsRow(four.location).then(() =>
            outages.close(ends, now + 1, owes)
          ),
        ]);
        const [first, opening] = met;
        expect(all([first, ...later])).toEqual(["landed", "landed", "landed"]);
        // The outage of a monitor that is gone has nowhere to go.
        expect(
          String(opening.status === "rejected" && opening.reason.cause)
        ).toContain("foreign key");
      }
    );

    test("deliveries, recoveries and a pause of the same monitors at once: all land", async () => {
      const four = await fourDown();
      const { ids, monitors, over, taken } = four;
      const met = await Promise.allSettled([
        taken(0),
        over(0),
        taken(2),
        over(3),
        monitors.pause(ids),
        over(1),
        taken(3),
      ]);
      expect(all(met)).toEqual(Array.from({ length: 7 }, () => "landed"));
      const downs = (await four.notifications.recent(four.a, 20)).filter(
        ({ payload, status }) =>
          status === "pending" && payload.type === "monitor.down"
      );
      expect(downs).toEqual([]);
    });
  }
);

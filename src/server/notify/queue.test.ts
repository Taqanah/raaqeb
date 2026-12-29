import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { encrypt } from "@/server/boot/installkey.ts";
import { timeZone } from "@/server/settings/clock.ts";
import { notificationHold } from "@/server/settings/hold.ts";
import {
  landingAfterRead,
  runSql,
  scratchDatabase,
  watchedBy,
} from "@/server/storage/fixture.ts";
import {
  type DatabaseLocation,
  openStorage,
  type Storage,
} from "@/server/storage/storage.ts";
import type { Monitor, MonitorEventKind } from "@/shared/schemas/monitor.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import { defaultCustomization } from "@/shared/schemas/page.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import type { SubscriberPayload } from "@/shared/schemas/subscription.ts";
import type { DeliverIo } from "./channel.ts";
import { createChannel, editChannel } from "./channels.ts";
import type { HostLookup } from "./destination.ts";
import { bodyText, fakeSmtp, parse } from "./fixture.ts";
import {
  createNotificationQueue,
  deliveriesInFlight,
  type NotificationQueue,
  nextAttemptAt,
  type QueueStorage,
  retryDelaysMs,
  sendsKept,
} from "./queue.ts";
import { newSigningSecret } from "./webhook.ts";

const key = await scratchInstallKey();
const t0 = 1_758_794_400_000;

let open:
  | {
      storage: Storage;
      cleanup: () => Promise<void>;
      location: DatabaseLocation;
    }
  | undefined;

const sampleMonitor: Monitor = {
  channels: [],
  config: { host: "example.test", port: 443, type: "tcp" },
  createdAt: 0,
  events: [],
  id: "m1",
  intervalMs: 60_000,
  name: "الموقع",
  paused: false,
  retries: 0,
  tags: [],
  target: "example.test:443",
  timeoutMs: 5000,
  updatedAt: 0,
};

async function storage(): Promise<Storage> {
  const scratch = await scratchDatabase();
  const opened = await openStorage(scratch.location);
  if (!opened.ok) {
    throw new Error(opened.message);
  }
  open = {
    cleanup: scratch.cleanup,
    location: scratch.location,
    storage: opened.storage,
  };
  return opened.storage;
}

async function closeOpen(): Promise<void> {
  if (open) {
    await open.storage.close();
    await open.cleanup();
    open = undefined;
  }
}

afterEach(closeOpen);

const monitor = {
  checkType: "http" as const,
  id: "m1",
  name: "الموقع",
  target: "https://example.test/",
};
const down: Extract<NotificationPayload, { type: "monitor.down" }> = {
  data: {
    monitor,
    reason: "timeout",
  },
  timestamp: "2025-09-25T10:00:00.000Z",
  type: "monitor.down",
};

/** Two that tell no state of a monitor: each waits in its own right, and is given up after four attempts. */
const warning: NotificationPayload = {
  data: {
    certificate: { daysLeft: 14, notAfter: "2025-10-09T10:00:00.000Z" },
    monitor,
  },
  timestamp: "2025-09-25T10:00:00.000Z",
  type: "monitor.certificate_expiring",
};
const domain: NotificationPayload = {
  data: {
    domain: {
      daysLeft: 30,
      expiresAt: "2025-10-25T10:00:00.000Z",
      name: "example.test",
    },
    monitor,
  },
  timestamp: "2025-09-25T10:01:00.000Z",
  type: "monitor.domain_expiring",
};

/** A webhook channel whose secrets are sealed as the channels module seals them. */
async function webhook(
  store: Storage,
  name: string,
  url: string
): Promise<string> {
  const sealed = await encrypt(
    key,
    JSON.stringify({ secret: newSigningSecret(), url })
  );
  const channel = await store.channels.create(
    {
      appliesToNew: false,
      config: {},
      locale: undefined,
      name,
      type: "webhook",
    },
    sealed
  );
  if (open) {
    await watchedBy(open.location, channel.id, ["m1", "m2"]);
  }
  return channel.id;
}

/** A number is a status the receiver refuses with. */
type Answer = "late" | "ok" | "refuse" | "hold" | number;

/**
 * A fetch that answers from a script, the clock it reads, and every request
 * it saw. "hold" keeps the request open until `release` is called;
 * `requested(n)` resolves once the nth request has arrived, held if it holds,
 * so a test waits for the drain rather than for a time.
 */
function network(script: (url: string, call: number) => Answer = () => "ok") {
  const seen: { body: string; headers: Headers; url: string }[] = [];
  const held: (() => void)[] = [];
  const arrivals = new Map<
    number,
    ReturnType<typeof Promise.withResolvers<void>>
  >();
  const arrival = (call: number) => {
    const known = arrivals.get(call) ?? Promise.withResolvers<void>();
    arrivals.set(call, known);
    return known;
  };
  let now = t0;
  const fetchFake = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    seen.push({
      body: String(init?.body ?? ""),
      headers: new Headers(init?.headers),
      url,
    });
    const call = seen.length;
    const answer = script(url, call);
    const released =
      answer === "hold"
        ? new Promise<void>((resolve) => held.push(resolve))
        : undefined;
    arrival(call).resolve();
    if (released !== undefined) {
      await released;
      return new Response(null, { status: 204 });
    }
    if (answer === "late") {
      throw new DOMException("The operation timed out.", "TimeoutError");
    }
    if (answer === "refuse") {
      throw Object.assign(new Error("Unable to connect"), {
        code: "ConnectionRefused",
      });
    }
    return new Response(null, {
      status: typeof answer === "number" ? answer : 200,
    });
  }) as typeof fetch;
  const io: DeliverIo = { fetch: fetchFake, now: () => now };
  return {
    io,
    release: () => {
      for (const resolve of held.splice(0)) {
        resolve();
      }
    },
    requested: (call: number) => arrival(call).promise,
    seen,
    set: (time: number) => {
      now = time;
    },
  };
}

function queueOver(
  store: QueueStorage,
  io: DeliverIo,
  stopped: { value: boolean } = { value: false }
): NotificationQueue {
  return createNotificationQueue(store, io, {
    installKey: key,
    isStopped: () => stopped.value,
  });
}

/** One turn of the event loop: every callback of a promise already settled has run. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** One tick at `time`, then everything it started settled. */
async function tickAt(
  queue: NotificationQueue,
  net: ReturnType<typeof network>,
  time: number
): Promise<void> {
  net.set(time);
  queue.run(time);
  await queue.idle();
}

describe("the backoff of the three retries", () => {
  test("a failed attempt is tried again 30 seconds, then 2 minutes, then 10 minutes later, and never after the third retry", () => {
    expect(retryDelaysMs).toEqual([30_000, 120_000, 600_000]);
    expect(nextAttemptAt(1, t0)).toBe(t0 + 30_000);
    expect(nextAttemptAt(2, t0)).toBe(t0 + 120_000);
    expect(nextAttemptAt(3, t0)).toBe(t0 + 600_000);
    expect(nextAttemptAt(4, t0)).toBeUndefined();
  });
});

describe("the queue's drain", () => {
  test("a queued notification is sent at the tick it is due and recorded as sent", async () => {
    const store = await storage();
    const net = network();
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], warning, t0);
    await tickAt(queue, net, t0);
    expect(net.seen).toHaveLength(1);
    expect(net.seen[0]?.url).toBe("https://hooks.example.test/a");
    expect(JSON.parse(net.seen[0]?.body ?? "")).toMatchObject(warning);
    const [sent] = await store.notifications.recent(channel, 10);
    expect(sent).toMatchObject({
      attempts: 1,
      finishedAt: t0,
      kind: "operator",
      status: "sent",
    });
    expect(net.seen[0]?.headers.get("webhook-id")).toBe(sent?.id ?? "");
  });

  test("a save that moves the channel during a send gives the old server no token typed for the new", async () => {
    const store = await storage();
    const net = network();
    const at = (host: string) => ({
      appliesToNew: false,
      name: "ops",
      type: "gotify" as const,
      values: { server: `https://${host}.example.test`, token: host },
    });
    const made = await createChannel(store, key, at("old"));
    const id = made.ok ? made.channel.id : "";
    await queueOver(store, net.io).enqueue([id], warning, t0);
    const channels = landingAfterRead(store.channels, () =>
      editChannel(store, key, id, at("new"))
    );
    await tickAt(queueOver({ ...store, channels }, net.io), net, t0);
    expect(net.seen).toHaveLength(1);
    const [sent] = net.seen;
    expect([
      "old https://old.example.test/message",
      "new https://new.example.test/message",
    ]).toContain(`${sent?.headers.get("x-gotify-key")} ${sent?.url}`);
  });

  test("a failed send retries three times with backoff, then fails for good with the last failure", async () => {
    const store = await storage();
    const net = network(() => "refuse");
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], domain, t0);
    await tickAt(queue, net, t0);
    expect((await store.notifications.recent(channel, 1))[0]).toMatchObject({
      attempts: 1,
      nextAttemptAt: t0 + 30_000,
      status: "pending",
    });
    await tickAt(queue, net, t0 + 29_999);
    expect(net.seen).toHaveLength(1);
    await tickAt(queue, net, t0 + 30_000);
    await tickAt(queue, net, t0 + 30_000 + 120_000);
    await tickAt(queue, net, t0 + 30_000 + 120_000 + 600_000);
    expect(net.seen).toHaveLength(4);
    const [failed] = await store.notifications.recent(channel, 1);
    expect(failed).toMatchObject({
      attempts: 4,
      finishedAt: t0 + 750_000,
      nextAttemptAt: undefined,
      status: "failed",
    });
    expect(failed?.failure?.reason).toBe("connection_refused");
    await tickAt(queue, net, t0 + 10_000_000);
    expect(net.seen).toHaveLength(4);
  });

  test("a notification whose retry succeeds is sent, with the attempts it took", async () => {
    const store = await storage();
    const net = network((_url, call) => (call < 3 ? "refuse" : "ok"));
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], warning, t0);
    await tickAt(queue, net, t0);
    await tickAt(queue, net, t0 + 30_000);
    await tickAt(queue, net, t0 + 150_000);
    expect((await store.notifications.recent(channel, 1))[0]).toMatchObject({
      attempts: 3,
      failure: undefined,
      status: "sent",
    });
  });

  test("every retry carries the same webhook-id", async () => {
    const store = await storage();
    const net = network((_url, call) => (call < 2 ? "refuse" : "ok"));
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], warning, t0);
    await tickAt(queue, net, t0);
    await tickAt(queue, net, t0 + 30_000);
    const ids = net.seen.map((request) => request.headers.get("webhook-id"));
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1] ?? "");
  });

  test("a channel's notifications arrive in the order they were queued, even while the first retries", async () => {
    const store = await storage();
    const net = network((_url, call) => (call === 1 ? "refuse" : "ok"));
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], warning, t0);
    await queue.enqueue([channel], domain, t0 + 1);
    await tickAt(queue, net, t0 + 1);
    await tickAt(queue, net, t0 + 10_000);
    expect(net.seen).toHaveLength(1);
    await tickAt(queue, net, t0 + 30_000);
    await tickAt(queue, net, t0 + 30_001);
    const types = net.seen.map(
      (request) => (JSON.parse(request.body) as NotificationPayload).type
    );
    expect(types).toEqual([
      "monitor.certificate_expiring",
      "monitor.certificate_expiring",
      "monitor.domain_expiring",
    ]);
  });

  test("a settlement the database refuses: tried again a minute later, and nothing sent twice", async () => {
    const store = await storage();
    const net = network();
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const database: { refuses: boolean } = { refuses: true };
    const queue = queueOver(
      {
        ...store,
        notifications: {
          ...store.notifications,
          settle: (id, settlement) =>
            database.refuses
              ? Promise.reject(new Error("read-only"))
              : store.notifications.settle(id, settlement),
        },
      },
      net.io
    );
    await queue.enqueue([channel], warning, t0);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await tickAt(queue, net, t0);
      await tickAt(queue, net, t0 + 60_000);
      expect(quiet).toHaveBeenCalledTimes(2);
    } finally {
      quiet.mockRestore();
    }
    database.refuses = false;
    await tickAt(queue, net, t0 + 119_999);
    expect((await store.notifications.recent(channel, 1))[0]?.status).toBe(
      "pending"
    );
    await tickAt(queue, net, t0 + 120_000);
    expect(net.seen).toHaveLength(1);
    expect((await store.notifications.recent(channel, 1))[0]).toMatchObject({
      attempts: 1,
      status: "sent",
    });
  });

  test("with the clock set back: a retry comes within the longest backoff, before what is queued later", async () => {
    const store = await storage();
    const net = network((_url, call) => (call === 1 ? "refuse" : "ok"));
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const database: { answers: boolean } = { answers: true };
    const queue = queueOver(
      {
        ...store,
        notifications: {
          ...store.notifications,
          due: (...asked) =>
            database.answers
              ? store.notifications.due(...asked)
              : Promise.reject(new Error("no answer")),
        },
      },
      net.io
    );
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    await queue.enqueue([channel], warning, t0);
    await tickAt(queue, net, t0);
    database.answers = false;
    await tickAt(queue, net, t0 + 30_000);
    database.answers = true;
    quiet.mockRestore();
    const back = t0 - 3_600_000;
    net.set(back);
    await queue.clockSet(back);
    const dated: NotificationPayload = {
      data: domain.data,
      timestamp: "2025-09-25T09:00:01.000Z",
      type: "monitor.domain_expiring",
    };
    await tickAt(queue, net, back + 599_999);
    expect(net.seen).toHaveLength(1);
    await queue.enqueue([channel], dated, back + 599_999);
    await tickAt(queue, net, back + 600_000);
    expect(
      net.seen.map(
        (request) => (JSON.parse(request.body) as NotificationPayload).type
      )
    ).toEqual([
      "monitor.certificate_expiring",
      "monitor.certificate_expiring",
      "monitor.domain_expiring",
    ]);
  });

  test("queued just before the clock is set back: one never tried goes at once, not after a backoff", async () => {
    const store = await storage();
    const net = network();
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], warning, t0);
    const back = t0 - 3_600_000;
    net.set(back);
    await queue.clockSet(back);
    await tickAt(queue, net, back);
    expect(net.seen).toHaveLength(1);
  });

  test("with the clock set back during a read: the retry the queue already knows of is read again", async () => {
    const store = await storage();
    const net = network((_url, call) => (call === 1 ? "refuse" : "ok"));
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const slow: { read?: Promise<void> } = {};
    const queue = queueOver(
      {
        ...store,
        notifications: {
          ...store.notifications,
          nextDueAt: async () => {
            const due = await store.notifications.nextDueAt();
            await slow.read;
            return due;
          },
        },
      },
      net.io
    );
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    await queue.enqueue([channel], warning, t0);
    await tickAt(queue, net, t0);
    quiet.mockRestore();
    // The queue holds the retry's time now; the clock set back, that time is an hour away.
    await queue.clockSet(t0 - 3_600_000);
    const answer = Promise.withResolvers<void>();
    slow.read = answer.promise;
    net.set(t0 - 7_200_000);
    queue.run(t0 - 7_200_000);
    await nextTurn();
    await queue.clockSet(t0 - 7_200_000);
    answer.resolve();
    await queue.idle();
    await tickAt(queue, net, t0 - 7_200_000 + 600_000);
    expect(net.seen).toHaveLength(2);
  });

  test("sent without the queue, one a hold drops is done with, and one is kept while the hold cannot be read", async () => {
    const store = await storage();
    const net = network();
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    await store.settings.set(notificationHold, t0);
    expect(await queueOver(store, net.io).sendNow(channel, "n1", warning)).toBe(
      true
    );
    const unread = queueOver(
      {
        ...store,
        settings: {
          ...store.settings,
          get: () => Promise.reject(new Error("no answer")),
        },
      },
      net.io
    );
    expect(await unread.sendNow(channel, "n1", warning)).toBe(false);
    expect(net.seen).toEqual([]);
  });

  test("a notification on the network is never started again while it is out", async () => {
    const store = await storage();
    const net = network(() => "hold");
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], warning, t0);
    net.set(t0);
    queue.run(t0);
    await net.requested(1);
    queue.run(t0 + 1000);
    // A real-time wait that asserts nothing starts again: a second start would arrive within it.
    await Bun.sleep(20);
    expect(net.seen).toHaveLength(1);
    net.release();
    await queue.idle();
  });

  test("at most four deliveries run at once, one per channel", async () => {
    expect(deliveriesInFlight).toBe(4);
    const store = await storage();
    // The first four are held; the three that follow answer at once, so one release lets the drain finish.
    const net = network((_url, call) =>
      call <= deliveriesInFlight ? "hold" : "ok"
    );
    const ids: string[] = [];
    for (let n = 0; n < deliveriesInFlight + 2; n += 1) {
      ids.push(
        // biome-ignore lint/performance/noAwaitInLoops: the channels are created in order
        await webhook(store, `c${n}`, `https://hooks.example.test/${n}`)
      );
    }
    const queue = queueOver(store, net.io);
    await queue.enqueue(ids, warning, t0);
    await queue.enqueue([ids[0] ?? ""], warning, t0);
    net.set(t0);
    queue.run(t0);
    await net.requested(deliveriesInFlight);
    queue.run(t0);
    // A real-time wait that asserts nothing more starts: a fifth start would arrive within it.
    await Bun.sleep(20);
    expect(net.seen).toHaveLength(deliveriesInFlight);
    expect(new Set(net.seen.map((request) => request.url)).size).toBe(
      deliveriesInFlight
    );
    // Each settled delivery lets the drain start the next due one at once, with no tick.
    net.release();
    await queue.idle();
    expect(net.seen).toHaveLength(deliveriesInFlight + 3);
  });

  test("an empty queue costs no query on a tick, and enqueue makes the drain look again", async () => {
    const store = await storage();
    const net = network();
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    let reads = 0;
    const counted: QueueStorage = {
      ...store,
      notifications: {
        ...store.notifications,
        due: (...args) => {
          reads += 1;
          return store.notifications.due(...args);
        },
        nextDueAt: () => {
          reads += 1;
          return store.notifications.nextDueAt();
        },
      },
    };
    const queue = queueOver(counted, net.io);
    await tickAt(queue, net, t0);
    const afterBoot = reads;
    for (let n = 1; n <= 5; n += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await tickAt(queue, net, t0 + n * 1000);
    }
    expect(reads).toBe(afterBoot);
    await queue.enqueue([channel], warning, t0 + 6000);
    await tickAt(queue, net, t0 + 6000);
    expect(net.seen).toHaveLength(1);
  });

  test("a notification queued before the drain started is found at its first run", async () => {
    const store = await storage();
    const net = network();
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    await store.notifications.enqueue(
      [channel],
      "operator",
      warning,
      t0 - 60_000
    );
    const queue = queueOver(store, net.io);
    await tickAt(queue, net, t0);
    await tickAt(queue, net, t0 + 1000);
    expect(net.seen).toHaveLength(1);
  });

  test("an attempt that ends after the scheduler stopped is not settled and starts again at the next boot", async () => {
    const store = await storage();
    const net = network(() => "hold");
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const stopped = { value: false };
    const queue = queueOver(store, net.io, stopped);
    await queue.enqueue([channel], warning, t0);
    queue.run(t0);
    await net.requested(1);
    stopped.value = true;
    net.release();
    await queue.idle();
    await queue.flush();
    expect((await store.notifications.recent(channel, 1))[0]).toMatchObject({
      attempts: 0,
      status: "pending",
    });
    const next = network();
    const booted = queueOver(store, next.io);
    await tickAt(booted, next, t0 + 1000);
    expect(next.seen).toHaveLength(1);
    expect(next.seen[0]?.headers.get("webhook-id")).toBe(
      net.seen[0]?.headers.get("webhook-id") ?? ""
    );
  });

  test("a channel whose secrets the install key cannot open fails its attempt and retries like any other", async () => {
    const store = await storage();
    const net = network();
    const channel = await store.channels.create(
      {
        appliesToNew: false,
        config: {},
        locale: undefined,
        name: "x",
        type: "webhook",
      },
      await encrypt(await scratchInstallKey(), "{}")
    );
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel.id], warning, t0);
    await tickAt(queue, net, t0);
    expect(net.seen).toHaveLength(0);
    const [waiting] = await store.notifications.recent(channel.id, 1);
    expect(waiting).toMatchObject({
      attempts: 1,
      nextAttemptAt: t0 + 30_000,
      status: "pending",
    });
    expect(waiting?.failure?.error).toContain("install key");
  });

  test("a channel deleted while its notification is on the network leaves nothing behind and no error", async () => {
    const store = await storage();
    const net = network(() => "hold");
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], warning, t0);
    queue.run(t0);
    await net.requested(1);
    await store.channels.remove(channel);
    const lines: string[] = [];
    const errors = spyOn(process.stderr, "write").mockImplementation((text) => {
      lines.push(String(text));
      return true;
    });
    try {
      net.release();
      await queue.idle();
    } finally {
      errors.mockRestore();
    }
    expect(await store.notifications.recent(channel, 10)).toEqual([]);
    // The "no error" half of the name, pinned.
    expect(lines).toEqual([]);
  });

  test("each channel keeps its newest fifty finished sends", async () => {
    const store = await storage();
    const net = network();
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    for (let n = 0; n < sendsKept + 2; n += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: queued in order so the oldest are the ones pruned
      await queue.enqueue([channel], warning, t0 + n);
    }
    for (let round = 0; round < sendsKept + 2; round += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one send a round, in order
      await tickAt(queue, net, t0 + sendsKept + 2);
    }
    const kept = await store.notifications.recent(channel, 100);
    expect(kept).toHaveLength(sendsKept);
    expect(kept.at(-1)?.queuedAt).toBe(t0 + 2);
  });
});

describe("a notification behind one that waits for its retry", () => {
  const minute = 60_000;
  /** The types of what reached the receiver or was refused, in order. */
  const types = (net: ReturnType<typeof network>) =>
    net.seen.map(({ body }) => JSON.parse(body).type);

  test("a refused message: it fails at once and the next goes, while a refused channel waits", async () => {
    const refused = [400, 413, 414, 415, 422];
    const waiting = [301, 401, 403, 404, 408, 410, 429, 500, 503];
    const store = await storage();
    const tried = new Set<string>();
    const net = network((url) => {
      const first = !tried.has(url);
      tried.add(url);
      return first ? Number(url.split("/").at(-1)) : "ok";
    });
    const channels: string[] = [];
    for (const status of [...refused, ...waiting]) {
      channels.push(
        // biome-ignore lint/performance/noAwaitInLoops: created in order
        await webhook(store, "ops", `https://hooks.example.test/${status}`)
      );
    }
    const queue = queueOver(store, net.io);
    await queue.enqueue(channels, domain, t0);
    await queue.enqueue(channels, warning, t0 + 1);
    await tickAt(queue, net, t0 + 1);
    const left = await Promise.all(
      channels.map(async (channel) => {
        const [second, first] = await store.notifications.recent(channel, 2);
        return `${first?.status} ${first?.attempts}, ${second?.status}`;
      })
    );
    expect(left).toEqual([
      ...refused.map(() => "failed 1, sent"),
      ...waiting.map(() => "pending 1, pending"),
    ]);
  });

  test("one queued behind: the channel is tried every 30 seconds, no attempt is spent, order is kept", async () => {
    const store = await storage();
    const answer: { value: Answer } = { value: "refuse" };
    const net = network(() => answer.value);
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], warning, t0);
    await tickAt(queue, net, t0);
    await queue.enqueue([channel], domain, t0 + 10_000);
    await tickAt(queue, net, t0 + 10_000);
    await tickAt(queue, net, t0 + 29_999);
    expect(net.seen).toHaveLength(1);
    // Its own second attempt, at its time.
    await tickAt(queue, net, t0 + 30_000);
    expect(net.seen).toHaveLength(2);
    await tickAt(queue, net, t0 + 59_999);
    expect(net.seen).toHaveLength(2);
    for (let at = minute; at < 150_000; at += 30_000) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await tickAt(queue, net, t0 + at);
    }
    expect(net.seen).toHaveLength(5);
    const [, waiting] = await store.notifications.recent(channel, 2);
    expect(waiting).toMatchObject({
      attempts: 2,
      nextAttemptAt: t0 + 150_000,
      status: "pending",
    });
    answer.value = "ok";
    await tickAt(queue, net, t0 + 150_000);
    expect(types(net).slice(-2)).toEqual([
      "monitor.certificate_expiring",
      "monitor.domain_expiring",
    ]);
    expect(await store.notifications.nextDueAt()).toBeUndefined();
  });

  test("five channels that answer again: every one gets what waits within 30 seconds", async () => {
    const store = await storage();
    const answer: { value: Answer } = { value: "refuse" };
    const net = network(() => answer.value);
    const channels: string[] = [];
    for (let index = 0; index <= deliveriesInFlight; index += 1) {
      const url = `https://hooks.example.test/${index}`;
      // biome-ignore lint/performance/noAwaitInLoops: created in order
      channels.push(await webhook(store, `ops ${index}`, url));
    }
    const queue = queueOver(store, net.io);
    await queue.enqueue(channels, warning, t0);
    await queue.enqueue(channels, domain, t0 + 1);
    for (const at of [1, 30_001, 60_001]) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await tickAt(queue, net, t0 + at);
    }
    answer.value = "ok";
    await tickAt(queue, net, t0 + 90_001);
    expect(await store.notifications.nextDueAt()).toBeUndefined();
  });

  test("one queued behind after a restart: the channel is tried at once, however far its retry is", async () => {
    const store = await storage();
    const net = network((_url, call) => (call <= 3 ? "refuse" : "ok"));
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const before = queueOver(store, net.io);
    await before.enqueue([channel], warning, t0);
    for (const at of [0, 30_000, 150_000]) {
      // biome-ignore lint/performance/noAwaitInLoops: one attempt after another
      await tickAt(before, net, t0 + at);
    }
    const after = queueOver(store, net.io);
    await tickAt(after, net, t0 + 4 * minute);
    expect(net.seen).toHaveLength(3);
    await after.enqueue([channel], domain, t0 + 4 * minute + 1);
    await tickAt(after, net, t0 + 4 * minute + 1);
    expect(types(net).slice(-2)).toEqual([
      "monitor.certificate_expiring",
      "monitor.domain_expiring",
    ]);
  });

  test("a read that fails as the channel is to be tried is made again a minute later", async () => {
    const store = await storage();
    const net = network((_url, call) => (call <= 2 ? "refuse" : "ok"));
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const reads: { fail: boolean } = { fail: false };
    const queue = queueOver(
      {
        ...store,
        notifications: {
          ...store.notifications,
          due: (...args) =>
            reads.fail
              ? Promise.reject(new Error("the database did not answer"))
              : store.notifications.due(...args),
        },
      },
      net.io
    );
    await queue.enqueue([channel], warning, t0);
    await tickAt(queue, net, t0);
    await tickAt(queue, net, t0 + 30_000);
    reads.fail = true;
    const logged = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    try {
      await queue.enqueue([channel], domain, t0 + minute);
      await tickAt(queue, net, t0 + minute);
    } finally {
      logged.mockRestore();
    }
    reads.fail = false;
    await tickAt(queue, net, t0 + 2 * minute);
    expect(types(net).slice(-2)).toEqual([
      "monitor.certificate_expiring",
      "monitor.domain_expiring",
    ]);
  });
});

/** Another monitor's, on the same channel. */
const second = {
  ...down,
  data: {
    ...down.data,
    monitor: { ...down.data.monitor, id: "m2", name: "second" },
  },
};

describe("a down notification whose attempts are spent", () => {
  const fourAttempts = [0, 30_000, 150_000, 750_000];
  const hour = 3_600_000;
  const twentyMinutes = 1_200_000;

  test("four failed attempts: the same message goes every twenty minutes and holds back nothing meanwhile", async () => {
    const store = await storage();
    const answer: { value: Answer } = { value: "refuse" };
    const net = network(() => answer.value);
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], down, t0);
    const spent = t0 + 750_000;
    for (const at of [
      ...fourAttempts.map((after) => t0 + after),
      spent + twentyMinutes - 1,
      spent + twentyMinutes,
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: one attempt after another
      await tickAt(queue, net, at);
    }
    expect(await store.notifications.recent(channel, 9)).toMatchObject([
      {
        attempts: 5,
        nextAttemptAt: spent + 2 * twentyMinutes,
        status: "pending",
      },
    ]);
    expect(
      new Set(net.seen.map(({ headers }) => headers.get("webhook-id"))).size
    ).toBe(1);

    answer.value = "ok";
    const between = spent + twentyMinutes + 1000;
    await queue.enqueue([channel], warning, between);
    await tickAt(queue, net, between);
    // The channel answers again, so the one that stepped aside goes too, after what was queued before its turn.
    expect(net.seen.slice(5).map(({ body }) => JSON.parse(body).type)).toEqual([
      "monitor.certificate_expiring",
      "monitor.down",
    ]);
    expect(await store.notifications.nextDueAt()).toBeUndefined();
  });

  test("a receiver that fails on one monitor's down alone: another's goes, the first in twenty minutes", async () => {
    const store = await storage();
    const fails: { value: boolean } = { value: true };
    const net = network(() =>
      fails.value && net.seen.at(-1)?.body.includes('"id":"m1"') ? 500 : "ok"
    );
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], down, t0);
    await queue.enqueue([channel], second, t0);
    for (const after of [0, 30_000, 150_000, 750_000]) {
      // biome-ignore lint/performance/noAwaitInLoops: one attempt after another
      await tickAt(queue, net, t0 + after);
    }
    const told = () =>
      net.seen.map(({ body }) => JSON.parse(body).data.monitor.id);
    // The second one arrived, which has the first tried again at once.
    expect(told()).toEqual(["m1", "m1", "m1", "m1", "m2", "m1"]);
    fails.value = false;
    await tickAt(queue, net, t0 + 750_000 + twentyMinutes);
    expect(told()).toHaveLength(7);
    expect(await store.notifications.nextDueAt()).toBeUndefined();
  });

  test("an answer that refuses the message itself: the next goes at once, and the down every hour", async () => {
    const store = await storage();
    const net = network(() =>
      net.seen.at(-1)?.body.includes('"id":"m1"') ? 400 : "ok"
    );
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], down, t0);
    await queue.enqueue([channel], second, t0 + 1);
    await tickAt(queue, net, t0 + 1);
    expect(JSON.parse(net.seen.at(-1)?.body ?? "")).toMatchObject(second);
    await tickAt(queue, net, t0 + hour);
    expect(net.seen).toHaveLength(2);
    // The second went through, which had everything the channel holds tried again at once.
    await tickAt(queue, net, t0 + hour + 1);
    expect(net.seen).toHaveLength(3);
  });

  test("a receiver that answers too late, two downs waiting: ever fewer tries, then three an hour of each", async () => {
    const store = await storage();
    const net = network(() => "late");
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], down, t0);
    await queue.enqueue([channel], second, t0);
    /** The seconds each down was tried at. */
    const tried = new Map<string, number[]>();
    for (let after = 0; after <= 2 * hour; after += 10_000) {
      const before = net.seen.length;
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await tickAt(queue, net, t0 + after);
      for (const { body } of net.seen.slice(before)) {
        const { name } = JSON.parse(body).data.monitor;
        tried.set(name, [...(tried.get(name) ?? []), after / 1000]);
      }
    }
    expect(tried.get(down.data.monitor.name)).toEqual([
      0, 30, 90, 150, 390, 750, 1950, 3150, 4350, 5550, 6750,
    ]);
    expect(tried.get("second")).toEqual([
      750, 780, 900, 1500, 2700, 3900, 5100, 6300,
    ]);
  });

  test("a slow start its channel never took: tried every twenty minutes, not given up", async () => {
    const store = await storage();
    const net = network((_, call) => (call <= 4 ? "refuse" : "ok"));
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue(
      [channel],
      {
        data: {
          limitMs: 1,
          monitor: down.data.monitor,
          observedMs: 2,
          reason: "slow",
        },
        timestamp: new Date(t0).toISOString(),
        type: "monitor.degraded_started",
      },
      t0
    );
    for (const after of [...fourAttempts, 750_000 + twentyMinutes]) {
      // biome-ignore lint/performance/noAwaitInLoops: one attempt after another
      await tickAt(queue, net, t0 + after);
    }
    expect(await store.notifications.recent(channel, 5)).toMatchObject([
      { attempts: 5, status: "sent" },
    ]);
  });

  test("a lost down and a certificate warning taken since: the down still goes within twenty minutes", async () => {
    const store = await storage();
    const net = network((_, call) => (call <= 4 ? "refuse" : "ok"));
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], down, t0);
    for (const after of [0, 30_000, 150_000, 750_000]) {
      // biome-ignore lint/performance/noAwaitInLoops: one attempt after another
      await tickAt(queue, net, t0 + after);
    }
    const later = t0 + 900_000;
    await queue.enqueue([channel], warning, later);
    await tickAt(queue, net, later);
    await tickAt(queue, net, t0 + 750_000 + twentyMinutes);
    expect(net.seen.slice(4).map(({ body }) => JSON.parse(body).type)).toEqual([
      "monitor.certificate_expiring",
      "monitor.down",
    ]);
  });

  test("a down whose channel is no longer its monitor's as its turn comes: dropped, and the next goes", async () => {
    const store = await storage();
    const net = network();
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], down, t0);
    await queue.enqueue([channel], second, t0 + 1);
    if (!open) {
      throw new Error("no storage is open");
    }
    // As a removal leaves it that met the write of the down.
    await runSql(
      open.location,
      "DELETE FROM monitor_channels WHERE monitor_id = ?",
      [down.data.monitor.id]
    );
    await tickAt(queue, net, t0 + 1);
    expect(
      net.seen.map(({ body }) => JSON.parse(body).data.monitor.id)
    ).toEqual([second.data.monitor.id]);
    expect(await store.notifications.recent(channel, 5)).toHaveLength(1);
  });

  test("the clock set back since the channel took a down: a new one, dated before it, still goes", async () => {
    const store = await storage();
    const net = network();
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    const ahead = 3_600_000;
    const dated = (at: number) => ({
      ...down,
      timestamp: new Date(at).toISOString(),
    });
    await queue.enqueue([channel], dated(t0 + ahead), t0 + ahead);
    await tickAt(queue, net, t0 + ahead);
    await queue.clockSet(t0);
    await queue.enqueue([channel], dated(t0 + 60_000), t0 + 60_000);
    await tickAt(queue, net, t0 + 60_000);
    expect(net.seen).toHaveLength(2);
  });

  test("an outage that ended: its down is not tried again, the message that says both is", async () => {
    const store = await storage();
    const net = network(() => "refuse");
    const channel = await webhook(store, "ops", "https://hooks.example.test");
    const queue = queueOver(store, net.io);
    const { id } = await store.monitors.create({
      ...sampleMonitor,
      channels: [channel],
    });
    // An outage opens only on a check begun after the monitor's last edit.
    const start = Date.now() + 1000;
    const site = { ...monitor, id };
    await store.outages.open(id, start, reasons.timeout, () =>
      Promise.resolve({
        at: start,
        payload: { ...down, data: { ...down.data, monitor: site } },
        tells: "down",
      } as const)
    );
    await tickAt(queue, net, start);
    await store.outages.close(id, start + 20_000, () =>
      Promise.resolve({
        at: start + 20_000,
        missed: {
          data: { downtimeMs: 20_000, monitor: site },
          timestamp: new Date(start + 20_000).toISOString(),
          type: "monitor.recovered",
        },
        payload: undefined,
        tells: "recovered",
      } as const)
    );
    await tickAt(queue, net, start + 30_000);
    expect(net.seen.map(({ body }) => JSON.parse(body).type)).toEqual([
      "monitor.down",
      "monitor.recovered",
    ]);
  });
});

describe("the log of a failed send", () => {
  test("a failed attempt: the log says when it goes again, or that it does not", async () => {
    const store = await storage();
    const net = network(() => "refuse");
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const queue = queueOver(store, net.io);
    const logged = spyOn(process.stderr, "write").mockImplementation(
      () => true
    );
    const lines: string[] = [];
    try {
      for (const [index, payload] of [down, warning].entries()) {
        const from = t0 + index * 800_000;
        // biome-ignore lint/performance/noAwaitInLoops: one notification after another
        await queue.enqueue([channel], payload, from);
        for (const after of [0, 30_000, 150_000, 750_000]) {
          // biome-ignore lint/performance/noAwaitInLoops: one attempt after another
          await tickAt(queue, net, from + after);
        }
      }
      lines.push(
        ...logged.mock.calls
          .map(([line]) => String(line).trim())
          .filter((line) => line.includes("the notification "))
      );
    } finally {
      logged.mockRestore();
    }
    const retries = ["in 30 s", "in 120 s", "in 600 s"];
    expect(lines.map((line) => line.split("; ")[1])).toEqual([
      ...retries.map((each) => `tried again ${each}`),
      "tried again in 1200 s",
      ...retries.map((each) => `tried again ${each}`),
      "no retry is left",
    ]);
  });
});

describe("a channel that takes only some monitor events", () => {
  const { timestamp } = down;
  const probe = { id: "p1", name: "Frankfurt" };
  const events: readonly NotificationPayload[] = [
    {
      data: { monitor, reason: "slow" },
      timestamp,
      type: "monitor.degraded_started",
    },
    { data: { monitor }, timestamp, type: "monitor.degraded_ended" },
    down,
    {
      data: { downForMs: 3_600_000, monitor, reason: "timeout" },
      timestamp,
      type: "monitor.reminder",
    },
    {
      data: { downtimeMs: 60_000, monitor },
      timestamp,
      type: "monitor.recovered",
    },
    {
      data: { certificate: { daysLeft: 14, notAfter: timestamp }, monitor },
      timestamp,
      type: "monitor.certificate_expiring",
    },
    {
      data: {
        domain: { daysLeft: 30, expiresAt: timestamp, name: "example.test" },
        monitor,
      },
      timestamp,
      type: "monitor.domain_expiring",
    },
    {
      data: { lastHeardAt: timestamp, probe },
      timestamp,
      type: "probe.silent",
    },
  ];

  /** What each of the channels was queued, oldest first, once every event was sent to all of them. */
  async function queuedFor(
    store: Storage,
    ids: readonly string[]
  ): Promise<string[][]> {
    const queue = createNotificationQueue(store, network().io, {
      installKey: key,
      isStopped: () => false,
    });
    for (const [at, event] of events.entries()) {
      // biome-ignore lint/performance/noAwaitInLoops: the events come in order
      await queue.enqueue(ids, event, t0 + at);
      queue.run(t0 + at);
      await queue.idle();
    }
    return Promise.all(
      ids.map(async (id) =>
        (await store.notifications.recent(id, 20))
          .map((each) => each.payload.type)
          .toReversed()
      )
    );
  }

  const taking = async (
    store: Storage,
    taken?: readonly MonitorEventKind[]
  ) => {
    const { id } = await store.channels.create({
      appliesToNew: false,
      // In clear, which spares sealing it.
      config: {
        secret: newSigningSecret(),
        url: "https://hooks.example.test/a",
      },
      ...(taken && { events: taken }),
      locale: undefined,
      name: "x",
      type: "webhook",
    });
    if (open) {
      await watchedBy(open.location, id, ["m1"]);
    }
    return id;
  };

  test("the phone takes down and recovered: its reminder comes too, and the rest goes to chat alone", async () => {
    const store = await storage();
    const chat = await taking(store);
    const phone = await taking(store, ["down", "recovered"]);
    expect(await queuedFor(store, [chat, phone])).toEqual([
      events.map((each) => each.type),
      ["monitor.down", "monitor.reminder", "monitor.recovered", "probe.silent"],
    ]);
  });

  test("a channel with down off: no reminder of what it was not told", async () => {
    const store = await storage();
    const quiet = await taking(store, ["certificate_expiring"]);
    expect(await queuedFor(store, [quiet])).toEqual([
      ["monitor.certificate_expiring", "probe.silent"],
    ]);
  });

  test("a stored choice this version cannot read: the channel takes every event", async () => {
    const store = await storage();
    const channel = await taking(store, []);
    if (!open) {
      throw new Error("no storage is open");
    }
    await runSql(open.location, "UPDATE channels SET events = ? WHERE id = ?", [
      "not json",
      channel,
    ]);
    expect((await queuedFor(store, [channel]))[0]).toHaveLength(events.length);
  });
});

describe("the queue's drain when storage fails", () => {
  test("a read that fails is tried again a minute later, not on every tick", async () => {
    const store = await storage();
    const net = network();
    let reads = 0;
    const failing: QueueStorage = {
      ...store,
      notifications: {
        ...store.notifications,
        nextDueAt: () => {
          reads += 1;
          return Promise.reject(new Error("database gone"));
        },
      },
    };
    const queue = queueOver(failing, net.io);
    await tickAt(queue, net, t0);
    await tickAt(queue, net, t0 + 1000);
    await tickAt(queue, net, t0 + 59_999);
    expect(reads).toBe(1);
    await tickAt(queue, net, t0 + 60_000);
    expect(reads).toBe(2);
  });
});

describe("the queue's drain while deliveries settle during a read", () => {
  test("a retry that settles while the drain reads is still tried at its time", async () => {
    const store = await storage();
    const net = network((url) => (url.endsWith("/a") ? "hold" : "refuse"));
    const held = await webhook(store, "a", "https://hooks.example.test/a");
    const refusing = await webhook(store, "b", "https://hooks.example.test/b");
    let reads = 0;
    const reading = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const pruned = Promise.withResolvers<void>();
    const gated: QueueStorage = {
      ...store,
      notifications: {
        ...store.notifications,
        nextDueAt: async () => {
          reads += 1;
          const answer = await store.notifications.nextDueAt();
          // The second read answers what it saw only after the held delivery settled.
          if (reads === 2) {
            reading.resolve();
            await gate.promise;
          }
          return answer;
        },
        // Only the held delivery is sent, so the one prune is the end of its settlement.
        prune: async (...args) => {
          const removed = await store.notifications.prune(...args);
          pruned.resolve();
          return removed;
        },
      },
    };
    const queue = queueOver(gated, net.io);
    await queue.enqueue([held, refusing], down, t0);
    net.set(t0);
    queue.run(t0);
    await Promise.all([reading.promise, net.requested(2)]);
    expect(reads).toBe(2);
    net.release();
    await pruned.promise;
    await nextTurn();
    gate.resolve();
    await queue.idle();
    const refused = () =>
      net.seen.filter((request) => request.url.endsWith("/b")).length;
    expect(refused()).toBe(1);
    await tickAt(queue, net, t0 + 30_000);
    expect(refused()).toBe(2);
  });
});

describe("the queue's drain while a notification is queued during a read", () => {
  test("a notification queued while the drain reads the queue is still sent", async () => {
    const store = await storage();
    const net = network();
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const reading = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let reads = 0;
    const gated: QueueStorage = {
      ...store,
      notifications: {
        ...store.notifications,
        nextDueAt: async () => {
          reads += 1;
          const answer = await store.notifications.nextDueAt();
          // The first read answers what it saw only after the enqueue.
          if (reads === 1) {
            reading.resolve();
            await gate.promise;
          }
          return answer;
        },
      },
    };
    const queue = queueOver(gated, net.io);
    net.set(t0);
    queue.run(t0);
    await reading.promise;
    await queue.enqueue([channel], down, t0);
    gate.resolve();
    await queue.idle();
    await tickAt(queue, net, t0 + 1000);
    expect(net.seen).toHaveLength(1);
  });
});

describe("the queue's drain while a channel is deleted during a read", () => {
  test("another channel's later retry is still tried when the due one's channel went during the read", async () => {
    const store = await storage();
    const net = network(() => "refuse");
    const later = await webhook(store, "later", "https://hooks.example.test/b");
    const plain = createNotificationQueue(store, net.io, {
      installKey: key,
      isStopped: () => false,
    });
    await plain.enqueue([later], down, t0);
    await tickAt(plain, net, t0);
    expect(net.seen).toHaveLength(1);
    const gone = await webhook(store, "gone", "https://hooks.example.test/a");
    await store.notifications.enqueue([gone], "operator", down, t0 + 1000);
    const reading = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let reads = 0;
    let dueReads = 0;
    const gated: QueueStorage = {
      ...store,
      notifications: {
        ...store.notifications,
        due: (...args) => {
          dueReads += 1;
          return store.notifications.due(...args);
        },
        nextDueAt: async () => {
          reads += 1;
          const answer = await store.notifications.nextDueAt();
          // The first read answers what it saw only after the channel went; the reads after it answer at once.
          if (reads === 1) {
            reading.resolve();
            await gate.promise;
          }
          return answer;
        },
      },
    };
    const queue = queueOver(gated, net.io);
    net.set(t0 + 1000);
    queue.run(t0 + 1000);
    await reading.promise;
    await store.channels.remove(gone);
    gate.resolve();
    await queue.idle();
    const before = dueReads;
    // The next tick reads the next due time again, and then nothing is due before the retry.
    for (let n = 2; n <= 6; n += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await tickAt(queue, net, t0 + n * 1000);
    }
    expect(dueReads).toBe(before);
    await tickAt(queue, net, t0 + 30_000);
    expect(net.seen).toHaveLength(2);
  });
});

describe("a failure the reason dictionary cannot hold", () => {
  test("is recorded as unknown, so the channel's recent sends stay readable", async () => {
    const store = await storage();
    const net = network(() => "refuse");
    // Port 0 is outside what the connection_refused reason may name.
    const channel = await webhook(store, "zero", "http://127.0.0.1:0/hook");
    const queue = queueOver(store, net.io);
    await queue.enqueue([channel], down, t0);
    await tickAt(queue, net, t0);
    const [waiting] = await store.notifications.recent(channel, 1);
    expect(waiting?.status).toBe("pending");
    expect(waiting?.failure?.reason).toBe("unknown");
  });
});

describe("the queue after the scheduler stops", () => {
  test("a settlement under way at stop is the last write: no prune follows it", async () => {
    const store = await storage();
    const net = network();
    const channel = await webhook(store, "ops", "https://hooks.example.test/a");
    const stopped = { value: false };
    const settling = Promise.withResolvers<void>();
    const releaseSettle = Promise.withResolvers<void>();
    let pruned = 0;
    const slow: QueueStorage = {
      ...store,
      notifications: {
        ...store.notifications,
        prune: (...args) => {
          pruned += 1;
          return store.notifications.prune(...args);
        },
        settle: async (...args) => {
          // The settlement is on its way when the scheduler stops.
          settling.resolve();
          await releaseSettle.promise;
          return store.notifications.settle(...args);
        },
      },
    };
    const queue = queueOver(slow, net.io, stopped);
    await queue.enqueue([channel], down, t0);
    queue.run(t0);
    await settling.promise;
    stopped.value = true;
    const flushed = queue.flush();
    releaseSettle.resolve();
    await flushed;
    await queue.idle();
    expect(pruned).toBe(0);
    expect((await store.notifications.recent(channel, 1))[0]?.status).toBe(
      "sent"
    );
  });
});

describe("a queued email", () => {
  test("is written in the channel language with the install time zone", async () => {
    const store = await storage();
    await store.settings.set(timeZone, "Asia/Riyadh");
    const server = fakeSmtp();
    try {
      const channel = await store.channels.create(
        {
          appliesToNew: false,
          config: {
            from: "alerts@example.test",
            host: "127.0.0.1",
            port: String(server.port),
            security: "none",
            to: "ops@example.test",
          },
          locale: "en",
          name: "Ops mail",
          type: "email",
        },
        undefined
      );
      if (open) {
        await watchedBy(open.location, channel.id, ["m1"]);
      }
      const queue = createNotificationQueue(
        store,
        { fetch, now: Date.now },
        { installKey: key, isStopped: () => false }
      );
      await queue.enqueue([channel.id], down, Date.now());
      queue.run(Date.now());
      await queue.idle();
      const text = bodyText(parse(server.messages[0] ?? ""));
      expect(text).toContain("Time: ");
      expect(text).toContain("(GMT+3)");
    } finally {
      server.stop();
    }
  });
});

describe("the queue's drain delivers subscriber notifications", () => {
  const confirmation = (pageId: string): SubscriberPayload => ({
    page: { id: pageId, name: "main", url: "https://status.example.test" },
    timestamp: new Date(t0).toISOString(),
    type: "subscription.confirmation",
  });

  /** A page with one pending webhook subscription at the URL, sealed as the module seals it. */
  async function pendingHook(store: Storage, url: string) {
    const page = await store.pages.create({
      customDomain: undefined,
      customization: defaultCustomization,
      isDefault: false,
      published: true,
      locale: "ar",
      slug: "main",
      title: { ar: "main" },
    });
    const subscription = await store.subscriptions.request({
      address: "hash",
      channel: "webhook",
      credentials: await encrypt(key, url),
      locale: "ar",
      pageId: page.id,
      quietSince: t0 - 1,
      requestedAt: t0,
    });
    if (!subscription) {
      throw new Error("expected a subscription");
    }
    return { pageId: page.id, subscription };
  }

  const internet: HostLookup = () => Promise.resolve(["93.184.216.34"]);

  test("a subscriber notification goes out at the tick it is due to the subscriber's webhook, and is recorded as sent", async () => {
    const store = await storage();
    const net = network();
    const { pageId, subscription } = await pendingHook(
      store,
      "https://hooks.example.com/a"
    );
    const queue = queueOver(store, { ...net.io, lookup: internet });
    await queue.enqueueSubscribers([subscription.id], confirmation(pageId), t0);
    await tickAt(queue, net, t0);
    // The POST connects to the checked address and names the webhook's host.
    expect(
      net.seen.map(
        (each) =>
          `https://${each.headers.get("host")}${new URL(each.url).pathname}`
      )
    ).toEqual(["https://hooks.example.com/a"]);
    const last = await store.notifications.lastSends([subscription.id]);
    expect(last.get(subscription.id)).toMatchObject({
      attempts: 1,
      finishedAt: t0,
      kind: "subscriber",
      status: "sent",
    });
  });

  test("queuing one lowers the next due time, so a drain that knew the queue empty sends it without waiting", async () => {
    const store = await storage();
    const net = network();
    const { pageId, subscription } = await pendingHook(
      store,
      "https://hooks.example.com/a"
    );
    const queue = queueOver(store, { ...net.io, lookup: internet });
    await tickAt(queue, net, t0);
    await queue.enqueueSubscribers([subscription.id], confirmation(pageId), t0);
    await tickAt(queue, net, t0);
    expect(net.seen).toHaveLength(1);
  });

  test("one its subscription no longer takes is dropped: nothing is sent and no row is left", async () => {
    const store = await storage();
    const net = network();
    const { pageId, subscription } = await pendingHook(
      store,
      "https://hooks.example.com/a"
    );
    await store.subscriptions.confirm(subscription.token, t0, t0 - 1);
    const queue = queueOver(store, { ...net.io, lookup: internet });
    await queue.enqueueSubscribers([subscription.id], confirmation(pageId), t0);
    await tickAt(queue, net, t0);
    expect(net.seen).toEqual([]);
    expect(await store.notifications.nextDueAt()).toBeUndefined();
    expect((await store.notifications.lastSends([subscription.id])).size).toBe(
      0
    );
  });

  test("a failed subscriber send is tried again on the same backoff", async () => {
    const store = await storage();
    const net = network(() => "refuse");
    const { pageId, subscription } = await pendingHook(
      store,
      "https://hooks.example.com/a"
    );
    const queue = queueOver(store, { ...net.io, lookup: internet });
    await queue.enqueueSubscribers([subscription.id], confirmation(pageId), t0);
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await tickAt(queue, net, t0);
    } finally {
      quiet.mockRestore();
    }
    expect(await store.notifications.nextDueAt()).toBe(t0 + 30_000);
  });

  test("a subscription keeps its two newest finished notifications and never prunes a pending one", async () => {
    const store = await storage();
    const net = network();
    const { pageId, subscription } = await pendingHook(
      store,
      "https://hooks.example.com/a"
    );
    const queue = queueOver(store, { ...net.io, lookup: internet });
    // Newer than every send below and not yet due, so it stays pending through each prune.
    await queue.enqueueSubscribers(
      [subscription.id],
      confirmation(pageId),
      t0 + 1000
    );
    for (let n = 0; n < 5; n += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each is sent before the next is queued
      await queue.enqueueSubscribers(
        [subscription.id],
        confirmation(pageId),
        t0 + n
      );
      await tickAt(queue, net, t0 + n);
    }
    expect(net.seen).toHaveLength(5);
    const rows = await runSql(
      open?.location ?? { backend: "sqlite", file: "" },
      "SELECT status, queued_at FROM notifications WHERE subscription_id = ? ORDER BY queued_at",
      [subscription.id]
    );
    // Postgres answers a bigint as text.
    expect(
      rows.map((row) => ({
        queuedAt: Number(row.queued_at),
        status: row.status,
      }))
    ).toEqual([
      { queuedAt: t0 + 3, status: "sent" },
      { queuedAt: t0 + 4, status: "sent" },
      { queuedAt: t0 + 1000, status: "pending" },
    ]);
  });
});

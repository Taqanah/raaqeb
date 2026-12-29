import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { notificationHold } from "@/server/settings/hold.ts";
import { scratchDatabase, watchedBy } from "@/server/storage/fixture.ts";
import {
  type DatabaseLocation,
  openStorage,
  type Storage,
} from "@/server/storage/storage.ts";
import {
  type NotificationPayload,
  notificationPayloadSchema,
} from "@/shared/schemas/notification.ts";
import { sampleDownOf } from "./fixture.ts";
import { createNotificationQueue, sendsKept } from "./queue.ts";
import { newSigningSecret } from "./webhook.ts";

const key = await scratchInstallKey();
const t0 = 1_758_794_400_000;
const minute = 60_000;
/** The first try and its three retries: 30 seconds, 2 minutes and 10 minutes apart. */
const fourAttempts = 750_000;

let storage: Storage;
let location: DatabaseLocation;
let close: () => Promise<void>;

beforeEach(async () => {
  const scratch = await scratchDatabase();
  ({ location } = scratch);
  const opened = await openStorage(scratch.location);
  if (!opened.ok) {
    throw new Error(opened.message);
  }
  ({ storage } = opened);
  close = async () => {
    await storage.close();
    await scratch.cleanup();
  };
});

afterEach(() => close());

const warning = (name: string): NotificationPayload => ({
  data: {
    certificate: { daysLeft: 1, notAfter: new Date(t0).toISOString() },
    monitor: { checkType: "http", id: name, name, target: null },
  },
  timestamp: new Date(t0).toISOString(),
  type: "monitor.certificate_expiring",
});

/** Channels by name over the real queue and storage, each answering the status set for it, 200 to begin with. */
async function install(...names: string[]) {
  const ids: Record<string, string> = {};
  const answers = new Map<string, number>();
  /** What each channel took, as "channel: type of the channel it is about", in order. */
  const taken: string[] = [];
  const payloads: NotificationPayload[] = [];
  let now = t0;
  const add = async (name: string) => {
    const { id } = await storage.channels.create(
      {
        appliesToNew: false,
        config: {
          secret: newSigningSecret(),
          url: `https://${name}.example.test/`,
        },
        locale: undefined,
        name,
        type: "webhook",
      },
      undefined
    );
    ids[name] = id;
  };
  for (const name of names) {
    // biome-ignore lint/performance/noAwaitInLoops: created in order
    await add(name);
  }
  /** What a request to a channel waits for before its answer. */
  const slow = new Map<string, Promise<void>>();
  const fetchHere = (async (
    url: string | URL | Request,
    init?: RequestInit
  ) => {
    const [name = ""] = new URL(String(url)).hostname.split(".");
    await slow.get(name);
    const status = answers.get(name) ?? 200;
    if (status === 200) {
      const payload = notificationPayloadSchema.parse(
        JSON.parse(String(init?.body))
      );
      if (
        payload.type === "channel.failing" ||
        payload.type === "channel.recovered"
      ) {
        payloads.push(payload);
        taken.push(`${name}: ${payload.type} ${payload.data.channel.name}`);
      }
    }
    return new Response(status === 200 ? "" : "no_service", { status });
  }) as typeof fetch;
  const start = () =>
    createNotificationQueue(
      storage,
      { fetch: fetchHere, now: () => now },
      { installKey: key, isStopped: () => false }
    );
  let queue = start();
  const id = (name: string) => ids[name] ?? "";
  /** Time passes in ticks of ten seconds. */
  const pass = async (ms: number) => {
    const until = now + ms;
    while (now < until) {
      now = Math.min(until, now + 10_000);
      queue.run(now);
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await queue.idle();
    }
  };
  return {
    add,
    answers,
    enqueue: (name: string, payload: NotificationPayload) =>
      queue.enqueue([id(name)], payload, now),
    failing: () => queue.failingChannels(),
    id,
    /** The clock is set, `step` later or earlier. */
    move: async (step: number) => {
      now += step;
      queue.clockMoved(step);
      await queue.clockSet(now);
    },
    pass,
    payloads,
    /** The process ends and starts again on the same database. */
    restart: () => {
      queue = start();
    },
    retry: (name: string, delivered: boolean) =>
      queue.retry(id(name), now, delivered),
    /** One notification to the channel, and its first attempt. */
    send: async (name: string, about = "Payments") => {
      await queue.enqueue([id(name)], warning(about), now);
      queue.run(now);
      await queue.idle();
    },
    /** Time passes with no tick. */
    sleep: (ms: number) => {
      now += ms;
    },
    slow,
    taken,
    /** A tick that waits for what it tells, not for the network. */
    tick: async () => {
      now += 1000;
      queue.run(now);
      await queue.flush();
    },
  };
}

describe("a channel that stopped delivering", () => {
  test("every attempt refused: each other channel is told once, with the answer and the lost message", async () => {
    const { answers, id, pass, payloads, send, taken } = await install(
      "slack",
      "mail",
      "pager"
    );
    answers.set("slack", 404);
    await send("slack");
    await pass(fourAttempts - 10_000);
    expect(taken).toEqual([]);
    await send("slack", "Search");
    await pass(3 * 60 * minute);
    // The two are sent at once, and either may end first.
    expect(taken.toSorted((a, b) => a.localeCompare(b))).toEqual([
      "mail: channel.failing slack",
      "pager: channel.failing slack",
    ]);
    expect(payloads[0]?.data).toEqual({
      channel: { id: id("slack"), name: "slack" },
      error: "no_service",
      lost: { name: "Payments", type: "monitor.certificate_expiring" },
      observed: "404",
      reason: "unexpected_status",
    });
  });

  /** Whatever waits for the channel is withdrawn, as a pause withdraws a down. */
  const withdrawAll = async (id: string) => {
    for (const { id: each, status } of await storage.notifications.recent(
      id,
      20
    )) {
      if (status === "pending") {
        // biome-ignore lint/performance/noAwaitInLoops: one row after another
        await storage.notifications.drop(each);
      }
    }
  };

  test("each message withdrawn before its last attempt, all refused: told in the same time", async () => {
    const at = await install("ops", "chat");
    at.answers.set("ops", 404);
    for (let round = 0; round < 3; round += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one message after another
      await at.send("ops");
      await at.pass(4 * minute);
      await withdrawAll(at.id("ops"));
    }
    await at.send("ops");
    await at.pass(minute);
    expect(at.taken).toEqual(["chat: channel.failing ops"]);
  });

  test.each([
    ["back", -60 * minute],
    ["on", 60 * minute],
  ])(
    "the clock set %s an hour while a channel refuses: told after the same time, not sooner",
    async (_, step) => {
      const at = await install("ops", "chat");
      at.answers.set("ops", 404);
      // With one behind it, the channel is tried every 30 seconds.
      await at.send("ops");
      await at.send("ops");
      await at.pass(minute);
      await at.move(step);
      await at.pass(10 * minute);
      expect(at.failing()).toEqual([]);
      await at.pass(3 * minute);
      expect(at.taken).toEqual(["chat: channel.failing ops"]);
      expect(at.failing()).toEqual([at.id("ops")]);
    }
  );

  test("no other channel to tell: the admin area still hears of it", async () => {
    const at = await install("ops");
    at.answers.set("ops", 404);
    await at.send("ops");
    await at.pass(13 * minute);
    expect(at.failing()).toEqual([at.id("ops")]);
    at.answers.set("ops", 200);
    await at.send("ops");
    await at.pass(13 * minute);
    expect(at.failing()).toEqual([]);
  });

  test("one message refused and withdrawn, then nothing sent for long: nobody is told", async () => {
    const at = await install("ops", "chat");
    at.answers.set("ops", 404);
    await at.send("ops");
    await withdrawAll(at.id("ops"));
    await at.pass(30 * minute);
    expect(at.taken).toEqual([]);
  });

  test("a retry the channel takes: nobody is told", async () => {
    const { answers, pass, send, taken } = await install("slack", "mail");
    answers.set("slack", 503);
    await send("slack");
    await pass(5 * minute);
    answers.set("slack", 200);
    await pass(60 * minute);
    expect(taken).toEqual([]);
  });

  test("a message its receiver will not take: told only if it takes nothing else for as long", async () => {
    const { answers, pass, send, taken } = await install("slack", "mail");
    answers.set("slack", 400);
    await send("slack");
    await pass(minute);
    answers.set("slack", 200);
    await send("slack");
    await pass(60 * minute);
    expect(taken).toEqual([]);
    answers.set("slack", 400);
    await send("slack");
    await pass(fourAttempts - 10_000);
    expect(taken).toEqual([]);
    await pass(minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
  });

  test("delivering again: told once it has taken everything for as long, however often it changed", async () => {
    const { answers, pass, send, taken } = await install("slack", "mail");
    answers.set("slack", 404);
    await send("slack");
    await pass(fourAttempts + minute);
    for (let turn = 0; turn < 4; turn += 1) {
      answers.set("slack", 200);
      // biome-ignore lint/performance/noAwaitInLoops: one turn after another
      await send("slack");
      await pass(5 * minute);
      answers.set("slack", 404);
      await send("slack");
      await pass(5 * minute);
    }
    expect(taken).toEqual(["mail: channel.failing slack"]);
    answers.set("slack", 200);
    await send("slack");
    await pass(60 * minute);
    expect(taken).toEqual([
      "mail: channel.failing slack",
      "mail: channel.recovered slack",
    ]);
  });

  test("a test that passes, with nothing waiting: it delivers again at once, and may fail again", async () => {
    const { answers, failing, pass, retry, send, taken } = await install(
      "slack",
      "mail"
    );
    answers.set("slack", 404);
    await send("slack");
    await pass(fourAttempts + minute);
    await retry("slack", false);
    await pass(60 * minute);
    expect(taken).toHaveLength(1);
    await retry("slack", true);
    await pass(20_000);
    const both = [
      "mail: channel.failing slack",
      "mail: channel.recovered slack",
    ];
    expect(taken).toEqual(both);
    expect(failing()).toEqual([]);
    await send("slack");
    await pass(fourAttempts - 10_000);
    expect(taken).toEqual(both);
    await pass(minute);
    expect(taken).toHaveLength(3);
  });

  test("both refuse, and a test passes on each in turn: the other hears that the first is back", async () => {
    const { answers, pass, retry, send, taken } = await install(
      "slack",
      "mail"
    );
    answers.set("slack", 404);
    await send("slack");
    await pass(fourAttempts + minute);
    answers.set("mail", 404);
    await send("mail");
    // Its last retry is minutes away.
    await pass(4 * minute);
    answers.set("slack", 200).set("mail", 200);
    await retry("slack", true);
    await pass(minute);
    await retry("mail", true);
    await pass(20_000);
    expect(taken).toEqual([
      "mail: channel.failing slack",
      "mail: channel.recovered slack",
    ]);
  });

  test("back, then dead again, as the other refuses for a while: it hears of it once it answers", async () => {
    const { answers, failing, id, pass, retry, send, taken } = await install(
      "slack",
      "mail"
    );
    answers.set("slack", 404).set("mail", 404);
    await send("slack");
    await pass(fourAttempts + minute);
    answers.set("slack", 200);
    await retry("slack", true);
    await pass(minute);
    answers.set("slack", 404).set("mail", 200);
    await send("slack");
    await pass(24 * 60 * minute);
    expect(failing()).toEqual([id("slack")]);
    expect(taken.at(-1)).toBe("mail: channel.failing slack");
  });

  test("the word that it fails times out, then is refused, and it is back: the word goes, then its end", async () => {
    const { answers, pass, retry, send, taken } = await install(
      "slack",
      "mail"
    );
    answers.set("slack", 404).set("mail", 504);
    await send("slack");
    await pass(fourAttempts + 20_000);
    answers.set("mail", 503);
    await pass(minute);
    answers.set("slack", 200);
    await retry("slack", true);
    await pass(minute);
    answers.set("mail", 200);
    await pass(60 * minute);
    expect(taken).toEqual([
      "mail: channel.failing slack",
      "mail: channel.recovered slack",
    ]);
  });

  test("dead for long before a start: shown and told of to nobody, until it refuses again", async () => {
    const { answers, failing, id, pass, restart, send, taken } = await install(
      "slack",
      "mail"
    );
    answers.set("slack", 404).set("mail", 404);
    await send("slack");
    await send("mail");
    await pass(3 * 60 * minute);
    answers.set("mail", 200);
    await storage.notifications.drop(
      (await storage.notifications.recent(id("mail"), 1))[0]?.id ?? ""
    );
    restart();
    await pass(60 * minute);
    expect(failing()).toEqual([id("slack")]);
    expect(taken).toEqual([]);
    await send("slack");
    await pass(minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
  });

  test("the machine slept through the turn, and the dead channel answers: it is not told of itself", async () => {
    const { answers, pass, send, sleep, taken } = await install(
      "slack",
      "mail"
    );
    answers.set("slack", 404);
    await send("slack");
    await pass(fourAttempts);
    sleep(2 * 60 * minute);
    answers.set("slack", 200);
    await pass(60 * minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
  });

  test("two channels gone at once: neither is told of, and one that is back is told of the other", async () => {
    const { answers, id, pass, send, taken } = await install("slack", "mail");
    answers.set("slack", 404).set("mail", 404);
    await send("slack");
    await send("mail");
    await pass(24 * 60 * minute);
    expect(await storage.notifications.recent(id("mail"), 10)).toHaveLength(1);
    answers.set("mail", 200);
    await send("mail");
    await pass(60 * minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
    answers.set("slack", 200);
    await send("slack");
    await pass(60 * minute);
    expect(taken).toEqual([
      "mail: channel.failing slack",
      "mail: channel.recovered slack",
    ]);
  });

  test("the channel to be told stops delivering too: it never hears of a recovery alone", async () => {
    const { answers, pass, send, taken } = await install("slack", "mail");
    answers.set("slack", 404);
    await send("slack");
    await pass(fourAttempts - minute);
    // Only the notification about the other channel finds this one gone.
    answers.set("mail", 404);
    await pass(60 * minute);
    answers.set("slack", 200);
    await send("slack");
    await pass(60 * minute);
    answers.set("mail", 200);
    await send("mail");
    await pass(60 * minute);
    expect(taken).toEqual([
      "slack: channel.failing mail",
      "slack: channel.recovered mail",
    ]);
  });

  test("a spare channel that failed once, hours ago: told of the next one, and tried no more while dead", async () => {
    const { answers, id, pass, send, taken } = await install("slack", "spare");
    answers.set("slack", 404).set("spare", 404);
    await send("slack");
    await pass(60 * minute);
    answers.set("slack", 200);
    await send("slack");
    await pass(3 * 60 * minute);
    const waited = async () =>
      (await storage.notifications.recent(id("spare"), 100)).length;
    const before = await waited();
    answers.set("slack", 404);
    await send("slack");
    await pass(24 * 60 * minute);
    expect((await waited()) - before).toBe(1);
    answers.set("spare", 200).set("slack", 200);
    await send("slack");
    await pass(60 * minute);
    // Back as well, the other hears of the spare one's failure and not of its own.
    expect(taken).toEqual(["slack: channel.failing spare"]);
    answers.set("slack", 404);
    await send("slack");
    await pass(60 * minute);
    expect(taken.slice(1)).toEqual(["spare: channel.failing slack"]);
  });

  test("a slow answer to the word that it is back: the word goes once", async () => {
    const { answers, pass, send, slow, taken, tick } = await install(
      "slack",
      "mail"
    );
    answers.set("slack", 404);
    await send("slack");
    await pass(fourAttempts + minute);
    answers.set("slack", 200);
    await send("slack");
    await pass(fourAttempts - 1000);
    const answer = Promise.withResolvers<void>();
    slow.set("mail", answer.promise);
    for (let each = 0; each < 5; each += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one tick after another
      await tick();
    }
    answer.resolve();
    await pass(minute);
    expect(taken).toEqual([
      "mail: channel.failing slack",
      "mail: channel.recovered slack",
    ]);
  });

  test("a restart at any moment: nothing is told twice and nothing is forgotten", async () => {
    const { answers, pass, restart, send, taken } = await install(
      "slack",
      "mail"
    );
    answers.set("slack", 404);
    await send("slack");
    await pass(5 * minute);
    restart();
    await pass(8 * minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
    for (let each = 0; each < sendsKept + 5; each += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: more than a channel's recent sends hold
      await send("mail");
    }
    restart();
    await pass(60 * minute);
    expect(taken).toHaveLength(1);
    answers.set("slack", 200);
    await send("slack");
    await pass(5 * minute);
    restart();
    await pass(9 * minute);
    expect(taken).toEqual([
      "mail: channel.failing slack",
      "mail: channel.recovered slack",
    ]);
    restart();
    await pass(60 * minute);
    expect(taken).toHaveLength(2);
  });

  test("a down that waits for hours, a restart in them: the other channel is told once", async () => {
    const { answers, enqueue, failing, id, pass, restart, taken } =
      await install("slack", "mail");
    await watchedBy(location, id("slack"), ["m1"]);
    answers.set("slack", 404);
    await enqueue("slack", sampleDownOf({ id: "m1" }));
    await pass(3 * 60 * minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
    restart();
    await pass(3 * 60 * minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
    expect(failing()).toEqual([id("slack")]);
  });

  test("a down its receiver will not take, a restart: the refusals count from the first", async () => {
    const { answers, enqueue, id, pass, restart, taken } = await install(
      "slack",
      "mail"
    );
    await watchedBy(location, id("slack"), ["m1"]);
    answers.set("slack", 400);
    await enqueue("slack", sampleDownOf({ id: "m1" }));
    await pass(minute);
    restart();
    await pass(fourAttempts - 2 * minute);
    expect(taken).toEqual([]);
    await pass(2 * minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
  });

  test("a down its receiver will not take: the other channel is told after the time four attempts take", async () => {
    const { answers, enqueue, id, pass, taken } = await install(
      "slack",
      "mail"
    );
    await watchedBy(location, id("slack"), ["m1"]);
    answers.set("slack", 400);
    await enqueue("slack", sampleDownOf({ id: "m1" }));
    await pass(fourAttempts - minute);
    expect(taken).toEqual([]);
    await pass(2 * minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
  });

  test("a down its receiver will not take, another message taken since, a restart: it delivers", async () => {
    const { answers, enqueue, failing, id, pass, restart, send, taken } =
      await install("slack", "mail");
    await watchedBy(location, id("slack"), ["m1"]);
    answers.set("slack", 400);
    await enqueue("slack", sampleDownOf({ id: "m1" }));
    await pass(minute);
    answers.delete("slack");
    await send("slack");
    answers.set("slack", 400);
    restart();
    await pass(fourAttempts + minute);
    expect(failing()).toEqual([]);
    expect(taken).toEqual([]);
  });

  test("a message taken, then a down refused for what it says, a restart: told in the same time", async () => {
    const { answers, enqueue, id, move, pass, restart, send, taken } =
      await install("slack", "mail");
    await watchedBy(location, id("slack"), ["m1"]);
    await send("slack");
    await pass(9 * minute);
    answers.set("slack", 400);
    await enqueue("slack", sampleDownOf({ id: "m1" }));
    await pass(3 * minute);
    restart();
    // As a boot does, which pulls the next try in.
    await move(0);
    await pass(fourAttempts - 4 * minute);
    expect(taken).toEqual([]);
    await pass(2 * minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
  });

  test("a down in the place of a refused one, then a restart: the refusals count from the first", async () => {
    const { answers, enqueue, id, pass, restart, taken } = await install(
      "slack",
      "mail"
    );
    await watchedBy(location, id("slack"), ["m1"]);
    answers.set("slack", 404);
    await enqueue("slack", sampleDownOf({ id: "m1" }));
    await pass(10 * minute);
    await enqueue("slack", sampleDownOf({ id: "m1" }));
    restart();
    await pass(4 * minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
  });

  test.each([0, minute])(
    "told of both, the clock set back and %d ms between them, then a restart: nothing is told twice",
    async (wait) => {
      const { answers, failing, move, pass, restart, send, taken } =
        await install("slack", "mail");
      answers.set("slack", 404);
      await send("slack");
      await pass(20 * minute);
      await move(-3 * 60 * minute);
      await pass(wait);
      answers.set("slack", 200);
      await send("slack");
      await pass(20 * minute);
      const both = [
        "mail: channel.failing slack",
        "mail: channel.recovered slack",
      ];
      expect(taken).toEqual(both);
      restart();
      await pass(20 * minute);
      expect(taken).toEqual(both);
      expect(failing()).toEqual([]);
    }
  );

  test("no other channel: one added later is told while it lasts", async () => {
    const { add, answers, pass, send, taken } = await install("slack");
    answers.set("slack", 404);
    await send("slack");
    await pass(60 * minute);
    await add("mail");
    await pass(5 * minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
  });

  test("a notification hold: told once the hold ends", async () => {
    const { answers, pass, send, taken } = await install("slack", "mail");
    answers.set("slack", 404);
    await send("slack");
    await storage.settings.set(notificationHold, t0);
    await pass(60 * minute);
    expect(taken).toEqual([]);
    await storage.settings.remove(notificationHold);
    await pass(5 * minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
  });

  test("a channel deleted while it is not delivering: nothing more is said of it", async () => {
    const { answers, id, pass, send, taken } = await install("slack", "mail");
    answers.set("slack", 404);
    await send("slack");
    await pass(fourAttempts + minute);
    await storage.channels.remove(id("slack"));
    await pass(60 * minute);
    expect(taken).toEqual(["mail: channel.failing slack"]);
  });

  test("a channel deleted while a hold lasts: it is not called failing until the hold ends", async () => {
    const { answers, failing, id, pass, send } = await install("slack", "mail");
    answers.set("slack", 404);
    await send("slack");
    await storage.settings.set(notificationHold, t0);
    await pass(fourAttempts + minute);
    expect(failing()).toEqual([id("slack")]);
    await storage.channels.remove(id("slack"));
    await pass(2 * minute);
    expect(failing()).toEqual([]);
  });
});

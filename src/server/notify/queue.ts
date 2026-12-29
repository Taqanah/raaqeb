/**
 * Delivery is at least once, a retry under the same `webhook-id`. A lane, a channel or a subscription,
 * sends in queue order. What tells a monitor's state is never given up: it steps aside for a while
 * once its attempts are spent, or its receiver refused it for what it says.
 */

import type { InstallKey } from "@/server/boot/installkey.ts";
import { error as logError, reasonOf } from "@/server/log.ts";
import { readClock } from "@/server/settings/clock.ts";
import { readNotificationHold } from "@/server/settings/hold.ts";
import { readInstallLanguage } from "@/server/settings/language.ts";
import {
  type DueNotification,
  laneOf,
  type NotificationSettlement,
  type QueuedNotification,
} from "@/server/storage/notifications.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { mayHaveArrived, topicOf } from "@/shared/domain/events.ts";
import type {
  Notification,
  NotificationPayload,
  SendFailure,
} from "@/shared/schemas/notification.ts";
import type { SubscriberPayload } from "@/shared/schemas/subscription.ts";
import {
  type DeliverIo,
  deliver,
  refusesMessage,
  type SendOutcome,
} from "./channel.ts";
import { createChannelHealth } from "./channel-health.ts";
import { notificationChannels } from "./registry.ts";
import { channelValues, unreadableSecrets } from "./secrets.ts";
import { sendToSubscriber } from "./subscribers.ts";

/** How long after each failed attempt the next one runs; one entry per retry. */
export const retryDelaysMs: readonly number[] = [30_000, 120_000, 600_000];

/** How long the four attempts take. */
export const attemptsTakeMs = retryDelaysMs.reduce(
  (sum, delay) => sum + delay,
  0
);

/** What tells a monitor's state is tried this often once its four attempts are spent. */
export const againMs = 1_200_000;

/** The same once its receiver refused it for what it says, which another try seldom changes. */
export const refusedAgainMs = 3_600_000;

/** How long after such a failure the next try is. */
const asideMs = (failure: SendFailure) =>
  refusesMessage(failure) ? refusedAgainMs : againMs;

/** While something waits behind a notification that failed, it is tried again this often, and half as often after each try that may have arrived. */
export const eagerRetryMs = 30_000;

/** Deliveries in flight at once. */
export const deliveriesInFlight = 4;

/** Each channel keeps this many finished notifications as its recent sends. */
export const sendsKept = 50;

/** Each subscription keeps this many: the admin reads the newest, and the one before stays for debugging. */
export const subscriberSendsKept = 2;

/** A read of the queue that failed is tried again this long after, so a database outage or a row this version cannot read logs once a minute, not once a tick; and a delivery the database did not settle is sent again once a minute, not without end. */
export const readRetryMs = 60_000;

/** When a notification is tried again after its `attempts`th failed attempt, or nothing once the retries are spent. */
export function nextAttemptAt(
  attempts: number,
  failedAt: number
): number | undefined {
  const delay = retryDelaysMs[attempts - 1];
  return delay === undefined ? undefined : failedAt + delay;
}

export type QueueStorage = Pick<
  Storage,
  "channels" | "notifications" | "pages" | "settings" | "subscriptions"
>;

export interface QueueOptions {
  /** Called with a monitor whose slow period a channel may hold for other than its row said. */
  readonly doubted?: (monitorId: string) => void;
  /** Opens each channel's sealed secrets at delivery. */
  readonly installKey: InstallKey;
  /** Whether the scheduler has stopped; nothing new starts and an attempt that ends later is not settled. */
  readonly isStopped: () => boolean;
  /** The monitors whose state is not told now: what tells it waits. Absent, none is. */
  readonly silenced?: () => readonly string[];
}

export interface NotificationQueue {
  /** The clock was set, `step` later or earlier. */
  clockMoved: (step: number) => void;
  /** The clock was set, or its future times are in doubt after a boot: a retry waits its backoff at most, never until the clock catches up. */
  clockSet: (now: number) => Promise<void>;
  /** Queues an operator notification for each channel, due at `now`. */
  enqueue: (
    channelIds: readonly string[],
    payload: NotificationPayload,
    now: number
  ) => Promise<void>;
  /** Queues a subscriber notification for each subscription, due at `now`. */
  enqueueSubscribers: (
    subscriptionIds: readonly string[],
    payload: SubscriberPayload,
    now: number
  ) => Promise<void>;
  /** The channels that are not delivering. */
  failingChannels: () => readonly string[];
  /** Waits for a settlement under way; once the scheduler stops, the last thing the queue does to storage. Never waits for an attempt on the network. */
  flush: () => Promise<void>;
  /** Whether a notification hold keeps operator notifications from being queued. */
  held: () => Promise<boolean>;
  /** Resolves once no delivery is in flight and no read is under way; tests wait on it. */
  idle: () => Promise<void>;
  /** The operator changed the channel or a test of it was delivered: everything it holds goes at once. Never throws. */
  retry: (channelId: string, now: number, delivered?: boolean) => Promise<void>;
  /** On the tick: starts what is due, up to the cap. Never waits for it and never throws; a failure is logged. */
  run: (now: number) => void;
  /** One attempt at a channel with nothing stored, for what the database refuses to queue; answers whether it went, or a hold drops it. Never throws. */
  sendNow: (
    channelId: string,
    id: string,
    payload: NotificationPayload
  ) => Promise<boolean>;
  /** Notifications due at `now` were queued for these channels with an outage's change: they go at once, not at the next tick. */
  wake: (channelIds: readonly string[], now: number) => void;
}

export function createNotificationQueue(
  storage: QueueStorage,
  io: DeliverIo,
  options: QueueOptions
): NotificationQueue {
  /** Whether `nextDue` holds what storage says; false until the first run and after each settlement. */
  let known = false;
  /** When the earliest notification that may go is due; nothing when none waits. */
  let nextDue: number | undefined;
  /** The monitors left out as `nextDue` was read, as one text. */
  let leftOut = "";
  /** A read of what is due, under way. */
  let reading: Promise<void> | undefined;
  /** After a read failed, the next one waits until then. */
  let readAgainAt: number | undefined;
  /** A notification was queued while a read was answering, so what that read saw may be stale. */
  let movedDuringRead = false;
  /** The delivery on the network for each channel. */
  const inFlight = new Map<string, Promise<void>>();
  /** The channels whose oldest notification is tried before its retry is due, and from when: something waits behind it. */
  const eager = new Map<string, number>();
  /** From when each channel that does not answer may be tried early. */
  const earlyFrom = new Map<string, number>();
  /** Until when a lane whose oldest notification failed is left alone, whatever takes that one's place. */
  const resting = new Map<string, number>();
  /** How many tries in a row at a channel may have arrived without its answer. */
  const unanswered = new Map<string, number>();
  /** What each attempt left whose settlement the database refused, by notification id. */
  const unsettled = new Map<string, SendOutcome | "dropped">();
  /** Settlements being written. */
  const writes = new Set<Promise<unknown>>();

  const silenced = () => options.silenced?.() ?? [];

  function track<T>(write: Promise<T>): Promise<T> {
    writes.add(write);
    return write.finally(() => writes.delete(write));
  }

  /** What is due, the eager lanes that are ready included; one that did not come to its turn stays eager. */
  async function dueNow(
    now: number,
    room: number,
    ready: readonly string[]
  ): Promise<DueNotification[]> {
    // Taken before the read, so a lane something is queued for while it answers is asked for again.
    for (const lane of ready) {
      eager.delete(lane);
    }
    let missed = ready;
    try {
      const due = await storage.notifications.due(
        now,
        room,
        [
          ...inFlight.keys(),
          ...[...resting].flatMap(([lane, until]) =>
            until > now ? [lane] : []
          ),
        ],
        ready,
        silenced()
      );
      const came = new Set(due.map(laneOf));
      missed = due.length < room ? [] : ready.filter((lane) => !came.has(lane));
      return due;
    } finally {
      for (const lane of missed) {
        eager.set(lane, now);
      }
    }
  }

  async function startDue(now: number): Promise<void> {
    const quiet = silenced();
    if (!known || leftOut !== quiet.join()) {
      leftOut = quiet.join();
      nextDue = await storage.notifications.nextDueAt(quiet);
      known = true;
    }
    const room = deliveriesInFlight - inFlight.size;
    const ready = [...eager].flatMap(([lane, at]) =>
      at <= now && !inFlight.has(lane) ? [lane] : []
    );
    const waits = nextDue === undefined || nextDue > now;
    if (room <= 0 || (waits && ready.length === 0)) {
      return;
    }
    const due = await dueNow(now, room, ready);
    if (due.length === 0) {
      if (inFlight.size > 0) {
        // What is due is on the network already; its settlement reads the next due time again.
        nextDue = undefined;
      } else {
        known = false;
      }
      return;
    }
    for (const notification of due) {
      if (options.isStopped()) {
        return;
      }
      const delivery = attempt(notification, now)
        .catch((error: unknown) => {
          readAgainAt = io.now() + readRetryMs;
          logError(
            `the notification ${notification.id} could not be settled: ${reasonOf(error)}`
          );
        })
        .finally(() => {
          inFlight.delete(laneOf(notification));
          known = false;
          // A read under way left this lane out as busy, so it is made again.
          movedDuringRead = reading !== undefined;
          run(io.now());
        });
      inFlight.set(laneOf(notification), delivery);
    }
  }

  /** Notes whether the channel answered: one that does again has everything it holds due now, and one that does not is tried again soon while something waits behind. Answers whether the attempt counts: not one before its time that met no answer, which leaves the four as they were. */
  async function counts(
    notification: DueNotification,
    outcome: SendOutcome,
    startedAt: number,
    at: number
  ): Promise<boolean> {
    if (notification.kind === "subscriber") {
      return true;
    }
    const lane = notification.channelId;
    health.note(lane, outcome, at, notification.payload);
    if (outcome.ok || outcome.final) {
      resting.delete(lane);
      unanswered.delete(lane);
      if (earlyFrom.delete(lane)) {
        await track(storage.notifications.hurry(lane, at));
      }
      return true;
    }
    const copies = mayHaveArrived(outcome.failure)
      ? (unanswered.get(lane) ?? 0) + 1
      : 0;
    unanswered.set(lane, copies);
    const from =
      at + Math.min(eagerRetryMs * 2 ** Math.max(0, copies - 1), againMs);
    earlyFrom.set(lane, from);
    if (notification.behind || eager.has(lane)) {
      eager.set(lane, from);
    }
    return (notification.nextAttemptAt ?? 0) <= startedAt;
  }

  /** Leaves the lane alone for a while, unless the notification has no attempt left and the next one goes. */
  function rest(
    notification: DueNotification,
    settlement: NotificationSettlement,
    at: number
  ): void {
    if (settlement.status === "pending" && !settlement.behind) {
      resting.set(laneOf(notification), at + eagerRetryMs);
    }
  }

  /** One attempt of one notification and its settlement; nothing is settled once the scheduler stopped. */
  async function attempt(
    notification: DueNotification,
    startedAt: number
  ): Promise<void> {
    const { id } = notification;
    const outcome =
      unsettled.get(id) ??
      (notification.kind === "subscriber"
        ? await sendToSubscriber(storage, options.installKey, io, notification)
        : await sendOwed(notification));
    if (options.isStopped()) {
      return;
    }
    unsettled.set(id, outcome);
    if (outcome === "dropped") {
      // Its subscription, or its monitor's channel, no longer takes it: nothing to retry and nothing to show.
      await track(storage.notifications.drop(id));
      unsettled.delete(id);
      return;
    }
    await heardSlow(notification, outcome);
    const at = io.now();
    if (!(await counts(notification, outcome, startedAt, at))) {
      unsettled.delete(id);
      return;
    }
    const settlement = settlementOf(notification, outcome, at);
    if (!outcome.ok) {
      logFailure(notification, outcome.failure, settlement, at);
      rest(notification, settlement, at);
    }
    const stored = await track(storage.notifications.settle(id, settlement));
    await heardSlow(notification, outcome, stored);
    unsettled.delete(id);
    if (notification.kind !== "subscriber") {
      health.settled(notification, settlement);
    }
    // A channel or subscription deleted meanwhile took the notification with it; after stop the settlement is the last write.
    if (stored && settlement.status !== "pending" && !options.isStopped()) {
      const kept =
        notification.kind === "subscriber" ? subscriberSendsKept : sendsKept;
      await track(storage.notifications.prune(laneOf(notification), kept));
    }
  }

  /** Notes what an attempt says of a slow period where its row cannot: one with no answer, or, once settled, one that another took the place of on its way. */
  async function heardSlow(
    notification: DueNotification,
    outcome: SendOutcome,
    stored?: boolean
  ): Promise<void> {
    const isNews = outcome.ok
      ? stored === false
      : stored === undefined && mayHaveArrived(outcome.failure);
    if (
      !isNews ||
      notification.kind === "subscriber" ||
      topicOf(notification.payload.type) !== "slow" ||
      !("monitor" in notification.payload.data)
    ) {
      return;
    }
    await track(storage.notifications.heardSlow(notification, outcome.ok));
    options.doubted?.(notification.payload.data.monitor.id);
  }

  /** The channel may have been taken off the monitor as the message was queued, or since it was read. */
  async function sendOwed(
    notification: Notification
  ): Promise<SendOutcome | "dropped"> {
    return topicOf(notification.payload.type) === undefined ||
      (await storage.notifications.isOwed(notification.id))
      ? send(notification)
      : "dropped";
  }

  /** The attempt's outcome; a channel that cannot be read fails the attempt, which then waits like any other. */
  async function send(
    notification: Pick<Notification, "channelId" | "id" | "payload">
  ): Promise<SendOutcome> {
    try {
      const found = await storage.channels.findSealed(notification.channelId);
      if (!found) {
        return { failure: unreadableSecrets, ok: false };
      }
      const { channel, credentials } = found;
      const [values, installLocale, time] = await Promise.all([
        channelValues(options.installKey, channel, credentials),
        readInstallLanguage(storage),
        readClock(storage),
      ]);
      if (!values) {
        return { failure: unreadableSecrets, ok: false };
      }
      return await deliver(
        notificationChannels[channel.type],
        values,
        {
          id: notification.id,
          locale: channel.locale ?? installLocale,
          notification: notification.payload,
          time,
        },
        io
      );
    } catch (error) {
      return {
        failure: {
          error: reasonOf(error),
          params: { reason: "unknown" },
          reason: "unknown",
        },
        ok: false,
      };
    }
  }

  /** Notifications queued, due at `now`, for these channels or for subscriptions, which are too many to be tried early: the next due time comes down to them, or the read under way reads again; and one that waits ahead of them for its retry is tried now, or as soon as its channel may be. */
  function lowered(channelIds: readonly string[], now: number): void {
    for (const lane of channelIds) {
      eager.set(lane, Math.max(now, earlyFrom.get(lane) ?? now));
    }
    if (reading !== undefined) {
      movedDuringRead = true;
    } else if (known) {
      nextDue = nextDue === undefined ? now : Math.min(nextDue, now);
    }
  }

  function run(now: number): void {
    if (
      reading !== undefined ||
      options.isStopped() ||
      (readAgainAt !== undefined && now < readAgainAt)
    ) {
      return;
    }
    readAgainAt = undefined;
    reading = startDue(now)
      .catch((error: unknown) => {
        known = false;
        readAgainAt = now + readRetryMs;
        logError(
          `the notification queue could not be read: ${reasonOf(error)}`
        );
      })
      .finally(() => {
        reading = undefined;
        if (movedDuringRead) {
          movedDuringRead = false;
          known = false;
          run(io.now());
        }
      });
  }

  function wake(channelIds: readonly string[], now: number): void {
    lowered(channelIds, now);
    run(now);
  }

  const held = async () => (await readNotificationHold(storage)) !== undefined;

  async function enqueue(
    channelIds: readonly string[],
    payload: NotificationPayload,
    now: number
  ): Promise<void> {
    if (await held()) {
      return;
    }
    await storage.notifications.enqueue(channelIds, "operator", payload, now);
    // Also when nothing was queued: a reminder that gives way to a waiting down is a reason to try that one now.
    lowered(channelIds, now);
  }

  const health = createChannelHealth(storage, {
    asideMs,
    held,
    isStopped: options.isStopped,
    retryDelaysMs,
    tell: async (channelIds, payload, now) => {
      await enqueue(channelIds, payload, now);
      run(io.now());
    },
  });

  return {
    clockMoved: health.clockMoved,
    clockSet: async (now) => {
      readAgainAt = undefined;
      for (const times of [eager, earlyFrom, resting]) {
        for (const [lane, at] of times) {
          times.set(lane, Math.min(at, now + eagerRetryMs));
        }
      }
      await storage.notifications.pullBack(
        now,
        now + Math.max(...retryDelaysMs),
        now + againMs
      );
      if (reading !== undefined) {
        movedDuringRead = true;
      }
      known = false;
    },
    enqueue,
    failingChannels: health.failing,
    enqueueSubscribers: async (subscriptionIds, payload, now) => {
      // A person on this install asked for a confirmation, so a hold lets it go.
      if (payload.type !== "subscription.confirmation" && (await held())) {
        return;
      }
      const queued = await storage.notifications.enqueueSubscribers(
        subscriptionIds,
        payload,
        now
      );
      if (queued.length > 0) {
        lowered([], now);
      }
    },
    held,
    flush: async () => {
      await health.idle();
      // A settlement that fails is logged; flush only waits for it.
      await Promise.all(
        [...writes].map((write) => write.catch(() => undefined))
      );
    },
    idle: async () => {
      await health.idle();
      while (reading !== undefined || inFlight.size > 0) {
        // biome-ignore lint/performance/noAwaitInLoops: a settled delivery may start the next one
        await Promise.all([reading, ...inFlight.values()]);
      }
    },
    retry: async (channelId, now, delivered = false) => {
      if (delivered) {
        health.delivered(channelId, now);
      }
      try {
        await storage.notifications.hurry(channelId, now);
      } catch (error) {
        logError(
          `what the channel ${channelId} holds was not hurried: ${reasonOf(error)}`
        );
      }
      earlyFrom.delete(channelId);
      resting.delete(channelId);
      unanswered.delete(channelId);
      wake([channelId], now);
    },
    sendNow: async (channelId, id, payload) => {
      try {
        if (await held()) {
          return true;
        }
      } catch {
        // Whether a hold lasts cannot be read, so nothing may go yet.
        return false;
      }
      const outcome = await send({ channelId, id, payload });
      if (!outcome.ok) {
        logError(
          `the notification ${id} to the channel ${channelId} failed (${outcome.failure.reason})`
        );
      }
      return outcome.ok;
    },
    run: (now) => {
      health.watch(now);
      run(now);
    },
    wake,
  };
}

/** What an attempt's outcome leaves on its notification: sent, waiting for its next attempt, or failed for good. */
function settlementOf(
  { attempts: before, payload }: QueuedNotification,
  outcome: SendOutcome,
  at: number
): NotificationSettlement {
  const attempts = before + 1;
  if (outcome.ok) {
    return { at, attempts, status: "sent" };
  }
  const { failure } = outcome;
  const retryAt = outcome.final ? undefined : nextAttemptAt(attempts, at);
  const next =
    retryAt ??
    (topicOf(payload.type) === undefined ? undefined : at + asideMs(failure));
  return next === undefined
    ? { at, attempts, failure, status: "failed" }
    : {
        at,
        attempts,
        behind: retryAt === undefined,
        failure,
        nextAttemptAt: next,
        status: "pending",
      };
}

/** One log line for a failed attempt: where it went, why, and when it is tried again. */
function logFailure(
  notification: QueuedNotification,
  failure: SendFailure,
  settlement: NotificationSettlement,
  at: number
): void {
  const to =
    notification.kind === "subscriber"
      ? `the subscription ${notification.subscriptionId}`
      : `the channel ${notification.channelId}`;
  const retry =
    settlement.status === "pending"
      ? `; tried again in ${Math.round((settlement.nextAttemptAt - at) / 1000)} s`
      : "; no retry is left";
  logError(
    `the notification ${notification.id} to ${to} failed (${failure.reason})${retry}`
  );
}

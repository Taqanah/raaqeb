/**
 * Delivery is at least once: an attempt still out when the scheduler stops is sent again at the next
 * boot under the same `webhook-id`; one whose settlement the database refuses has only that tried again.
 * A lane, a channel or a subscription, sends in queue order, so a down to go again is dated ahead.
 */

import type { InstallKey } from "@/server/boot/installkey.ts";
import { error as logError, reasonOf } from "@/server/log.ts";
import { readClock } from "@/server/settings/clock.ts";
import { readNotificationHold } from "@/server/settings/hold.ts";
import { readInstallLanguage } from "@/server/settings/language.ts";
import {
  laneOf,
  type NotificationSettlement,
  type QueuedNotification,
} from "@/server/storage/notifications.ts";
import type { Storage } from "@/server/storage/storage.ts";
import type {
  Notification,
  NotificationPayload,
  SendFailure,
} from "@/shared/schemas/notification.ts";
import type { SubscriberPayload } from "@/shared/schemas/subscription.ts";
import { type DeliverIo, deliver, type SendOutcome } from "./channel.ts";
import { notificationChannels } from "./registry.ts";
import { channelValues, unreadableSecrets } from "./secrets.ts";
import { sendToSubscriber } from "./subscribers.ts";

/** How long after each failed attempt the next one runs; one entry per retry. */
export const retryDelaysMs: readonly number[] = [30_000, 120_000, 600_000];

/** A down notification whose attempts are spent goes again this long after the last. */
export const downAgainMs = 3_600_000;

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
  | "channels"
  | "monitors"
  | "notifications"
  | "pages"
  | "settings"
  | "subscriptions"
>;

export interface QueueOptions {
  /** Opens each channel's sealed secrets at delivery. */
  readonly installKey: InstallKey;
  /** Whether the scheduler has stopped; nothing new starts and an attempt that ends later is not settled. */
  readonly isStopped: () => boolean;
}

export interface NotificationQueue {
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
  /** Waits for a settlement under way; once the scheduler stops, the last thing the queue does to storage. Never waits for an attempt on the network. */
  flush: () => Promise<void>;
  /** Whether a notification hold keeps operator notifications from being queued. */
  held: () => Promise<boolean>;
  /** Resolves once no delivery is in flight and no read is under way; tests wait on it. */
  idle: () => Promise<void>;
  /** On the tick: starts what is due, up to the cap. Never waits for it and never throws; a failure is logged. */
  run: (now: number) => void;
  /** One attempt at a channel with nothing stored, for what the database refuses to queue; answers whether it went, or a hold drops it. Never throws. */
  sendNow: (
    channelId: string,
    id: string,
    payload: NotificationPayload
  ) => Promise<boolean>;
  /** Notifications due at `now` were queued with an outage's change: they go at once, not at the next tick. */
  wake: (now: number) => void;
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
  /** A read of what is due, under way. */
  let reading: Promise<void> | undefined;
  /** After a read failed, the next one waits until then. */
  let readAgainAt: number | undefined;
  /** A notification was queued while a read was answering, so what that read saw may be stale. */
  let movedDuringRead = false;
  /** The delivery on the network for each channel. */
  const inFlight = new Map<string, Promise<void>>();
  /** What each attempt left whose settlement the database refused, by notification id. */
  const unsettled = new Map<string, SendOutcome | "dropped">();
  /** Settlements being written. */
  const writes = new Set<Promise<unknown>>();

  function track<T>(write: Promise<T>): Promise<T> {
    writes.add(write);
    return write.finally(() => writes.delete(write));
  }

  async function startDue(now: number): Promise<void> {
    if (!known) {
      nextDue = await storage.notifications.nextDueAt();
      known = true;
    }
    const room = deliveriesInFlight - inFlight.size;
    if (nextDue === undefined || nextDue > now || room <= 0) {
      return;
    }
    const due = await storage.notifications.due(now, room, [
      ...inFlight.keys(),
    ]);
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
      const delivery = attempt(notification)
        .catch((error: unknown) => {
          readAgainAt = io.now() + readRetryMs;
          logError(
            `the notification ${notification.id} could not be settled: ${reasonOf(error)}`
          );
        })
        .finally(() => {
          inFlight.delete(laneOf(notification));
          known = false;
          // The next due one goes at once rather than at the next tick; a read under way picks it up itself.
          run(io.now());
        });
      inFlight.set(laneOf(notification), delivery);
    }
  }

  /** One attempt of one notification and its settlement; nothing is settled once the scheduler stopped. */
  async function attempt(notification: QueuedNotification): Promise<void> {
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
      // Its subscription no longer takes it, or it is no longer owed: nothing to retry and nothing to show.
      await track(storage.notifications.drop(id));
      unsettled.delete(id);
      return;
    }
    const at = io.now();
    const settlement = settlementOf(notification, outcome, at);
    if (!outcome.ok) {
      logFailure(notification, outcome.failure, settlement, at);
    }
    const stored = await track(storage.notifications.settle(id, settlement));
    unsettled.delete(id);
    // A channel or subscription deleted meanwhile took the notification with it; after stop the settlement is the last write.
    if (stored && settlement.status !== "pending" && !options.isStopped()) {
      const kept =
        notification.kind === "subscriber" ? subscriberSendsKept : sendsKept;
      await track(storage.notifications.prune(laneOf(notification), kept));
    }
  }

  async function sendOwed(
    notification: Notification
  ): Promise<SendOutcome | "dropped"> {
    return (await stillOwed(notification)) ? send(notification) : "dropped";
  }

  /** Whether what tells a channel of an outage is still true at its turn: the monitor uses the channel, and the channel took no later down or reminder of it. Whether the trouble goes on is not asked: what ends one withdraws what waits, in the same write. */
  async function stillOwed(notification: Notification): Promise<boolean> {
    const { payload } = notification;
    const tells =
      payload.type === "monitor.down" || payload.type === "monitor.reminder";
    if (
      !(tells || (payload.type === "monitor.recovered" && payload.data.down))
    ) {
      return true;
    }
    const { channelId } = notification;
    const { id } = payload.data.monitor;
    const monitor = await storage.monitors.find(id);
    if (!(monitor?.channels.includes(channelId) && tells)) {
      return monitor?.channels.includes(channelId) ?? false;
    }
    const told = await storage.notifications.lastTold(channelId, id);
    return told === undefined || told <= Date.parse(payload.timestamp);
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

  /** A notification queued due at `now`: the next due time comes down to it, or the read under way reads again. */
  function lowered(now: number): void {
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

  const held = async () => (await readNotificationHold(storage)) !== undefined;

  return {
    clockSet: async (now) => {
      readAgainAt = undefined;
      await storage.notifications.pullBack(
        now,
        now + Math.max(...retryDelaysMs),
        now + downAgainMs
      );
      if (reading !== undefined) {
        movedDuringRead = true;
      }
      known = false;
    },
    enqueue: async (channelIds, payload, now) => {
      if (await held()) {
        return;
      }
      const queued = await storage.notifications.enqueue(
        channelIds,
        "operator",
        payload,
        now
      );
      if (queued.length > 0) {
        lowered(now);
      }
    },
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
        lowered(now);
      }
    },
    held,
    flush: async () => {
      // A settlement that fails is logged; flush only waits for it.
      await Promise.all(
        [...writes].map((write) => write.catch(() => undefined))
      );
    },
    idle: async () => {
      while (reading !== undefined || inFlight.size > 0) {
        // biome-ignore lint/performance/noAwaitInLoops: a settled delivery may start the next one
        await Promise.all([reading, ...inFlight.values()]);
      }
    },
    run,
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
    wake: (now) => {
      lowered(now);
      run(now);
    },
  };
}

/** What an attempt's outcome leaves on its notification: sent, a retry at its backoff, or failed for good, a down one to go again as a new one. */
function settlementOf(
  { attempts: before, payload }: QueuedNotification,
  outcome: SendOutcome,
  at: number
): NotificationSettlement {
  const attempts = before + 1;
  if (outcome.ok) {
    return { at, attempts, status: "sent" };
  }
  const next = nextAttemptAt(attempts, at);
  return next === undefined
    ? {
        ...(payload.type === "monitor.down" && { againAt: at + downAgainMs }),
        at,
        attempts,
        failure: outcome.failure,
        status: "failed",
      }
    : {
        attempts,
        failure: outcome.failure,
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
  const next =
    settlement.status === "pending"
      ? settlement.nextAttemptAt
      : settlement.status === "failed" && settlement.againAt;
  const retry = next
    ? `; tried again in ${Math.round((next - at) / 1000)} s`
    : "; no retry is left";
  logError(
    `the notification ${notification.id} to ${to} failed (${failure.reason})${retry}`
  );
}

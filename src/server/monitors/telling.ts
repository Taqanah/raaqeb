/** What became of an open outage's down notification: what was sent, read from the queue, or what the scheduler says withholds it. */
import { sendsKept } from "@/server/notify/queue.ts";
import type { HoldRequests } from "@/server/scheduler/scheduler.ts";
import { readNotificationHold } from "@/server/settings/hold.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { notifies } from "@/shared/domain/events.ts";
import type { OutageSend, Telling } from "@/shared/schemas/detail.ts";
import type { Monitor } from "@/shared/schemas/monitor.ts";
import type { Notification } from "@/shared/schemas/notification.ts";
import type { Outage } from "@/shared/schemas/outage.ts";

type TellingStorage = Pick<
  Storage,
  "channels" | "monitors" | "notifications" | "settings"
>;

/** What says why nothing was sent, from the page's own read and the scheduler. */
interface TellingFacts {
  /** When the window that covers the monitor ends. */
  /** When the latest check started. */
  readonly checkedAt?: number | undefined;
  readonly coveredUntil: number | undefined;
  /** Absent when no scheduler runs. */
  readonly holdOf: HoldRequests["holdOf"] | undefined;
  readonly slowCount: HoldRequests["slowCount"] | undefined;
}

export async function readTelling(
  storage: TellingStorage,
  monitor: Monitor,
  outage: Outage | undefined,
  facts: TellingFacts
): Promise<Telling | undefined> {
  if (!outage || outage.endedAt !== undefined) {
    return await stillSlow(storage, monitor, facts);
  }
  const { announcedAt } = outage;
  return (
    (announcedAt === undefined
      ? undefined
      : await wentOut(storage, monitor, announcedAt)) ??
    (await notSent(storage, monitor, outage, facts))
  );
}

/** What the degraded notification of a monitor with no open outage waits for, when a channel takes it. */
async function stillSlow(
  storage: TellingStorage,
  monitor: Monitor,
  { slowCount }: TellingFacts
): Promise<Telling | undefined> {
  const count = slowCount?.(monitor.id);
  if (
    !(count && notifies(monitor, "degraded_started")) ||
    (await readNotificationHold(storage)) !== undefined
  ) {
    return;
  }
  const takers = await storage.notifications.takenBy(
    monitor.channels,
    "monitor.degraded_started"
  );
  return takers.size > 0 ? { ...count, kind: "counting_slow" } : undefined;
}

/** What each channel was told of the outage or waits to be, one the monitor no longer uses since it was let through; nothing when the record is whole and has none. */
async function wentOut(
  storage: TellingStorage,
  monitor: Monitor,
  since: number
): Promise<Telling | undefined> {
  // Its events and its channels change only by an edit, which moves its time: not edited since, they are what they were.
  const edited = monitor.updatedAt > since;
  if (!(notifies(monitor, "down") || edited)) {
    return;
  }
  const [channels, held, takers] = await Promise.all([
    storage.channels.list(),
    storage.notifications.ofOutage(monitor.id, since),
    downTakers(storage, monitor),
  ]);
  const sends = channels.flatMap(({ id, name }): OutageSend[] => {
    const { rows = [], told = false } = held.get(id) ?? {};
    const send = sendOf(rows);
    if (send) {
      return [{ ...send, channelId: id, name }];
    }
    return told && takers.has(id)
      ? [{ channelId: id, name, status: "not_kept" }]
      : [];
  });
  if (sends.length > 0) {
    return { kind: "sends", sends };
  }
  // A channel taken off the monitor since may have been told.
  return edited &&
    (await storage.notifications.cutSince(sendsKept, since)).size > 0
    ? { kind: "not_kept" }
    : undefined;
}

/** The monitor's channels that take Down, by the queue's own rule. */
const downTakers = (storage: TellingStorage, monitor: Monitor) =>
  storage.notifications.takenBy(monitor.channels, "monitor.down");

/** How the down notification went to one channel, by its sends, newest first: the one that waits, else the newest that arrived, before a reminder of it, else the newest that failed. */
function sendOf(own: readonly Notification[]) {
  const sent = own.filter(({ status }) => status === "sent");
  const send =
    own.find(
      ({ payload, status }) =>
        status === "pending" && payload.type === "monitor.down"
    ) ??
    sent.find(({ payload }) => payload.type === "monitor.down") ??
    sent.at(-1) ??
    own[0];
  return (
    send && {
      // One never tried has only the time it was due, which says nothing of when it goes.
      at: send.finishedAt ?? (send.failure ? send.nextAttemptAt : undefined),
      failure: send.failure,
      status: send.status,
    }
  );
}

/** Why the outage's notification went to no one, or has yet to go. */
async function notSent(
  storage: TellingStorage,
  monitor: Monitor,
  { announcedAt, startedAt }: Outage,
  { checkedAt = startedAt, coveredUntil, holdOf }: TellingFacts
): Promise<Telling | undefined> {
  // The state row says so already, for a monitor that is up too.
  if ((await downTakers(storage, monitor)).size === 0) {
    return;
  }
  if (!notifies(monitor, "down")) {
    return { kind: "event_off" };
  }
  if ((await readNotificationHold(storage)) !== undefined) {
    return;
  }
  if (announcedAt !== undefined) {
    return { kind: "no_record" };
  }
  const hold = holdOf?.(monitor.id);
  if (hold?.by === "window") {
    // None while the page's own read of the windows is a moment behind or ahead of the scheduler's.
    return coveredUntil === undefined
      ? undefined
      : { kind: "window", until: coveredUntil };
  }
  if (hold?.by === "counting") {
    return { kind: "counting", needed: hold.needed, seen: hold.seen };
  }
  if (hold) {
    const parent = await storage.monitors.find(hold.parentId);
    return parent && { id: parent.id, kind: "parent", name: parent.name };
  }
  // One that opened at a resume waits for the job's next missed run.
  return checkedAt < startedAt ? undefined : { kind: "due" };
}

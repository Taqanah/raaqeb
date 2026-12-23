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

/** What the queue holds of the outage's notification since it was let through, on whichever channels the monitor then had; nothing when the record is whole and has none. */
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
  const channels = await storage.channels.list();
  const ids = channels.map(({ id }) => id);
  const rows = (
    await storage.notifications.naming(monitor.id, ids, since)
  ).filter(
    ({ payload: { type } }) =>
      type === "monitor.down" || type === "monitor.reminder"
  );
  const told = new Map(
    ids.flatMap((id) => {
      const own = rows.filter(({ channelId }) => channelId === id);
      return own.length > 0 ? [[id, sendOf(own)] as const] : [];
    })
  );
  const silent = [...(await downTakers(storage, monitor))].filter(
    (id) => !told.has(id)
  );
  const cut =
    silent.length > 0 || told.size === 0
      ? await storage.notifications.cutSince(sendsKept, since)
      : new Set<string>();
  const sends = channels.flatMap(({ id, name }): OutageSend[] => {
    const send = told.get(id);
    if (send) {
      return [{ ...send, channelId: id, name }];
    }
    return silent.includes(id) && cut.has(id)
      ? [{ channelId: id, name, status: "not_kept" }]
      : [];
  });
  if (sends.length > 0) {
    return { kind: "sends", sends };
  }
  // A channel taken off the monitor since may have been told.
  return edited && cut.size > 0 ? { kind: "not_kept" } : undefined;
}

/** The monitor's channels that take Down, by the queue's own rule. */
const downTakers = (storage: TellingStorage, monitor: Monitor) =>
  storage.notifications.takenBy(monitor.channels, "monitor.down");

/** How one channel's sends went, newest first: the first that arrived, else the one tried again, as a lost down is within the hour, else the first that failed, else the one that waits longest. */
function sendOf(own: readonly Notification[]) {
  const send =
    own.findLast(({ status }) => status === "sent") ??
    own.findLast(
      ({ failure, status }) => status === "pending" && failure !== undefined
    ) ??
    own.findLast(({ failure }) => failure !== undefined) ??
    own.at(-1);
  return {
    // One never tried has only the time it was due, which says nothing of when it goes.
    at: send?.finishedAt ?? (send?.failure ? send.nextAttemptAt : undefined),
    failure: send?.failure,
    status: send?.status ?? "pending",
  };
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

/**
 * What an outage owes is queued in the transaction that opens, announces or ends it. Any other
 * notification the queue refuses waits in memory, first at the next pass. A reminder needs no stored
 * state: it falls on a multiple of its interval, and the ones missed while stopped are not sent.
 */
import type { z } from "zod";
import { error as logError, reasonOf } from "@/server/log.ts";
import type {
  MonitorEvent,
  OutageEvent,
  SeenDetail,
} from "@/server/scheduler/schedule.ts";
import type { Owed } from "@/server/storage/notifications.ts";
import type { Storage } from "@/server/storage/storage.ts";
import {
  downNeeds,
  goes,
  type Held,
  type Hold,
  holdOf,
} from "@/shared/domain/announcements.ts";
import { assertionRead } from "@/shared/domain/assertions.ts";
import { daysLeft } from "@/shared/domain/certificates.ts";
import { notifies } from "@/shared/domain/events.ts";
import {
  isReadable,
  type Monitor,
  type MonitorConfig,
  type StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import type {
  NotificationPayload,
  notificationMonitorSchema,
} from "@/shared/schemas/notification.ts";
import type { Outage } from "@/shared/schemas/outage.ts";
import {
  type ReasonCode,
  type ReasonName,
  reasonName,
  seenOf,
} from "@/shared/schemas/reason.ts";
import type { NotificationQueue } from "./queue.ts";

/** Where an operator notification's links point: the stored public address, or nothing when none is stored. */
export interface OperatorContext {
  readonly publicAddress: string | undefined;
}

type NotificationMonitor = z.infer<typeof notificationMonitorSchema>;

const iso = (ms: number): string => new Date(ms).toISOString();

const nameOf = (code: ReasonCode): ReasonName => reasonName(code) ?? "unknown";

/** What a notification names a monitor by, with its page in the admin area when a public address is stored. */
function namedMonitor(
  monitor: StoredMonitor,
  { publicAddress }: OperatorContext
): Omit<NotificationMonitor, "checkType"> {
  return {
    ...(publicAddress !== undefined && {
      adminUrl: `${publicAddress}/admin/monitors/${encodeURIComponent(monitor.id)}`,
    }),
    ...(monitor.description && { description: monitor.description }),
    id: monitor.id,
    name: monitor.name,
    target: monitor.target ?? null,
  };
}

const monitorOf = (
  monitor: Monitor,
  context: OperatorContext
): NotificationMonitor => ({
  ...namedMonitor(monitor, context),
  checkType: monitor.config.type,
});

/** What tells that a monitor's stored settings cannot be read, so it is not checked, or that they can be again. */
export const settingsNotification = (
  type: "monitor.readable" | "monitor.unreadable",
  monitor: StoredMonitor,
  context: OperatorContext,
  now: number
): NotificationPayload => ({
  data: { monitor: namedMonitor(monitor, context) },
  timestamp: iso(now),
  type,
});

type RecoveredPayload = Extract<
  NotificationPayload,
  { type: "monitor.recovered" }
>;

/** The notification of an outage's end. */
function recoveryOf(
  { startedAt, endedAt = startedAt }: Outage,
  at: number,
  monitor: Monitor,
  context: OperatorContext
): RecoveredPayload {
  return {
    data: {
      downtimeMs: endedAt - startedAt,
      monitor: monitorOf(monitor, context),
    },
    timestamp: iso(at),
    type: "monitor.recovered",
  };
}

/** What the check behind an outage expected and saw. A job's own failure is carried apart, with its message. */
function seenIn(detail: SeenDetail | undefined) {
  const { assertion, params } = detail ?? {};
  switch (params?.reason) {
    case "heartbeat_failed":
      return {};
    case "heartbeat_overran":
    case "slow":
      return { limitMs: params.limitMs, observedMs: params.observedMs };
    case "assertion_failed":
    case "not_a_number":
      return {
        ...(assertion && { assertion: assertionRead(assertion) }),
        ...seenOf(params),
      };
    default:
      return seenOf(params);
  }
}

/** The notification a monitor event sends, or nothing when the monitor does not notify it. */
export function notificationOf(
  event: MonitorEvent,
  monitor: Monitor,
  context: OperatorContext
): NotificationPayload | undefined {
  if (!notifies(monitor, event.kind)) {
    return;
  }
  const timestamp = iso(event.at);
  const named = monitorOf(monitor, context);
  switch (event.kind) {
    case "down": {
      if (!event.outage) {
        return;
      }
      const { publicAddress } = context;
      const { failure } = event;
      return {
        data: {
          // What a job that reported its own failure carried; nothing for a failure with neither part.
          ...(failure &&
            (failure.exitCode !== undefined ||
              failure.message !== undefined) && {
              failure: {
                ...(failure.exitCode !== undefined && {
                  exitCode: failure.exitCode,
                }),
                ...(failure.message !== undefined && {
                  message: failure.message,
                }),
              },
            }),
          ...(publicAddress !== undefined && {
            incidentUrl: `${publicAddress}/admin/incidents/new?monitor=${encodeURIComponent(monitor.id)}`,
          }),
          ...(event.locations && {
            locations: event.locations.map((location) => ({
              id: location.id,
              name: location.name ?? null,
            })),
          }),
          monitor: named,
          reason: nameOf(event.reason),
          ...seenIn(event.detail),
        },
        timestamp,
        type: "monitor.down",
      };
    }
    case "recovered": {
      const { outage } = event;
      return outage?.endedAt === undefined
        ? undefined
        : recoveryOf(outage, event.at, monitor, context);
    }
    case "degraded_started":
      return {
        data: {
          limitMs: monitor.degradedMs,
          monitor: named,
          observedMs: event.responseMs,
          // A degraded check succeeded, so its own reason is "ok"; slow is what the threshold makes of it.
          reason: "slow",
        },
        timestamp,
        type: "monitor.degraded_started",
      };
    case "degraded_ended":
      return {
        data: { monitor: named },
        timestamp,
        type: "monitor.degraded_ended",
      };
    case "domain_expiring":
      return {
        data: {
          domain: {
            daysLeft: daysLeft(event.expiresAt, event.at),
            expiresAt: iso(event.expiresAt),
            name: event.domain,
          },
          monitor: named,
        },
        timestamp,
        type: "monitor.domain_expiring",
      };
    default:
      return {
        data: {
          certificate: {
            daysLeft: daysLeft(event.validTo, event.at),
            intermediate: event.intermediate,
            notAfter: iso(event.validTo),
          },
          monitor: named,
        },
        timestamp,
        type: "monitor.certificate_expiring",
      };
  }
}

/** A reminder's notification: the monitor is still down, `now` minus the start of the outage, or of the trouble it is part of, after it went down. `detail` is what the check that opened the outage saw. */
export function reminderOf(
  monitor: Monitor,
  outage: Outage,
  context: OperatorContext,
  now: number,
  detail?: SeenDetail
): NotificationPayload {
  return {
    data: {
      downForMs: now - outage.startedAt,
      monitor: monitorOf(monitor, context),
      reason: nameOf(outage.reason),
      ...seenIn(detail),
    },
    timestamp: iso(now),
    type: "monitor.reminder",
  };
}

/** When the next reminder counted from `from` falls: the first whole multiple of the interval after it that is later than `sentAt`, the last send. */
export function nextReminderAt(
  from: number,
  reminderMs: number,
  sentAt: number
): number {
  const sent = Math.floor((sentAt - from) / reminderMs);
  return from + reminderMs * (sent + 1);
}

/** A monitor's open outage as the notifications hold it. */
interface Entry {
  /** The operator acknowledged it, which ends its reminders. */
  readonly acknowledged: boolean;
  /** Its down notification was let through. */
  readonly announced: boolean;
  /** When its latest down check began, in this run: what an announcement tried again is judged by. */
  readonly checkedAt?: number;
  /** What the check that opened it saw; a restart forgets it. */
  readonly detail?: SeenDetail | undefined;
  readonly outage: Outage;
  /** An earlier trouble whose recovered notification waits: owed again if this outage ends untold. */
  readonly owed?: Trouble | undefined;
  /** When its last notification went, down or reminder. */
  readonly sentAt: number;
  /** When its down notification went; one that opened in a trouble already told has that trouble's before `announced` says it is stored. */
  readonly toldAt?: number;
  /** The time a write of its announcement failed with, perhaps after it was made: the retry writes the same, and accepts finding it. */
  readonly triedAt?: number;
}

/** The last outage of a trouble whose recovered notification waits for more good checks. */
interface Trouble
  extends Pick<Entry, "detail" | "outage" | "sentAt" | "toldAt"> {
  /** While a maintenance window holds the notification: when the check that ended it began, and what it checked. */
  readonly over?: { readonly at: number; readonly config: MonitorConfig };
  /** The channels that had not taken its down notification by then. */
  readonly untold?: Set<string>;
}

/** Whether the outage's next reminder is due and the monitor sends it. */
function reminderDue(monitor: Monitor, entry: Entry, now: number): boolean {
  const { failureThreshold = 1, reminderMs, successThreshold = 1 } = monitor;
  // A down that waited for enough checks may be told a moment before a multiple of its outage's start, and a trouble has more than one start.
  const from =
    failureThreshold > 1 || successThreshold > 1 ? entry.toldAt : undefined;
  return (
    reminderMs !== undefined &&
    notifies(monitor, "down") &&
    now >=
      nextReminderAt(from ?? entry.outage.startedAt, reminderMs, entry.sentAt)
  );
}

/** How many stored checks are read after a restart for a recovered notification still owed. */
const lookBackChecks = 100;

export interface OperatorNotificationsOptions {
  /** Before a down notification first goes: resolves once each monitor the monitor depends on has a check begun at `since` or later, so `parents` then says what is true; answers whether there was any to wait for. */
  readonly confirm?: (monitorId: string, since: number) => Promise<boolean>;
  /** The stored public address as the scheduler last read it. */
  readonly context: () => OperatorContext;
  /** Whether the monitor's latest checks in a row are fewer than its threshold asks; absent, one check is enough. */
  readonly counting?: (monitorId: string) => boolean;
  /** Whether a maintenance window in progress covers the monitor now, which suppresses its notifications and reminders; absent, none is covered. */
  readonly covers?: (monitorId: string) => boolean;
  /** Whether the scheduler has stopped; nothing new is queued. */
  readonly isStopped: () => boolean;
  /** Whether the monitor depends on any, whether one of those is known to be down now, and when one last stopped holding it; absent, none holds it. */
  readonly parents?: (
    monitorId: string
  ) => Pick<Held, "freedAt" | "parentDown"> & { readonly any: boolean };
  /** A monitor's latest stored checks, newest first, for what its last outage was owed before a restart; absent, nothing is. */
  readonly recent?: Storage["checks"]["recent"];
  /** The monitor is down by a check begun before its parents let go: its next check is wanted now. */
  readonly recheck?: (monitorId: string) => void;
}

export interface OperatorNotifications {
  /** The operator acknowledged this outage: its reminders stop, and nothing else changes. One the notifications do not hold yet is remembered until its entry is stored, its outage recovers or another opens. */
  acknowledge: (outage: Outage) => void;
  /** Monitors appeared with their history, as an import writes them: the next pass reads the open outages again and takes up the ones it does not know. */
  adopt: () => void;
  /** The clock was set, and storage brought each open outage that began later than `now` back to it: reminders count from no later time. */
  clockSet: (now: number) => void;
  /** What withholds the monitor's notifications now; nothing when they go. */
  holdOf: (monitorId: string) => Hold | undefined;
  /** Resolves once no reminder pass is under way; tests wait on it, and stop does. */
  idle: () => Promise<void>;
  /** What an outage owes as it opens or closes; nothing while it is held, its parents are to be checked first or good checks are still counted. One that opens in a trouble already told takes its time and sends nothing. Throws when the storage does not answer. */
  owed: (
    event: OutageEvent,
    monitor: Monitor,
    now: number,
    checkedAt?: number
  ) => Promise<Owed | undefined>;
  /** Queues what the event sends, but for what its outage's change queued already. `checkedAt` is when a down event's check began. A down that did not go now, or a warning refused or held, answers false; a warning's pass raises it again. Never throws. */
  raise: (
    event: MonitorEvent,
    monitor: Monitor,
    now: number,
    checkedAt?: number
  ) => Promise<boolean>;
  /** On the tick: queues the reminders that are due for the monitors that are still down and not covered. Never waits for it and never throws. */
  remind: (
    now: number,
    monitors: readonly Monitor[],
    isDown: (monitorId: string) => boolean
  ) => void;
  /** A check begun at `checkedAt` found the monitor still down: an outage held until now (a restart, a parent, a threshold) is announced if nothing holds it any more. Never throws. */
  stillDown: (
    monitor: Monitor,
    checkedAt: number,
    now: number,
    seen?: OutageEvent
  ) => Promise<unknown>;
  /** A check found the monitor good: the recovered notification its last outage is still owed goes once enough of them did in a row. Never throws. */
  stillUp: (monitor: Monitor, checkedAt: number, now: number) => Promise<void>;
  /** Windows completing left these monitors uncovered: each still down is told now, whether or not it was before the window, and each that recovered inside it, one in `setAside` too, gets its recovered notification. Never throws. */
  uncovered: (
    monitorIds: readonly string[],
    now: number,
    monitors: readonly Monitor[],
    setAside?: readonly StoredMonitor[]
  ) => Promise<void>;
}

export function createOperatorNotifications(
  storage: Pick<Storage, "outages">,
  queue: Pick<NotificationQueue, "enqueue" | "held" | "wake">,
  options: OperatorNotificationsOptions
): OperatorNotifications {
  const down = new Map<string, Entry>();
  /** The last outage of each monitor whose trouble goes on: told, closed, and still owed a recovered notification. */
  const recovering = new Map<string, Trouble>();
  /** The monitors whose last outage is known in this run, so what one was owed before a restart is read once. */
  const lookedBack = new Set<string>();
  /** The announcements under way, by monitor: the retry leaves these alone, and `idle` waits for them. */
  const underWay = new Map<string, Promise<boolean>>();
  const heldOf = (monitorId: string): Held => ({
    counting: options.counting?.(monitorId) ?? false,
    covered: options.covers?.(monitorId) ?? false,
    parentDown: false,
    ...options.parents?.(monitorId),
  });
  /** An acknowledgement that came before its outage's entry (during the boot read, or between the outage opening and its down event): each monitor's acknowledged outage by its start, taken up when that outage's entry is stored. */
  const acknowledgedEarly = new Map<string, number>();
  const isAcknowledged = (outage: Outage): boolean =>
    outage.acknowledgedAt !== undefined ||
    acknowledgedEarly.get(outage.monitorId) === outage.startedAt;
  /** Whether the outages open at boot are known, so their reminders go on after a restart. */
  let seeded = false;
  let pass: Promise<void> | undefined;
  // ponytail: no cap; one database failure holds only the state changes it spans, a handful per monitor.
  /** The notifications the queue refused of a check's other events and of a window's end, oldest first; each is queued again before anything newer. Held in memory, so a restart before the database answers again loses them. */
  const unsent: {
    readonly monitor: Monitor;
    readonly now: number;
    readonly payload: NotificationPayload;
  }[] = [];
  let flushing: Promise<boolean> | undefined;
  /** The monitors a window's end uncovered before the open outages could be read; their down notification goes at the pass that reads them. */
  const endsWaiting = new Set<string>();

  /** Queues the notification for the monitor's channels; answers whether it is queued, or had nowhere to go. */
  async function send(
    monitor: Monitor,
    payload: NotificationPayload,
    now: number
  ): Promise<boolean> {
    if (monitor.channels.length === 0) {
      return true;
    }
    try {
      await queue.enqueue(monitor.channels, payload, now);
      return true;
    } catch (error) {
      logError(
        `the ${payload.type} notification of the monitor ${monitor.id} was not queued: ${reasonOf(error)}`
      );
      return false;
    }
  }

  /** Queues the kept notifications in order; answers whether none is left. One flush at a time, so none is queued twice. */
  function flush(): Promise<boolean> {
    flushing ??= (async () => {
      while (unsent.length > 0) {
        const [head] = unsent;
        // biome-ignore lint/performance/noAwaitInLoops: in order, and the first refusal stops the flush
        if (!(head && (await send(head.monitor, head.payload, head.now)))) {
          return false;
        }
        unsent.shift();
      }
      return true;
    })().finally(() => {
      flushing = undefined;
    });
    return flushing;
  }

  /** The outage from its trouble's start (CONTEXT.md "Trouble"): the outages told as one hold the time of the one down notification, so a later one's is before it started. */
  async function wholeOf({ outage, toldAt }: Trouble): Promise<Outage> {
    const { monitorId, startedAt } = outage;
    if (toldAt === undefined || toldAt >= startedAt) {
      return outage;
    }
    try {
      const first = (await storage.outages.list(monitorId, toldAt)).findLast(
        (each) => each.announcedAt === toldAt
      );
      return { ...outage, startedAt: first?.startedAt ?? startedAt };
    } catch {
      return outage;
    }
  }

  /** The monitor's last told outage while its trouble goes on, at a check begun at `at`; after a restart it is read once: closed by a good check, and not followed by enough of them in a row since. */
  async function troubleOf(
    monitor: Monitor,
    at: number
  ): Promise<Trouble | undefined> {
    const { id, successThreshold = 1 } = monitor;
    if (recovering.has(id) || lookedBack.has(id)) {
      return recovering.get(id);
    }
    lookedBack.add(id);
    if (successThreshold === 1 || !options.recent) {
      return;
    }
    try {
      const outages = await storage.outages.list(id);
      const last = outages.find(
        (each) => each.announcedAt !== undefined && each.startedAt < at
      );
      const checks = (await options.recent(id, lookBackChecks)).filter(
        (each) => each.startedAt < at
      );
      // One a pause closed has no good check at its end.
      const end = checks.findIndex(
        ({ result, startedAt }) =>
          startedAt === last?.endedAt && result !== "down"
      );
      let good = 0;
      const since = checks.slice(0, end + 1).toReversed();
      const enough = since.findIndex(({ result }) => {
        good = result === "down" ? 0 : good + 1;
        return good >= successThreshold;
      });
      if (!last || end === -1 || (enough !== -1 && enough < end)) {
        return;
      }
      // The process may have died between the check that made enough and what it owed.
      const { endedAt = at } = last;
      if (
        enough === end &&
        (await storage.outages.recovered(id, endedAt, at))
      ) {
        return;
      }
      const trouble = { outage: last, sentAt: at, toldAt: last.announcedAt };
      recovering.set(id, trouble);
      return trouble;
    } catch (error) {
      // The next failure is told again, which errs on the side of telling.
      logError(
        `what the last outage of the monitor ${id} was owed could not be read: ${reasonOf(error)}`
      );
    }
  }

  /** Whether an outage that opens now is part of the trouble, already told: not when the monitor changed since (an edit, a pause), when it is counted and told on its own and what the trouble is owed waits. */
  const goesOn = (
    trouble: Trouble | undefined,
    { updatedAt }: Monitor
  ): trouble is Trouble =>
    trouble !== undefined &&
    trouble.over === undefined &&
    updatedAt <= (trouble.outage.endedAt ?? Number.NEGATIVE_INFINITY);

  /** Holds the outage that opened; answers whether its own down notification went with it. */
  async function take(
    outage: Outage,
    monitor: Monitor,
    detail: SeenDetail | undefined
  ): Promise<boolean> {
    const trouble = await troubleOf(monitor, outage.startedAt);
    const { announcedAt } = outage;
    const part = goesOn(trouble, monitor);
    recovering.delete(monitor.id);
    down.set(monitor.id, {
      acknowledged: isAcknowledged(outage),
      announced: announcedAt !== undefined,
      detail,
      outage,
      owed: part ? undefined : trouble,
      sentAt: part ? trouble.sentAt : outage.startedAt,
      toldAt: part ? trouble.toldAt : announcedAt,
    });
    // Taken up, or of an outage this one replaced.
    acknowledgedEarly.delete(monitor.id);
    return announcedAt !== undefined && !part;
  }

  async function seed(now: number): Promise<boolean> {
    try {
      for (const outage of await storage.outages.ongoing()) {
        if (down.has(outage.monitorId)) {
          continue;
        }
        // Reminders missed while stopped are not sent: the next one is the next multiple after boot. An outage that opened during this read counts from its own start.
        down.set(outage.monitorId, {
          acknowledged: isAcknowledged(outage),
          announced: outage.announcedAt !== undefined,
          outage,
          sentAt: Math.max(now, outage.startedAt),
          toldAt: outage.announcedAt,
        });
      }
      return true;
    } catch (error) {
      logError(
        `the open outages could not be read for their reminders: ${reasonOf(error)}`
      );
      return false;
    }
  }

  /** Tries again each down notification that never went: one whose record could not be written, or that what held it let go of with no event, is due here and not only at its next down check. Nothing waits for it but `idle`, and one under way is left alone. */
  function retryDue(now: number, byId: ReadonlyMap<string, Monitor>): void {
    for (const [id, entry] of down) {
      const monitor = byId.get(id);
      const { checkedAt } = entry;
      if (
        monitor &&
        !(entry.announced || underWay.has(id)) &&
        checkedAt !== undefined
      ) {
        // Its parents were checked when its own check settled: a check of theirs begun since is fresh enough.
        announce(monitor, checkedAt, now, undefined, checkedAt).catch(
          () => undefined
        );
      }
    }
  }

  async function remindDue(
    now: number,
    monitors: readonly Monitor[],
    isDown: (monitorId: string) => boolean
  ): Promise<void> {
    if (!(await readyToRemind(now, monitors))) {
      return;
    }
    const byId = new Map(monitors.map((monitor) => [monitor.id, monitor]));
    for (const [id, entry] of down) {
      const monitor = byId.get(id);
      if (!monitor || monitor.paused || !isDown(id)) {
        down.delete(id);
        continue;
      }
      if (
        entry.acknowledged ||
        !goes("reminder", heldOf(id), entry.announced)
      ) {
        continue;
      }
      if (!reminderDue(monitor, entry, now)) {
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: one queue write per due reminder, rare
      const sent = await send(
        monitor,
        reminderOf(
          monitor,
          await wholeOf(entry),
          options.context(),
          now,
          entry.detail
        ),
        now
      );
      // A reminder the queue refused is tried again at the next pass. The entry is read again after the write, so an acknowledgement or a recovery made meanwhile stands.
      const live = down.get(id);
      if (sent && live?.outage === entry.outage) {
        down.set(id, { ...live, sentAt: now });
      }
    }
    // After the loop dropped the outages of monitors paused, deleted or no longer down.
    retryDue(now, byId);
  }

  /** The monitor's channels as an outage's change queues for them: none under a notification hold. */
  const channelsOf = async (monitor: Monitor): Promise<readonly string[]> =>
    monitor.channels.length === 0 || (await queue.held())
      ? []
      : monitor.channels;

  /** Announces the outage, the fact its recovered notification and its reminders follow, and queues its down notification with it; answers whether both were stored: not when the outage ended first or the database did not answer, and the next pass tries again. */
  async function letThrough(
    monitor: Monitor,
    entry: Entry,
    payload: NotificationPayload | undefined,
    now: number
  ): Promise<boolean> {
    const { monitorId, startedAt } = entry.outage;
    const tried = entry.toldAt ?? down.get(monitorId)?.triedAt;
    const at = tried ?? now;
    const again = tried !== undefined;
    try {
      const owed = { at, channelIds: await channelsOf(monitor), payload };
      if (
        !(await storage.outages.announce(monitorId, startedAt, owed, again))
      ) {
        // Ended or announced in the database, whatever is held here: no retry until a down check says more.
        const stale = down.get(monitorId);
        if (stale?.outage === entry.outage) {
          down.set(monitorId, { ...stale, checkedAt: undefined });
        }
        return false;
      }
    } catch (error) {
      logError(
        `the down notification of the monitor ${monitorId} waits: its outage could not be marked as announced: ${reasonOf(error)}`
      );
      const failed = down.get(monitorId);
      if (failed?.outage === entry.outage) {
        // With no down check behind it, as at a window's end, it is due as of now.
        const { checkedAt = now } = failed;
        down.set(monitorId, { ...failed, checkedAt, triedAt: at });
      }
      return false;
    }
    const live = down.get(monitorId);
    if (live?.outage === entry.outage) {
      down.set(monitorId, { ...live, announced: true, toldAt: at });
    }
    queue.wake(monitor.channels, now);
    return true;
  }

  /** Sends the outage's down notification, the event's own when a check raised it now, and counts the reminders from a later one. An outage announced before is told again as its window ends, which changes nothing stored: that one is kept for the queue. Answers whether it went. */
  async function sendDown(
    monitor: Monitor,
    entry: Entry,
    now: number,
    event?: OutageEvent
  ): Promise<boolean> {
    const { outage } = entry;
    const payload = notificationOf(
      event
        ? { ...event, outage }
        : {
            at: now,
            kind: "down",
            monitorId: monitor.id,
            outage,
            ...(entry.detail && { detail: entry.detail }),
            reason: outage.reason,
          },
      monitor,
      options.context()
    );
    if (
      !(entry.announced || (await letThrough(monitor, entry, payload, now)))
    ) {
      return false;
    }
    const live = down.get(monitor.id);
    if (!event?.outage && live?.outage === outage) {
      down.set(monitor.id, { ...live, sentAt: now });
    }
    if (entry.announced && payload) {
      unsent.push({ monitor, now, payload });
    }
    return true;
  }

  /** Sends the monitor's open outage's down notification if it never went and a check begun at `checkedAt` says it may, after its parents were checked: the one way it first goes outside a window's end. */
  function announce(
    monitor: Monitor,
    checkedAt: number,
    now: number,
    event?: OutageEvent,
    since = now
  ): Promise<boolean> {
    const { id } = monitor;
    const run = announcing(monitor, checkedAt, now, event, since).finally(
      () => {
        if (underWay.get(id) === run) {
          underWay.delete(id);
        }
      }
    );
    underWay.set(id, run);
    return run;
  }

  async function announcing(
    monitor: Monitor,
    checkedAt: number,
    now: number,
    event: OutageEvent | undefined,
    since: number
  ): Promise<boolean> {
    const { id } = monitor;
    if (!down.has(id)) {
      seeded ||= await seed(now);
    }
    const known = down.get(id);
    if (!known) {
      return false;
    }
    const entry = { ...known, checkedAt };
    down.set(id, entry);
    if (entry.toldAt !== undefined) {
      // Told with the trouble it is part of: it holds that time and sends nothing.
      if (!entry.announced) {
        await letThrough(monitor, entry, undefined, now);
      }
      return false;
    }
    const needs = () => {
      const live = down.get(id);
      return live?.outage === entry.outage
        ? downNeeds(live.announced, heldOf(id), checkedAt)
        : undefined;
    };
    // A new outage has its parents checked even behind one known to be down, whose state may be an interval old.
    const first = event?.outage
      ? downNeeds(false, { ...heldOf(id), parentDown: false }, checkedAt)
      : needs();
    const waited = first === "send" && (await options.confirm?.(id, since));
    const need = needs();
    if (need === "check") {
      options.recheck?.(id);
    }
    // Stopped while its parents were checked, it stays unannounced, and the next run's first down check decides.
    if (need !== "send" || (waited && options.isStopped())) {
      return false;
    }
    const went = await sendDown(monitor, entry, now, event);
    await flush();
    return went;
  }

  /** The trouble the monitor is owed a recovered notification for as its outage closes: this outage's, if its down notification went, or an earlier one's. */
  async function troubleClosed(
    outage: Outage,
    monitor: Monitor
  ): Promise<Trouble | undefined> {
    const entry = down.get(monitor.id);
    const toldAt = outage.announcedAt ?? entry?.toldAt;
    return toldAt === undefined
      ? (entry?.owed ??
          (await troubleOf(monitor, outage.endedAt ?? outage.startedAt)))
      : {
          detail: entry?.detail,
          outage,
          sentAt: entry?.sentAt ?? toldAt,
          toldAt,
        };
  }

  /** Takes in that the monitor's outage closed, or that it is good again after a pause closed it: what its trouble is owed went with the close, or waits for more good checks or a window's end. */
  async function closed(
    outage: Outage | undefined,
    monitor: Monitor,
    now: number
  ): Promise<void> {
    const { id } = monitor;
    const waits = !goes("recovered", heldOf(id), true);
    let trouble = down.get(id)?.owed;
    if (outage && waits) {
      trouble = await troubleClosed(outage, monitor);
    }
    down.delete(id);
    acknowledgedEarly.delete(id);
    if (outage && !waits) {
      // Queued with the outage's end.
      lookedBack.add(id);
      recovering.delete(id);
      queue.wake(monitor.channels, now);
    } else if (trouble) {
      lookedBack.add(id);
      recovering.set(id, trouble);
    }
  }

  /** What the end of the trouble owes: its recovered notification, with the whole trouble as its downtime, and in place of a down one still waiting, the one that says both. */
  async function recoveryOwed(
    monitor: Monitor,
    trouble: Trouble,
    at: number,
    now: number
  ): Promise<Owed> {
    const context = options.context();
    const outage = await wholeOf(trouble);
    const recovery = recoveryOf(outage, at, monitor, context);
    return {
      at: now,
      channelIds: await channelsOf(monitor),
      inPlaceOfDown: {
        ...recovery,
        data: {
          ...recovery.data,
          down: { reason: nameOf(outage.reason), ...seenIn(trouble.detail) },
        },
      },
      payload: notificationOf(
        {
          at,
          kind: "recovered",
          monitorId: monitor.id,
          outage,
          reason: outage.reason,
        },
        monitor,
        context
      ),
      untold: trouble.untold,
    };
  }

  /** Queues what the monitor's trouble is owed once enough good checks in a row end it; one the database refuses is tried again at the next. */
  async function recover(
    monitor: Monitor,
    at: number,
    now: number
  ): Promise<void> {
    const { id } = monitor;
    const trouble = await troubleOf(monitor, at);
    const held = heldOf(id);
    if (!trouble || held.counting) {
      return;
    }
    const over = trouble.over ?? { at, config: monitor.config };
    try {
      if (!goes("recovered", held, true)) {
        const { untold = new Set<string>() } = trouble;
        recovering.set(id, { ...trouble, over, untold });
        for (const channelId of await storage.outages.withdraw(id)) {
          untold.add(channelId);
        }
        return;
      }
      const { endedAt = over.at } = trouble.outage;
      const owed = await recoveryOwed(monitor, trouble, over.at, now);
      await storage.outages.recover(id, endedAt, owed);
      recovering.delete(id);
      queue.wake(monitor.channels, now);
    } catch (error) {
      logError(
        `the recovered notification of the monitor ${id} waits: ${reasonOf(error)}`
      );
    }
  }

  /** Queues the down notification of each uncovered monitor still down and counts its reminders from it; one behind a parent that is down waits for that parent, and one never told for enough failing checks. `found` is each open outage as the window's end found it. */
  async function queueEnds(
    monitorIds: Iterable<string>,
    now: number,
    monitors: readonly Monitor[],
    found: ReadonlyMap<string, Entry> | undefined
  ): Promise<void> {
    const byId = new Map(monitors.map((monitor) => [monitor.id, monitor]));
    for (const id of monitorIds) {
      const entry = down.get(id);
      const monitor = byId.get(id);
      const was = found?.get(id);
      if (
        !(entry && monitor) ||
        monitor.paused ||
        // Closed, opened again or announced by a check since the window's end: it sent its own.
        (found !== undefined &&
          (was?.outage !== entry.outage ||
            was.announced !== entry.announced)) ||
        heldOf(id).parentDown ||
        (entry.toldAt === undefined && heldOf(id).counting)
      ) {
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: one small write per monitor a window's end uncovers, in order
      await sendDown(monitor, entry, now);
    }
  }

  /** Reads the open outages once, queues the window ends that waited for them, and sends what is kept; answers whether reminders may go, since a reminder never goes before the down notification it repeats. */
  async function readyToRemind(
    now: number,
    monitors: readonly Monitor[]
  ): Promise<boolean> {
    seeded ||= await seed(now);
    if (!seeded) {
      return false;
    }
    const waiting = [...endsWaiting];
    endsWaiting.clear();
    await queueEnds(waiting, now, monitors, undefined);
    return await flush();
  }

  /** The down notifications of a window's end; when the open outages cannot be read yet, they wait for the next pass that reads them. */
  async function downAtEnd(
    monitorIds: readonly string[],
    now: number,
    monitors: readonly Monitor[],
    found: ReadonlyMap<string, Entry> | undefined
  ): Promise<void> {
    seeded ||= await seed(now);
    if (!seeded) {
      for (const id of monitorIds) {
        endsWaiting.add(id);
      }
      return;
    }
    await queueEnds(monitorIds, now, monitors, found);
    await flush();
  }

  return {
    acknowledge: (outage) => {
      const entry = down.get(outage.monitorId);
      // The entry keeps its outage as it is, so a window's end still knows it for its down notification.
      if (entry?.outage.startedAt === outage.startedAt) {
        down.set(outage.monitorId, { ...entry, acknowledged: true });
      } else {
        acknowledgedEarly.set(outage.monitorId, outage.startedAt);
      }
    },
    adopt: () => {
      seeded = false;
    },
    clockSet: (now) => {
      for (const [id, entry] of down) {
        const { outage } = entry;
        down.set(id, {
          ...entry,
          outage:
            outage.startedAt > now ? { ...outage, startedAt: now } : outage,
          sentAt: Math.min(entry.sentAt, now),
        });
      }
      // Its outage is closed, and stays as it was recorded.
      for (const [id, trouble] of recovering) {
        recovering.set(id, {
          ...trouble,
          sentAt: Math.min(trouble.sentAt, now),
        });
      }
    },
    holdOf: (monitorId) => holdOf(heldOf(monitorId)),
    idle: async () => {
      await pass;
      await Promise.all(underWay.values());
      await flushing;
    },
    owed: async (event, monitor, now, checkedAt = event.at) => {
      const { outage } = event;
      const held = heldOf(monitor.id);
      if (!outage) {
        return;
      }
      if (event.kind === "recovered") {
        // Good checks still counted, or a window over it: the trouble's end queues it.
        const trouble = goes("recovered", held, true)
          ? await troubleClosed(outage, monitor)
          : undefined;
        return (
          trouble &&
          (await recoveryOwed(
            monitor,
            trouble,
            trouble.over?.at ?? event.at,
            now
          ))
        );
      }
      const trouble = await troubleOf(monitor, outage.startedAt);
      if (goesOn(trouble, monitor) && trouble.toldAt !== undefined) {
        return { at: trouble.toldAt, channelIds: [], payload: undefined };
      }
      return options.parents?.(monitor.id).any ||
        downNeeds(false, held, checkedAt) !== "send"
        ? undefined
        : {
            at: now,
            channelIds: await channelsOf(monitor),
            payload: notificationOf(event, monitor, options.context()),
          };
    },
    raise: async (event, monitor, now, checkedAt = event.at) => {
      if (event.kind === "down") {
        if (event.outage) {
          const went = await take(event.outage, monitor, event.detail);
          if (event.outage.announcedAt !== undefined) {
            queue.wake(monitor.channels, now);
            return went;
          }
        }
        // Held, its outage stays known for the notification once nothing holds it.
        return await announce(monitor, checkedAt, now, event);
      }
      if (event.kind === "recovered") {
        await closed(event.outage, monitor, now);
        return true;
      }
      const warning =
        event.kind === "certificate_expiring" ||
        event.kind === "domain_expiring";
      // A warning that does not go answers not queued, so it is raised again once nothing holds it.
      if (!goes(event.kind, heldOf(monitor.id), false)) {
        return !warning;
      }
      const payload = notificationOf(event, monitor, options.context());
      if (!payload) {
        return true;
      }
      // The certificate and registration passes raise a refused warning again themselves, and a restart does not lose it.
      if (warning) {
        return await send(monitor, payload, now);
      }
      unsent.push({ monitor, now, payload });
      await flush();
      return true;
    },
    remind: (now, monitors, isDown) => {
      if (pass !== undefined || options.isStopped()) {
        return;
      }
      const current: Promise<void> = remindDue(now, monitors, isDown).finally(
        () => {
          if (pass === current) {
            pass = undefined;
          }
        }
      );
      pass = current;
    },
    // One under way is left alone: after a failed write, two tries could each find the saved time and both send.
    stillDown: (monitor, checkedAt, now, seen) =>
      underWay.get(monitor.id) ?? announce(monitor, checkedAt, now, seen),
    stillUp: recover,
    uncovered: async (monitorIds, now, monitors, setAside = []) => {
      // The open outages as the window's end finds them, before anything can move them.
      const found = seeded
        ? new Map(
            monitorIds.flatMap((id) => {
              const entry = down.get(id);
              return entry ? [[id, entry] as const] : [];
            })
          )
        : undefined;
      // After any pass under way and in its place, so a reminder and this never interleave.
      const previous = pass;
      const current = (async () => {
        await previous;
        await downAtEnd(monitorIds, now, monitors, found);
        const ended = new Set(monitorIds);
        for (const monitor of [...monitors, ...setAside]) {
          const over = recovering.get(monitor.id)?.over;
          if (over && !monitor.paused && ended.has(monitor.id)) {
            // One that cannot be read since recovered by the settings it was checked with.
            const { config } = isReadable(monitor) ? monitor : over;
            // biome-ignore lint/performance/noAwaitInLoops: one queue write per recovery the window held
            await recover({ ...monitor, config }, now, now);
          }
        }
      })();
      pass = current;
      try {
        await current;
      } finally {
        if (pass === current) {
          pass = undefined;
        }
      }
    },
  };
}

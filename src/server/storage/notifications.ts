/**
 * The notifications repository: the queue and the recent
 * sends in one table, of channels and subscriptions alike. A pending
 * notification waits for its next attempt; a sent or failed one records how
 * its last attempt went. A notification's lane is its channel or its
 * subscription: a lane's notifications go out in the order they were
 * queued, so a lane whose oldest pending notification is not due yet sends
 * nothing newer. Rows never leave this file:
 * every answer is a `Notification` or a `SubscriberNotification` of
 * shared/schemas.
 */
import { inArray, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { z } from "zod";
import { eventOf, topicOf } from "@/shared/domain/events.ts";
import {
  type ChannelNotificationKind,
  type Notification,
  type NotificationPayload,
  type NotificationType,
  notificationKinds,
  notificationPayloadSchema,
  notificationStatuses,
  type SendFailure,
} from "@/shared/schemas/notification.ts";
import {
  reasonName,
  reasonParamsSchema,
  reasons,
} from "@/shared/schemas/reason.ts";
import {
  type SubscriberNotification,
  type SubscriberPayload,
  subscriberPayloadSchema,
} from "@/shared/schemas/subscription.ts";
import type { Executor } from "./connection.ts";
import { eventsTaken } from "./told.ts";

/** What one attempt left: delivered, given up, or waiting until a later time. */
export type NotificationSettlement =
  | {
      readonly status: "sent";
      readonly attempts: number;
      readonly at: number;
    }
  | {
      readonly status: "failed";
      readonly attempts: number;
      readonly at: number;
      readonly failure: SendFailure;
    }
  | {
      readonly status: "pending";
      readonly at: number;
      readonly attempts: number;
      /** Everything queued before its next attempt goes first, as when its receiver takes the others and not it. */
      readonly behind?: boolean | undefined;
      readonly failure: SendFailure;
      readonly nextAttemptAt: number;
    };

/** Rows a statement writes at most: a row has fourteen parameters, and both backends cap a statement at 65,535 (Postgres by its protocol; Bun's SQLite numbers them in 16 bits past that, probed on this branch). */
const rowsPerInsert = 500;

/** A notification the queue holds: for a channel or for a subscription. */
export type QueuedNotification = Notification | SubscriberNotification;

/** One to send now. */
export type DueNotification = QueuedNotification & {
  /** Whether another waits behind it in its channel, one that stepped aside left out; a subscription's never says so. */
  readonly behind: boolean;
};

type Recovered = Extract<NotificationPayload, { type: "monitor.recovered" }>;

/** What an outage's change tells the monitor's channels, written in the transaction that writes the change. */
export type Owed = { readonly at: number } & (
  | {
      readonly tells: "down";
      /** Nothing when the monitor does not send Down. */
      readonly payload: NotificationPayload | undefined;
    }
  /** The outage goes on from one told before. */
  | { readonly tells: "nothing" }
  | {
      readonly tells: "recovered";
      /** What a channel gets in place of a down notification it has not taken, which adds what that one said; nothing while a hold lasts. */
      readonly missed: Recovered | undefined;
      /** Nothing when the monitor does not send Recovered. */
      readonly payload: Recovered | undefined;
      /** The down one, for a channel that never heard of the outage. */
      readonly unheard?: NotificationPayload | undefined;
    }
);

/** The lane a notification waits in: its channel, or its subscription. */
export function laneOf(notification: QueuedNotification): string {
  return notification.kind === "subscriber"
    ? notification.subscriptionId
    : notification.channelId;
}

/** A notification that finished without waiting in the queue: a "send test", recorded as it ended. */
export interface FinishedNotification {
  readonly channelId: string;
  /** The id its attempt carried, which the receiver saw as `webhook-id`; a new one when absent. */
  readonly id?: string;
  readonly kind: ChannelNotificationKind;
  readonly payload: NotificationPayload;
  readonly queuedAt: number;
  readonly settlement: Extract<
    NotificationSettlement,
    { status: "sent" | "failed" }
  >;
}

/** What the queue owes, for a scrape: since when its oldest waiting notification waits, and each channel's failures. */
export interface NotificationBacklog {
  /** Every channel, with how many of its kept notifications failed for good, or wait still though they were refused as often. */
  readonly channels: readonly {
    readonly failed: number;
    readonly id: string;
    readonly name: string;
  }[];
  readonly oldestPendingAt: number | undefined;
}

export interface NotificationsRepository {
  /** The channels' notifications that an attempt was made of, or of the one whose place they took, and those about a channel, oldest first. */
  attempted: () => Promise<Notification[]>;
  /** What the queue owes, in one read: one refused since `spentBefore` has had all its attempts, and one that tells the state of a `held` monitor is neither late nor failed. */
  backlog: (
    spentBefore: number,
    held?: readonly string[]
  ) => Promise<NotificationBacklog>;
  /** Deletes a notification that will never be sent: its subscription no longer takes it. */
  drop: (id: string) => Promise<void>;
  /** Up to `limit` pending notifications due at `now`, the earliest first: each the oldest of its lane, with no busy lane and none that tells the state of a `held` monitor, which holds nothing back. An eager lane's is due before its retry, one that stepped aside too. */
  due: (
    now: number,
    limit: number,
    busyLanes: readonly string[],
    eagerLanes?: readonly string[],
    held?: readonly string[]
  ) => Promise<DueNotification[]>;
  /** Queues one pending notification for each channel that takes the payload's event, due at `at`; answers them in the order of the channels. A down one or a reminder goes to those the monitor still uses, a reminder where a down one was taken, and takes the place of what waits there. */
  enqueue: (
    channelIds: readonly string[],
    kind: ChannelNotificationKind,
    payload: NotificationPayload,
    at: number
  ) => Promise<Notification[]>;
  /** Queues one pending subscriber notification for each subscription, due at `at`; answers them in the order of the subscriptions. */
  enqueueSubscribers: (
    subscriptionIds: readonly string[],
    payload: SubscriberPayload,
    at: number
  ) => Promise<SubscriberNotification[]>;
  /** Notes what a channel holds of a slow period by one of its two messages: `sure` when it took one after its row had gone, else one that may have arrived. */
  heardSlow: (
    { channelId, payload }: Pick<Notification, "channelId" | "payload">,
    sure: boolean
  ) => Promise<void>;
  /** Makes everything that waits in the lane due at `now`, what stepped aside included. */
  hurry: (laneId: string, now: number) => Promise<void>;
  /** Whether what waits to tell a channel of an outage is still there and the monitor still uses the channel. */
  isOwed: (id: string) => Promise<boolean>;
  /** Each subscription's newest notification that finished or has failed an attempt and waits to retry, by subscription id. */
  lastSends: (
    subscriptionIds: readonly string[]
  ) => Promise<ReadonlyMap<string, SubscriberNotification>>;
  /** Each channel's newest notification that an attempt was made of, or its newest when none was, by channel id. */
  latest: () => Promise<ReadonlyMap<string, Notification>>;
  /** When the earliest notification that may go is due (the oldest pending one of each channel), leaving out what tells the state of a `held` monitor, or nothing when none is pending. */
  nextDueAt: (held?: readonly string[]) => Promise<number | undefined>;
  /** What each channel was told of the monitor's open outage, or waits to be: its notifications, newest first, and whether the channel took one. One the monitor no longer uses has those queued from `since` on. `isCut` when a channel may have dropped some queued since, past the `keep` it keeps. */
  ofOutage: (
    monitorId: string,
    since: number,
    keep: number
  ) => Promise<{
    readonly byChannel: ReadonlyMap<
      string,
      { readonly rows: readonly Notification[]; readonly told: boolean }
    >;
    readonly isCut: boolean;
  }>;
  /** Deletes the lane's finished notifications past its newest `keep` finished ones, and as many again of those about a channel, which say what it was told; answers how many went. Pending ones stay. The lane is a channel or a subscription id. */
  prune: (laneId: string, keep: number) => Promise<number>;
  /** Brings back what a clock set back left dated ahead, which would hold a lane until the clock caught up: a pending one to `now`, a retry to `latest`, one that stepped aside to `again`, and when one finished to `now`. */
  pullBack: (now: number, latest: number, again: number) => Promise<void>;
  /** The channel's newest notifications, pending ones included, newest first. */
  recent: (channelId: string, limit: number) => Promise<Notification[]>;
  /** Stores a finished notification; answers it with its id. */
  record: (finished: FinishedNotification) => Promise<Notification>;
  /** Stores what an attempt left, and with one that was sent what its channel now knows of the monitor; answers whether the notification still existed (its channel may be gone, or a newer one in its place). */
  settle: (id: string, settlement: NotificationSettlement) => Promise<boolean>;
  /** Which of the channels take a notification of the type: those that still exist and chose its event. */
  takenBy: (
    channelIds: readonly string[],
    type: NotificationType
  ) => Promise<ReadonlySet<string>>;
  /** Tells that the monitor's slow period started or ended, to each channel that will not know it once it has taken what waits; no `payload` when the monitor does not send it. A start held back where a message of a trouble waits leaves it not whole. */
  tellSlow: (
    monitorId: string,
    isSlow: boolean,
    payload: NotificationPayload | undefined,
    at: number
  ) => Promise<{ readonly isQueued: boolean; readonly isWhole: boolean }>;
}

/** Thrown by a read when a stored notification no longer fits its schema; the message names the notification, never the text. */
export class NotificationShapeError extends Error {
  readonly notificationId: string;
  constructor(id: string) {
    super(`the stored notification ${id} does not fit its schema`);
    this.name = "NotificationShapeError";
    this.notificationId = id;
  }
}

/** A notification row as the driver answers it. */
interface NotificationRow {
  attempts: number;
  channel_id: string | null;
  failing_since: number | null;
  failure: string | null;
  finished_at: number | null;
  id: string;
  kind: string;
  next_attempt_at: number | null;
  payload: string;
  queued_at: number;
  reason: number | null;
  status: string;
  subscription_id: string | null;
}

/** What the failure column holds beside the reason code. */
const failureSchema = z.object({
  error: z.string().optional(),
  params: reasonParamsSchema,
});

/** Ids are UUIDv7 text generated here, which a webhook receiver sees as `webhook-id`; `newId` is a parameter so a test can fix them. */
export function notificationsRepository(
  executor: Executor,
  newId: () => string = () => Bun.randomUUIDv7()
): NotificationsRepository {
  const { channels, monitorChannels, notifications } = executor.tables;
  const column = (name: string) => sql.identifier(name);
  /** A column of the same table under the alias `other`, for the subqueries that compare two rows. */
  const other = (name: string) =>
    sql`${sql.identifier("other")}.${sql.identifier(name)}`;
  const columns = sql`${notifications.id} AS id, ${notifications.channelId} AS channel_id, ${notifications.subscriptionId} AS subscription_id, ${notifications.kind} AS kind, ${notifications.payload} AS payload, ${notifications.status} AS status, ${notifications.attempts} AS attempts, ${notifications.queuedAt} AS queued_at, ${notifications.nextAttemptAt} AS next_attempt_at, ${notifications.finishedAt} AS finished_at, ${notifications.reason} AS reason, ${notifications.failure} AS failure, ${notifications.failingSince} AS failing_since`;
  const lane = sql`COALESCE(${notifications.channelId}, ${notifications.subscriptionId})`;
  /** The same lane as this row: its channel or its subscription. */
  const sameLane = sql`(${other("channel_id")} = ${notifications.channelId} OR ${other("subscription_id")} = ${notifications.subscriptionId})`;
  /** A pending notification of the same lane queued before this one. */
  const olderPending = sql`SELECT 1 FROM ${notifications} AS ${sql.identifier("other")} WHERE ${sameLane} AND ${other("status")} = ${"pending"} AND (${other("queued_at")} < ${notifications.queuedAt} OR (${other("queued_at")} = ${notifications.queuedAt} AND ${other("id")} < ${notifications.id}))`;
  /** One that stepped aside, dated ahead on purpose. */
  const aside = sql`(${notifications.queuedAt} = ${notifications.nextAttemptAt} AND ${notifications.reason} IS NOT NULL)`;
  /** Newest first, in queue order. */
  const newest = sql`ORDER BY ${notifications.queuedAt} DESC, ${notifications.id} DESC`;
  const read = async (query: ReturnType<typeof sql>) =>
    (await executor.rows<NotificationRow>(query)).map(notificationOf);
  /** A read of a channel's rows alone, which are never a subscriber's. */
  const readChannel = async (query: ReturnType<typeof sql>) =>
    (await read(query)).flatMap((row) =>
      row.kind === "subscriber" ? [] : [row]
    );

  const takenBy = async (
    ids: readonly string[],
    type: NotificationType
  ): Promise<ReadonlySet<string>> => {
    const event = eventOf(type);
    const rows =
      ids.length === 0
        ? []
        : await executor.rows<{ events: string; id: string }>(
            sql`SELECT ${channels.id} AS id, ${channels.events} AS events FROM ${channels} WHERE ${inArray(channels.id, [...ids])}`
          );
    return new Set(
      rows
        .filter(
          ({ events }) =>
            event === undefined || eventsTaken(events).includes(event)
        )
        .map(({ id }) => id)
    );
  };

  /** Leaves out what tells the state of these monitors. */
  const notOf = (held: readonly string[], of: SQLWrapper) =>
    held.length === 0
      ? sql``
      : sql` AND (${of} IS NULL OR ${of} NOT IN (${sql.join(
          held.map((id) => sql`${id}`),
          sql`, `
        )}))`;

  // The payload is JSON, which escapes a quote inside a name, so no pattern matches an operator's own words.
  const aboutChannel = sql`(${notifications.payload} LIKE ${'%"type":"channel.failing"%'} OR ${notifications.payload} LIKE ${'%"type":"channel.recovered"%'})`;

  return {
    attempted: () =>
      readChannel(
        sql`SELECT ${columns} FROM ${notifications} WHERE ${notifications.channelId} IS NOT NULL AND (${notifications.attempts} > 0 OR ${notifications.failingSince} IS NOT NULL OR ${aboutChannel}) ORDER BY ${notifications.queuedAt}, ${notifications.id}`
      ),
    backlog: async (spentBefore, held = []) => {
      // One that stepped aside is dated ahead, and waits since it was refused.
      const since = sql`CASE WHEN ${other("failing_since")} < ${other("queued_at")} THEN ${other("failing_since")} ELSE ${other("queued_at")} END`;
      const pending = sql`SELECT MIN(${since}) FROM ${notifications} AS ${sql.identifier("other")} WHERE ${other("status")} = ${"pending"} ${notOf(held, other("monitor_id"))}`;
      const spent = sql`(${notifications.status} = ${"pending"} AND (${aside} OR ${notifications.failingSince} <= ${spentBefore})${notOf(held, notifications.monitorId)})`;
      // One row more than the channels, for an install that has none: subscribers' notifications wait too.
      const rows = await executor.rows<{
        failed: number | string;
        id: string | null;
        name: string | null;
        oldest: number | null;
      }>(
        sql`SELECT ${channels.id} AS id, ${channels.name} AS name, COUNT(${notifications.id}) AS failed, NULL AS oldest FROM ${channels} LEFT JOIN ${notifications} ON ${notifications.channelId} = ${channels.id} AND (${notifications.status} = ${"failed"} OR ${spent}) GROUP BY ${channels.id}, ${channels.name} UNION ALL SELECT NULL, NULL, 0, (${pending})`
      );
      const oldest = rows.find((row) => row.id === null)?.oldest ?? undefined;
      return {
        channels: rows.flatMap(({ failed, id, name }) =>
          id === null ? [] : [{ failed: Number(failed), id, name: name ?? "" }]
        ),
        oldestPendingAt: oldest === undefined ? undefined : Number(oldest),
      };
    },
    drop: async (id) => {
      await executor.run(
        sql`DELETE FROM ${notifications} WHERE ${notifications.id} = ${id}`
      );
    },
    due: async (now, limit, busyLanes, eagerLanes = [], held = []) => {
      if (limit <= 0) {
        return [];
      }
      const inLanes = (ids: readonly string[]) =>
        sql`${lane} IN (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `
        )})`;
      const free =
        busyLanes.length === 0 ? sql`` : sql` AND NOT ${inLanes(busyLanes)}`;
      const eager =
        eagerLanes.length === 0 ? sql`` : sql` OR ${inLanes(eagerLanes)}`;
      const behind = sql`EXISTS (SELECT 1 FROM ${notifications} AS ${sql.identifier("other")} WHERE ${sameLane} AND ${other("status")} = ${"pending"} AND ${other("queued_at")} <= ${now} AND ${other("id")} <> ${notifications.id}${notOf(held, other("monitor_id"))})`;
      // A channel's due notifications go before a subscriber's, so the operator's alerts never wait behind a page's subscribers.
      // Only a lane's oldest pending notification may go: its newer ones wait behind it.
      const rows = await executor.rows<NotificationRow & { behind: number }>(
        sql`SELECT ${columns}, CASE WHEN ${notifications.channelId} IS NOT NULL AND ${behind} THEN 1 ELSE 0 END AS behind FROM ${notifications} WHERE ${notifications.status} = ${"pending"} AND (${notifications.nextAttemptAt} <= ${now}${eager})${free}${notOf(held, notifications.monitorId)} AND NOT EXISTS (${olderPending}${notOf(held, other("monitor_id"))}) ORDER BY CASE WHEN ${notifications.channelId} IS NULL THEN 1 ELSE 0 END, ${notifications.nextAttemptAt}, ${notifications.queuedAt}, ${notifications.id} LIMIT ${limit}`
      );
      return rows.map((row) => ({
        ...notificationOf(row),
        behind: row.behind === 1,
      }));
    },
    enqueue: async (channelIds, kind, payload, at) => {
      if (
        payload.type === "monitor.degraded_started" ||
        payload.type === "monitor.degraded_ended"
      ) {
        const { queued } = await executor.transaction((tx) =>
          tellSlow(
            tx,
            payload.data.monitor.id,
            payload.type === "monitor.degraded_started",
            payload,
            at,
            { among: new Set(channelIds), newId }
          )
        );
        return queued;
      }
      if (
        payload.type === "monitor.down" ||
        payload.type === "monitor.reminder"
      ) {
        const { id } = payload.data.monitor;
        const says = payload.type === "monitor.down" ? tellDown : tellReminder;
        return await executor.transaction((tx) =>
          says(tx, id, payload, at, { among: new Set(channelIds), newId })
        );
      }
      const taken = await takenBy(channelIds, payload.type);
      const queued: Notification[] = channelIds
        .filter((id) => taken.has(id))
        .map((channelId) => ({
          attempts: 0,
          channelId,
          failure: undefined,
          finishedAt: undefined,
          id: newId(),
          kind,
          nextAttemptAt: at,
          payload,
          queuedAt: at,
          status: "pending",
        }));
      await insertAll(executor, queued);
      return queued;
    },
    enqueueSubscribers: async (subscriptionIds, payload, at) => {
      const queued: SubscriberNotification[] = subscriptionIds.map(
        (subscriptionId) => ({
          attempts: 0,
          failure: undefined,
          finishedAt: undefined,
          id: newId(),
          kind: "subscriber",
          nextAttemptAt: at,
          payload,
          queuedAt: at,
          status: "pending",
          subscriptionId,
        })
      );
      await insertAll(executor, queued);
      return queued;
    },
    heardSlow: async ({ channelId, payload }, sure) => {
      if (!("monitor" in payload.data)) {
        return;
      }
      const { id } = payload.data.monitor;
      await executor.transaction(async (tx) => {
        const pairs = await pairsOf(
          tx,
          sql`${monitorChannels.monitorId} = ${id} AND ${monitorChannels.channelId} = ${channelId}`
        );
        await setTold(
          tx,
          pairs,
          sure ? knownFrom(payload) : { toldSlow: "unsure" }
        );
      });
    },
    hurry: async (laneId, now) => {
      await executor.run(
        sql`UPDATE ${notifications} SET ${column("next_attempt_at")} = ${now} WHERE ${inOneOrder(executor, sql`${lane} = ${laneId} AND ${notifications.status} = ${"pending"} AND ${notifications.nextAttemptAt} > ${now}`)}`
      );
    },
    isOwed: async (id) =>
      (
        await executor.rows(
          sql`SELECT 1 FROM ${notifications} JOIN ${monitorChannels} ON ${monitorChannels.monitorId} = ${notifications.monitorId} AND ${monitorChannels.channelId} = ${notifications.channelId} WHERE ${notifications.id} = ${id}`
        )
      ).length > 0,
    lastSends: async (subscriptionIds) => {
      const last = new Map<string, SubscriberNotification>();
      if (subscriptionIds.length > 0) {
        // ponytail: one parameter per subscription, so a page past 65,535 subscribers fails its list; read them by page if one ever grows so.
        const rows = await read(
          sql`SELECT ${columns} FROM ${notifications} WHERE ${inArray(notifications.subscriptionId, [...subscriptionIds])} AND (${notifications.status} <> ${"pending"} OR ${notifications.failure} IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM ${notifications} AS ${sql.identifier("other")} WHERE ${other("subscription_id")} = ${notifications.subscriptionId} AND (${other("status")} <> ${"pending"} OR ${other("failure")} IS NOT NULL) AND (${other("queued_at")} > ${notifications.queuedAt} OR (${other("queued_at")} = ${notifications.queuedAt} AND ${other("id")} > ${notifications.id})))`
        );
        for (const row of rows) {
          if (row.kind === "subscriber") {
            last.set(row.subscriptionId, row);
          }
        }
      }
      return last;
    },
    latest: async () => {
      const newer = sql`(${other("queued_at")} > ${notifications.queuedAt} OR (${other("queued_at")} = ${notifications.queuedAt} AND ${other("id")} > ${notifications.id}))`;
      const rows = await readChannel(
        sql`SELECT ${columns} FROM ${notifications} WHERE ${notifications.channelId} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${notifications} AS ${sql.identifier("other")} WHERE ${other("channel_id")} = ${notifications.channelId} AND ((${other("attempts")} > 0 AND (${notifications.attempts} = 0 OR ${newer})) OR (${notifications.attempts} = 0 AND ${newer})))`
      );
      return new Map(rows.map((row) => [row.channelId, row]));
    },
    nextDueAt: async (held = []) => {
      const [row] = await executor.rows<{ due: number | null }>(
        sql`SELECT MIN(${notifications.nextAttemptAt}) AS due FROM ${notifications} WHERE ${notifications.status} = ${"pending"}${notOf(held, notifications.monitorId)} AND NOT EXISTS (${olderPending}${notOf(held, other("monitor_id"))})`
      );
      return row?.due === null || row?.due === undefined
        ? undefined
        : Number(row.due);
    },
    ofOutage: async (monitorId, since, keep) => {
      const cut = await executor.rows(
        sql`SELECT ${notifications.channelId} FROM ${notifications} WHERE ${notifications.channelId} IS NOT NULL AND ${notifications.status} <> ${"pending"} AND NOT ${aboutChannel} GROUP BY ${notifications.channelId} HAVING COUNT(*) >= ${keep} AND MIN(${notifications.queuedAt}) >= ${since} LIMIT 1`
      );
      const pairs = await executor.rows<{ channel_id: string; told: number }>(
        sql`SELECT ${monitorChannels.channelId} AS channel_id, ${monitorChannels.toldDown} AS told FROM ${monitorChannels} WHERE ${monitorChannels.monitorId} = ${monitorId}`
      );
      const told = new Map(
        pairs.map((pair) => [pair.channel_id, pair.told === 1])
      );
      const rows = await readChannel(
        sql`SELECT ${columns} FROM ${notifications} WHERE ${notifications.monitorId} = ${monitorId} AND ${notifications.topic} = ${"down"} ${newest}`
      );
      const own = new Map<string, Notification[]>(
        pairs.map((pair) => [pair.channel_id, []])
      );
      const over = new Set<string>();
      for (const row of rows) {
        const { channelId, payload, queuedAt, status } = row;
        const holds = told.get(channelId);
        if (payload.type === "monitor.recovered") {
          over.add(channelId);
        } else if (
          holds === undefined
            ? queuedAt >= since
            : !over.has(channelId) && (holds || status !== "sent")
        ) {
          own.set(channelId, [...(own.get(channelId) ?? []), row]);
        }
      }
      const byChannel = new Map(
        [...own].map(([channelId, sends]) => [
          channelId,
          { rows: sends, told: told.get(channelId) ?? false },
        ])
      );
      return { byChannel, isCut: cut.length > 0 };
    },
    prune: (laneId, keep) => {
      const inLane = sql`(${notifications.channelId} = ${laneId} OR ${notifications.subscriptionId} = ${laneId})`;
      const past = (of: SQL) =>
        sql`${notifications.id} NOT IN (SELECT ${sql.identifier("id")} FROM (SELECT ${notifications.id} AS id FROM ${notifications} WHERE ${inLane} AND ${notifications.status} <> ${"pending"} AND ${of} ${newest} LIMIT ${keep}) AS ${sql.identifier("kept")})`;
      return executor.run(
        sql`DELETE FROM ${notifications} WHERE ${inOneOrder(executor, sql`${inLane} AND ${notifications.status} <> ${"pending"} AND ${past(sql`NOT ${aboutChannel}`)} AND ${past(aboutChannel)}`)}`
      );
    },
    pullBack: async (now, latest, again) => {
      const atMost = (at: SQLWrapper, most: number) =>
        sql`CASE WHEN ${at} > ${most} THEN ${most} ELSE ${at} END`;
      await executor.run(
        sql`UPDATE ${notifications} SET ${column("queued_at")} = ${atMost(notifications.queuedAt, now)}, ${column("next_attempt_at")} = CASE WHEN ${notifications.attempts} = 0 THEN ${atMost(notifications.nextAttemptAt, now)} ELSE ${atMost(notifications.nextAttemptAt, latest)} END WHERE ${inOneOrder(executor, sql`${notifications.status} = ${"pending"} AND NOT ${aside} AND (${notifications.queuedAt} > ${now} OR ${notifications.nextAttemptAt} > ${latest})`)}`
      );
      await executor.run(
        sql`UPDATE ${notifications} SET ${column("queued_at")} = ${again}, ${column("next_attempt_at")} = ${again} WHERE ${inOneOrder(executor, sql`${notifications.status} = ${"pending"} AND ${aside} AND ${notifications.queuedAt} > ${again}`)}`
      );
      await executor.run(
        sql`UPDATE ${notifications} SET ${column("failing_since")} = ${now} WHERE ${inOneOrder(executor, sql`${notifications.failingSince} > ${now}`)}`
      );
      await executor.run(
        sql`UPDATE ${notifications} SET ${column("finished_at")} = ${now} WHERE ${inOneOrder(executor, sql`${notifications.finishedAt} > ${now}`)}`
      );
    },
    recent: (channelId, limit) =>
      readChannel(
        sql`SELECT ${columns} FROM ${notifications} WHERE ${notifications.channelId} = ${channelId} ${newest} LIMIT ${limit}`
      ),
    record: async ({ channelId, id, kind, payload, queuedAt, settlement }) => {
      const recorded: Notification = {
        attempts: settlement.attempts,
        channelId,
        failure:
          settlement.status === "failed" ? settlement.failure : undefined,
        finishedAt: settlement.at,
        id: id ?? newId(),
        kind,
        nextAttemptAt: undefined,
        payload,
        queuedAt,
        status: settlement.status,
      };
      await insertAll(executor, [recorded]);
      return recorded;
    },
    settle: (id, settlement) => {
      const failure =
        settlement.status === "sent" ? undefined : settlement.failure;
      const finishedAt = settlement.status === "pending" ? null : settlement.at;
      const nextAttemptAt =
        settlement.status === "pending" ? settlement.nextAttemptAt : null;
      const last =
        settlement.status === "pending" && settlement.behind
          ? sql`, ${column("queued_at")} = ${nextAttemptAt}`
          : sql``;
      const since =
        settlement.status === "pending"
          ? sql`, ${column("failing_since")} = COALESCE(${notifications.failingSince}, ${settlement.at})`
          : sql``;
      const write = async (run: Executor) => {
        const changed = await run.run(
          sql`UPDATE ${notifications} SET ${column("status")} = ${settlement.status}, ${column("attempts")} = ${settlement.attempts}, ${column("next_attempt_at")} = ${nextAttemptAt}, ${column("finished_at")} = ${finishedAt}, ${column("reason")} = ${failure ? reasons[failure.reason] : null}, ${column("failure")} = ${failureText(failure)}${last}${since} WHERE ${notifications.id} = ${id}`
        );
        return changed > 0;
      };
      if (settlement.status !== "sent") {
        return write(executor);
      }
      return executor.transaction(async (tx) => {
        const [row] = await tx.rows<{
          channel_id: string;
          monitor_id: string;
          payload: string;
        }>(
          sql`SELECT ${notifications.channelId} AS channel_id, ${notifications.monitorId} AS monitor_id, ${notifications.payload} AS payload FROM ${notifications} WHERE ${notifications.id} = ${id} AND ${notifications.monitorId} IS NOT NULL`
        );
        if (!row) {
          return await write(tx);
        }
        const pair = sql`${monitorChannels.monitorId} = ${row.monitor_id} AND ${monitorChannels.channelId} = ${row.channel_id}`;
        const pairs = await pairsOf(tx, pair);
        const stored = await write(tx);
        if (stored) {
          await setTold(tx, pairs, knownFrom(payloadOf(id, row.payload)));
        }
        return stored;
      });
    },
    takenBy,
    tellSlow: async (monitorId, isSlow, payload, at) => {
      const { isWhole, queued } = await executor.transaction((tx) =>
        tellSlow(tx, monitorId, isSlow, payload, at)
      );
      return { isQueued: queued.length > 0, isWhole };
    },
  };
}

/** Writes the rows a few hundred to a statement, under both backends' limit on parameters. */
async function insertAll(
  run: Executor,
  rows: readonly QueuedNotification[]
): Promise<void> {
  const { notifications } = run.tables;
  const names = sql.join(
    [
      "id",
      "channel_id",
      "subscription_id",
      "kind",
      "payload",
      "status",
      "attempts",
      "queued_at",
      "next_attempt_at",
      "finished_at",
      "reason",
      "failure",
      "monitor_id",
      "topic",
      "failing_since",
    ].map((name) => sql.identifier(name)),
    sql`, `
  );
  const values = (row: QueuedNotification) => {
    const state =
      row.kind !== "subscriber" && "monitor" in row.payload.data
        ? { id: row.payload.data.monitor.id, topic: topicOf(row.payload.type) }
        : undefined;
    const topic = state?.topic ?? null;
    const monitorId = topic === null ? null : state?.id;
    return sql`(${row.id}, ${row.kind === "subscriber" ? null : row.channelId}, ${row.kind === "subscriber" ? row.subscriptionId : null}, ${row.kind}, ${JSON.stringify(row.payload)}, ${row.status}, ${row.attempts}, ${row.queuedAt}, ${row.nextAttemptAt ?? null}, ${row.finishedAt ?? null}, ${row.failure ? reasons[row.failure.reason] : null}, ${failureText(row.failure)}, ${monitorId ?? null}, ${topic}, ${row.kind === "subscriber" ? null : (row.failingSince ?? null)})`;
  };
  for (let at = 0; at < rows.length; at += rowsPerInsert) {
    // biome-ignore lint/performance/noAwaitInLoops: one statement after the other, in queue order
    await run.run(
      sql`INSERT INTO ${notifications} (${names}) VALUES ${sql.join(
        rows.slice(at, at + rowsPerInsert).map(values),
        sql`, `
      )}`
    );
  }
}

/** The notifications these words choose, for a write that takes several: on Postgres it locks them by id, so no two such writes each hold a row the other waits for. */
export function inOneOrder(tx: Executor, chosen: SQL): SQL {
  const { notifications } = tx.tables;
  const lock = tx.backend === "postgres" ? sql` FOR UPDATE` : sql``;
  return sql`${notifications.id} IN (SELECT ${notifications.id} FROM ${notifications} WHERE ${chosen} ORDER BY ${notifications.id}${lock})`;
}

/** How `told_slow` says that nobody knows. */
const unsure = 2;

/** A channel a monitor notifies, held until the transaction ends. */
interface Pair {
  readonly channelId: string;
  readonly monitorId: string;
  /** Which events the channel takes. */
  readonly takes: ReturnType<typeof eventsTaken>;
  /** It holds a down with no end. */
  readonly told: boolean;
  /** It holds a slow period's start with no end; unsure when one of the two may have arrived. */
  readonly toldSlow: boolean | "unsure";
}

/** What waits to tell a channel of a monitor's outage. */
interface Waiting
  extends Pick<Notification, "failingSince" | "failure" | "id" | "queuedAt"> {
  /** Another message's turn has come in the channel. */
  readonly crowded: boolean;
  /** Nothing when this version cannot read it, which then gives way to whatever comes next. */
  readonly payload: NotificationPayload | undefined;
}

/** The pairs these words choose, held until the transaction ends. Every write of what waits for a pair, or of what it was told, holds the pair first and in this order, so no two of them wait for each other. */
export async function pairsOf(tx: Executor, chosen: SQL): Promise<Pair[]> {
  const { channels, monitorChannels } = tx.tables;
  const lock = tx.backend === "postgres" ? sql` FOR UPDATE` : sql``;
  const rows = await tx.rows<{
    channel_id: string;
    events: string;
    monitor_id: string;
    slow: number;
    told: number;
  }>(
    sql`SELECT ${monitorChannels.monitorId} AS monitor_id, ${monitorChannels.channelId} AS channel_id, ${monitorChannels.toldDown} AS told, ${monitorChannels.toldSlow} AS slow, (SELECT ${channels.events} FROM ${channels} WHERE ${channels.id} = ${monitorChannels.channelId}) AS events FROM ${monitorChannels} WHERE ${chosen} ORDER BY ${monitorChannels.monitorId}, ${monitorChannels.channelId}${lock}`
  );
  return rows.map((row) => ({
    channelId: row.channel_id,
    monitorId: row.monitor_id,
    takes: eventsTaken(row.events),
    told: row.told === 1,
    toldSlow: row.slow === unsure ? "unsure" : row.slow === 1,
  }));
}

/** The channels a message is for, every one of the monitor's when absent, and how its ids are made. */
interface Asked {
  readonly among?: ReadonlySet<string>;
  readonly newId?: () => string;
  /** Only those that hold no down one and have nothing waiting. */
  readonly unheard?: boolean;
}

/** A pair, with what waits to tell its channel of the monitor's outage, and of its slow period. */
interface Standing {
  readonly pair: Pair;
  readonly slow: Waiting | undefined;
  readonly waits: Waiting | undefined;
}

/** The monitor's pairs, held, and what waits for each at `at`. */
async function standing(
  tx: Executor,
  monitorId: string,
  at: number,
  among?: ReadonlySet<string>
): Promise<Standing[]> {
  const { monitorChannels, notifications } = tx.tables;
  const pairs = await pairsOf(
    tx,
    sql`${monitorChannels.monitorId} = ${monitorId}`
  );
  const other = (name: string) =>
    sql`${sql.identifier("other")}.${sql.identifier(name)}`;
  const rows = await tx.rows<{
    channel_id: string;
    crowded: number;
    failing_since: number | null;
    failure: string | null;
    id: string;
    payload: string;
    queued_at: number;
    reason: number | null;
    topic: string;
  }>(
    sql`SELECT ${notifications.id} AS id, ${notifications.channelId} AS channel_id, ${notifications.payload} AS payload, ${notifications.queuedAt} AS queued_at, ${notifications.failingSince} AS failing_since, ${notifications.reason} AS reason, ${notifications.failure} AS failure, ${notifications.topic} AS topic, CASE WHEN EXISTS (SELECT 1 FROM ${notifications} AS ${sql.identifier("other")} WHERE ${other("channel_id")} = ${notifications.channelId} AND ${other("status")} = ${"pending"} AND ${other("queued_at")} <= ${at} AND ${other("id")} <> ${notifications.id}) THEN 1 ELSE 0 END AS crowded FROM ${notifications} WHERE ${notifications.monitorId} = ${monitorId} AND ${notifications.status} = ${"pending"}`
  );
  const waiting = new Map(
    rows.map((row) => [
      `${row.topic} ${row.channel_id}`,
      {
        crowded: row.crowded === 1,
        failingSince: row.failing_since ?? undefined,
        failure: failureOf(row) || undefined,
        id: row.id,
        payload: readable(row.payload),
        queuedAt: row.queued_at,
      },
    ])
  );
  return pairs
    .filter(({ channelId }) => !among || among.has(channelId))
    .map((pair) => ({
      pair,
      slow: waiting.get(`slow ${pair.channelId}`),
      waits: waiting.get(`down ${pair.channelId}`),
    }));
}

/** What a channel knows of the monitor from now on; what is absent stays as it was. */
type Known = Partial<Pick<Pair, "told" | "toldSlow">>;

/** What a channel that took the message knows. A down one ends the slow period too, and so does a recovered one that stands for it; a reminder repeats a down it took before. */
function knownFrom(payload: NotificationPayload): Known {
  switch (payload.type) {
    case "monitor.down":
      return { told: true, toldSlow: false };
    case "monitor.recovered":
      return {
        told: false,
        ...(payload.data.down !== undefined && { toldSlow: false }),
      };
    case "monitor.degraded_started":
      return { toldSlow: true };
    case "monitor.degraded_ended":
      return { toldSlow: false };
    default:
      return { told: true };
  }
}

async function setTold(
  tx: Executor,
  pairs: readonly Pair[],
  known: Known
): Promise<void> {
  const { monitorChannels } = tx.tables;
  for (const pair of pairs) {
    const { channelId, monitorId } = pair;
    const { told, toldSlow } = { ...pair, ...known };
    if (told !== pair.told || toldSlow !== pair.toldSlow) {
      // biome-ignore lint/performance/noAwaitInLoops: a monitor has a few channels, and all are held already
      await tx.run(
        sql`UPDATE ${monitorChannels} SET ${sql.identifier("told_down")} = ${told ? 1 : 0}, ${sql.identifier("told_slow")} = ${toldSlow === "unsure" ? unsure : Number(toldSlow)} WHERE ${monitorChannels.monitorId} = ${monitorId} AND ${monitorChannels.channelId} = ${channelId}`
      );
    }
  }
}

const idsOf = (all: readonly { readonly waits: Waiting | undefined }[]) =>
  all.flatMap(({ waits }) => (waits ? [waits.id] : []));

async function dropWaiting(
  tx: Executor,
  ids: readonly string[]
): Promise<void> {
  const { notifications } = tx.tables;
  if (ids.length > 0) {
    await tx.run(
      sql`DELETE FROM ${notifications} WHERE ${inOneOrder(tx, inArray(notifications.id, [...ids]))}`
    );
  }
}

/** A stored message whose type, its last part, is a recovered one's; a name's quotes are escaped, so none matches. */
const ends = '%"type":"monitor.recovered"}';

/** Queues each payload in the place of what waits there, under a new id, since its receiver may drop one it saw. It keeps the turn, unless that one was refused and others wait: they would wait as long as newer ones come. */
async function put(
  tx: Executor,
  next: readonly {
    readonly pair: Pair;
    readonly payload: NotificationPayload;
    readonly waits: Waiting | undefined;
  }[],
  at: number,
  newId: () => string = () => Bun.randomUUIDv7()
): Promise<Notification[]> {
  await dropWaiting(tx, idsOf(next));
  const queued = next.map(
    ({ pair, payload, waits }): Notification => ({
      attempts: 0,
      channelId: pair.channelId,
      failingSince: waits?.failingSince,
      failure: undefined,
      finishedAt: undefined,
      id: newId(),
      kind: "operator",
      nextAttemptAt: at,
      payload,
      queuedAt:
        waits && !(waits.crowded && waits.failingSince !== undefined)
          ? Math.min(at, waits.queuedAt)
          : at,
      status: "pending",
    })
  );
  await insertAll(tx, queued);
  return queued;
}

/** Tells the monitor's channels that it is down, or down again. One that takes no down counts as told, so its recovered still goes. */
async function tellDown(
  tx: Executor,
  monitorId: string,
  payload: NotificationPayload | undefined,
  at: number,
  { among, newId, unheard }: Asked = {}
): Promise<Notification[]> {
  const all = (await standing(tx, monitorId, at, among)).filter(
    ({ pair, waits }) => !(unheard && (pair.told || waits))
  );
  const takes = ({ pair }: (typeof all)[number]) =>
    payload !== undefined && pair.takes.includes("down");
  const others = all.filter((each) => !takes(each));
  await dropWaiting(tx, idsOf(others));
  await setTold(
    tx,
    others.map(({ pair }) => pair),
    { told: true }
  );
  if (!payload) {
    return [];
  }
  const takers = all.filter(takes);
  // The down one says what a slow period's start or end would.
  await dropWaiting(
    tx,
    takers.flatMap(({ slow }) => (slow ? [slow.id] : []))
  );
  return await put(
    tx,
    takers.map((each) => ({ ...each, payload })),
    at,
    newId
  );
}

/** Repeats a down notification to the channels that took it; where one still waits, it says as much. */
async function tellReminder(
  tx: Executor,
  monitorId: string,
  payload: NotificationPayload,
  at: number,
  { among, newId }: Asked = {}
): Promise<Notification[]> {
  const all = await standing(tx, monitorId, at, among);
  return await put(
    tx,
    all
      .filter(
        ({ pair, waits }) =>
          pair.told &&
          pair.takes.includes("down") &&
          waits?.payload?.type !== "monitor.down" &&
          waits?.payload?.type !== "monitor.recovered"
      )
      .map((each) => ({ ...each, payload })),
    at,
    newId
  );
}

/** Whether the channel holds the monitor for slow once it has taken what waits. */
function holdsSlow({ pair, slow, waits }: Standing): Pair["toldSlow"] {
  if (slow) {
    return slow.payload?.type !== "monitor.degraded_ended";
  }
  return endsSlow(waits) ? false : pair.toldSlow;
}

/** Whether what waits tells of an outage, or of one that is over: a slow period ends with it. */
const endsSlow = (waits: Waiting | undefined) =>
  waits?.payload !== undefined && knownFrom(waits.payload).toldSlow === false;

/** Tells the monitor's channels that it is slow, or no longer. What waits goes, in place of being told and taken back, where the channel knows what is true already. */
async function tellSlow(
  tx: Executor,
  monitorId: string,
  isSlow: boolean,
  payload: NotificationPayload | undefined,
  at: number,
  { among, newId }: Asked = {}
): Promise<{ readonly isWhole: boolean; readonly queued: Notification[] }> {
  const event = isSlow ? "degraded_started" : "degraded_ended";
  const unaware = (await standing(tx, monitorId, at, among)).filter(
    (each) => holdsSlow(each) !== isSlow
  );
  // A start would be ended by the message for a trouble that goes after it, and one that steps aside lets newer ones pass.
  const later = unaware.filter(({ waits }) => isSlow && endsSlow(waits));
  const now = unaware.filter((each) => !later.includes(each));
  const isTakenBack = ({ pair, slow }: Standing) =>
    slow !== undefined && pair.toldSlow === isSlow;
  const takenBack = now.filter(isTakenBack);
  const others = now.filter((each) => !isTakenBack(each));
  const told = others.filter(
    ({ pair }) => payload !== undefined && pair.takes.includes(event)
  );
  const silent = others.filter((each) => !told.includes(each));
  const slowIds = (all: readonly Standing[]) =>
    all.flatMap(({ slow }) => (slow ? [slow.id] : []));
  await dropWaiting(tx, slowIds([...takenBack, ...silent]));
  await setTold(
    tx,
    silent.map(({ pair }) => pair),
    { toldSlow: isSlow }
  );
  const queued = payload
    ? await put(
        tx,
        told.map(({ pair, slow }) => ({ pair, payload, waits: slow })),
        at,
        newId
      )
    : [];
  return { isWhole: later.length === 0, queued };
}

/** Tells the end of the monitor's trouble, once: the recovered notification where the down one was taken, and one that says both where it still waits. */
async function tellRecovered(
  tx: Executor,
  monitorId: string,
  { at, missed, payload }: Extract<Owed, { tells: "recovered" }>
): Promise<void> {
  const open = (await standing(tx, monitorId, at)).filter(
    ({ waits }) => waits?.payload?.type !== "monitor.recovered"
  );
  const next = open.flatMap((each) => {
    const { pair, waits } = each;
    const waiting = waits?.payload;
    let says: NotificationPayload | undefined;
    if (waiting?.type === "monitor.down") {
      says = missed && bothOf(missed, waiting);
    } else if (pair.told) {
      says = payload;
    }
    return says && pair.takes.includes("recovered")
      ? [{ ...each, payload: says }]
      : [];
  });
  const told = new Set(next.map(({ pair }) => pair));
  const silent = open.filter(({ pair }) => !told.has(pair));
  await dropWaiting(tx, idsOf(silent));
  await setTold(
    tx,
    silent.map(({ pair }) => pair),
    { told: false }
  );
  await put(tx, next, at);
}

/** The recovered notification with what the down one it stands for said. */
const bothOf = (missed: Recovered, down: NotificationPayload) =>
  notificationPayloadSchema.parse({
    ...missed,
    // The schema keeps the reason and what the check saw, and leaves the rest.
    data: { ...missed.data, down: down.data },
  });

/** Writes what an outage's change tells, inside the change's own transaction. */
export async function tell(
  tx: Executor,
  monitorId: string,
  owed: Owed
): Promise<void> {
  if (owed.tells === "down") {
    await tellDown(tx, monitorId, owed.payload, owed.at);
  } else if (owed.tells === "recovered") {
    if (owed.unheard) {
      // The one for both takes its place at once.
      await tellDown(tx, monitorId, owed.unheard, owed.at, { unheard: true });
    }
    await tellRecovered(tx, monitorId, owed);
  }
}

/** Tells the channels that hold no down of the monitor's outage, and have none waiting, that it is down: one given to it since, or whose down was lost with an install before. Answers whether any is told. */
export async function ask(
  tx: Executor,
  monitorId: string,
  payload: NotificationPayload | undefined,
  at: number
): Promise<boolean> {
  const told = await tellDown(tx, monitorId, payload, at, { unheard: true });
  return told.length > 0;
}

/** Whether the channel's last kept word on the monitor, whose outage goes on, is a down one: what a pair made anew starts from. */
export function lastWordDown(
  tx: Executor,
  monitorId: SQLWrapper | string,
  channelId: SQLWrapper | string
): SQL {
  const { notifications, outages } = tx.tables;
  return sql`CASE WHEN EXISTS (SELECT 1 FROM ${outages} WHERE ${outages.monitorId} = ${monitorId} AND ${outages.endedAt} IS NULL AND ${outages.announcedAt} IS NOT NULL) AND (SELECT CASE WHEN ${notifications.payload} LIKE ${ends} THEN 0 ELSE 1 END FROM ${notifications} WHERE ${notifications.monitorId} = ${monitorId} AND ${notifications.channelId} = ${channelId} AND ${notifications.topic} = ${"down"} AND ${notifications.status} = ${"sent"} ORDER BY ${notifications.queuedAt} DESC, ${notifications.id} DESC LIMIT 1) = 1 THEN 1 ELSE 0 END`;
}

/** Whether the channel's last kept word on the monitor leaves it slow: what a pair made anew starts from. */
export function lastWordSlow(
  tx: Executor,
  monitorId: SQLWrapper | string,
  channelId: SQLWrapper | string
): SQL {
  const { notifications } = tx.tables;
  return sql`COALESCE((SELECT CASE WHEN ${notifications.payload} LIKE ${'%"type":"monitor.degraded_started"}'} THEN 1 ELSE 0 END FROM ${notifications} WHERE ${notifications.monitorId} = ${monitorId} AND ${notifications.channelId} = ${channelId} AND ${notifications.status} = ${"sent"} AND (${notifications.topic} = ${"slow"} OR ${notifications.payload} LIKE ${'%"type":"monitor.down"}'} OR ${notifications.payload} LIKE ${'%"down":{%'}) ORDER BY ${notifications.queuedAt} DESC, ${notifications.id} DESC LIMIT 1), 0)`;
}

/** Whether some channel of the monitor holds a down one, or is to get one, with no end of it queued. */
export function owesEnd(tx: Executor, monitorId: string): SQL {
  const { monitorChannels, notifications } = tx.tables;
  return sql`EXISTS (SELECT 1 FROM ${monitorChannels} LEFT JOIN ${notifications} ON ${notifications.channelId} = ${monitorChannels.channelId} AND ${notifications.monitorId} = ${monitorChannels.monitorId} AND ${notifications.topic} = ${"down"} AND ${notifications.status} = ${"pending"} WHERE ${monitorChannels.monitorId} = ${monitorId} AND CASE WHEN ${notifications.id} IS NULL THEN ${monitorChannels.toldDown} = 1 ELSE ${notifications.payload} NOT LIKE ${ends} END)`;
}

/** Forgets what waits to tell of these monitors' outages as a pause closes them, and that a down one of `closed` was told. */
export async function forget(
  tx: Executor,
  monitorIds: readonly string[],
  closed: ReadonlySet<string>
): Promise<void> {
  const { monitorChannels, notifications } = tx.tables;
  const pairs = await pairsOf(
    tx,
    inArray(monitorChannels.monitorId, [...monitorIds])
  );
  const rows = await tx.rows<{ id: string; payload: string }>(
    sql`SELECT ${notifications.id} AS id, ${notifications.payload} AS payload FROM ${notifications} WHERE ${inArray(notifications.monitorId, [...monitorIds])} AND ${notifications.topic} = ${"down"} AND ${notifications.status} = ${"pending"}`
  );
  await dropWaiting(
    tx,
    rows.flatMap(({ id, payload }) =>
      readable(payload)?.type === "monitor.recovered" ? [] : [id]
    )
  );
  await setTold(
    tx,
    pairs.filter(({ monitorId }) => closed.has(monitorId)),
    { told: false }
  );
}

/** Takes the channels these words choose off their monitors, with what waits to tell them of one. */
export async function dropChannels(tx: Executor, chosen: SQL): Promise<void> {
  const { monitorChannels, notifications } = tx.tables;
  await pairsOf(tx, chosen);
  await tx.run(
    sql`DELETE FROM ${notifications} WHERE ${inOneOrder(tx, sql`${notifications.status} = ${"pending"} AND EXISTS (SELECT 1 FROM ${monitorChannels} WHERE ${monitorChannels.monitorId} = ${notifications.monitorId} AND ${monitorChannels.channelId} = ${notifications.channelId} AND ${chosen})`)}`
  );
  await tx.run(sql`DELETE FROM ${monitorChannels} WHERE ${chosen}`);
}

/** Takes back the reminders of the monitor that wait, as the operator acknowledges its outage. */
export async function dropReminders(
  tx: Executor,
  monitorId: string,
  at: number
): Promise<void> {
  await dropWaiting(
    tx,
    idsOf(
      (await standing(tx, monitorId, at)).filter(
        ({ waits }) => waits?.payload?.type === "monitor.reminder"
      )
    )
  );
}

function failureText(failure: SendFailure | undefined): string | null {
  return failure
    ? JSON.stringify({ error: failure.error, params: failure.params })
    : null;
}

function notificationOf(row: NotificationRow): QueuedNotification {
  const kind = kindSchema.safeParse(row.kind);
  const status = statusSchema.safeParse(row.status);
  const failure = failureOf(row);
  if (!(kind.success && status.success) || failure === false) {
    throw new NotificationShapeError(row.id);
  }
  const common = {
    attempts: row.attempts,
    failingSince: row.failing_since ?? undefined,
    failure,
    finishedAt: row.finished_at ?? undefined,
    id: row.id,
    nextAttemptAt: row.next_attempt_at ?? undefined,
    queuedAt: row.queued_at,
    status: status.data,
  };
  if (kind.data === "subscriber") {
    const payload = subscriberPayloadSchema.safeParse(parseJson(row.payload));
    if (!(payload.success && row.subscription_id !== null)) {
      throw new NotificationShapeError(row.id);
    }
    return {
      ...common,
      kind: kind.data,
      payload: payload.data,
      subscriptionId: row.subscription_id,
    };
  }
  if (row.channel_id === null) {
    throw new NotificationShapeError(row.id);
  }
  return {
    ...common,
    channelId: row.channel_id,
    kind: kind.data,
    payload: payloadOf(row.id, row.payload),
  };
}

const readable = (text: string): NotificationPayload | undefined =>
  notificationPayloadSchema.safeParse(parseJson(text)).data;

function payloadOf(id: string, text: string): NotificationPayload {
  const payload = readable(text);
  if (!payload) {
    throw new NotificationShapeError(id);
  }
  return payload;
}

/** The stored failure, nothing when there is none, or false when it does not fit. */
function failureOf(
  row: Pick<NotificationRow, "failure" | "reason">
): SendFailure | undefined | false {
  if (row.reason === null) {
    return row.failure === null ? undefined : false;
  }
  const reason = reasonName(row.reason);
  const stored = failureSchema.safeParse(parseJson(row.failure ?? ""));
  if (!(reason && stored.success)) {
    return false;
  }
  return { error: stored.data.error, params: stored.data.params, reason };
}

const kindSchema = z.enum(notificationKinds);
const statusSchema = z.enum(notificationStatuses);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

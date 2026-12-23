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
import { eventOf } from "@/shared/domain/events.ts";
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
      /** The monitor whose outage it told of: an older down notification that waits to go again is out of date. */
      readonly toldOf?: string | undefined;
    }
  | {
      readonly status: "failed";
      /** When the same payload goes again as a notification of its own. */
      readonly againAt?: number | undefined;
      readonly attempts: number;
      readonly at: number;
      readonly failure: SendFailure;
    }
  | {
      readonly status: "pending";
      readonly attempts: number;
      readonly failure: SendFailure;
      readonly nextAttemptAt: number;
    };

/** Rows a statement writes at most: a row has twelve parameters, and both backends cap a statement at 65,535 (Postgres by its protocol; Bun's SQLite numbers them in 16 bits past that, probed on this branch). */
const rowsPerInsert = 500;

/** A notification the queue holds: for a channel or for a subscription. */
export type QueuedNotification = Notification | SubscriberNotification;

/** One to send now. */
export type DueNotification = QueuedNotification & {
  /** Whether another waits behind it in its channel; a subscription's never says so. */
  readonly behind: boolean;
};

/** What an outage's change owes the monitor's channels, queued in the transaction that writes the change. */
export interface Owed {
  readonly at: number;
  /** The channels the payload goes to. */
  readonly channelIds: readonly string[];
  /** As the outage ends: what a channel gets in place of a down notification it has not taken, which is withdrawn, as a reminder is. */
  readonly inPlaceOfDown?: NotificationPayload;
  /** Nothing when the monitor does not send the event. */
  readonly payload: NotificationPayload | undefined;
  /** The channels whose waiting down notification was withdrawn before, as the outage ended in a maintenance window. */
  readonly untold?: ReadonlySet<string> | undefined;
}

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

/** What the queue owes, for a scrape: when its oldest waiting notification was queued, and each channel's failures. */
export interface NotificationBacklog {
  /** Every channel, with how many of its kept notifications failed for good. */
  readonly channels: readonly {
    readonly failed: number;
    readonly id: string;
    readonly name: string;
  }[];
  readonly oldestPendingAt: number | undefined;
}

export interface NotificationsRepository {
  /** The channels' notifications that an attempt was made of, and those about a channel, oldest first. */
  attempted: () => Promise<Notification[]>;
  /** What the queue owes, in one read. */
  backlog: () => Promise<NotificationBacklog>;
  /** The channels whose finished notifications queued from `since` on may have been pruned to the newest `keep`. */
  cutSince: (keep: number, since: number) => Promise<ReadonlySet<string>>;
  /** Deletes a notification that will never be sent: its subscription no longer takes it. */
  drop: (id: string) => Promise<void>;
  /** Up to `limit` pending notifications due at `now`, each the oldest pending one of its lane, leaving out the busy lanes (channel or subscription ids); the earliest due first. An eager lane's is due whenever its retry is. */
  due: (
    now: number,
    limit: number,
    busyLanes: readonly string[],
    eagerLanes?: readonly string[]
  ) => Promise<DueNotification[]>;
  /** Queues one pending notification for each channel that takes the payload's event, due at `at`; answers them in the order of the channels. */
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
  /** Makes everything that waits in the lane due at `now`, a down notification to go again within the hour included. */
  hurry: (laneId: string, now: number) => Promise<void>;
  /** Each subscription's newest notification that finished or has failed an attempt and waits to retry, by subscription id. */
  lastSends: (
    subscriptionIds: readonly string[]
  ) => Promise<ReadonlyMap<string, SubscriberNotification>>;
  /** Each channel's newest notification that an attempt was made of, or its newest when none was, by channel id. */
  latest: () => Promise<ReadonlyMap<string, Notification>>;
  /** The notifications about the monitor queued for these channels from `from` on, newest first. */
  naming: (
    monitorId: string,
    channelIds: readonly string[],
    from: number
  ) => Promise<Notification[]>;
  /** When the earliest notification that may go is due (the oldest pending one of each channel), or nothing when none is pending. */
  nextDueAt: () => Promise<number | undefined>;
  /** Deletes the lane's finished notifications past its newest `keep` finished ones, and as many again of those about a channel, which say what it was told; answers how many went. Pending ones stay. The lane is a channel or a subscription id. */
  prune: (laneId: string, keep: number) => Promise<number>;
  /** Brings back what a clock set back left dated ahead, which would hold a lane until the clock caught up: a pending one to `now`, a retry to `latest`, one to go again within the hour to `again`, and when one finished to `now`. */
  pullBack: (now: number, latest: number, again: number) => Promise<void>;
  /** The channel's newest notifications, pending ones included, newest first. */
  recent: (channelId: string, limit: number) => Promise<Notification[]>;
  /** Stores a finished notification; answers it with its id. */
  record: (finished: FinishedNotification) => Promise<Notification>;
  /** Stores what an attempt left, and with it the notification that sends the same again later; answers whether the notification still existed (its channel may have been deleted meanwhile). */
  settle: (id: string, settlement: NotificationSettlement) => Promise<boolean>;
  /** Which of the channels take a notification of the type: those that still exist and chose its event. */
  takenBy: (
    channelIds: readonly string[],
    type: NotificationType
  ) => Promise<ReadonlySet<string>>;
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
  const { channels, notifications } = executor.tables;
  const column = (name: string) => sql.identifier(name);
  /** A column of the same table under the alias `other`, for the subqueries that compare two rows. */
  const other = (name: string) =>
    sql`${sql.identifier("other")}.${sql.identifier(name)}`;
  const columns = sql`${notifications.id} AS id, ${notifications.channelId} AS channel_id, ${notifications.subscriptionId} AS subscription_id, ${notifications.kind} AS kind, ${notifications.payload} AS payload, ${notifications.status} AS status, ${notifications.attempts} AS attempts, ${notifications.queuedAt} AS queued_at, ${notifications.nextAttemptAt} AS next_attempt_at, ${notifications.finishedAt} AS finished_at, ${notifications.reason} AS reason, ${notifications.failure} AS failure`;
  const lane = sql`COALESCE(${notifications.channelId}, ${notifications.subscriptionId})`;
  /** The same lane as this row: its channel or its subscription. */
  const sameLane = sql`(${other("channel_id")} = ${notifications.channelId} OR ${other("subscription_id")} = ${notifications.subscriptionId})`;
  /** A pending notification of the same lane queued before this one. */
  const olderPending = sql`SELECT 1 FROM ${notifications} AS ${sql.identifier("other")} WHERE ${sameLane} AND ${other("status")} = ${"pending"} AND (${other("queued_at")} < ${notifications.queuedAt} OR (${other("queued_at")} = ${notifications.queuedAt} AND ${other("id")} < ${notifications.id}))`;
  /** One to go again within the hour, dated ahead on purpose: not tried yet, with the failure of the one before it. */
  const goesAgain = sql`(${notifications.attempts} = 0 AND ${notifications.reason} IS NOT NULL)`;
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

  const insert = (row: QueuedNotification) =>
    sql`(${row.id}, ${row.kind === "subscriber" ? null : row.channelId}, ${row.kind === "subscriber" ? row.subscriptionId : null}, ${row.kind}, ${JSON.stringify(row.payload)}, ${row.status}, ${row.attempts}, ${row.queuedAt}, ${row.nextAttemptAt ?? null}, ${row.finishedAt ?? null}, ${row.failure ? reasons[row.failure.reason] : null}, ${failureText(row.failure)})`;
  const insertColumns = sql`(${column("id")}, ${column("channel_id")}, ${column("subscription_id")}, ${column("kind")}, ${column("payload")}, ${column("status")}, ${column("attempts")}, ${column("queued_at")}, ${column("next_attempt_at")}, ${column("finished_at")}, ${column("reason")}, ${column("failure")})`;
  /** Writes the rows a few hundred to a statement, under both backends' limit on parameters. */
  const insertAll = async (rows: readonly QueuedNotification[]) => {
    for (let at = 0; at < rows.length; at += rowsPerInsert) {
      // biome-ignore lint/performance/noAwaitInLoops: one statement after the other, in queue order
      await executor.run(
        sql`INSERT INTO ${notifications} ${insertColumns} VALUES ${sql.join(
          rows.slice(at, at + rowsPerInsert).map(insert),
          sql`, `
        )}`
      );
    }
  };

  // The payload is JSON, which escapes a quote inside a name, so no pattern matches an operator's own words.
  const aboutChannel = sql`(${notifications.payload} LIKE ${'%"type":"channel.failing"%'} OR ${notifications.payload} LIKE ${'%"type":"channel.recovered"%'})`;

  return {
    attempted: () =>
      readChannel(
        sql`SELECT ${columns} FROM ${notifications} WHERE ${notifications.channelId} IS NOT NULL AND (${notifications.attempts} > 0 OR ${aboutChannel}) ORDER BY ${notifications.queuedAt}, ${notifications.id}`
      ),
    backlog: async () => {
      const pending = sql`SELECT MIN(${other("queued_at")}) FROM ${notifications} AS ${sql.identifier("other")} WHERE ${other("status")} = ${"pending"}`;
      // One row more than the channels, for an install that has none: subscribers' notifications wait too.
      const rows = await executor.rows<{
        failed: number | string;
        id: string | null;
        name: string | null;
        oldest: number | null;
      }>(
        sql`SELECT ${channels.id} AS id, ${channels.name} AS name, COUNT(${notifications.id}) AS failed, NULL AS oldest FROM ${channels} LEFT JOIN ${notifications} ON ${notifications.channelId} = ${channels.id} AND ${notifications.status} = ${"failed"} GROUP BY ${channels.id}, ${channels.name} UNION ALL SELECT NULL, NULL, 0, (${pending})`
      );
      const oldest = rows.find((row) => row.id === null)?.oldest ?? undefined;
      return {
        channels: rows.flatMap(({ failed, id, name }) =>
          id === null ? [] : [{ failed: Number(failed), id, name: name ?? "" }]
        ),
        oldestPendingAt: oldest === undefined ? undefined : Number(oldest),
      };
    },
    cutSince: async (keep, since) => {
      const rows = await executor.rows<{ channel_id: string }>(
        sql`SELECT ${notifications.channelId} AS channel_id FROM ${notifications} WHERE ${notifications.channelId} IS NOT NULL AND ${notifications.status} <> ${"pending"} AND NOT ${aboutChannel} GROUP BY ${notifications.channelId} HAVING COUNT(*) >= ${keep} AND MIN(${notifications.queuedAt}) >= ${since}`
      );
      return new Set(rows.map((row) => row.channel_id));
    },
    drop: async (id) => {
      await executor.run(
        sql`DELETE FROM ${notifications} WHERE ${notifications.id} = ${id}`
      );
    },
    due: async (now, limit, busyLanes, eagerLanes = []) => {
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
      // Not the one to go again within the hour, which is queued ahead of now.
      const eager =
        eagerLanes.length === 0
          ? sql``
          : sql` OR (${notifications.queuedAt} <= ${now} AND ${inLanes(eagerLanes)})`;
      const behind = sql`EXISTS (SELECT 1 FROM ${notifications} AS ${sql.identifier("other")} WHERE ${sameLane} AND ${other("status")} = ${"pending"} AND ${other("queued_at")} <= ${now} AND ${other("id")} <> ${notifications.id})`;
      // A channel's due notifications go before a subscriber's, so the operator's alerts never wait behind a page's subscribers.
      // Only a lane's oldest pending notification may go: its newer ones wait behind it.
      const rows = await executor.rows<NotificationRow & { behind: number }>(
        sql`SELECT ${columns}, CASE WHEN ${notifications.channelId} IS NOT NULL AND ${behind} THEN 1 ELSE 0 END AS behind FROM ${notifications} WHERE ${notifications.status} = ${"pending"} AND (${notifications.nextAttemptAt} <= ${now}${eager})${free} AND NOT EXISTS (${olderPending}) ORDER BY CASE WHEN ${notifications.channelId} IS NULL THEN 1 ELSE 0 END, ${notifications.nextAttemptAt}, ${notifications.queuedAt}, ${notifications.id} LIMIT ${limit}`
      );
      return rows.map((row) => ({
        ...notificationOf(row),
        behind: row.behind === 1,
      }));
    },
    enqueue: async (channelIds, kind, payload, at) => {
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
      await insertAll(queued);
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
      await insertAll(queued);
      return queued;
    },
    hurry: async (laneId, now) => {
      await executor.run(
        sql`UPDATE ${notifications} SET ${column("next_attempt_at")} = ${now} WHERE ${inOneOrder(executor, sql`${lane} = ${laneId} AND ${notifications.status} = ${"pending"} AND ${notifications.nextAttemptAt} > ${now}`)}`
      );
    },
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
    naming: async (monitorId, channelIds, from) => {
      if (channelIds.length === 0) {
        return [];
      }
      // The id is a UUID of ours, and quotes inside a name or a description are escaped, so the text matches the monitor's own field alone.
      return await readChannel(
        sql`SELECT ${columns} FROM ${notifications} WHERE ${inArray(notifications.channelId, [...channelIds])} AND ${notifications.queuedAt} >= ${from} AND ${notifications.payload} LIKE ${`%"id":"${monitorId}"%`} ${newest}`
      );
    },
    nextDueAt: async () => {
      const [row] = await executor.rows<{ due: number | null }>(
        sql`SELECT MIN(${notifications.nextAttemptAt}) AS due FROM ${notifications} WHERE ${notifications.status} = ${"pending"} AND NOT EXISTS (${olderPending})`
      );
      return row?.due === null || row?.due === undefined
        ? undefined
        : Number(row.due);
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
        sql`UPDATE ${notifications} SET ${column("queued_at")} = ${atMost(notifications.queuedAt, now)}, ${column("next_attempt_at")} = CASE WHEN ${notifications.attempts} = 0 THEN ${atMost(notifications.nextAttemptAt, now)} ELSE ${atMost(notifications.nextAttemptAt, latest)} END WHERE ${inOneOrder(executor, sql`${notifications.status} = ${"pending"} AND NOT ${goesAgain} AND (${notifications.queuedAt} > ${now} OR ${notifications.nextAttemptAt} > ${latest})`)}`
      );
      await executor.run(
        sql`UPDATE ${notifications} SET ${column("queued_at")} = ${again}, ${column("next_attempt_at")} = ${again} WHERE ${inOneOrder(executor, sql`${notifications.status} = ${"pending"} AND ${goesAgain} AND ${notifications.queuedAt} > ${again}`)}`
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
      await executor.run(
        sql`INSERT INTO ${notifications} ${insertColumns} VALUES ${insert(recorded)}`
      );
      return recorded;
    },
    settle: (id, settlement) => {
      const failure =
        settlement.status === "sent" ? undefined : settlement.failure;
      const finishedAt = settlement.status === "pending" ? null : settlement.at;
      const nextAttemptAt =
        settlement.status === "pending" ? settlement.nextAttemptAt : null;
      const write = async (run: Executor) => {
        const changed = await run.run(
          sql`UPDATE ${notifications} SET ${column("status")} = ${settlement.status}, ${column("attempts")} = ${settlement.attempts}, ${column("next_attempt_at")} = ${nextAttemptAt}, ${column("finished_at")} = ${finishedAt}, ${column("reason")} = ${failure ? reasons[failure.reason] : null}, ${column("failure")} = ${failureText(failure)} WHERE ${notifications.id} = ${id}`
        );
        return changed > 0;
      };
      const { againAt, toldOf } = {
        againAt: undefined,
        toldOf: undefined,
        ...settlement,
      };
      if (toldOf !== undefined) {
        // Not in one transaction, whose two rows a recovery may take the other way round. A crash between the two sends this one again, and loses nothing.
        return executor
          .run(
            sql`DELETE FROM ${notifications} WHERE ${notifications.status} = ${"pending"} AND ${goesAgain} AND ${tellsOutageOf(notifications.payload, [toldOf])} AND ${notifications.id} <> ${id} AND ${notifications.channelId} IN (SELECT ${other("channel_id")} FROM ${notifications} AS ${sql.identifier("other")} WHERE ${other("id")} = ${id})`
          )
          .then(() => write(executor));
      }
      if (againAt === undefined) {
        return write(executor);
      }
      return executor.transaction(async (tx) => {
        const stored = await write(tx);
        if (stored) {
          // Queued in the future, so everything queued until then goes before it.
          await tx.run(
            sql`INSERT INTO ${notifications} ${insertColumns} SELECT ${newId()}, ${notifications.channelId}, ${notifications.subscriptionId}, ${notifications.kind}, ${notifications.payload}, ${"pending"}, 0, ${againAt}, ${againAt}, NULL, ${notifications.reason}, ${notifications.failure} FROM ${notifications} WHERE ${notifications.id} = ${id}`
          );
        }
        return stored;
      });
    },
    takenBy,
  };
}

// The payload is JSON, which escapes a quote inside a name, so no pattern matches an operator's own words.
const typed = (type: string) => `%"type":"monitor.${type}"%`;

/** Whether the payload is a down notification or a reminder of one of the monitors. */
const tellsOutageOf = (payload: SQLWrapper, monitorIds: readonly string[]) =>
  sql`EXISTS (SELECT 1 FROM (VALUES ${sql.join(
    monitorIds.map((id) => sql`(${`%"id":"${id}"%`})`),
    sql`, `
  )}) AS ${sql.identifier("named")} WHERE ${payload} LIKE ${sql.identifier("named")}.${sql.identifier("column1")}) AND (${payload} LIKE ${typed("down")} OR ${payload} LIKE ${typed("reminder")})`;

/** The notifications these words choose, for a write that takes several: on Postgres it locks them by id, so no two such writes each hold a row the other waits for. */
export function inOneOrder(tx: Executor, chosen: SQL): SQL {
  const { notifications } = tx.tables;
  const lock = tx.backend === "postgres" ? sql` FOR UPDATE` : sql``;
  return sql`${notifications.id} IN (SELECT ${notifications.id} FROM ${notifications} WHERE ${chosen} ORDER BY ${notifications.id}${lock})`;
}

/** Takes back what still waits to tell of these monitors' outages, inside the transaction that ends them; answers the channels that had not taken a down notification. All in one call: one after another would leave the order. */
export async function withdraw(
  tx: Executor,
  monitorIds: readonly string[]
): Promise<ReadonlySet<string>> {
  const { notifications } = tx.tables;
  const take = sql`DELETE FROM ${notifications} WHERE ${inOneOrder(tx, sql`${notifications.status} = ${"pending"} AND ${notifications.channelId} IS NOT NULL AND ${tellsOutageOf(notifications.payload, monitorIds)}`)} RETURNING ${notifications.channelId} AS channel_id, CASE WHEN ${notifications.payload} LIKE ${typed("down")} THEN 1 ELSE 0 END AS is_down`;
  const rows: { channel_id: string; is_down: number }[] = [];
  // Twice: on Postgres one that waited for a last attempt to be stored does not see the down that goes again, stored with it.
  for (const statement of [take, take]) {
    // biome-ignore lint/performance/noAwaitInLoops: the second sees what the first waited for
    rows.push(...(await tx.rows<(typeof rows)[number]>(statement)));
  }
  return new Set(
    rows.filter((row) => row.is_down === 1).map((row) => row.channel_id)
  );
}

/** Whether a recovered notification of the monitor was queued at `since` or later. One taken before that is an earlier one the clock was set back past, unless `since` is itself still to come. */
export async function toldRecovered(
  tx: Executor,
  monitorId: string,
  since: number,
  now: number
): Promise<boolean> {
  const { notifications } = tx.tables;
  const taken =
    since > now
      ? sql``
      : sql` AND (${notifications.finishedAt} IS NULL OR ${notifications.finishedAt} >= ${since})`;
  const rows = await tx.rows<{ id: string }>(
    sql`SELECT ${notifications.id} AS id FROM ${notifications} WHERE ${notifications.queuedAt} >= ${since}${taken} AND ${notifications.payload} LIKE ${`%"id":"${monitorId}"%`} AND ${notifications.payload} LIKE ${typed("recovered")} LIMIT 1`
  );
  return rows.length > 0;
}

/** Queues what an outage's change owes, inside the change's own transaction; a new down notification takes the place of one still waiting. */
export async function queueOwed(
  tx: Executor,
  monitorId: string,
  { at, channelIds, inPlaceOfDown, payload, untold = new Set() }: Owed
): Promise<void> {
  const { enqueue } = notificationsRepository(tx);
  const withdrawn =
    inPlaceOfDown || payload?.type === "monitor.down"
      ? await withdraw(tx, [monitorId])
      : new Set<string>();
  const missed = new Set([...untold, ...withdrawn]);
  if (inPlaceOfDown) {
    await enqueue([...missed], "operator", inPlaceOfDown, at);
  }
  if (payload) {
    const told = inPlaceOfDown
      ? channelIds.filter((id) => !missed.has(id))
      : channelIds;
    await enqueue(told, "operator", payload, at);
  }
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
  const payload = notificationPayloadSchema.safeParse(parseJson(row.payload));
  if (!(payload.success && row.channel_id !== null)) {
    throw new NotificationShapeError(row.id);
  }
  return {
    ...common,
    channelId: row.channel_id,
    kind: kind.data,
    payload: payload.data,
  };
}

/** The stored failure, nothing when there is none, or false when it does not fit. */
function failureOf(row: NotificationRow): SendFailure | undefined | false {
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

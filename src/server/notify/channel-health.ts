/**
 * A channel that stopped delivering cannot say so itself: the others are told, once, and once more
 * when it delivers again. What was told is read from the stored notifications, so a restart repeats
 * nothing.
 */

import { error as logError, info as logInfo, reasonOf } from "@/server/log.ts";
import type { NotificationSettlement } from "@/server/storage/notifications.ts";
import type { Storage } from "@/server/storage/storage.ts";
import type {
  Notification,
  NotificationPayload,
  SendFailure,
} from "@/shared/schemas/notification.ts";
import type { SendOutcome } from "./channel.ts";

/** Asked again this long after storage refused or a hold lasts, and while a channel fails, for one added since. */
const askAgainMs = 60_000;

/** One that refused, and was not tried since for longer than this, may be back: it is tried once as another fails or comes back. */
const quietMs = 3_600_000;

/** The latest attempts at a channel that all went, or were all refused. */
interface Spell {
  /** What its last attempt met. */
  readonly failure?: SendFailure | undefined;
  /** When the first of them was made. */
  readonly from: number;
  /** When the last of them was made. */
  readonly last: number;
  /** One of its notifications was given up, or stepped aside for the others. */
  readonly lossy?: boolean | undefined;
  /** It refused for the last time long before this run began: the banner shows that, and no channel is told of it. */
  readonly old?: boolean | undefined;
  /** The first notification refused in it. */
  readonly refused?: NotificationPayload | undefined;
  readonly taken: boolean;
}

/** The last notification about one channel that another was sent. */
interface Told {
  readonly type: "channel.failing" | "channel.recovered";
  /** Queued, and neither taken nor given up yet. */
  readonly waits: boolean;
}

export interface ChannelHealth {
  /** The clock was set, `step` later or earlier: no such time passed. */
  readonly clockMoved: (step: number) => void;
  /** A test sent to the channel at `at` went through: it delivers, with no wait to be sure. */
  readonly delivered: (channelId: string, at: number) => void;
  /** The channels that are not delivering, as far as this run knows. */
  readonly failing: () => readonly string[];
  /** Resolves once nothing is being told; it never waits for the network. */
  readonly idle: () => Promise<void>;
  /** An attempt at the channel ended at `at`, by the queue with its notification. */
  readonly note: (
    channelId: string,
    outcome: SendOutcome,
    at: number,
    payload: NotificationPayload
  ) => void;
  /** What an attempt left on the channel's notification. */
  readonly settled: (
    notification: Notification,
    settlement: NotificationSettlement
  ) => void;
  /** On the tick: tells what changed. Never waits and never throws. */
  readonly watch: (now: number) => void;
}

export function createChannelHealth(
  storage: Pick<Storage, "channels" | "notifications">,
  options: {
    /** How long after such a failure one that stepped aside is tried again. */
    readonly asideMs: (failure: SendFailure) => number;
    readonly held: () => Promise<boolean>;
    readonly isStopped: () => boolean;
    /** How long after each failed attempt the next one runs. */
    readonly retryDelaysMs: readonly number[];
    readonly tell: (
      channelIds: readonly string[],
      payload: NotificationPayload,
      now: number
    ) => Promise<void>;
  }
): ChannelHealth {
  /** A channel fails once it has refused everything for as long as four attempts take, and is back once it has taken everything for as long. */
  const holdsMs = options.retryDelaysMs.reduce((sum, delay) => sum + delay, 0);
  const spells = new Map<string, Spell>();
  const failing = new Set<string>();
  /** The channels that failed or came back since the others were last told. */
  const turned = new Set<string>();
  /** By the channel it is about, then by the channel told. */
  const told = new Map<string, Map<string, Told>>();
  /** Whether `told` holds what storage says. */
  let known = false;
  /** Something settled that may change who is to be told. */
  let moved = false;
  let askAt = Number.NEGATIVE_INFINITY;
  let pass: Promise<void> | undefined;

  function note(
    channelId: string,
    outcome: SendOutcome,
    at: number,
    payload: NotificationPayload
  ): void {
    const spell = spells.get(channelId);
    if (spell?.taken === outcome.ok) {
      const failure = outcome.ok ? undefined : outcome.failure;
      spells.set(channelId, { ...spell, failure, last: at, old: false });
    } else {
      spells.set(channelId, {
        failure: outcome.ok ? undefined : outcome.failure,
        from: at,
        last: at,
        refused: outcome.ok ? undefined : payload,
        taken: outcome.ok,
      });
      moved = true;
    }
  }

  /** Notes what became of a notification about a channel: one whose attempts are spent was never said, and one its receiver will not take is not said again. */
  function heard({
    attempts,
    channelId,
    payload,
    status,
  }: Pick<
    Notification,
    "attempts" | "channelId" | "payload" | "status"
  >): void {
    if (
      payload.type !== "channel.failing" &&
      payload.type !== "channel.recovered"
    ) {
      return;
    }
    const about = payload.data.channel.id;
    const by = told.get(about) ?? new Map<string, Told>();
    told.set(about, by);
    const { type } = payload;
    const spent =
      status === "failed" && attempts > options.retryDelaysMs.length;
    if (status === "pending") {
      by.set(channelId, { type, waits: true });
    } else if ((type === "channel.failing") === spent) {
      by.delete(channelId);
    } else {
      by.set(channelId, { type: "channel.failing", waits: false });
    }
    moved = true;
  }

  function settled(
    notification: Notification,
    settlement: NotificationSettlement
  ): void {
    const { attempts, status } = settlement;
    const spell = spells.get(notification.channelId);
    const isLost =
      status === "failed" || (status === "pending" && settlement.behind);
    if (isLost && spell && !spell.taken) {
      spells.set(notification.channelId, { ...spell, lossy: true });
    }
    if (status !== "pending") {
      heard({ ...notification, attempts, status });
    }
  }

  /** Whether the channel has done what it does now for long enough to say so; one that refuses must have lost a notification, or been tried for as long, since what waits may be withdrawn before its last attempt. */
  function turns(channelId: string, spell: Spell, now: number): boolean {
    return (
      now - spell.from >= holdsMs &&
      (spell.taken
        ? failing.has(channelId)
        : (spell.lossy || spell.last - spell.from >= holdsMs) &&
          !failing.has(channelId))
    );
  }

  function turn(now: number): void {
    for (const [id, spell] of spells) {
      if (!turns(id, spell, now)) {
        continue;
      }
      turned.add(id);
      if (spell.taken) {
        failing.delete(id);
        logInfo(`the channel ${id} delivers again`);
      } else {
        failing.add(id);
        logError(
          `the channel ${id} is not delivering (${spell.failure?.reason})`
        );
      }
    }
  }

  /** Reads what this run has not seen: who was told of which channel, and since when each channel refuses or takes. */
  async function learn(now: number): Promise<void> {
    let rows: Notification[];
    do {
      // One settled while the read answered may be missing from it.
      moved = false;
      // biome-ignore lint/performance/noAwaitInLoops: read again only when it is stale
      rows = await storage.notifications.attempted();
    } while (moved);
    // Those dated ahead were queued before the clock was set back, so before the others.
    const ahead = ({ queuedAt }: Notification) => Number(queuedAt > now);
    rows = rows.toSorted((a, b) => ahead(b) - ahead(a));
    told.clear();
    for (const row of rows) {
      heard(row);
    }
    for (const [id, stored] of spellsOf(rows, options)) {
      const seen = spells.get(id);
      if (!seen) {
        spells.set(id, { ...stored, old: now - stored.last > quietMs });
      } else if (seen.taken === stored.taken) {
        spells.set(id, { ...stored, ...seen, from: stored.from });
      }
    }
    for (const [id, by] of told) {
      if (by.size > 0) {
        failing.add(id);
      }
    }
    known = true;
  }

  /** Tells each channel that delivers what it has not heard of the others. */
  async function tellAll(
    names: ReadonlyMap<string, string>,
    now: number
  ): Promise<void> {
    /** Whether it delivers, as far as is known; one not tried for long may, and is asked once a turn. */
    const reachable = (id: string, about: string) => {
      const spell = spells.get(id);
      return spell && !spell.taken
        ? turned.has(about) && now - spell.last > quietMs
        : !failing.has(id);
    };
    for (const [id, name] of names) {
      const payload = payloadOf({ id, name }, now);
      const to = [...names.keys()].filter(
        (other) => other !== id && reachable(other, id) && owes(id, other)
      );
      if (payload === undefined || to.length === 0) {
        continue;
      }
      for (const channelId of to) {
        heard({ attempts: 0, channelId, payload, status: "pending" });
      }
      // biome-ignore lint/performance/noAwaitInLoops: one channel's news after another's
      await options.tell(to, payload, now);
    }
    turned.clear();
  }

  /** Whether the other channel's last word on this one is out of date; not while that word waits. */
  function owes(about: string, to: string): boolean {
    const last = told.get(about)?.get(to);
    return failing.has(about) ? last === undefined : last?.waits === false;
  }

  /** What there is to say of the channel now; nothing while a failing one is between two answers, or failed long before this run. */
  function payloadOf(
    channel: { readonly id: string; readonly name: string },
    now: number
  ): NotificationPayload | undefined {
    const timestamp = new Date(now).toISOString();
    if (!failing.has(channel.id)) {
      return { data: { channel }, timestamp, type: "channel.recovered" };
    }
    const { failure, old, refused: lost } = spells.get(channel.id) ?? {};
    if (old || !(failure && lost)) {
      return;
    }
    const { params } = failure;
    return {
      data: {
        channel,
        ...(failure.error !== undefined && { error: failure.error }),
        lost: {
          name: nameIn(lost),
          ...("reason" in lost.data && { reason: lost.data.reason }),
          type: lost.type,
        },
        ...(params.reason === "unexpected_status" && {
          observed: String(params.observed),
        }),
        reason: failure.reason,
      },
      timestamp,
      type: "channel.failing",
    };
  }

  async function look(now: number): Promise<void> {
    if (!known) {
      await learn(now);
    }
    turn(now);
    moved = false;
    if (failing.size === 0 && [...told.values()].every((by) => by.size === 0)) {
      return;
    }
    askAt = now + askAgainMs;
    const channels = await storage.channels.list();
    const names = new Map(channels.map(({ id, name }) => [id, name]));
    for (const kept of [spells, told, failing, turned]) {
      for (const id of kept.keys()) {
        if (!names.has(id)) {
          kept.delete(id);
        }
      }
    }
    if (!((await options.held()) || options.isStopped())) {
      await tellAll(names, now);
    }
  }

  return {
    idle: async () => {
      await pass;
    },
    delivered: (channelId, at) => {
      spells.set(channelId, { from: at - holdsMs, last: at, taken: true });
      // It may be the one that others' news waits for.
      moved = true;
    },
    clockMoved: (step) => {
      for (const [id, spell] of spells) {
        spells.set(id, {
          ...spell,
          from: spell.from + step,
          last: spell.last + step,
        });
      }
      askAt += step;
    },
    failing: () => [...failing],
    note,
    settled,
    watch: (now) => {
      const waiting = now < askAt;
      if (
        pass ||
        options.isStopped() ||
        (waiting && !known) ||
        !(
          !known ||
          moved ||
          (failing.size > 0 && !waiting) ||
          [...spells].some(([id, spell]) => turns(id, spell, now))
        )
      ) {
        return;
      }
      pass = look(now)
        .catch((error: unknown) => {
          // Some may be told already, so what storage holds is read again.
          known = false;
          askAt = now + askAgainMs;
          logError(
            `the other channels could not be told of one that is not delivering: ${reasonOf(error)}`
          );
        })
        .finally(() => {
          pass = undefined;
        });
    },
  };
}

/** The name of the monitor, the probe or the channel a notification is about. */
function nameIn({ data }: NotificationPayload): string | null {
  if ("monitor" in data) {
    return data.monitor.name;
  }
  if ("probe" in data) {
    return data.probe.name;
  }
  return "channel" in data ? data.channel.name : null;
}

/** Each channel's latest attempts that all went, or were all refused, as its stored notifications tell; a test that failed says nothing, since nothing was lost. */
function spellsOf(
  rows: readonly Notification[],
  {
    asideMs,
    retryDelaysMs: delays,
  }: {
    readonly asideMs: (failure: SendFailure) => number;
    readonly retryDelaysMs: readonly number[];
  }
): Map<string, Spell> {
  const attempts = rows.flatMap((row) => {
    const { failingSince } = row;
    if (
      (row.attempts === 0 && failingSince === undefined) ||
      (row.kind === "test" && row.status === "failed")
    ) {
      return [];
    }
    const stepsAside = row.queuedAt === row.nextAttemptAt;
    const waited =
      (stepsAside ? undefined : delays[row.attempts - 1]) ??
      (row.failure ? asideMs(row.failure) : 0);
    // Not tried yet itself, it took the place of one that was refused.
    const at =
      row.attempts === 0 && failingSince !== undefined
        ? failingSince
        : (row.finishedAt ??
          // A next try pulled in, as a clock set back does, would date it before it was refused.
          Math.max((row.nextAttemptAt ?? 0) - waited, failingSince ?? 0));
    // Its first attempt was made at least this long before its last.
    const span = delays
      .slice(0, row.attempts - 1)
      .reduce((sum, delay) => sum + delay, 0);
    const refusedFrom = failingSince ?? at - span;
    return [
      { at, from: row.status === "sent" ? at : refusedFrom, row, stepsAside },
    ];
  });
  const spells = new Map<string, Spell>();
  let last = new Map<string, number>();
  for (const { at, from, row, stepsAside } of attempts.toSorted(
    (a, b) => a.at - b.at
  )) {
    const before = spells.get(row.channelId);
    const taken = row.status === "sent";
    const same = before?.taken === taken ? before : undefined;
    spells.set(row.channelId, {
      failure: row.failure,
      from:
        same?.from ??
        Math.max(from, last.get(row.channelId) ?? Number.NEGATIVE_INFINITY),
      last: at,
      lossy:
        same?.lossy ||
        row.status === "failed" ||
        (stepsAside && row.failure !== undefined),
      refused: taken ? undefined : (same?.refused ?? row.payload),
      taken,
    });
    last = last.set(row.channelId, at);
  }
  return spells;
}

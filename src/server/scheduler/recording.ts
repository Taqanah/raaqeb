/**
 * The queue lives in the database that refuses the checks, so a notification it refuses is sent
 * from memory, with the queue's own backoff.
 */

import { error as logError, info as logInfo, reasonOf } from "@/server/log.ts";
import {
  type NotificationQueue,
  nextAttemptAt,
} from "@/server/notify/queue.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";

/** Checks are failing once each due one in this long a time was refused, and recorded again once each was taken. */
export const recordingFailsAfterMs = 120_000;

/** What `/health`, the admin area and a status page read of the recording. */
export interface CheckRecording {
  readonly failing: boolean;
  /** When the last check was recorded, in UTC milliseconds; nothing when none ever was. */
  readonly lastRecordedAt: number | undefined;
  /** When the install's own network went, while nothing is confirmed for want of it. */
  readonly networkGoneSince?: number | undefined;
}

export interface Recording {
  /** Waits for a write to the queue under way, never for an attempt on the network; the last thing done before the storage closes. */
  readonly flush: () => Promise<void>;
  /** Resolves once nothing is being told; tests wait on it. */
  readonly idle: () => Promise<void>;
  /** A check that was due could not be recorded. */
  readonly missed: (monotonicNow: number) => void;
  /** No monitor is running, so nothing is missed. */
  readonly nothingDue: () => void;
  readonly now: () => CheckRecording;
  /** How long ago this run last recorded a check; nothing before its first, or while the checks are refused. */
  readonly quietMs: (monotonicNow: number) => number | undefined;
  /** A check was recorded; `at` is the time of day. */
  readonly recorded: (at: number, monotonicNow: number) => void;
  /** The last check recorded before this run, as the database holds it. */
  readonly seed: (at: number) => void;
  /** On the tick: tells what changed. Never waits and never throws. */
  readonly watch: (at: number, monotonicNow: number) => void;
}

/** A notification on its way, and the channels it has not reached. */
interface Telling {
  attempts: number;
  /** When it is tried next, on the monotonic clock. */
  dueAt: number;
  readonly id: string;
  left: readonly string[];
  readonly payload: NotificationPayload;
}

export function createRecording(
  queue: Pick<NotificationQueue, "enqueue" | "sendNow">,
  options: {
    /** The channels to tell, as the monitors were last read. */
    readonly channels: () => readonly string[];
    readonly isStopped: () => boolean;
  }
): Recording {
  let failing = false;
  let lastRecordedAt: number | undefined;
  /** The same on the monotonic clock, for this run's checks alone. */
  let lastRecordedOn: number | undefined;
  /** The last check recorded before the failing spell, which both its notifications name. */
  let recordedBefore: number | undefined;
  /** The latest checks that were all recorded, or all refused: from the first to the last, on the monotonic clock. */
  let spell: { from: number; readonly taken: boolean; to: number } | undefined;
  /** Whether the notification of the current state was made. */
  let told = false;
  let telling: Telling | undefined;
  let attempt: Promise<void> | undefined;
  let write: Promise<void> | undefined;

  function note(taken: boolean, monotonicNow: number): void {
    if (spell?.taken !== taken) {
      spell = { from: monotonicNow, taken, to: monotonicNow };
    }
    spell.to = monotonicNow;
    if (spell.to - spell.from >= recordingFailsAfterMs) {
      failing = !taken;
    }
  }

  async function tell(
    message: Telling,
    at: number,
    monotonicNow: number
  ): Promise<void> {
    try {
      write = queue.enqueue(message.left, message.payload, at);
      await write;
      message.left = [];
      return;
    } catch (error) {
      logError(
        `the ${message.payload.type} notification is sent without the queue, which refused it: ${reasonOf(error)}`
      );
    } finally {
      write = undefined;
    }
    const sent = await Promise.all(
      message.left.map((channel) =>
        queue.sendNow(channel, message.id, message.payload)
      )
    );
    message.left = message.left.filter((_, index) => !sent[index]);
    message.attempts += 1;
    // With no retry left it is given up, as the queue gives up.
    message.dueAt =
      nextAttemptAt(message.attempts, monotonicNow) ?? Number.POSITIVE_INFINITY;
  }

  return {
    flush: async () => {
      await write?.catch(() => undefined);
    },
    idle: async () => {
      await attempt;
    },
    missed: (monotonicNow) => {
      note(false, monotonicNow);
    },
    now: () => ({ failing, lastRecordedAt }),
    nothingDue: () => {
      spell = undefined;
      failing = false;
    },
    recorded: (at, monotonicNow) => {
      note(true, monotonicNow);
      lastRecordedAt = at;
      lastRecordedOn = monotonicNow;
    },
    quietMs: (monotonicNow) =>
      lastRecordedOn === undefined || (failing && !spell?.taken)
        ? undefined
        : monotonicNow - lastRecordedOn,
    seed: (at) => {
      lastRecordedAt ??= at;
    },
    watch: (at, monotonicNow) => {
      if (told !== failing) {
        told = failing;
        if (failing) {
          recordedBefore = lastRecordedAt;
        }
        logInfo(
          failing
            ? "no check could be recorded for two minutes"
            : "checks are recorded again"
        );
        telling = {
          attempts: 0,
          dueAt: monotonicNow,
          id: Bun.randomUUIDv7(),
          left: options.channels(),
          payload: {
            data: {
              lastRecordedAt:
                recordedBefore === undefined
                  ? null
                  : new Date(recordedBefore).toISOString(),
            },
            timestamp: new Date(at).toISOString(),
            type: failing ? "checks.failing" : "checks.recovered",
          },
        };
      }
      if (
        attempt ||
        !telling?.left.length ||
        monotonicNow < telling.dueAt ||
        options.isStopped()
      ) {
        return;
      }
      attempt = tell(telling, at, monotonicNow).finally(() => {
        attempt = undefined;
      });
    },
  };
}

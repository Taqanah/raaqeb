/**
 * Healthy is judged by a check that began after the wait did, on the install's clock: a state read
 * right after a deploy is the one from before it.
 */
import { z } from "zod";
import { type Monitor, pageLimit, type Reading, Stop } from "./client.ts";

export type Verdict = "down" | "healthy" | "unknown";

export interface Waited {
  /** The install's time at the latest when it answered the monitors. */
  readonly at: number;
  readonly monitors: readonly Monitor[];
  readonly result: Verdict;
  /** The monitors that kept it from being healthy, and what each lacked. */
  readonly short: readonly {
    readonly monitor: Monitor;
    readonly why: "down" | "not_long_enough" | "paused" | "unchecked";
  }[];
}

/** A clock that never jumps, and a sleep on it. */
export interface Clock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

/** What asking for a check came to. */
export interface Asked {
  /** How long before this monitor is asked for another; endless when it, or this key, gets none. */
  readonly againMs: number;
  /** When the check begins at the earliest; none when this brought no check. */
  readonly from?: number;
  /** How long before any monitor is asked, once the key has spent its calls. */
  readonly quietMs?: number;
}

export interface Watched {
  readonly again: () => Promise<Reading>;
  readonly checkNow: (monitorId: string) => Promise<Asked>;
  readonly first: Reading;
}

const pollMs = 2000;
/** A monitor the wait still needs a check of is asked for one this often. */
const askMs = 15_000;
/** One whose check was already running needs another soon after it. */
const runningMs = 4000;

const answerSchema = z.object({
  answer: z.enum(["queued", "running"]),
  from: z.number(),
});

/** What the install's answer to a request for a check comes to; a refused one is not asked again. */
export function askedOf(status: number, body: unknown, retryMs = askMs): Asked {
  if (status === 429) {
    return { againMs: retryMs, quietMs: retryMs };
  }
  if (status >= 400 && status < 500) {
    return { againMs: Number.POSITIVE_INFINITY };
  }
  const asked = answerSchema.safeParse(body).data;
  return asked?.answer === "running"
    ? { againMs: runningMs }
    : {
        againMs: askMs,
        from: asked?.answer === "queued" ? asked.from : undefined,
      };
}

interface Held {
  /** A check that began before this says nothing about now. */
  from: number;
  /** When it may next be asked for a check. */
  nextAsk: number;
  /** When its first healthy check in a row began. */
  since?: number;
}

export async function waitUntilHealthy(
  { again, checkNow, first }: Watched,
  { forMs, timeoutMs }: { readonly forMs: number; readonly timeoutMs: number },
  { now, sleep }: Clock
): Promise<Waited> {
  const began = now();
  const held = new Map<string, Held>();
  const heldOf = ({ id }: Monitor): Held => {
    const each = held.get(id) ?? { from: first.at, nextAsk: 0 };
    held.set(id, each);
    return each;
  };

  let quietUntil = 0;
  /** Asks for a check of a monitor the wait needs one of; one healthy so far needs its next only once it has been so for long enough. */
  async function askFor(monitor: Monitor): Promise<void> {
    const elapsed = now() - began;
    const each = heldOf(monitor);
    const early =
      each.since !== undefined && first.at + elapsed < each.since + forMs;
    if (
      early ||
      elapsed < Math.max(each.nextAsk, quietUntil) ||
      elapsed >= timeoutMs
    ) {
      return;
    }
    const { againMs, from, quietMs = 0 } = await checkNow(monitor.id);
    each.nextAsk = elapsed + againMs;
    quietUntil = elapsed + quietMs;
    if (from !== undefined) {
      each.from = Math.min(each.from, from);
    }
  }

  let reading = first;
  for (;;) {
    const { at, monitors } = reading;
    const elapsed = now() - began;
    const running = monitors.filter(({ paused }) => !paused);
    if (running.length === 0) {
      // Nothing checks a paused monitor, so waiting longer tells nothing.
      const short = monitors.map(
        (monitor) => ({ monitor, why: "paused" }) as const
      );
      return { at, monitors, result: "unknown", short };
    }
    const short = running.flatMap((monitor) => {
      const why = shortOf(monitor, heldOf(monitor), forMs);
      return why ? [{ monitor, why }] : [];
    });
    if (short.length === 0) {
      return { at, monitors, result: "healthy", short };
    }
    if (elapsed >= timeoutMs) {
      const down = short.some(({ why }) => why === "down");
      return { at, monitors, result: down ? "down" : "unknown", short };
    }
    for (const { monitor } of short) {
      // biome-ignore lint/performance/noAwaitInLoops: one ask after another, within the key's allowance
      await askFor(monitor);
    }
    // A read takes a call a page, and the key earns one a second.
    const pages = Math.ceil(monitors.length / pageLimit);
    const left = timeoutMs - (now() - began);
    await sleep(Math.max(0, Math.min(pollMs * pages, left)));
    reading = (await unlessSilent(again)) ?? reading;
  }
}

/** What the monitor lacks to be healthy for long enough; it notes when its healthy checks began. */
function shortOf(
  { checkedAt, state }: Monitor,
  held: Held,
  forMs: number
): Waited["short"][number]["why"] | undefined {
  if (checkedAt === undefined || checkedAt < held.from || state === null) {
    held.since = undefined;
    return "unchecked";
  }
  if (state === "down") {
    held.since = undefined;
    return "down";
  }
  if (held.since === undefined) {
    held.since = checkedAt;
    // The check asked for came; the one that ends the wait is asked for when it is due.
    held.nextAsk = Number.isFinite(held.nextAsk) ? 0 : held.nextAsk;
  }
  return checkedAt - held.since >= forMs ? undefined : "not_long_enough";
}

/** The next reading; none while the install does not answer, which a restart of it explains. */
async function unlessSilent(
  read: () => Promise<Reading>
): Promise<Reading | undefined> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof Stop && error.code === 4) {
      return;
    }
    throw error;
  }
}

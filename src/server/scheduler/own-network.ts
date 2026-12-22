/**
 * Two references must have answered before, so a firewall or one dead server silences nothing, and
 * no check is held longer than ten minutes, so no real outage goes untold (ADR-0012).
 */
import type { Connect } from "@/server/checks/tcp.ts";
import { error as logError, info as logInfo, reasonOf } from "@/server/log.ts";
import {
  type HostLookup,
  isOnInternet,
  lookupHost,
} from "@/server/notify/destination.ts";
import { addressEndpoint } from "@/shared/schemas/monitor.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import { type ReasonCode, reasons } from "@/shared/schemas/reason.ts";

/** A reference that has not answered by then is silent: the longest a failing check waits here. */
export const referenceTimeoutMs = 3000;

/** While the network is gone, the references are asked again this often. */
export const askAgainMs = 10_000;

/** Checks are held no longer than this, whatever the references say. */
export const holdAtMostMs = 600_000;

/** A cut is over once the network has been back this long: one that comes and goes is one cut. */
export const steadyAfterMs = 120_000;

/** A reference that does not count yet is asked again this often. */
export const askUncountedMs = 300_000;

/** How many references must count for their silence to say anything. */
const countedMin = 2;

/** Failing checks of one tick share one answer. */
const sharedForMs = 1000;

/** The reasons a check ends with when nothing came back; `unknown` and a refusal among them, since a machine with no route reports a name and a database so. */
const unanswered: ReadonlySet<ReasonCode> = new Set([
  reasons.timeout,
  reasons.dns_failed,
  reasons.connection_refused,
  reasons.connection_failed,
  reasons.unknown,
]);

export function wentUnanswered(reason: ReasonCode): boolean {
  return unanswered.has(reason);
}

/** A time without a network. */
interface Cut {
  /** When the network came back, on the monotonic clock; nothing while it is gone. */
  backOn: number | undefined;
  /** Its ten minutes are over: checks are judged again. */
  expired: boolean;
  /** The start of the first check held, on the install's clock and on the monotonic one. */
  from: number;
  /** When it was last found gone, on the monotonic clock. */
  goneOn: number;
  readonly held: Set<string>;
  on: number;
  /** A check passed after the ten minutes, so the install reaches what it watches. */
  proven: boolean;
}

export interface OwnNetwork {
  /** Something on `host` answered this install; while the network reads as gone, that is a reason to ask again. */
  readonly answered: (host: string) => void;
  /** Whether checks are held now, the references asked first. */
  readonly gone: () => Promise<boolean>;
  /**
   * When the network went, while nothing is known for want of it: for the ten minutes, then until it
   * is back or a check passes, which shows that the install reaches what it watches.
   */
  readonly goneSince: () => number | undefined;
  /** Whether checks are held now, by what is known already. */
  readonly holding: () => boolean;
  /** Whether a check of `host` that got no answer says nothing of its target: it ran, from `beganOn` on the monotonic clock, while the network was gone. A host with a private address is judged. */
  readonly holds: (
    monitorId: string,
    host: string | undefined,
    startedAt: number,
    beganOn: number
  ) => Promise<boolean>;
  readonly idle: () => Promise<void>;
  /** A check of the monitor was judged: the next one held has its ten minutes. */
  readonly judged: (monitorId: string) => void;
  /** A check of this install that began at `beganOn` on the monotonic clock passed. */
  readonly passed: (beganOn: number) => void;
  /** On the tick. Never waits and never throws. */
  readonly run: () => void;
  /** Takes the references of the settings, and which of them have answered before. */
  readonly use: (
    addresses: readonly string[],
    counted: readonly string[]
  ) => void;
}

export interface OwnNetworkOptions {
  /** The channels of these monitors, as last read. */
  readonly channelsOf: (monitorIds: ReadonlySet<string>) => readonly string[];
  readonly isStopped: () => boolean;
  readonly lookup?: HostLookup;
  readonly monotonic: () => number;
  readonly now: () => number;
  /** The network came back: nothing could reach the install either. */
  readonly onBack: () => void;
  /** `goneSince` or `holding` changed. */
  readonly onChange: () => void;
  /** The references that count changed: storage keeps them, so a restart without a network still knows them. */
  readonly onCounted: (addresses: readonly string[]) => Promise<void>;
  /** These monitors are held no longer: each is checked at once. */
  readonly onFree: (monitorIds: Iterable<string>) => void;
  /** A cut is over; the payload is what these channels hear of it. */
  readonly onRecovered: (
    channels: readonly string[],
    payload: NotificationPayload
  ) => void;
}

export function createOwnNetwork(
  io: { readonly connect: Connect },
  options: OwnNetworkOptions
): OwnNetwork {
  const { isStopped, monotonic, now } = options;
  const lookup = options.lookup ?? lookupHost;
  let references: readonly string[] = [];
  /** The references that have answered, and were not shown silent while the network worked. */
  let counted = new Set<string>();
  let asking: Promise<boolean> | undefined;
  let askedOn = Number.NEGATIVE_INFINITY;
  let cut: Cut | undefined;
  /** The monitors a cut may have taken down: each is asked again once the network is back. A private one may fail before a cut is noticed, so it waits here for the next. */
  const caught = new Set<string>();
  /** When each monitor's first check held since it was last judged began, on the monotonic clock: a check longer than the time between two short cuts would else be held by one after the other. */
  const heldFrom = new Map<string, number>();
  /** When the network last came back, on the monotonic clock: a check begun before says nothing. */
  let returnedOn = Number.NEGATIVE_INFINITY;
  let saving = Promise.resolve();
  const working = new Set<Promise<unknown>>();

  function track(work: Promise<unknown>): void {
    const kept = work
      .catch((error: unknown) => {
        logError(`the network could not be judged: ${reasonOf(error)}`);
      })
      .finally(() => working.delete(kept));
    working.add(kept);
  }

  /** One write after another, each the whole list: two at once could leave the older one. */
  function keepCounted(next: Set<string>): void {
    counted = next;
    saving = saving
      .catch(() => undefined)
      .then(() => (isStopped() ? undefined : options.onCounted([...counted])));
    track(saving);
  }

  /** Asks one reference; whether it answered. One that answers counts from then on. */
  async function ask(address: string): Promise<boolean> {
    const endpoint = addressEndpoint(address);
    if (!endpoint) {
      return false;
    }
    try {
      await io.connect({ ...endpoint, timeoutMs: referenceTimeoutMs });
    } catch {
      return false;
    }
    if (references.includes(address) && !counted.has(address)) {
      keepCounted(new Set([...counted, address]));
    }
    return true;
  }

  /** Whether any reference answers, as soon as one does; `fresh` takes no answer already under way. */
  function anyAnswers(fresh = false): Promise<boolean> {
    if (!fresh && asking && monotonic() - askedOn < sharedForMs) {
      return asking;
    }
    askedOn = monotonic();
    const asks = references.map(ask);
    // Each is heard to its end, so one slower than the first still counts.
    track(Promise.all(asks));
    asking = Promise.any(
      asks.map(async (answer) => (await answer) || Promise.reject())
    ).then(
      () => true,
      () => false
    );
    return asking;
  }

  const goneSince = () =>
    cut && cut.backOn === undefined && !cut.proven ? cut.from : undefined;

  function free(held: Iterable<string>): void {
    options.onFree([...held, ...caught]);
    caught.clear();
  }

  /** The network works though the references are silent, or too few are left: nothing was cut. */
  function drop(): void {
    const held = cut?.held ?? [];
    cut = undefined;
    free(held);
    options.onChange();
  }

  function comeBack(): void {
    if (!cut || cut.backOn !== undefined) {
      return;
    }
    cut.backOn = monotonic();
    returnedOn = cut.backOn;
    options.onBack();
    free(cut.held);
    options.onChange();
  }

  /** The references' word on whether the network is gone; a cut begins or goes on with it. */
  async function silent(): Promise<boolean> {
    if (counted.size < countedMin || isStopped()) {
      return false;
    }
    if (cut && cut.backOn === undefined && monotonic() - askedOn < askAgainMs) {
      return true;
    }
    const answers = await anyAnswers();
    if (answers) {
      comeBack();
    }
    // Read again: meanwhile another host may have shown the network works.
    if (answers || counted.size < countedMin || isStopped()) {
      return false;
    }
    if (!cut) {
      cut = {
        backOn: undefined,
        expired: false,
        from: now(),
        goneOn: monotonic(),
        held: new Set(),
        on: monotonic(),
        proven: false,
      };
      logError(
        "none of the reference addresses answers; checks that get no answer are not judged until one does, for ten minutes at most"
      );
      options.onChange();
    } else if (cut.backOn !== undefined) {
      cut.backOn = undefined;
      cut.goneOn = monotonic();
      cut.proven = false;
      options.onChange();
    }
    return true;
  }

  function isExpired(): boolean {
    return cut !== undefined && monotonic() - cut.on >= holdAtMostMs;
  }

  /** The cut is over: each channel of the monitors it held hears of it once. */
  function finish({ from, held }: Cut): void {
    cut = undefined;
    logInfo(
      `the network is back; ${held.size} monitors were not judged for a while since ${new Date(from).toISOString()}`
    );
    const at = new Date(now()).toISOString();
    options.onRecovered(options.channelsOf(held), {
      data: {
        from: new Date(from).toISOString(),
        monitorsNotJudged: held.size,
        to: at,
      },
      timestamp: at,
      type: "network.recovered",
    });
  }

  return {
    answered: (host) => {
      if (!cut || cut.backOn !== undefined) {
        return;
      }
      const prove = async () => {
        if ((await isOnInternet(host, lookup)) !== true) {
          return;
        }
        if (await anyAnswers(true)) {
          comeBack();
        } else if (cut && cut.backOn === undefined) {
          logInfo(
            "the reference addresses do not answer though the network works; they count again once they do"
          );
          keepCounted(new Set());
          drop();
        }
      };
      track(prove());
    },
    gone: async () => (await silent()) && !isExpired(),
    goneSince,
    holding: () =>
      cut !== undefined && cut.backOn === undefined && !cut.expired,
    holds: async (monitorId, host, startedAt, beganOn) => {
      if (counted.size < countedMin) {
        return false;
      }
      // Before the references are asked: a private target's silence says nothing of the internet.
      if (host !== undefined && (await isOnInternet(host, lookup)) === false) {
        // It may still be the install's own cable, so it too is asked again after a cut.
        caught.add(monitorId);
        return false;
      }
      const isGone = await silent();
      if (!isGone && beganOn > returnedOn) {
        return false;
      }
      const from = heldFrom.get(monitorId) ?? beganOn;
      if (monotonic() - from >= holdAtMostMs || (isGone && isExpired())) {
        if (isGone) {
          caught.add(monitorId);
        } else {
          options.onFree([monitorId]);
        }
        return false;
      }
      heldFrom.set(monitorId, from);
      if (cut) {
        cut.held.add(monitorId);
        cut.from = Math.min(cut.from, startedAt);
        cut.on = Math.min(cut.on, beganOn);
      }
      if (!isGone || cut?.backOn !== undefined) {
        // The network came back while it ran, or as it was judged here.
        options.onFree([monitorId]);
      }
      return true;
    },
    idle: async () => {
      while (working.size > 0) {
        // biome-ignore lint/performance/noAwaitInLoops: until nothing is left, what it started included
        await Promise.all([...working]);
      }
    },
    judged: (monitorId) => {
      heldFrom.delete(monitorId);
    },
    passed: (beganOn) => {
      if (cut?.expired && !cut.proven && beganOn >= cut.goneOn) {
        cut.proven = true;
        options.onChange();
      }
    },
    run: () => {
      if (isStopped()) {
        return;
      }
      const since = monotonic() - askedOn;
      if (!cut) {
        if (counted.size < references.length && since >= askUncountedMs) {
          track(anyAnswers());
        }
        return;
      }
      if (cut.backOn !== undefined) {
        if (monotonic() - cut.backOn >= steadyAfterMs) {
          finish(cut);
        }
        return;
      }
      if (since >= askAgainMs) {
        track(silent());
      }
      if (isExpired() && !cut.expired) {
        cut.expired = true;
        logInfo("checks that get no answer are judged again after ten minutes");
        options.onFree(cut.held);
        options.onChange();
      }
    },
    use: (addresses, known) => {
      const same = addresses.join() === references.join();
      references = addresses;
      if (same) {
        return;
      }
      counted = new Set(known.filter((each) => addresses.includes(each)));
      if (addresses.some((each) => !counted.has(each))) {
        track(anyAnswers());
      }
      if (counted.size < countedMin && cut) {
        drop();
      }
    },
  };
}

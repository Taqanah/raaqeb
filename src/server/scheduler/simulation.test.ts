/**
 * An install that lives six hours from a seed, broken on the way, and is judged by `broken`.
 * `SIMULATE=17` or `SIMULATE=1-5000 bun test src/server/scheduler/simulation.test.ts` picks seeds, a
 * range in processes of its own; every fourth one also steps the clock or refuses the checks' writes.
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { z } from "zod";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { liveIo } from "@/server/checks/io.ts";
import { exportInstall } from "@/server/export/export.ts";
import { fileOf, linesOf } from "@/server/export/fixture.ts";
import { importInstall } from "@/server/export/import.ts";
import { createWindow } from "@/server/maintenance/maintenance.ts";
import { pauseMonitors, resumeMonitors } from "@/server/monitors/monitors.ts";
import { newSigningSecret } from "@/server/notify/webhook.ts";
import { referenceAddresses } from "@/server/settings/references.ts";
import type { UnsealedDay } from "@/server/storage/checks.ts";
import {
  besideUrl,
  dropDatabase,
  fixtureUrl,
  makeDatabase,
  refuseWrites,
  runSql,
  scratchDatabase,
  seededRandom,
} from "@/server/storage/fixture.ts";
import { openStorage, type Storage } from "@/server/storage/storage.ts";
import type { Check } from "@/shared/schemas/check.ts";
import {
  isReadable,
  mainLocation,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";
import { notificationPayloadSchema } from "@/shared/schemas/notification.ts";
import { rollupSpanMs } from "@/shared/schemas/rollup.ts";
import { holdAtMostMs } from "./own-network.ts";
import { sealingDelayMs } from "./schedule.ts";
import { createScheduler } from "./scheduler.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

/** The install starts four hours before midnight, so a day closes and is sealed among the faults. */
const startsAt = Date.UTC(2026, 0, 5, 20);
/** One tick to the next. */
const step = 20_000;
/** The faults of a generated install end here; what they left has the quiet to settle. */
const faultsEnd = 5 * hour;
/** A down message its receiver refused for what it says is tried again within an hour, and four attempts take 12.5 minutes. */
const quiet = 90 * minute;

/** From one moment to another, both counted from the start on a clock no step moves. */
interface Span {
  readonly from: number;
  readonly to: number;
}

type Refused = "checks" | "notifications" | "outages";

/** What one install is and what happens to it: made from a seed, or written by hand. */
interface Plan {
  /** What the operator does. */
  readonly changes: readonly Change[];
  /** The faults of each channel; one with a monitor refuses that monitor's messages for what they are. */
  readonly channels: readonly (readonly (Span & {
    /** A late answer comes after the message was taken. */
    readonly kind:
      | "bad request"
      | "late answer"
      | "rate limit"
      | "unavailable"
      | "unreachable";
    readonly monitor?: number;
  })[])[];
  /** Steps of the clock. */
  readonly clock: readonly { readonly at: number; readonly by: number }[];
  readonly end: number;
  readonly monitors: readonly {
    readonly channels: readonly number[];
    /** When its target fails; it fails with its parents too. */
    readonly down: readonly Span[];
    readonly intervalMs: number;
    readonly parents: readonly number[];
    readonly probed: boolean;
    readonly reminderMs?: number;
    /** When its target answers slowly, past its degraded threshold; absent, it has none. */
    readonly slow?: readonly Span[];
    /** How many failing checks in a row tell a down, and good ones a recovered; one of each when absent. */
    readonly thresholds?: { readonly bad: number; readonly good: number };
    /** How long a check that gets no answer waits for one. */
    readonly waitsMs?: number;
  }[];
  /** With reference addresses named: when the install has no network, and when the references alone are silent. A target that fails then gives no answer. */
  readonly network?: {
    readonly cuts: readonly Span[];
    readonly silent: readonly Span[];
  };
  /** Tables whose writes the database refuses. */
  readonly refusals: readonly (Span & { readonly table: Refused })[];
  /** A storage call that fails, the `calls`th from `at`: before the database did it, or after with its answer lost. The process dies with it when `backAfter` says how long until it starts again. */
  readonly strikes: readonly {
    readonly at: number;
    readonly backAfter?: number;
    readonly calls: number;
    readonly lands: boolean;
  }[];
  readonly windows: readonly (Span & {
    readonly monitors: readonly number[];
  })[];
}

/** The operator pauses or resumes a monitor, gives it other channels, or moves the install to a new database by its full export. */
type Change = { readonly at: number; readonly monitor: number } & (
  | { readonly paused: boolean }
  | { readonly channels: readonly number[] }
  | { readonly moved: true }
);

const within = (span: Span, at: number) => at >= span.from && at < span.to;
const overlaps = (span: Span, from: number, to: number) =>
  span.from <= to && span.to > from;

function planOf(seed: number): Plan {
  const next = seededRandom(seed);
  const pick = <T>(first: T, ...rest: readonly T[]): T =>
    rest[Math.floor(next() * (rest.length + 1)) - 1] ?? first;
  const chance = (share: number) => next() < share;
  const moment = () => Math.floor((next() * faultsEnd) / step) * step;
  const list = <T>(count: number, make: (index: number) => T): T[] =>
    Array.from({ length: count }, (_, index) => make(index));
  /** One span after another until the faults end. */
  const spans = (gap: () => number, length: () => number): Span[] => {
    const made: Span[] = [];
    let at = gap();
    while (at < faultsEnd) {
      const to = Math.min(at + length(), faultsEnd);
      made.push({ from: at, to });
      at = to + gap();
    }
    return made;
  };
  const jitter = () => Math.floor(next() * 6) * step;
  const channelCount = pick(1, 2);
  const monitors = list(pick(2, 3, 4), (index) => {
    const down = spans(
      () => pick(4, 15, 40, 90) * minute + jitter(),
      () => pick(1, 3, 12, 30, 70, 160) * minute + jitter()
    );
    const last = down.at(-1);
    return {
      channels: chance(0.7) ? [0] : list(channelCount, (each) => each),
      // An outage still open when the faults end may go on past them.
      down:
        last?.to === faultsEnd && chance(0.5)
          ? [...down.slice(0, -1), { ...last, to: Number.POSITIVE_INFINITY }]
          : down,
      intervalMs: pick(1, 1, 2, 5) * minute,
      parents: index > 0 && chance(0.35) ? [Math.floor(next() * index)] : [],
      probed: chance(0.15),
      ...(chance(0.25) && { reminderMs: 15 * minute }),
    };
  });
  /** Drawn last, so the rest of a seed's day does not depend on them. */
  const changesOf = (): Change[] =>
    list(chance(0.35) ? pick(1, 2, 3) : 0, (): Change[] => {
      const at = moment();
      const monitor = Math.floor(next() * monitors.length);
      return chance(0.5)
        ? [
            { at, monitor, paused: true },
            { at: at + pick(5, 40) * minute, monitor, paused: false },
          ]
        : [{ at, channels: [channelCount - 1], monitor }];
    })
      .flat()
      .toSorted((a, b) => a.at - b.at);
  const starts = monitors.flatMap(({ down }) => down.map(({ from }) => from));
  const steps = seed % 4 === 0;
  const plan: Omit<Plan, "changes"> = {
    channels: list(channelCount, () =>
      chance(0.6)
        ? spans(
            () => pick(5, 30, 90) * minute + jitter(),
            () => pick(1, 3, 20, 75) * minute + jitter()
          ).map((span) => ({
            ...span,
            ...(chance(0.2)
              ? {
                  kind: "bad request" as const,
                  monitor: Math.floor(next() * monitors.length),
                }
              : {
                  kind: pick(
                    "unreachable" as const,
                    "unavailable" as const,
                    "rate limit" as const
                  ),
                }),
          }))
        : []
    ),
    clock:
      steps && chance(0.7)
        ? list(pick(1, 2), () => ({
            at: moment(),
            by:
              pick(-1440, -180, -60, -10, -1, -1 / 60, 1 / 60, 10, 60, 1440) *
              minute,
          }))
        : [],
    end: faultsEnd + quiet,
    monitors,
    refusals: chance(0.4)
      ? list(pick(1, 2), () => {
          const from = moment();
          return {
            from,
            table: steps ? "checks" : pick("notifications", "outages"),
            to: Math.min(from + pick(1, 5, 40) * minute, faultsEnd),
          };
        })
      : [],
    strikes: list(pick(0, 1, 3, 6), () => ({
      // Half of them as a target fails, where the writes that matter are.
      at: chance(0.5) ? pick(moment(), ...starts) : moment(),
      ...(chance(0.7) && { backAfter: pick(0, 1, 10) * minute }),
      calls: 1 + Math.floor(next() * 30),
      lands: chance(0.5),
    })).toSorted((a, b) => a.at - b.at),
    windows: chance(0.4)
      ? list(1, () => {
          const from = Math.max(moment(), 5 * minute);
          return {
            from,
            monitors: monitors.flatMap((_, index) =>
              chance(0.6) ? [index] : []
            ),
            to: from + pick(10, 45, 120) * minute,
          };
        }).filter((window) => window.monitors.length > 0)
      : [],
  };
  const changes = changesOf();
  return {
    ...plan,
    changes,
    monitors: monitors.map((monitor) =>
      chance(0.3)
        ? {
            ...monitor,
            thresholds: { bad: pick(1, 2, 3), good: pick(1, 2, 3) },
          }
        : monitor
    ),
  };
}

/** A link gone for one step every three minutes: as often as a check that waits so long ends. */
const blinking: readonly Span[] = Array.from(
  { length: faultsEnd / (3 * minute) },
  (_, index) => {
    const from = (index + 1) * 3 * minute;
    return { from, to: from + step };
  }
);

/** The seed's plan with reference addresses named, cuts of the install's own network and references that fall silent. */
function networked(seed: number): Plan {
  const next = seededRandom(seed + 1_000_000);
  const spans = (gaps: readonly number[], lengths: readonly number[]) => {
    const one = (from: readonly number[]) =>
      Math.round((from[Math.floor(next() * from.length)] ?? 1) * 3) * step;
    const made: Span[] = [];
    for (let at = one(gaps); at < faultsEnd; at += one(gaps)) {
      const to = Math.min(at + one(lengths), faultsEnd);
      made.push({ from: at, to });
      at = to;
    }
    return made;
  };
  const plan = planOf(seed);
  const cuts = spans([1, 5, 40, 90], [1 / 3, 1, 3, 9, 30]);
  const silent = spans([10, 60, 120], [2, 15, 90]);
  const blinks = next() < 0.3;
  const waits = next() < 0.5;
  return {
    ...plan,
    monitors: plan.monitors.map((monitor, index) =>
      waits && index === 0 && !monitor.probed
        ? { ...monitor, intervalMs: 5 * minute, waitsMs: 3 * minute }
        : monitor
    ),
    network: {
      cuts: blinks ? blinking : cuts,
      silent,
    },
  };
}

const slowDays = ["plain", "late", "paused", "relinked", "moved"] as const;

/** One monitor that is fast, slow and down by turns behind channels that fail, on one of five kinds of day by its seed. */
function slowed(seed: number): Plan {
  const next = seededRandom(seed + 2_000_000);
  const pick = <T>(...of: readonly [T, ...T[]]): T =>
    of[Math.floor(next() * of.length)] ?? of[0];
  const chance = (share: number) => next() < share;
  const moment = () => Math.floor((next() * faultsEnd) / step) * step;
  const kind = slowDays[seed % slowDays.length];
  const down: Span[] = [];
  const slow: Span[] = [];
  for (let at = 10 * minute; at < faultsEnd; ) {
    const long = at + pick(2, 5, 12, 30, 70) * minute;
    // The last goes on past the faults.
    const to = long < faultsEnd ? long : Number.POSITIVE_INFINITY;
    pick(down, slow, slow, [])?.push({ from: at, to });
    at = long;
  }
  const faults = () => {
    const made: Plan["channels"][number][number][] = [];
    for (let at = pick(5, 20, 60) * minute; at < faultsEnd; ) {
      const to = Math.min(at + pick(3, 15, 40, 90) * minute, faultsEnd);
      made.push({
        from: at,
        kind:
          kind === "late" && chance(0.6)
            ? "late answer"
            : pick("unavailable", "unreachable"),
        to,
      });
      at = to + pick(0, 5, 20, 60) * minute;
    }
    return made;
  };
  const changes: Change[] = Array.from({ length: 3 }, (): Change[] => {
    const at = moment();
    const back = at + pick(1, 5, 40) * minute;
    if (kind === "paused") {
      return [
        { at, monitor: 0, paused: true },
        { at: back, monitor: 0, paused: false },
      ];
    }
    if (kind === "relinked") {
      return [
        { at, channels: [1], monitor: 0 },
        { at: back, channels: [0, 1], monitor: 0 },
      ];
    }
    return kind === "moved" ? [{ at, monitor: 0, moved: true }] : [];
  }).flat();
  return {
    ...plain,
    changes: changes.toSorted((a, b) => a.at - b.at),
    channels: [faults(), faults()],
    end: faultsEnd + quiet,
    monitors: [
      {
        ...site(down),
        channels: [0, 1],
        slow,
        ...(chance(0.4) && {
          thresholds: { bad: pick(1, 2, 3), good: pick(1, 2, 3) },
        }),
      },
    ],
    strikes: Array.from({ length: pick(0, 0, 1, 3) }, () => ({
      at: moment(),
      backAfter: pick(0, 1, 10) * minute,
      calls: 1 + Math.floor(next() * 5),
      lands: chance(0.5),
    })).toSorted((a, b) => a.at - b.at),
    windows: chance(0.4)
      ? [moment() + 5 * minute].map((from) => ({
          from,
          monitors: [0],
          to: from + pick(10, 45, 120) * minute,
        }))
      : [],
  };
}

/** What a channel received: once for each notification, however often it was sent. */
interface Received {
  /** The other channel it is about, for one that tells of a channel. */
  readonly about: number;
  readonly at: number;
  readonly channel: number;
  /** When what it tells happened, on the clock no step moves. */
  readonly happened: number;
  readonly monitor: number;
  readonly type: string;
}

/** One attempt at a channel, and whether it answered yes. */
interface Attempt {
  readonly at: number;
  readonly channel: number;
  readonly taken: boolean;
}

interface Seen {
  readonly at: number;
  readonly failing: boolean;
  readonly monitor: number;
  readonly slow?: boolean;
}

/** What a run left to judge. */
interface Day {
  readonly attempts: readonly Attempt[];
  /** The operator's changes that the database took. */
  readonly changes: readonly Change[];
  readonly checks: readonly Seen[];
  /** What the install made of them, whether or not the database took it: one it held while its network was gone says nothing. */
  readonly judged: readonly Seen[];
  /** Each run of the process, from its start to its death or the end. */
  readonly lives: readonly Span[];
  readonly outages: readonly (Span & { readonly monitor: number })[];
  readonly plan: Plan;
  readonly received: readonly Received[];
  /** What the sealed days and the head hold that the recorded checks do not, or the reverse. */
  readonly sealing: readonly string[];
  /** When a tick that never ended was given up on, which ends the day. */
  readonly spun: number | undefined;
  /** When a strike hit. */
  readonly struck: readonly number[];
}

/** The storage calls of one tick past which it is taken to never end; a busy one makes a few hundred. */
const callsPerTick = 5000;

/** How long a slow answer takes, all of it in its tick. */
const slowMs = 50;

/** A promise a dead process waits on. */
const never = new Promise<never>(() => undefined);

/** The storage with every call of it, a repository's included, going through `gate`. */
function through<T extends object>(
  target: T,
  gate: (
    name: string,
    run: (args: unknown[]) => unknown,
    args: unknown[]
  ) => unknown,
  path = ""
): T {
  return new Proxy(target, {
    get: (_, member) => {
      const value: unknown = Reflect.get(target, member);
      const name = `${path}${String(member)}`;
      if (typeof value === "function") {
        return (...args: unknown[]) =>
          gate(name, (given) => Reflect.apply(value, target, given), args);
      }
      return typeof value === "object" && value !== null
        ? through(value, gate, `${name}.`)
        : value;
    },
  });
}

/** Whether the monitor's target fails now: by itself, or with one it stands behind. */
function fails(plan: Plan, monitor: number, at: number): boolean {
  const { down = [], parents = [] } = plan.monitors[monitor] ?? {};
  return (
    down.some((span) => within(span, at)) ||
    parents.some((parent) => fails(plan, parent, at))
  );
}

/** A fault that has no answer to give, as `fetch` rejects with. */
const unreachable = () =>
  Object.assign(new Error("connection refused"), { code: "ConnectionRefused" });

const cutAt = ({ network }: Plan, at: number) =>
  network?.cuts.some((span) => within(span, at)) ?? false;

const answers = {
  "bad request": 400,
  "late answer": 504,
  "rate limit": 429,
  unavailable: 503,
} as const;

const key = await scratchInstallKey();

/** Lives the plan on a fresh database. */
async function live(plan: Plan): Promise<Day> {
  let at = 0;
  let skew = 0;
  let stepped = 0;
  /** What a slow answer took, of this tick. */
  let took = 0;
  const now = () => startsAt + at + skew + took;
  /** The moment each wall-clock time was; a clock step ends in odd milliseconds, so no two moments share one. */
  const moments = new Map([[now(), 0]]);
  const fresh = async () => {
    const scratch = await scratchDatabase();
    const opened = await openStorage(scratch.location, {
      freeBytes: () => Promise.resolve(Number.MAX_SAFE_INTEGER),
      now,
    });
    if (!opened.ok) {
      throw new Error(opened.message);
    }
    const { storage } = opened;
    const close = async () => {
      await storage.close();
      await scratch.cleanup();
    };
    return { close, location: scratch.location, storage };
  };
  let own = await fresh();
  let { storage } = own;
  await using _ = { [Symbol.asyncDispose]: () => own.close() };
  const ids = await install(plan, storage, now());
  const channelIds = (await storage.channels.list())
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map(({ id }) => id);
  const attempts: Attempt[] = [];
  if (plan.network) {
    await storage.settings.set(referenceAddresses, ["192.0.2.1", "192.0.2.2"]);
  }
  const checks: Seen[] = [];
  const lives: { from: number; to: number }[] = [];
  const received = new Map<string, Received>();
  const recorded: Check[] = [];
  /** The recorded ones and those the database refused or did not answer, whose outages are told all the same. */
  const ended: Check[] = [];
  /** The checks that landed after their day was sealed, as the clock went on under them: the next night adds them. */
  const late = new Set<Check>();
  const struck: number[] = [];
  const strikes = plan.strikes.map((strike) => ({ ...strike }));
  const changes: Change[] = [];
  /** What storage was asked and has not answered: it lands long before a dead process is back. */
  const landing = new Set<Promise<unknown>>();
  let backAt = 0;
  let spun: number | undefined;
  /** The checks that wait for an answer none will give, and when each gives up. */
  let waiting: { readonly end: () => void; readonly until: number }[] = [];

  /** The process, until something kills it. */
  function boot() {
    const death = Promise.withResolvers<undefined>();
    let dead = false;
    let calls = 0;
    const life = { from: at, to: plan.end };
    lives.push(life);
    /** A call the database did not answer, or the process's death at it. */
    const fall = ({ backAfter }: Plan["strikes"][number]) => {
      if (backAfter === undefined) {
        throw new Error("the database did not answer");
      }
      dead = true;
      life.to = at;
      backAt = at + backAfter;
      death.resolve(undefined);
      return never;
    };
    /** What a write asks the process before it lands: with no answer from a dead one, it never does. */
    const whileAlive = (arg: unknown) =>
      typeof arg === "function"
        ? (...given: unknown[]) => {
            const answer: unknown = Reflect.apply(arg, undefined, given);
            const gone = () => Promise.reject(new Error("the process died"));
            return answer instanceof Promise
              ? Promise.race([answer, death.promise.then(gone)])
              : answer;
          }
        : arg;
    const gate = async (
      name: string,
      run: (args: unknown[]) => unknown,
      args: unknown[]
    ): Promise<unknown> => {
      if (dead) {
        return await never;
      }
      calls += 1;
      if (calls > callsPerTick) {
        dead = true;
        life.to = at;
        backAt = Number.POSITIVE_INFINITY;
        spun = at;
        death.resolve(undefined);
        return await never;
      }
      const strike = strikes.find((each) => each.at <= at);
      if (strike) {
        strike.calls -= 1;
      }
      const hit = strike?.calls === 0 ? strike : undefined;
      if (hit) {
        strikes.splice(strikes.indexOf(hit), 1);
        struck.push(at);
      }
      const check =
        name === "checks.record"
          ? (args as [{ check: Check }])[0].check
          : undefined;
      if (check && !(hit && !hit.lands && hit.backAfter !== undefined)) {
        ended.push(check);
      }
      if (hit && !hit.lands) {
        return await fall(hit);
      }
      let answer: unknown;
      const asked = Promise.resolve(run(args.map(whileAlive)));
      landing.add(asked);
      try {
        answer = await asked;
      } catch (error) {
        if (dead) {
          landing.delete(asked);
          return await never;
        }
        throw error;
      } finally {
        landing.delete(asked);
      }
      if (check) {
        recorded.push(check);
        if (now() - check.startedAt > sealingDelayMs) {
          late.add(check);
        }
      }
      if (hit) {
        return await fall(hit);
      }
      return dead ? await never : answer;
    };
    const fetchHere = async (
      url: string | URL | Request,
      init?: RequestInit
    ): Promise<Response> => {
      if (dead) {
        return await never;
      }
      const { hostname } = new URL(url instanceof Request ? url.url : url);
      const index = Number(hostname.slice(1, hostname.indexOf(".")));
      if (hostname.startsWith("m")) {
        const failing = fails(plan, index, at);
        const cut = cutAt(plan, at);
        // A probe still sees the target when only the install is cut off.
        const seen = failing || (cut && !plan.monitors[index]?.probed);
        checks.push({ at, failing: seen, monitor: index });
        if (cut || (failing && plan.network)) {
          const { waitsMs = 0 } = plan.monitors[index] ?? {};
          if (waitsMs > 0) {
            const { promise, resolve } = Promise.withResolvers<void>();
            waiting.push({ end: resolve, until: at + waitsMs });
            await promise;
          }
          if (dead) {
            return await never;
          }
          throw unreachable();
        }
        if (plan.monitors[index]?.slow?.some((span) => within(span, at))) {
          took = slowMs;
          moments.set(now(), at);
        }
        return new Response("", { status: failing ? 500 : 200 });
      }
      const payload = notificationPayloadSchema.parse(
        JSON.parse(String(init?.body))
      );
      const monitor =
        "monitor" in payload.data ? ids.indexOf(payload.data.monitor.id) : -1;
      const fault = plan.channels[index]?.find(
        (each) => within(each, at) && (each.monitor ?? monitor) === monitor
      );
      const refuses = fault !== undefined || cutAt(plan, at);
      attempts.push({ at, channel: index, taken: !refuses });
      if (fault?.kind === "unreachable" || cutAt(plan, at)) {
        throw unreachable();
      }
      const answer = new Response("", {
        status: fault ? answers[fault.kind] : 200,
      });
      if (fault && fault.kind !== "late answer") {
        return answer;
      }
      const id = new Headers(init?.headers).get("webhook-id") ?? "";
      if (!received.has(id)) {
        const happened = moments.get(Date.parse(payload.timestamp)) ?? -1;
        // The one notification of an outage its channel heard nothing of.
        const both = payload.type === "monitor.recovered" && payload.data.down;
        const type = both ? "both" : payload.type;
        const about =
          "channel" in payload.data
            ? channelIds.indexOf(payload.data.channel.id)
            : -1;
        received.set(id, {
          about,
          at,
          channel: index,
          happened,
          monitor,
          type,
        });
      }
      return answer;
    };
    const scheduler = createScheduler(
      through(storage, gate),
      {
        ...liveIo(),
        connect: () =>
          cutAt(plan, at) ||
          plan.network?.silent.some((span) => within(span, at))
            ? Promise.reject(unreachable())
            : Promise.resolve(""),
        fetch: Object.assign(fetchHere, { preconnect: () => undefined }),
        now,
        sleep: () => Promise.resolve(),
      },
      {
        installKey: key,
        lookup: () =>
          cutAt(plan, at)
            ? Promise.reject(unreachable())
            : Promise.resolve(["93.184.216.34"]),
        monotonic: () => startsAt + at + took,
      }
    );
    return {
      stop: scheduler.stop,
      /** One tick and all it started, or as much of it as the process lived; answers whether it lives. */
      tick: async () => {
        calls = 0;
        const run = async () => {
          // A probe checks what the install does, a tick ahead of it.
          const saw = plan.monitors.flatMap((monitor, index) =>
            monitor.probed && at % minute === 0
              ? [{ down: fails(plan, index, at), id: ids[index] ?? "" }]
              : []
          );
          if (!cutAt(plan, at)) {
            scheduler.report(
              probeId,
              saw.map(({ down, id }) => ({
                ageMs: 0,
                attempts: 1,
                bytes: 0,
                monitorId: id,
                reason: down ? "connection_refused" : "ok",
                responseMs: 1,
                result: down ? "down" : "up",
                statusCode: undefined,
              }))
            );
          }
          await scheduler.tick();
          let settled = false;
          const idle = scheduler.idle().finally(() => {
            settled = true;
          });
          if (!plan.monitors.some(({ waitsMs }) => waitsMs)) {
            await idle;
            return;
          }
          // Until only the checks that wait are left, or the process is gone and no check of it will settle.
          for (let calm = 0; !(settled || dead) && calm < 5; ) {
            // biome-ignore lint/performance/noAwaitInLoops: looks again until storage is quiet
            await Bun.sleep(1);
            calm = waiting.length > 0 && landing.size === 0 ? calm + 1 : 0;
          }
        };
        await Promise.race([run(), death.promise]);
        return !dead;
      },
    };
  }

  const [{ id: probeId } = { id: "" }] = await storage.probes.list();
  let process: ReturnType<typeof boot> | undefined;
  /** Leaves the install for a new one that its full export is read into. */
  const move = async () => {
    await process?.stop();
    process = undefined;
    const file = await exportInstall(storage, key, "full", now());
    if (!file.ok) {
      throw new Error(file.reason);
    }
    const [header, ...records] = await linesOf(file.body);
    const { configuration } = z
      .object({
        configuration: z.looseObject({
          channels: z.array(
            z.looseObject({ config: z.unknown(), id: z.string() })
          ),
        }),
      })
      .parse(header);
    // Its channels are in clear, which only this file's installs are: a file has them as credentials.
    const channels = configuration.channels.map((each) => ({
      ...each,
      config: {},
      credentials: each.config,
    }));
    const lines = [
      { ...header, configuration: { ...configuration, channels } },
      ...records,
    ].map((line) => JSON.stringify(line));
    const target = await fresh();
    const read = await importInstall(
      target.storage,
      key,
      fileOf(lines),
      now(),
      false
    );
    if (!read.ok) {
      throw new Error(`the new install refused the export: ${read.reason}`);
    }
    for (const { config, id } of configuration.channels) {
      // biome-ignore lint/performance/noAwaitInLoops: one channel after another
      await runSql(
        target.location,
        "UPDATE channels SET config = ?, credentials = NULL WHERE id = ?",
        [JSON.stringify(config), id]
      );
    }
    await own.close();
    own = target;
    ({ storage } = own);
  };
  for (; at <= plan.end; at += step) {
    for (const each of plan.clock.filter((one) => one.at === at)) {
      stepped += 1;
      skew += each.by + stepped;
    }
    took = 0;
    moments.set(now(), at);
    for (const { end } of waiting.filter(({ until }) => until <= at)) {
      end();
    }
    waiting = waiting.filter(({ until }) => until > at);
    for (const refusal of plan.refusals) {
      if (refusal.from === at || refusal.to === at) {
        // biome-ignore lint/performance/noAwaitInLoops: the day goes on tick after tick
        await refuseWrites(own.location, refusal.table, refusal.from === at);
      }
    }
    for (const change of plan.changes.filter((each) => each.at === at)) {
      if ("moved" in change) {
        // biome-ignore lint/performance/noAwaitInLoops: one change after another
        await move();
        changes.push(change);
      } else if (await changed(storage, ids, change)) {
        changes.push(change);
      }
    }
    if (!process && at >= backAt) {
      process = boot();
    }
    if (process && !(await process.tick())) {
      process = undefined;
      // What it asked still lands, and holds the database until it has.
      await Promise.allSettled(landing);
    }
  }
  at = plan.end;
  await process?.stop();

  const outages = (
    await Promise.all(ids.map((id) => storage.outages.list(id)))
  ).flatMap((each, monitor) =>
    each.map(({ endedAt, startedAt }) => ({
      from: moments.get(startedAt) ?? -1,
      monitor,
      to:
        endedAt === undefined
          ? Number.POSITIVE_INFINITY
          : (moments.get(endedAt) ?? -1),
    }))
  );
  const sealing = await sealed(storage, ids, recorded, late, now());
  return {
    attempts,
    changes,
    checks,
    judged: ended
      .map(({ monitorId, result, startedAt }) => ({
        at: moments.get(startedAt) ?? -1,
        failing: result === "down",
        monitor: ids.indexOf(monitorId),
        slow: result === "degraded",
      }))
      .toSorted((a, b) => a.at - b.at),
    lives,
    outages,
    plan,
    received: [...received.values()],
    sealing,
    spun,
    struck,
  };
}

/** Makes the operator's change as the admin area does; answers whether the database took it. */
async function changed(
  storage: Storage,
  ids: readonly string[],
  change: Exclude<Change, { readonly moved: true }>
): Promise<boolean> {
  const id = ids[change.monitor] ?? "";
  if ("paused" in change) {
    const turn = change.paused ? pauseMonitors : resumeMonitors;
    return (await turn(storage, [id])).ok;
  }
  const monitor = await storage.monitors.find(id);
  if (!(monitor && isReadable(monitor))) {
    return false;
  }
  const channels = (await storage.channels.list())
    .filter(({ name }) => change.channels.includes(Number(name.slice(1))))
    .map((each) => each.id);
  await storage.monitors.update(id, { ...monitor, channels });
  await storage.bump();
  return true;
}

/** Stores the plan's channels, monitors, probe and windows; answers the monitors' ids. */
async function install(
  plan: Plan,
  storage: Storage,
  now: number
): Promise<string[]> {
  const channels: string[] = [];
  for (const [index] of plan.channels.entries()) {
    // biome-ignore lint/performance/noAwaitInLoops: created in order
    const { id } = await storage.channels.create(
      {
        appliesToNew: false,
        // In clear, which spares opening it at each send.
        config: {
          secret: newSigningSecret(),
          url: `https://c${index}.example.test/`,
        },
        locale: undefined,
        name: `c${index}`,
        type: "webhook",
      },
      undefined
    );
    channels.push(id);
  }
  const probe = await storage.probes.create("Frankfurt", "f".repeat(64));
  const ids: string[] = [];
  for (const [index, monitor] of plan.monitors.entries()) {
    // biome-ignore lint/performance/noAwaitInLoops: a parent is there before what depends on it
    const { id } = await storage.monitors.create({
      channels: monitor.channels.map((each) => channels[each] ?? ""),
      config: {
        assertions: [{ codes: ["2xx"], kind: "status" }],
        captureMode: "off",
        followRedirects: true,
        ignoreTlsErrors: false,
        method: "GET",
        type: "http",
        url: `https://m${index}.example.test/`,
      },
      ...(monitor.parents.length > 0 && {
        dependsOn: monitor.parents.map((each) => ids[each] ?? ""),
      }),
      ...(monitor.probed && {
        confirmations: 2,
        locations: [mainLocation, probe.id],
      }),
      degradedMs: monitor.slow && slowMs - 1,
      events: [...monitorEventKinds],
      failureThreshold: monitor.thresholds?.bad,
      intervalMs: monitor.intervalMs,
      name: `m${index}`,
      reminderMs: monitor.reminderMs,
      retries: 0,
      successThreshold: monitor.thresholds?.good,
      tags: [],
      timeoutMs: 5000,
    });
    ids.push(id);
  }
  for (const window of plan.windows) {
    // biome-ignore lint/performance/noAwaitInLoops: created in order
    const component = await storage.components.create({
      description: undefined,
      monitorIds: window.monitors.map((each) => ids[each] ?? ""),
      name: { ar: "الخدمة" },
      status: "operational",
    });
    const made = await createWindow(
      storage,
      {
        componentIds: [component.id],
        endsAt: now + window.to,
        message: { ar: "صيانة" },
        startsAt: now + window.from,
        title: { ar: "صيانة" },
      },
      now
    );
    if (!made.ok) {
      throw new Error(made.reason);
    }
  }
  return ids;
}

/** The rollups that do not sum the monitor's checks of its closed days. */
async function wrongRollups(
  storage: Storage,
  id: string,
  closed: readonly Check[],
  today: number
): Promise<string[]> {
  const spans = ["hour", "day"] as const;
  const rolled = await Promise.all(
    spans.map((span) => storage.checks.rollups(id, span, 0, today))
  );
  return spans.filter((span, index) => {
    const at = ({ startedAt }: Check) =>
      startedAt - (startedAt % rollupSpanMs[span]);
    const sums = [...new Set(closed.map(at))].map((start) => {
      const checks = closed.filter((each) => at(each) === start);
      return {
        at: start,
        checks: checks.length,
        failed: checks.filter(({ result }) => result === "down").length,
      };
    });
    const read = rolled[index]?.map((each) => ({
      at: each.at,
      checks: each.checks,
      failed: each.failed,
    }));
    return !Bun.deepEquals(read, sums);
  });
}

/** What differs between the checks recorded and the history as it reads now, its closed days sealed. */
async function sealed(
  storage: Storage,
  ids: readonly string[],
  recorded: readonly Check[],
  late: ReadonlySet<Check>,
  now: number
): Promise<string[]> {
  const wrong: string[] = [];
  const today = Math.floor(now / day) * day;
  const unsealed = await storage.checks.unsealed(today);
  const waits = (each: UnsealedDay) =>
    [...late].filter(
      ({ monitorId, startedAt }) =>
        monitorId === each.monitorId &&
        within({ from: each.day, to: each.day + day }, startedAt)
    );
  const unsummed = new Set(unsealed.flatMap(waits));
  if (unsealed.some((each) => waits(each).length === 0)) {
    wrong.push("a closed day is not sealed");
  }
  for (const [index, id] of ids.entries()) {
    const raw = recorded
      .filter(({ monitorId }) => monitorId === id)
      .toSorted((a, b) => a.startedAt - b.startedAt)
      // The clock stands still in a tick, so a parent asked again in it has two checks of one start, which read as one.
      .filter((each, at, all) => each.startedAt !== all[at - 1]?.startedAt);
    // biome-ignore lint/performance/noAwaitInLoops: one monitor's history after another
    const read = await storage.checks.range(id, 0, Number.MAX_SAFE_INTEGER);
    if (!Bun.deepEquals(read, raw)) {
      wrong.push(
        `m${index} reads ${read.length} checks of the ${raw.length} recorded, or not as they were`
      );
    }
    const closed = raw.filter(
      (check) => check.startedAt < today && !unsummed.has(check)
    );
    for (const span of await wrongRollups(storage, id, closed, today)) {
      wrong.push(`the ${span} rollups of m${index} are not its raw checks`);
    }
  }
  return wrong;
}

const tellsDown = ({ type }: Received) =>
  type === "monitor.down" || type === "monitor.reminder";
const tellsUp: ReadonlySet<string> = new Set(["both", "monitor.recovered"]);

/** A moment as hours, minutes and seconds from the start. */
const clockOf = (at: number) =>
  Number.isFinite(at)
    ? new Date(Math.max(at, 0)).toISOString().slice(11, 19)
    : "now";

/**
 * Each way the day breaks a rule: (1) an outage is recorded, and told in time; (2) no lone "recovered"
 * or late "down"; (3) no monitor unchecked; (4) sealed days equal raw checks; (5) no reporting probe
 * silent; (6) a dead channel told of once; (7) a channel hears the present, (8) slow periods too.
 */
function broken(lived: Day): string[] {
  const { changes, checks, lives, plan, received, sealing, spun, struck } =
    lived;
  if (spun !== undefined) {
    return [`a tick at ${clockOf(spun)} never ended`];
  }
  const wrong = [
    ...sealing.map((each) => `rule 4: ${each}`),
    // The probe reports before each tick.
    ...received
      .filter(
        ({ at, type }) =>
          type === "probe.silent" &&
          !plan.network?.cuts.some((cut) => overlaps(cut, 0, at))
      )
      .map(
        ({ at }) => `rule 5: a probe that reports was silent at ${clockOf(at)}`
      ),
  ];
  const checksOf = plan.monitors.map((_, index) =>
    checks.filter(({ monitor }) => monitor === index)
  );
  /** The monitor as the operator had set it at a moment. */
  const setAt = (monitor: number, at: number) => {
    let channels = plan.monitors[monitor]?.channels ?? [];
    let paused = false;
    const before = changes.filter(
      (each) => each.monitor === monitor && each.at <= at
    );
    for (const each of before) {
      if ("paused" in each) {
        ({ paused } = each);
      } else if ("channels" in each) {
        ({ channels } = each);
      }
    }
    return { channels, paused };
  };
  /** Whether the operator changed the monitor between two moments, or it was paused then. */
  const touched = (monitor: number, from: number, to: number) =>
    setAt(monitor, from).paused ||
    changes.some(
      (each) => each.monitor === monitor && each.at >= from && each.at <= to
    );
  // A clock set back moves an open outage's start to that moment, or to the boot after it; it began with the failing checks before.
  const moved = new Set(
    plan.clock
      .filter(({ by }) => by < 0)
      .flatMap(({ at }) => [
        at,
        Math.max(at, lives.find(({ to }) => to > at)?.from ?? at),
      ])
  );
  /** What the install took each check for: in a cut what a probe sees does not reach it, and a check it held says nothing. */
  const made = plan.network ? lived.judged : checks;
  const outages = lived.outages.map((outage) => {
    if (!moved.has(outage.from)) {
      return outage;
    }
    const before = made.filter(
      ({ at, monitor }) => monitor === outage.monitor && at < outage.from
    );
    const sound = before.findLastIndex(({ failing }) => !failing);
    return { ...outage, from: before[sound + 1]?.at ?? outage.from };
  });
  // One opened at a start for a failed check of an outage that is over.
  for (const { from, monitor, to } of outages) {
    const other = outages.find(
      (each) =>
        each.monitor === monitor &&
        (each.from !== from || each.to !== to) &&
        within(each, from)
    );
    if (other) {
      wrong.push(
        `rule 1: the outage of m${monitor} from ${clockOf(from)} began in its outage from ${clockOf(other.from)} to ${clockOf(other.to)}`
      );
    }
  }
  // A clock step puts the stored checks out of order, and a refused outage may fail again before it is written.
  if (plan.clock.length === 0) {
    for (const { from, monitor, to } of outages) {
      const good = lived.judged.find(
        (each) =>
          each.monitor === monitor &&
          !each.failing &&
          each.at > from &&
          each.at < to &&
          !plan.refusals.some((refusal) => within(refusal, each.at))
      );
      if (good && good.at < plan.end) {
        wrong.push(
          `rule 1: the outage of m${monitor} from ${clockOf(from)} was still open after the good check at ${clockOf(good.at)}`
        );
      }
    }
  }
  // A window's times are times of day, so a clock step moves them; one begun or over stays so.
  const windows = plan.windows.map((window) => {
    const first = (reached: number, since: number) => {
      for (let at = since; at <= plan.end; at += step) {
        const steps = plan.clock.filter((each) => each.at <= at);
        if (steps.reduce((sum, { by }) => sum + by, at) >= reached) {
          return at;
        }
      }
      return Number.POSITIVE_INFINITY;
    };
    const from = first(window.from, 0);
    return { ...window, from, to: first(window.to, from) };
  });
  const covered = (monitor: number, at: number) =>
    windows.some(
      (window) => within(window, at) && window.monitors.includes(monitor)
    );
  /** Whether nothing holds the monitor's notifications at any check of its own or of a parent from one moment to another. */
  const free = (monitor: number, from: number, to: number) =>
    !windows.some(
      (window) =>
        window.monitors.includes(monitor) && overlaps(window, from, to)
    ) &&
    (plan.monitors[monitor]?.parents ?? []).every(
      (parent) =>
        !(
          fails(plan, parent, from) ||
          fails(plan, parent, to) ||
          made
            .filter((each) => each.monitor === parent && each.at <= to)
            .some(
              (check, index, before) =>
                check.failing &&
                (check.at >= from || index === before.length - 1)
            )
        )
    );
  /** Whether one process ran from one moment to another and the database did all it was asked, but for the refused checks, which a rule sees. */
  const calm = (from: number, to: number) =>
    lives.some((life) => life.from <= from && life.to >= to) &&
    !struck.some((at) => at >= from && at <= to) &&
    !plan.refusals.some(
      (each) => each.table !== "checks" && overlaps(each, from, to)
    );
  const accepts = (
    channel: number,
    monitor: number,
    from: number,
    to: number
  ) =>
    !(
      plan.network?.cuts.some((cut) => overlaps(cut, from, to)) ||
      plan.channels[channel]?.some(
        (fault) =>
          (fault.monitor ?? monitor) === monitor && overlaps(fault, from, to)
      )
    );
  /** What told the channel of the outage. */
  const tellings = (outage: Span & { monitor: number }, channel: number) =>
    received.filter(
      (each) =>
        each.channel === channel &&
        each.monitor === outage.monitor &&
        (each.type === "both"
          ? each.happened === outage.to
          : each.happened >= outage.from &&
            // As a window ends, a down may go at the tick of the recovery; a reminder then comes too late.
            ((each.type === "monitor.down" && each.happened <= outage.to) ||
              (each.type === "monitor.reminder" && each.happened < outage.to)))
    );

  const heldIn = (monitor: number, from: number, to: number) =>
    windows.some(
      (window) =>
        window.monitors.includes(monitor) &&
        window.from < to &&
        window.to > from
    );
  /** From when the database refused the writes of the outage's end and of the monitor's next beginning, which the channel heard of: the two are stored together, and it hears of the newer one only. */
  const replacedFrom = (
    outage: Span & { monitor: number },
    channel: number
  ) => {
    const next = outages
      .filter((each) => each.monitor === outage.monitor)
      .toSorted((a, b) => a.from - b.from)
      .find((each) => each.from > outage.to);
    return next && tellings(next, channel).length > 0
      ? plan.refusals.find(
          (refusal) =>
            refusal.table !== "checks" &&
            within(refusal, outage.to) &&
            within(refusal, next.from)
        )?.from
      : undefined;
  };

  for (const outage of outages) {
    const { from, monitor, to } = outage;
    if (plan.monitors[monitor]?.thresholds) {
      continue;
    }
    const {
      intervalMs,
      parents,
      probed,
      waitsMs = 0,
    } = plan.monitors[monitor] ?? {
      intervalMs: 0,
      parents: [],
      probed: false,
    };
    const freeAtOnce = parents.length === 0 && !covered(monitor, from);
    /** From when it could be told: at once, or a check that found nothing holding it. */
    const since = freeAtOnce
      ? from
      : (checksOf[monitor] ?? []).find(
          (check) =>
            check.failing &&
            within(outage, check.at) &&
            check.at + 2 * minute < Math.min(to, plan.end) &&
            free(monitor, check.at - minute, check.at + 2 * minute) &&
            calm(check.at - minute, check.at + 2 * minute)
        )?.at;
    if (
      Math.min(to, plan.end) - from <= intervalMs ||
      since === undefined ||
      // What recovers inside a window is not told.
      (to <= plan.end && covered(monitor, to))
    ) {
      continue;
    }
    const { channels } = setAt(monitor, since);
    /** Until when the monitor stayed as it was: a pause ends the outage and what it owes. */
    const asItWas = Math.min(
      to,
      plan.end,
      ...changes.flatMap((each) =>
        each.monitor === monitor && each.at >= since ? [each.at] : []
      )
    );
    for (const channel of channels) {
      const told = tellings(outage, channel);
      const name = `the outage of m${monitor} from ${clockOf(from)} to ${clockOf(to)} on c${channel}`;
      const prompt =
        freeAtOnce &&
        !probed &&
        !touched(monitor, from, from + 2 * minute) &&
        waitsMs === 0 &&
        calm(from - minute, from + 2 * minute) &&
        accepts(channel, monitor, from, from + 2 * minute);
      const first = Math.min(...told.map((each) => each.at));
      // A channel that refused all along, and through the last attempts after the end, could not be told.
      const minutes = Array.from(
        { length: Math.max(0, Math.ceil((asItWas - since) / minute)) },
        (_, index) => since + index * minute
      );
      /** Whether it could be told while it went on, and before `until`. */
      const couldBefore = (until: number) =>
        (since + 14 * minute <= until &&
          !touched(monitor, since, since + 14 * minute) &&
          accepts(channel, monitor, since, since + 14 * minute)) ||
        // An hourly try that falls in a window over the monitor is held, so it is no chance to tell it; one that a window comes too late for is.
        minutes.some(
          (at) =>
            at + 75 * minute <= Math.min(asItWas, until) &&
            !heldIn(monitor, at, at + 61 * minute) &&
            accepts(channel, monitor, at, at + 75 * minute)
        ) ||
        // What a window held is owed as it ends.
        windows.some(
          (window) =>
            window.monitors.includes(monitor) &&
            window.to > since &&
            window.to + 14 * minute <= Math.min(asItWas, until) &&
            !heldIn(monitor, window.to, window.to + 14 * minute) &&
            accepts(channel, monitor, window.to, window.to + 14 * minute)
        );
      const could =
        couldBefore(Number.POSITIVE_INFINITY) ||
        (!(
          touched(monitor, from, to + 14 * minute) ||
          // One still open as the day ends inside a window waits for that window's end.
          covered(monitor, Math.min(to, plan.end))
        ) &&
          accepts(channel, monitor, to, to + 14 * minute));
      const refusedFrom = replacedFrom(outage, channel);
      const isReplaced =
        refusedFrom !== undefined &&
        !(couldBefore(refusedFrom) || (prompt && from + minute <= refusedFrom));
      if (told.length === 0 && (could || prompt) && !isReplaced) {
        wrong.push(`rule 1: ${name} was never told`);
      } else if (prompt && first > from + minute) {
        wrong.push(
          `rule 1: ${name} was told ${Math.round((first - from) / 1000)} s late`
        );
      }
    }
  }

  for (const [
    monitor,
    { intervalMs, waitsMs = 0 },
  ] of plan.monitors.entries()) {
    const own = checksOf[monitor] ?? [];
    for (const check of own.filter(({ failing }) => failing)) {
      // With references named a check is held for ten minutes at most, then judged at once.
      const from =
        check.at -
        (plan.network
          ? holdAtMostMs + intervalMs + 2 * (step + waitsMs)
          : 4 * intervalMs);
      if (
        from > 0 &&
        calm(from, check.at) &&
        !touched(monitor, from, check.at) &&
        own.every(
          (each) => each.failing || !within({ from, to: check.at }, each.at)
        ) &&
        !outages.some(
          (each) => each.monitor === monitor && within(each, check.at)
        )
      ) {
        wrong.push(
          `rule 1: m${monitor} was failing at ${clockOf(check.at)} with no outage recorded`
        );
        break;
      }
    }
    for (const life of lives) {
      const checked = [
        life.from,
        ...own.map(({ at }) => at).filter((at) => within(life, at)),
        ...changes
          .filter((each) => each.monitor === monitor && "paused" in each)
          .map(({ at }) => at)
          .filter((at) => within(life, at)),
        life.to,
      ].toSorted((a, b) => a - b);
      for (const [index, at] of checked.entries()) {
        const since = checked[index - 1] ?? at;
        // A tick the database did not answer starts nothing: those right before the check delayed it, and the one a process died in.
        let lost = 0;
        const last = index === checked.length - 1 ? at : at - step;
        while (struck.includes(last - step * lost)) {
          lost += 1;
        }
        if (
          at - since > intervalMs + step * (1 + lost) &&
          !setAt(monitor, since).paused
        ) {
          wrong.push(
            `rule 3: m${monitor} was not checked from ${clockOf(since)} to ${clockOf(at)}`
          );
        }
      }
    }
  }

  for (const [index, each] of received.entries()) {
    const late = outages.find(
      (one) =>
        !plan.monitors[one.monitor]?.thresholds &&
        one.monitor === each.monitor &&
        within(one, each.happened) &&
        one.to < each.at
    );
    if (
      late &&
      (each.type === "monitor.down" || each.type === "monitor.reminder")
    ) {
      wrong.push(
        `rule 2: c${each.channel} got "${each.type}" of m${each.monitor} at ${clockOf(each.at)}, after its outage ended at ${clockOf(late.to)}`
      );
    }
    const what = `c${each.channel} got "${each.type}" of m${each.monitor} at ${clockOf(each.at)}`;
    const speaksOfDown = tellsDown(each);
    const { channels, paused } = setAt(each.monitor, each.at);
    if (
      (speaksOfDown || each.type === "both") &&
      !channels.includes(each.channel)
    ) {
      wrong.push(`rule 2: ${what}, which it no longer uses`);
    }
    if (speaksOfDown && paused) {
      wrong.push(`rule 2: ${what}, which is paused`);
    }
    const newer = received
      .slice(0, index)
      .some(
        (before) =>
          before.channel === each.channel &&
          before.monitor === each.monitor &&
          tellsDown(before) &&
          before.happened > each.happened
      );
    if (speaksOfDown && newer) {
      wrong.push(`rule 2: ${what}, after a later one`);
    }
    if (
      each.type !== "monitor.recovered" ||
      plan.monitors[each.monitor]?.thresholds
    ) {
      continue;
    }
    const outage = outages.find(
      ({ monitor, to }) => monitor === each.monitor && to === each.happened
    );
    // A channel given to the monitor while it was down, or before a window let its recovery go, heard nothing of it.
    if (
      outage &&
      !setAt(each.monitor, outage.from).channels.includes(each.channel) &&
      changes.some(
        (change) =>
          change.monitor === each.monitor &&
          "channels" in change &&
          change.at >= outage.from &&
          change.at <= (covered(each.monitor, outage.to) ? each.at : outage.to)
      )
    ) {
      continue;
    }
    const told =
      outage &&
      tellings(outage, each.channel).some(
        (before) => received.indexOf(before) < index
      );
    if (!told) {
      wrong.push(
        `rule 2: c${each.channel} got "recovered" of m${each.monitor} at ${clockOf(each.at)} with no "down"`
      );
    }
  }
  return [
    ...wrong,
    ...brokenTroubles(lived, { accepts, calm, checksOf, covered, windows }),
    ...untoldChannels(lived, { calm }),
    ...untrueWords(lived, { accepts, covered, setAt, windows }),
    ...untrueSlowness(lived, { accepts, covered, setAt }),
  ];
}

/** Whether a channel that took these holds the monitor for slow. A down notification ends a slow period, and so does the one for both. */
const holdsSlow = (words: readonly Received[]): boolean =>
  [
    "monitor.degraded_ended",
    "monitor.degraded_started",
    "monitor.down",
    "both",
  ].includes(words.at(-1)?.type ?? "")
    ? words.at(-1)?.type === "monitor.degraded_started"
    : words.length > 1 && holdsSlow(words.slice(0, -1));

/** Rule 8: once the faults are over, what a channel last took says of a steady monitor whether it is slow. */
function untrueSlowness(
  { judged: checks, plan, received }: Day,
  {
    accepts,
    covered,
    setAt,
  }: {
    readonly accepts: (
      channel: number,
      monitor: number,
      from: number,
      to: number
    ) => boolean;
    readonly covered: (monitor: number, at: number) => boolean;
    readonly setAt: (
      monitor: number,
      at: number
    ) => { readonly channels: readonly number[] };
  }
): string[] {
  const since = plan.end - owedWithin;
  return plan.monitors.flatMap(({ slow }, monitor) => {
    const late = checks.filter(
      (each) => each.monitor === monitor && each.at >= since
    );
    const isSlow = late[0]?.slow;
    if (
      !slow ||
      isSlow === undefined ||
      late.some((each) => each.slow !== isSlow) ||
      covered(monitor, plan.end)
    ) {
      return [];
    }
    return setAt(monitor, plan.end)
      .channels.filter(
        (channel) =>
          accepts(channel, monitor, since, plan.end) &&
          holdsSlow(
            received.filter(
              (each) => each.channel === channel && each.monitor === monitor
            )
          ) !== isSlow
      )
      .map(
        (channel) =>
          `rule 8: c${channel} holds m${monitor} for ${isSlow ? "fast, and it is slow" : "slow, and it is not"}`
      );
  });
}

/** How long a channel that answers may wait for what it is owed: a try an hour after a refusal for what it says, and the four attempts. */
const owedWithin = 75 * minute;

/** Rule 7: nothing of a monitor arrives inside a window over it, nor a reminder of a down the channel never got; and once the faults are over a channel's last word on a steady monitor is of its latest outage, and true. */
function untrueWords(
  { changes, judged: checks, outages, plan, received }: Day,
  {
    accepts,
    covered,
    setAt,
    windows,
  }: {
    readonly accepts: (
      channel: number,
      monitor: number,
      from: number,
      to: number
    ) => boolean;
    readonly covered: (monitor: number, at: number) => boolean;
    readonly setAt: (
      monitor: number,
      at: number
    ) => { readonly channels: readonly number[] };
    /** At the times the clock reached them. */
    readonly windows: Plan["windows"];
  }
): string[] {
  const words = received.filter(
    (each) => tellsDown(each) || tellsUp.has(each.type)
  );
  const wrong = words
    .filter(({ at, monitor }) => covered(monitor, at))
    .map(
      ({ at, channel, monitor, type }) =>
        `rule 7: c${channel} got "${type}" of m${monitor} at ${clockOf(at)}, inside a window`
    );
  for (const [index, { at, channel, monitor, type }] of words.entries()) {
    const before = words
      .slice(0, index)
      .findLast((each) => each.channel === channel && each.monitor === monitor);
    if (type === "monitor.reminder" && !(before && tellsDown(before))) {
      wrong.push(
        `rule 7: c${channel} got "${type}" of m${monitor} at ${clockOf(at)} with no "down"`
      );
    }
  }
  const since = plan.end - owedWithin;
  for (const [monitor, of] of plan.monitors.entries()) {
    const late = checks.filter(
      (each) => each.monitor === monitor && each.at >= since
    );
    if (
      late.length === 0 ||
      late.some(({ failing }) => failing) ||
      covered(monitor, plan.end) ||
      // A pause ends what was told and says nothing of it.
      changes.some((each) => each.monitor === monitor && "paused" in each)
    ) {
      continue;
    }
    const latest = outages
      .filter((each) => each.monitor === monitor)
      .toSorted((a, b) => a.from - b.from)
      .at(-1);
    // One short, held or of a monitor given other channels since may be told to nobody.
    const isOwed =
      latest !== undefined &&
      !of.thresholds &&
      of.parents.length === 0 &&
      latest.to - latest.from > of.intervalMs &&
      !changes.some(
        (each) => each.monitor === monitor && each.at >= latest.from
      ) &&
      !windows.some(
        (window) =>
          window.monitors.includes(monitor) &&
          overlaps(window, latest.from, latest.to)
      );
    for (const channel of setAt(monitor, plan.end).channels) {
      if (!accepts(channel, monitor, since, plan.end)) {
        continue;
      }
      const last = words.findLast(
        (each) => each.channel === channel && each.monitor === monitor
      );
      if (isOwed && !(last && last.happened >= latest.from)) {
        wrong.push(
          `rule 7: c${channel} never heard of the latest outage of m${monitor}, from ${clockOf(latest.from)} to ${clockOf(latest.to)}`
        );
      }
      if (last && tellsDown(last)) {
        wrong.push(
          `rule 7: the last c${channel} heard of m${monitor}, which is up, is "${last.type}" at ${clockOf(last.at)}`
        );
      }
    }
  }
  return wrong;
}

/** Rules 1 and 2 for the monitors with thresholds, where one down and one recovered speak for a whole trouble. */
function brokenTroubles(
  { changes, judged: recorded, plan, received }: Day,
  {
    accepts,
    calm: one,
    checksOf,
    covered,
    windows,
  }: {
    readonly accepts: (
      channel: number,
      monitor: number,
      from: number,
      to: number
    ) => boolean;
    readonly calm: (from: number, to: number) => boolean;
    readonly checksOf: readonly (readonly Seen[])[];
    readonly covered: (monitor: number, at: number) => boolean;
    /** At the times the clock reached them. */
    readonly windows: Plan["windows"];
  }
): string[] {
  const wrong: string[] = [];
  /** A check the database refuses counts in no run. */
  const calm = (from: number, to: number) =>
    one(from, to) && !plan.refusals.some((each) => overlaps(each, from, to));
  for (const [monitor, of] of plan.monitors.entries()) {
    if (!of.thresholds) {
      continue;
    }
    const { bad, good } = of.thresholds;
    const own = changes.filter((each) => each.monitor === monitor);
    const checked = plan.network
      ? recorded.filter((each) => each.monitor === monitor)
      : (checksOf[monitor] ?? []);
    const troubles = own.length === 0 ? troublesOf(checked, bad, good) : [];
    // The ten minutes run from the start of the first check held, which may have waited since before the cut.
    const heldMs =
      holdAtMostMs -
      minute -
      Math.max(...plan.monitors.map(({ waitsMs = 0 }) => waitsMs));
    let run = 0;
    for (const { at, failing } of of.probed ? [] : checked) {
      const cut = plan.network?.cuts.find((each) => within(each, at));
      // Noticed at once: the network and the references were there for long enough before.
      const isNoticed =
        cut !== undefined &&
        at - cut.from < heldMs &&
        calm(cut.from - 20 * minute, at) &&
        ![...(plan.network?.cuts ?? []), ...(plan.network?.silent ?? [])].some(
          (each) => each !== cut && overlaps(each, cut.from - 20 * minute, at)
        );
      if (isNoticed && failing && run > 0 && run < bad) {
        wrong.push(
          `rule 2: a failure of m${monitor} at ${clockOf(at)} counted, though the install had no network`
        );
      }
      run = failing ? run + 1 : 0;
    }
    const moved = own.some((each) => "channels" in each);
    for (const channel of moved ? [] : of.channels) {
      const heard = received.filter(
        (each) => each.channel === channel && each.monitor === monitor
      );
      let told = false;
      for (const { at, happened, type } of heard) {
        const tells = type === "monitor.down" || type === "monitor.reminder";
        const over = troubles.find((each) => within(each, happened));
        if (tells && over && over.to < at && calm(over.from, at)) {
          wrong.push(
            `rule 2: c${channel} got "${type}" of m${monitor} at ${clockOf(at)}, after its trouble ended at ${clockOf(over.to)}`
          );
        }
        if (type === "monitor.recovered" && !told) {
          wrong.push(
            `rule 2: c${channel} got "recovered" of m${monitor} at ${clockOf(at)} with no "down"`
          );
        }
        told =
          tells || (told && type !== "monitor.recovered" && type !== "both");
      }
      const held = of.parents.length > 0 || of.probed;
      for (const { from, to } of held ? [] : troubles) {
        const end = Math.min(to, plan.end);
        const name = `the trouble of m${monitor} from ${clockOf(from)} to ${clockOf(to)} on c${channel}`;
        const during = windows.some(
          (window) =>
            window.monitors.includes(monitor) && overlaps(window, from, end)
        );
        const counted = (bad + good + 1) * of.intervalMs;
        const said = heard.filter(({ happened }) => happened >= from);
        const could =
          calm(from - counted, end) &&
          accepts(channel, monitor, from, from + 14 * minute) &&
          from + 14 * minute < end;
        const down = said.find(({ type }) => type === "monitor.down");
        if (!during && could && (!down || down.at > end)) {
          wrong.push(`rule 1: ${name} was never told`);
        }
        const closes = said.find(
          ({ type }) => type === "monitor.recovered" || type === "both"
        );
        if (
          to < plan.end - 16 * minute &&
          !during &&
          !covered(monitor, to) &&
          calm(from - counted, to + 15 * minute) &&
          accepts(channel, monitor, to, to + 15 * minute) &&
          (!closes || closes.at < to || closes.at > to + 15 * minute)
        ) {
          wrong.push(`rule 1: the end of ${name} was not told`);
        }
      }
    }
  }
  return wrong;
}

/** From the check that made enough failing ones in a row to the one that made enough good ones. */
function troublesOf(
  checks: readonly Seen[],
  bad: number,
  good: number
): Span[] {
  const troubles: Span[] = [];
  let run = 0;
  let from: number | undefined;
  for (const [index, { at, failing }] of checks.entries()) {
    run = checks[index - 1]?.failing === failing ? run + 1 : 1;
    if (from === undefined && failing && run === bad) {
      from = at;
    } else if (from !== undefined && !failing && run === good) {
      troubles.push({ from, to: at });
      from = undefined;
    }
  }
  return from === undefined
    ? troubles
    : [...troubles, { from, to: Number.POSITIVE_INFINITY }];
}

/** The four attempts of a notification take this long, and so does calling a channel failing or back. */
const channelTurns = 750_000;

/** Rule 6, for each channel and each other one that should hear of it. */
function untoldChannels(
  { attempts, plan, received }: Day,
  {
    calm,
  }: {
    readonly calm: (from: number, to: number) => boolean;
  }
): string[] {
  const wrong: string[] = [];
  const pairs = plan.channels.flatMap((_, about) =>
    plan.channels.flatMap((__, to) => (to === about ? [] : [{ about, to }]))
  );
  for (const { about, to } of pairs) {
    const words = received.filter(
      (each) => each.about === about && each.channel === to
    );
    for (const [index, { at, type }] of words.entries()) {
      if (type === (words[index - 1]?.type ?? "channel.recovered")) {
        wrong.push(
          `rule 6: c${to} got "${type}" of c${about} at ${clockOf(at)} out of turn`
        );
      }
    }
    const own = attempts.filter(({ channel }) => channel === about);
    let before = Number.NEGATIVE_INFINITY;
    for (const [index, { at: from, taken }] of own.entries()) {
      if (own[index - 1]?.taken === taken) {
        continue;
      }
      const lasted = (own[index - 1]?.at ?? from) - before;
      before = from;
      // One that refused last hears of others once it delivers; it is tried for a channel that turned, not for one that refused a moment.
      const deaf =
        lasted < channelTurns &&
        attempts.findLast(({ at, channel }) => channel === to && at < from)
          ?.taken === false;
      // A down notification withdrawn as its monitor recovers starts the four attempts again.
      const by = from + (taken ? 1 : 2) * channelTurns + 2 * minute;
      const until = own.find(
        (each) => each.at >= from && each.taken !== taken
      )?.at;
      const last = words.findLast(({ at }) => at <= by)?.type;
      if (
        by < (until ?? plan.end) &&
        // What it refused may be withdrawn, and then nothing was lost.
        (taken ||
          own.some(
            (each) => each.at >= from + channelTurns && each.at <= by
          )) &&
        calm(from - minute, by) &&
        !deaf &&
        ![...(plan.channels[to] ?? []), ...(plan.network?.cuts ?? [])].some(
          (fault) => overlaps(fault, from - 3 * channelTurns, by)
        ) &&
        (last === "channel.failing") === taken
      ) {
        wrong.push(
          `rule 6: c${to} was not told that c${about} ${taken ? "delivers again" : "is not delivering"} from ${clockOf(from)}`
        );
      }
    }
  }
  return wrong;
}

/** Lives the seed's day and answers what it broke. */
const judged = async (plan: Plan) => broken(await live(plan));

/** The same of a day with slow periods. But for a plain one, only the eighth rule judges it: the others know one install, whose channels say what they took and are tried again soon. */
async function judgedSlow(seed: number): Promise<string[]> {
  const kind = slowDays[seed % slowDays.length];
  return (await judged(slowed(seed))).filter(
    (line) => kind === "plain" || line.startsWith("rule 8")
  );
}

const quieted: { mockRestore: () => void }[] = [];
beforeAll(async () => {
  quieted.push(
    // Every fault is a log line of the scheduler's; the rules are what a run is about.
    spyOn(process.stderr, "write").mockImplementation(() => true),
    // Web Crypto answers from other threads, in an order no seed decides.
    spyOn(crypto.subtle, "importKey").mockResolvedValue(key.cryptoKey),
    spyOn(crypto.subtle, "sign").mockResolvedValue(new ArrayBuffer(32))
  );
  // The first day of a process may order two sends at once unlike any after it, so nobody judges it.
  await live(plain);
}, 60_000);
afterAll(() => {
  for (const spy of quieted) {
    spy.mockRestore();
  }
});

const asked = process.env.SIMULATE;
const [firstSeed = 1, lastSeed = firstSeed] = (asked ?? "1")
  .split("-")
  .map(Number);
const lanes = Math.min(4, lastSeed - firstSeed + 1);
const lane = process.env.SIMULATE_LANE;
// A day is a second or two on a Postgres this machine shares; a range takes what it takes.
setDefaultTimeout(asked === undefined ? 60_000 : day);

/** One monitor checked every minute, whose target fails for these spans. */
const site = (down: readonly Span[]) => ({
  channels: [0],
  down,
  intervalMs: minute,
  parents: [],
  probed: false,
});

/** An install with no fault but the ones named. */
const plain: Plan = {
  changes: [],
  channels: [[]],
  clock: [],
  end: 210 * minute,
  monitors: [site([{ from: hour, to: 3 * hour }])],
  refusals: [],
  strikes: [],
  windows: [],
};

/** The broken rules with their monitors, channels, times and delays left out, each once. */
const shapesOf = (wrong: readonly string[]) =>
  [
    ...new Set(
      wrong.map((line) =>
        line
          .replace(/\b([mc])\d+/g, "$1")
          .replace(/\d\d:\d\d:\d\d|\bnow\b/g, "T")
          .replace(/ \d+ s late/g, " late")
      )
    ),
  ].toSorted();

/** The day breaks these rules and no other: a defect not fixed yet, whose fix empties the list. */
function expectBroken(wrong: readonly string[], known: readonly string[]) {
  expect(shapesOf(wrong), wrong.join("\n")).toEqual([...known].toSorted());
}

/** The seeds the gate runs, and the rules each still breaks. */
const seeds: Readonly<Record<number, readonly string[]>> = {
  2: [],
  5: [],
  7: [],
  9: [],
  13: [],
  15: [],
  24: [],
  25: [],
  34: [],
  42: [],
  // The only one that a refused notification forgotten turns red.
  50: [],
  56: [],
  97: [],
  152: [],
  // A reminder as its monitor recovers is not the down that was lost.
  396: [],
  // A recovery told, the clock set back, and another outage before it catches up.
  628: [],
  // A window that begins before the channel, just back, is tried again.
  558: [],
  // A channel that answers while the database refuses the end of what waits for it, and a restart.
  1162: [],
  // A queue read while the end of what waits is refused again.
  1445: [],
  // A down whose window ends as its channel is dead.
  668: [],
  1272: [],
  1284: [],
};

/** Seeds of days with slow periods, one or two of each kind. */
const slowSeeds: readonly number[] = [
  1, 8, 64, 120, 289, 320, 561, 842, 1088, 1312,
];

/** The same with reference addresses named and the install's own network cut now and then. */
const referenceSeeds: Readonly<Record<number, readonly string[]>> = {
  1: [],
  2: [],
  // A clock step inside a cut, over an outage a probe had confirmed.
  288: [],
  // A failure of the cut's own beside one of the target's, for a monitor told at its third.
  14: [],
  // An outage over while the database refuses writes, its down due as it takes them again.
  853: [],
  // A dependent down in a cut, whose parent a probe sees up.
  858: [],
  // A queue read while the end of what waits is refused again.
  1505: [],
  // An outage and the next, both stored once the database takes writes again.
  1085: [],
  // The clock set on a day under a check that waits.
  976: [],
  // The clock set back over an outage whose first checks were refused.
  1156: [],
  // A process that dies with a write under way as the database starts to refuse.
  1276: [],
};

/** Outages of three minutes, the process dying at the next storage call of each as it opens and as it ends, before and after the call: a delivery's outcome is written at the 22nd. */
const deaths: Plan = (() => {
  const down = Array.from({ length: 48 }, (_, index) => {
    const from = (10 + index * 6) * minute;
    return { from, to: from + 3 * minute };
  });
  return {
    ...plain,
    end: 310 * minute,
    monitors: [site(down)],
    strikes: down.flatMap(({ from, to }, index) =>
      [from, to].map((at) => ({
        at,
        backAfter: 0,
        calls: 1 + Math.floor(index / 2),
        lands: index % 2 === 0,
      }))
    ),
  };
})();

const rows: Readonly<
  Record<string, { readonly known: readonly string[]; readonly plan: Plan }>
> = {
  "no fault": { known: [], plan: plain },
  "a process that dies at any storage call as an outage opens or ends": {
    known: [],
    plan: deaths,
  },
  "a channel unreachable for the first twenty minutes of an outage": {
    known: [],
    plan: {
      ...plain,
      channels: [[{ from: hour, kind: "unreachable", to: hour + 20 * minute }]],
    },
  },
  "a channel cut off for four minutes before another monitor fails": {
    known: [],
    plan: {
      ...plain,
      channels: [[{ from: hour, kind: "unreachable", to: hour + 4 * minute }]],
      monitors: [
        site([{ from: hour, to: 2 * hour }]),
        site([{ from: hour + 5 * minute, to: 2 * hour }]),
      ],
    },
  },
  "a dead channel its monitor leaves during the outage": {
    known: [],
    plan: {
      ...plain,
      changes: [{ at: hour + 5 * minute, channels: [1], monitor: 0 }],
      channels: [
        [{ from: hour, kind: "unavailable", to: hour + 80 * minute }],
        [],
      ],
    },
  },
  "a monitor paused while its down waits behind another's": {
    known: [],
    plan: {
      ...plain,
      changes: [
        { at: hour + 3 * minute, monitor: 1, paused: true },
        { at: hour + 40 * minute, monitor: 1, paused: false },
      ],
      channels: [[{ from: hour, kind: "unavailable", to: hour + 5 * minute }]],
      monitors: [
        site([{ from: hour, to: 2 * hour }]),
        site([{ from: hour + minute, to: hour + 30 * minute }]),
      ],
    },
  },
  "a down told afresh as a window ends, the first one lost": {
    known: [],
    plan: {
      ...plain,
      channels: [[{ from: hour, kind: "unavailable", to: hour + 20 * minute }]],
      windows: [
        {
          from: hour + 15 * minute,
          monitors: [0],
          to: hour + 45 * minute,
        },
      ],
    },
  },
  "a message its channel refuses, ahead of another monitor's": {
    known: [],
    plan: {
      ...plain,
      channels: [[{ from: 0, kind: "bad request", monitor: 0, to: 5 * hour }]],
      monitors: [
        site([{ from: hour, to: 2 * hour }]),
        site([{ from: hour + minute, to: 2 * hour }]),
      ],
    },
  },
  "a database that refuses the notifications' writes for ten minutes": {
    known: [],
    plan: {
      ...plain,
      channels: [[{ from: hour, kind: "unavailable", to: hour + 2 * minute }]],
      refusals: [
        {
          from: hour + minute,
          table: "notifications",
          to: hour + 11 * minute,
        },
      ],
    },
  },
  // Every one of its checks has a blink in it, which the other monitor's checks find.
  "a target down for good whose checks wait three minutes, on a link that blinks":
    {
      known: [],
      plan: {
        ...plain,
        monitors: [
          {
            ...site([{ from: hour, to: 4 * hour }]),
            intervalMs: 5 * minute,
            waitsMs: 3 * minute,
          },
          { ...site([]), intervalMs: step },
        ],
        network: { cuts: blinking, silent: [] },
      },
    },
  "a channel that took a down, dead as its monitor recovers and for an hour after":
    {
      known: [],
      plan: {
        ...plain,
        channels: [
          [{ from: 65 * minute, kind: "unreachable", to: 130 * minute }],
        ],
        monitors: [site([{ from: hour, to: 70 * minute }])],
      },
    },
  "an outage that came and went inside two hours of a dead channel": {
    known: [],
    plan: {
      ...plain,
      channels: [[{ from: 10 * minute, kind: "unreachable", to: 2 * hour }]],
      monitors: [site([{ from: 20 * minute, to: hour }])],
    },
  },
  "two monitors with reminders behind a channel dead for two hours": {
    known: [],
    plan: {
      ...plain,
      channels: [
        [{ from: 10 * minute, kind: "unreachable", to: 130 * minute }],
      ],
      monitors: [0, 1].map(() => ({
        ...site([{ from: 20 * minute, to: 5 * hour }]),
        reminderMs: 5 * minute,
      })),
    },
  },
  "a down that waits as a window begins, its channel back inside it": {
    known: [],
    plan: {
      ...plain,
      channels: [[{ from: hour, kind: "unreachable", to: 90 * minute }]],
      windows: [{ from: 70 * minute, monitors: [0], to: 150 * minute }],
    },
  },
  "a clock set back one hour": {
    known: [],
    plan: { ...plain, clock: [{ at: 30 * minute, by: -hour }] },
  },
  "a clock set back between two outages, a restart, and a channel dead as the second opens":
    {
      known: [],
      plan: {
        ...plain,
        channels: [
          [{ from: 110 * minute, kind: "unreachable", to: 125 * minute }],
        ],
        clock: [{ at: 80 * minute, by: -10 * minute }],
        monitors: [
          site([
            { from: hour, to: 70 * minute },
            { from: 110 * minute, to: 200 * minute },
          ]),
        ],
        strikes: [{ at: 90 * minute, backAfter: 0, calls: 1, lands: true }],
      },
    },
  "a clock set back past a down the channel took, a restart, and a channel dead until after that time":
    {
      known: [],
      plan: {
        ...plain,
        channels: [
          [{ from: 66 * minute, kind: "unreachable", to: 81 * minute }],
        ],
        clock: [{ at: 64 * minute, by: -10 * minute }],
        monitors: [
          site([
            { from: hour, to: 62 * minute },
            { from: 66 * minute, to: 200 * minute },
          ]),
        ],
        strikes: [{ at: 65 * minute, backAfter: 0, calls: 1, lands: true }],
      },
    },
  "a good check the database refuses as its outage ends, and a process that dies after":
    {
      known: [],
      plan: {
        ...plain,
        monitors: [site([{ from: hour, to: hour + 10 * minute }])],
        refusals: [
          { from: 70 * minute, table: "checks", to: 70 * minute + 2 * step },
        ],
        strikes: [
          { at: 70 * minute + 2 * step, backAfter: 0, calls: 1, lands: true },
        ],
      },
    },
  "a database that refuses the checks for an hour": {
    known: [],
    plan: {
      ...plain,
      refusals: [{ from: 50 * minute, table: "checks", to: 110 * minute }],
    },
  },
};

/** A message its channel takes, and the minutes from the start it may take it between. */
type Heard = readonly [
  type:
    | "both"
    | "degraded_ended"
    | "degraded_started"
    | "down"
    | "recovered"
    | "reminder",
  from: number,
  to: number,
];

const minutes = (from: number, to: number) => ({
  from: from * minute,
  to: to * minute,
});
/** One monitor down from its sixtieth minute, unless said otherwise, and what its channel hears; `dead` is when the channel does not answer. */
const dayOf = (
  dead: readonly Span[],
  more: Partial<Plan> = {},
  kind: "bad request" | "rate limit" | "unavailable" = "unavailable"
): Plan => ({
  ...plain,
  channels: [dead.map((span) => ({ ...span, kind }))],
  ...more,
});
const reminded = (down: readonly Span[], every: number) => ({
  ...site(down),
  reminderMs: every * minute,
});

/** Each channel's messages of the first monitor in order, from the product's own examples; twenty-one minutes bound a try every twenty, and an hour and a quarter one an hour. */
const examples: Readonly<
  Record<
    string,
    { readonly hears: readonly (readonly Heard[])[]; readonly plan: Plan }
  >
> = {
  "slow since an outage its channel missed: one message for both, then the slow start":
    {
      hears: [
        [
          ["both", 84, 105],
          ["degraded_started", 84, 106],
        ],
      ],
      plan: dayOf([minutes(59, 84)], {
        monitors: [{ ...site([minutes(60, 70)]), slow: [minutes(70, 1000)] }],
      }),
    },
  "slow as a window begins and fast before it ends, the channel dead until then: nothing":
    {
      hears: [[]],
      plan: dayOf([minutes(59, 90)], {
        monitors: [{ ...site([]), slow: [minutes(60, 100)] }],
        windows: [{ ...minutes(70, 150), monitors: [0] }],
      }),
    },
  "told slow, and fast inside a window: the end, when the window ends": {
    hears: [
      [
        ["degraded_started", 61, 62],
        ["degraded_ended", 150, 151],
      ],
    ],
    plan: dayOf([], {
      monitors: [{ ...site([]), slow: [minutes(60, 100)] }],
      windows: [{ ...minutes(70, 150), monitors: [0] }],
    }),
  },
  "a slow start taken and answered too late, then refused, and fast: its end": {
    hears: [
      [
        ["degraded_started", 61, 62],
        ["degraded_ended", 80, 101],
      ],
    ],
    plan: {
      ...plain,
      channels: [
        [
          { ...minutes(59, 61.5), kind: "late answer" },
          { ...minutes(61.5, 80), kind: "unavailable" },
        ],
      ],
      monitors: [{ ...site([]), slow: [minutes(60, 75)] }],
    },
  },
  "a channel told slow, taken off as the monitor turns fast and put back: the end":
    {
      hears: [
        [
          ["degraded_started", 61, 62],
          ["degraded_ended", 75, 77],
        ],
      ],
      plan: {
        ...plain,
        changes: [
          { at: 70 * minute, channels: [], monitor: 0 },
          { at: 75 * minute, channels: [0], monitor: 0 },
        ],
        monitors: [{ ...site([]), slow: [minutes(60, 74)] }],
      },
    },
  "a channel dead for hours, the monitor still down: one down": {
    hears: [[["down", 120, 141]]],
    plan: dayOf([minutes(59, 120)], {
      monitors: [site([minutes(60, 1000)])],
    }),
  },
  "down for ten minutes, the channel dead for twenty: one message for both": {
    hears: [[["both", 79, 92]]],
    plan: dayOf([minutes(59, 79)], { monitors: [site([minutes(60, 70)])] }),
  },
  "down for forty minutes, the channel dead for longer: one message for both": {
    hears: [[["both", 130, 151]]],
    plan: dayOf([minutes(20, 130)], { monitors: [site([minutes(21, 61)])] }),
  },
  "told, then dead through the recovery and an hour after: the recovered": {
    hears: [
      [
        ["down", 20, 21],
        ["recovered", 130, 151],
      ],
    ],
    plan: dayOf([minutes(25, 130)], { monitors: [site([minutes(20, 40)])] }),
  },
  "twelve short outages behind a dead channel: one message, for the last": {
    hears: [[["both", 130, 151]]],
    plan: dayOf([minutes(5, 130)], {
      monitors: [
        site(
          Array.from({ length: 12 }, (_, index) =>
            minutes(6 + index * 10, 11 + index * 10)
          )
        ),
      ],
    }),
  },
  "down, up and down again behind a dead channel: the down that goes on": {
    hears: [[["down", 66, 80]]],
    plan: dayOf([minutes(59, 66)], {
      monitors: [site([minutes(60, 62), minutes(64, 1000)])],
    }),
  },
  "told, then dead through its reminders: the newest alone": {
    hears: [
      [
        ["down", 20, 21],
        ["reminder", 133, 135],
        ["reminder", 135, 136],
        ["reminder", 140, 141],
        ["reminder", 145, 146],
      ],
    ],
    plan: dayOf([minutes(21, 133)], {
      end: 148 * minute,
      monitors: [reminded([minutes(20, 1000)], 5)],
    }),
  },
  "never told, dead through its reminders: the down, then the next reminders": {
    hears: [
      [
        ["down", 127, 140],
        ["reminder", 140, 141],
        ["reminder", 155, 156],
        ["reminder", 170, 171],
        ["reminder", 185, 186],
        ["reminder", 200, 201],
      ],
    ],
    plan: dayOf([minutes(19, 127)], {
      monitors: [reminded([minutes(20, 1000)], 15)],
    }),
  },
  "a dead channel back, a short pause, a trouble that goes on: no recovered without its down":
    {
      hears: [[]],
      plan: dayOf([minutes(59, 64)], {
        changes: [
          { at: 64 * minute, monitor: 0, paused: true },
          { at: 65 * minute, monitor: 0, paused: false },
        ],
        monitors: [
          {
            ...site([minutes(60, 63), minutes(64, 65), minutes(66, 68)]),
            thresholds: { bad: 3, good: 2 },
          },
        ],
      }),
    },
  "told, paused, and up when it resumes: nothing more": {
    hears: [[["down", 60, 61]]],
    plan: dayOf([], {
      changes: [
        { at: 70 * minute, monitor: 0, paused: true },
        { at: 95 * minute, monitor: 0, paused: false },
      ],
      monitors: [site([minutes(60, 90)])],
    }),
  },
  "paused as its down waits, and still down when it resumes: one down": {
    hears: [[["down", 100, 121]]],
    plan: dayOf([minutes(59, 100)], {
      changes: [
        { at: 70 * minute, monitor: 0, paused: true },
        { at: 80 * minute, monitor: 0, paused: false },
      ],
      monitors: [site([minutes(60, 1000)])],
    }),
  },
  "a down that waits as a window begins: one, when the window ends": {
    hears: [[["down", 150, 151]]],
    plan: dayOf([minutes(59, 90)], {
      monitors: [site([minutes(60, 1000)])],
      windows: [{ ...minutes(70, 150), monitors: [0] }],
    }),
  },
  "told, and still down as a window ends: told again": {
    hears: [
      [
        ["down", 60, 61],
        ["down", 150, 151],
      ],
    ],
    plan: dayOf([], {
      monitors: [site([minutes(60, 1000)])],
      windows: [{ ...minutes(70, 150), monitors: [0] }],
    }),
  },
  "told, and up inside a window, over a restart in it: the recovered as it ends":
    {
      hears: [
        [
          ["down", 60, 61],
          ["recovered", 150, 151],
        ],
      ],
      plan: dayOf([], {
        monitors: [site([minutes(60, 80)])],
        strikes: [{ at: 81 * minute, backAfter: 0, calls: 1, lands: true }],
        windows: [{ ...minutes(70, 150), monitors: [0] }],
      }),
    },
  "told, up in a window and down again before it ends: one down as it ends": {
    hears: [
      [
        ["down", 60, 61],
        ["down", 150, 151],
      ],
    ],
    plan: dayOf([], {
      monitors: [site([minutes(60, 80), minutes(100, 1000)])],
      windows: [{ ...minutes(70, 150), monitors: [0] }],
    }),
  },
  "a down that waits as the monitor it depends on fails: it goes": {
    hears: [[["down", 90, 111]]],
    plan: dayOf([minutes(59, 90)], {
      monitors: [
        { ...site([minutes(60, 1000)]), parents: [1] },
        site([minutes(75, 1000)]),
      ],
    }),
  },
  "a channel taken off the monitor as a message waits: nothing": {
    hears: [[], []],
    plan: {
      ...dayOf([minutes(59, 80)], {
        changes: [{ at: 70 * minute, channels: [1], monitor: 0 }],
        monitors: [site([minutes(60, 1000)])],
      }),
      channels: [
        [{ ...minutes(59, 80), kind: "unavailable" }],
        [{ ...minutes(0, 1000), kind: "unavailable" }],
      ],
    },
  },
  "a channel given to a monitor that is down: the down, then its recovered": {
    hears: [
      [
        ["down", 60, 61],
        ["recovered", 120, 121],
      ],
      [
        ["down", 70, 72],
        ["recovered", 120, 121],
      ],
    ],
    plan: {
      ...dayOf([], {
        changes: [{ at: 70 * minute, channels: [0, 1], monitor: 0 }],
        monitors: [site([minutes(60, 120)])],
      }),
      channels: [[], []],
    },
  },
  "a channel given to a monitor before its good check: one message for both": {
    hears: [
      [
        ["down", 60, 61],
        ["recovered", 120, 121],
      ],
      [["both", 120, 121]],
    ],
    plan: {
      ...dayOf([], {
        changes: [{ at: 120 * minute, channels: [0, 1], monitor: 0 }],
        monitors: [site([minutes(60, 120)])],
      }),
      channels: [[], []],
    },
  },
  "a channel taken off a monitor and put back while it is down: the recovered alone":
    {
      hears: [
        [
          ["down", 60, 61],
          ["recovered", 120, 121],
        ],
      ],
      plan: dayOf([], {
        changes: [
          { at: 70 * minute, channels: [], monitor: 0 },
          { at: 80 * minute, channels: [0], monitor: 0 },
        ],
        monitors: [site([minutes(60, 120)])],
      }),
    },
  "an answer of 400 to a down until it is mended: the down within the hour": {
    hears: [[["down", 90, 165]]],
    plan: dayOf(
      [minutes(0, 90)],
      { monitors: [site([minutes(60, 1000)])] },
      "bad request"
    ),
  },
  "an answer of 400 to a recovered until it is mended: the recovered": {
    hears: [
      [
        ["down", 60, 61],
        ["recovered", 90, 165],
      ],
    ],
    plan: dayOf(
      [minutes(65, 90)],
      { monitors: [site([minutes(60, 70)])] },
      "bad request"
    ),
  },
  "a channel that asks to be tried later: the down once it takes it": {
    hears: [[["down", 65, 73]]],
    plan: dayOf(
      [minutes(59, 65)],
      { monitors: [site([minutes(60, 1000)])] },
      "rate limit"
    ),
  },
  "a restart as a down waits: one down": {
    hears: [[["down", 90, 111]]],
    plan: dayOf([minutes(59, 90)], {
      monitors: [site([minutes(60, 1000)])],
      strikes: [{ at: 80 * minute, backAfter: 0, calls: 1, lands: true }],
    }),
  },
  "a clock set back an hour as a down waits through its reminders: the down first":
    {
      hears: [
        [
          ["down", 70, 91],
          ["reminder", 100, 101],
          ["reminder", 160, 161],
        ],
      ],
      plan: dayOf([minutes(19, 70)], {
        clock: [{ at: 40 * minute, by: -hour }],
        monitors: [reminded([minutes(20, 1000)], 60)],
      }),
    },
};

/** What each channel of the plan took of its first monitor. */
async function heardIn(plan: Plan): Promise<Received[][]> {
  const { received } = await live(plan);
  return plan.channels.map((_, channel) =>
    received.filter(
      (each) =>
        each.channel === channel && each.monitor === 0 && each.type !== "test"
    )
  );
}

if (asked === undefined) {
  describe("what a channel hears", () => {
    for (const [title, { hears, plan }] of Object.entries(examples)) {
      test(title, async () => {
        const heard = await heardIn(plan);
        const said = heard.map((all) =>
          all.map(({ at, type }) => ({
            at: at / minute,
            type: type.replace("monitor.", ""),
          }))
        );
        const wanted = hears.map((all) => all.map(([type]) => type));
        expect(
          said.map((all) => all.map(({ type }) => type)) as unknown,
          JSON.stringify(said)
        ).toEqual(wanted);
        const early = said.flatMap((all, channel) =>
          all.filter(({ at }, index) => {
            const [, from, to] = hears[channel]?.[index] ?? ["down", 0, 0];
            return at < from || at > to;
          })
        );
        expect(early).toEqual([]);
      });
    }

    const monitorsOf = ({ received }: Day) =>
      received.map(({ monitor }) => monitor).toSorted();

    test("two monitors down behind a channel dead for hours: three tries an hour of each, each down once", async () => {
      const both = [0, 1].map(() => site([minutes(20, 1000)]));
      const lived = await live(
        dayOf([minutes(19, 740)], { end: 810 * minute, monitors: both })
      );
      expect(monitorsOf(lived)).toEqual([0, 1]);
      const waited = lived.attempts.filter(({ at }) =>
        within(minutes(80, 740), at)
      );
      expect(waited.length).toBeGreaterThan(0);
      // Each every twenty minutes, for eleven hours.
      expect(waited.length).toBeLessThanOrEqual(2 * 3 * 11);
      expect(lived.received.filter(({ at }) => at > 761 * minute)).toEqual([]);
    });

    test("twenty monitors that flap behind a dead channel: it is tried twice a minute at most", async () => {
      const flapping = Array.from({ length: 20 }, (_, each) =>
        site(
          Array.from({ length: 20 }, (__, index) =>
            minutes(20 + (each % 6) + index * 6, 23 + (each % 6) + index * 6)
          )
        )
      );
      const { attempts } = await live(
        dayOf([minutes(19, 140)], { end: 140 * minute, monitors: flapping })
      );
      const refused = attempts.filter(({ taken }) => !taken);
      expect(refused.length).toBeGreaterThan(0);
      for (const { at } of refused) {
        const next = refused.filter((each) =>
          within({ from: at, to: at + 10 * minute }, each.at)
        );
        expect(next.length).toBeLessThanOrEqual(21);
      }
    });

    test("the same, and a third goes down once the channel answers: all three with it", async () => {
      const lived = await live(
        dayOf([minutes(19, 180)], {
          monitors: [
            site([minutes(20, 1000)]),
            site([minutes(20, 1000)]),
            site([minutes(181, 1000)]),
          ],
        })
      );
      expect(monitorsOf(lived)).toEqual([0, 1, 2]);
      expect(lived.received.filter(({ at }) => at > 182 * minute)).toEqual([]);
    });

    test.each([
      ["never told, reminders every five minutes", 0, [minutes(60, 1000)], 5],
      ["told before, reminders every five minutes", 61, [minutes(60, 1000)], 5],
      ["told before, reminders every ten minutes", 61, [minutes(60, 1000)], 10],
      [
        "down and up every six minutes",
        0,
        Array.from({ length: 40 }, (_, index) =>
          minutes(60 + index * 6, 63 + index * 6)
        ),
        undefined,
      ],
    ])(
      "a receiver that refuses one monitor alone, %s: another's down waits for four attempts",
      async (_name, from, down, every) => {
        const { received } = await live(
          dayOf([], {
            channels: [
              [{ ...minutes(from, 1000), kind: "unavailable", monitor: 0 }],
            ],
            end: 120 * minute,
            monitors: [
              every === undefined ? site(down) : reminded(down, every),
              site([minutes(70, 1000)]),
            ],
          })
        );
        const told = received.find(({ monitor }) => monitor === 1)?.at ?? 0;
        expect(told).toBeGreaterThanOrEqual(70 * minute);
        expect(told).toBeLessThanOrEqual(83 * minute);
      }
    );

    test("a monitor slow since an outage its dead channel missed: no more tries than its message has", async () => {
      const { attempts } = await live(
        dayOf([minutes(59, 299)], {
          end: 299 * minute,
          monitors: [{ ...site([minutes(60, 70)]), slow: [minutes(70, 1000)] }],
        })
      );
      // Four, once more as the outage ends, and three an hour.
      expect(attempts.length).toBeLessThanOrEqual(17);
    });

    test("a new alert behind ten monitors that flapped for two hours: one message of each before it", async () => {
      const flapping = Array.from({ length: 10 }, (_, each) =>
        site(
          Array.from({ length: 12 }, (__, index) =>
            minutes(5 + each + index * 10, 10 + each + index * 10)
          )
        )
      );
      const { received } = await live(
        dayOf([minutes(4, 130)], {
          monitors: [...flapping, site([minutes(129, 1000)])],
        })
      );
      const alert = received.findIndex(({ monitor }) => monitor === 10);
      expect(alert).toBeGreaterThan(-1);
      const before = received.slice(0, alert).map(({ monitor }) => monitor);
      expect(before).toHaveLength(new Set(before).size);
    });
  });

  describe("what rule 1 excuses, and what it does not", () => {
    const untold = (lived: Day) =>
      broken(lived).filter((line) => line.endsWith("was never told"));
    /** The channel answers again four minutes before a window that lasts until `to`. */
    const windowed = (to: number, end: number) =>
      dayOf([minutes(59, 63)], {
        end: end * minute,
        monitors: [site([minutes(60, 1000)])],
        windows: [{ ...minutes(67, to), monitors: [0] }],
      });
    test("a down that falls due in a window that outlasts the day: excused", async () => {
      const lived = await live(windowed(1000, 170));
      expect(lived.received).toEqual([]);
      expect(untold(lived)).toEqual([]);
    });
    test("a down told as its window ends: fine, and never told after that end: a broken rule", async () => {
      const lived = await live(windowed(150, 170));
      expect(lived.received.map(({ at }) => at / minute)).toEqual([150]);
      expect(untold(lived)).toEqual([]);
      expect(untold({ ...lived, received: [] })).toHaveLength(1);
      // The window's end is its only chance: the channel is dead again as the outage ends.
      const once = await live({
        ...windowed(150, 200),
        channels: [
          [minutes(59, 63), minutes(168, 190)].map((span) => ({
            ...span,
            kind: "unavailable" as const,
          })),
        ],
        monitors: [site([minutes(60, 170)])],
      });
      expect(untold(once)).toEqual([]);
      expect(untold({ ...once, received: [] })).toHaveLength(1);
    });
    test("a channel that answers for over an hour before a window: a down it never got breaks the rule", async () => {
      const before = async (from: number) => {
        const lived = await live(
          dayOf([minutes(59, 80)], {
            end: 300 * minute,
            monitors: [site([minutes(60, 1000)])],
            windows: [{ ...minutes(from, 1000), monitors: [0] }],
          })
        );
        return untold({ ...lived, received: [] });
      };
      expect(await before(145)).toHaveLength(1);
      expect(await before(135)).toEqual([]);
    });
    test("an outage stored with the next, its channel well long before: untold, it breaks the rule", async () => {
      const lived = await live(
        dayOf([minutes(59, 63)], {
          end: 330 * minute,
          monitors: [site([minutes(60, 170), minutes(180, 230)])],
          refusals: [{ ...minutes(160, 200), table: "outages" }],
        })
      );
      expect(untold(lived)).toEqual([]);
      const received = lived.received.filter(
        ({ happened }) => happened >= 171 * minute
      );
      expect(received.length).toBeGreaterThan(0);
      expect(untold({ ...lived, received })).toHaveLength(1);
    });
    /** Seed 1085 with cuts: an outage over at 4:27 and the next from 4:53:20, as the database refuses writes from 4:16:20 to 4:56:20. */
    const first = "the outage of m1 from 04:07:20 to 04:27:00";
    const next = { from: 293 * minute, to: 294 * minute };
    const judge = (lived: Day) =>
      untold(lived).filter((line) => line.includes(first));

    test("an outage stored with the next after refused writes, the next one told: excused", async () => {
      const lived = await live(networked(1085));
      expect(
        lived.received.some(
          ({ happened, monitor }) => monitor === 1 && within(next, happened)
        )
      ).toBe(true);
      expect(judge(lived)).toEqual([]);
    });
    test("the same with the next one untold, or a database that took the write of either: a broken rule", async () => {
      const lived = await live(networked(1085));
      const received = lived.received.filter(
        ({ happened, monitor }) => monitor !== 1 || happened < next.from
      );
      expect(judge({ ...lived, received })).toHaveLength(1);
      for (const spans of [[], [minutes(268, 297)], [minutes(256, 293)]]) {
        const refusals = spans.map((span) => ({
          ...span,
          table: "notifications" as const,
        }));
        expect(
          judge({ ...lived, plan: { ...lived.plan, refusals } })
        ).toHaveLength(1);
      }
    });
  });

  for (const [title, { known, plan }] of Object.entries(rows)) {
    const outcome =
      known.length === 0 ? "no rule breaks" : "known defects only";
    test(`${title}: ${outcome}`, async () => {
      expectBroken(broken(await live(plan)), known);
    });
  }

  for (const [seed, known] of Object.entries(seeds)) {
    test(`seed ${seed}: ${known.length === 0 ? "no rule breaks" : "known defects only"}`, async () => {
      expectBroken(await judged(planOf(Number(seed))), known);
    });
  }

  for (const seed of slowSeeds) {
    test(`seed ${seed} with slow periods, a ${slowDays[seed % slowDays.length]} day: no rule breaks`, async () => {
      expect(await judgedSlow(seed)).toEqual([]);
    });
  }

  for (const [seed, known] of Object.entries(referenceSeeds)) {
    const outcome =
      known.length === 0 ? "no rule breaks" : "known defects only";
    test(`seed ${seed} with reference addresses and cuts: ${outcome}`, async () => {
      expectBroken(await judged(networked(Number(seed))), known);
    });
  }
} else if (lane === undefined && lanes > 1) {
  test(`the seeds from ${firstSeed} to ${lastSeed}`, async () => {
    const codes = await Promise.all(
      Array.from({ length: lanes }, (_, index) => inProcess(index))
    );
    expect(codes).toEqual(codes.map(() => 0));
  });
} else {
  /** A day that throws is broken too, and the seeds after it still run. */
  const caught = (judging: Promise<string[]>) =>
    judging.catch((error: unknown) => [`the day ended: ${error}`]);
  test(`the seeds from ${firstSeed} to ${lastSeed}`, async () => {
    let failed = 0;
    let ran = 0;
    for (let seed = firstSeed; seed <= lastSeed; seed += 1) {
      // The lanes take turns at a group's first seed, so each has its share of every kind.
      const offset = seed - firstSeed;
      const turn = (offset + Math.floor(offset / lanes)) % lanes;
      if (lane !== undefined && turn !== Number(lane)) {
        continue;
      }
      ran += 1;
      // biome-ignore lint/performance/noAwaitInLoops: one install after another
      const alike = await caught(judged(planOf(seed)));
      const named = await caught(judged(networked(seed)));
      const slow = await caught(judgedSlow(seed));
      const wrong = [
        ...alike,
        ...named.map((line) => `with references: ${line}`),
        ...slow.map((line) => `with slow periods: ${line}`),
      ];
      if (wrong.length > 0) {
        failed += 1;
        console.log(
          `SIMULATE=${seed} bun test src/server/scheduler/simulation.test.ts\n${wrong.join("\n")}`
        );
      }
    }
    console.log(`${ran} seeds ran, ${failed} broken`);
    expect(failed).toBe(0);
  });
}

/** This file again, for one lane's seeds, on Postgres with a database of the lane's own. */
async function inProcess(index: number): Promise<number> {
  const run = fixtureUrl();
  const own = run === undefined ? undefined : besideUrl(run, `lane${index}`);
  if (own) {
    await makeDatabase(own);
  }
  const { BUN_TEST_WORKER_ID: _, ...env } = process.env;
  try {
    return await Bun.spawn(
      // A run that is killed takes its lanes with it.
      [process.execPath, "test", "--no-orphans", import.meta.path],
      {
        env: {
          ...env,
          SIMULATE_LANE: String(index),
          ...(own && { RAAQEB_TEST_DATABASE_URL: own }),
        },
        stdio: ["ignore", "inherit", "inherit"],
      }
    ).exited;
  } finally {
    if (own) {
      await dropDatabase(own);
    }
  }
}

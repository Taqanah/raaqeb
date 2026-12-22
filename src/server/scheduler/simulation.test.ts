/**
 * An install that lives six hours from a seed, broken on the way, and is judged by `broken`.
 * `SIMULATE=17` or `SIMULATE=1-5000 bun test src/server/scheduler/simulation.test.ts` picks seeds;
 * every fourth one also steps the clock or refuses the checks' own writes.
 */
import {
  afterAll,
  beforeAll,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { liveIo } from "@/server/checks/io.ts";
import { createWindow } from "@/server/maintenance/maintenance.ts";
import { newSigningSecret } from "@/server/notify/webhook.ts";
import { referenceAddresses } from "@/server/settings/references.ts";
import {
  runSql,
  scratchDatabase,
  seededRandom,
} from "@/server/storage/fixture.ts";
import {
  type DatabaseLocation,
  openStorage,
  type Storage,
} from "@/server/storage/storage.ts";
import type { Check } from "@/shared/schemas/check.ts";
import { mainLocation, monitorEventKinds } from "@/shared/schemas/monitor.ts";
import { notificationPayloadSchema } from "@/shared/schemas/notification.ts";
import { rollupSpanMs } from "@/shared/schemas/rollup.ts";
import { holdAtMostMs } from "./own-network.ts";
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
/** A down message that failed for good is queued again within an hour, and its four attempts take 12.5 minutes. */
const quiet = 90 * minute;

/** From one moment to another, both counted from the start on a clock no step moves. */
interface Span {
  readonly from: number;
  readonly to: number;
}

type Refused = "checks" | "notifications" | "outages";

/** What one install is and what happens to it: made from a seed, or written by hand. */
interface Plan {
  /** The faults of each channel; one with a monitor refuses that monitor's messages for what they are. */
  readonly channels: readonly (readonly (Span & {
    readonly kind: "bad request" | "rate limit" | "unavailable" | "unreachable";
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
  const starts = monitors.flatMap(({ down }) => down.map(({ from }) => from));
  const steps = seed % 4 === 0;
  return {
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

/** What a channel received: once for each notification, however often it was sent. */
interface Received {
  readonly at: number;
  readonly channel: number;
  /** When what it tells happened, on the clock no step moves. */
  readonly happened: number;
  readonly monitor: number;
  readonly type: string;
}

interface Seen {
  readonly at: number;
  readonly failing: boolean;
  readonly monitor: number;
}

/** What a run left to judge. */
interface Day {
  readonly checks: readonly Seen[];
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

/** A promise a dead process waits on. */
const never = new Promise<never>(() => undefined);

/** The storage with every call of it, a repository's included, going through `gate`. */
function through<T extends object>(
  target: T,
  gate: (name: string, run: () => unknown, args: unknown[]) => unknown,
  path = ""
): T {
  return new Proxy(target, {
    get: (_, member) => {
      const value: unknown = Reflect.get(target, member);
      const name = `${path}${String(member)}`;
      if (typeof value === "function") {
        return (...args: unknown[]) =>
          gate(name, () => Reflect.apply(value, target, args), args);
      }
      return typeof value === "object" && value !== null
        ? through(value, gate, `${name}.`)
        : value;
    },
  });
}

/** Makes the database refuse the table's writes, or take them again. */
async function refuse(
  location: DatabaseLocation,
  table: Refused,
  refused: boolean
): Promise<void> {
  for (const write of ["INSERT", "UPDATE"]) {
    const name = `refuse_${table}_${write}`.toLowerCase();
    const drop =
      location.backend === "sqlite"
        ? `DROP TRIGGER IF EXISTS ${name}`
        : `DROP TRIGGER IF EXISTS ${name} ON ${table}`;
    // biome-ignore lint/performance/noAwaitInLoops: one statement after another
    await runSql(location, drop);
    if (!refused) {
      continue;
    }
    if (location.backend === "sqlite") {
      await runSql(
        location,
        `CREATE TRIGGER ${name} BEFORE ${write} ON ${table} BEGIN SELECT RAISE(ABORT, 'refused'); END`
      );
    } else {
      await runSql(
        location,
        "CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''refused''; END'"
      );
      await runSql(
        location,
        `CREATE TRIGGER ${name} BEFORE ${write} ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse()`
      );
    }
  }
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
  "rate limit": 429,
  unavailable: 503,
} as const;

const key = await scratchInstallKey();

/** Lives the plan on a fresh database. */
async function live(plan: Plan): Promise<Day> {
  let at = 0;
  let skew = 0;
  let stepped = 0;
  const now = () => startsAt + at + skew;
  /** The moment each wall-clock time was; a clock step ends in odd milliseconds, so no two moments share one. */
  const moments = new Map([[now(), 0]]);
  const scratch = await scratchDatabase();
  const opened = await openStorage(scratch.location, {
    freeBytes: () => Promise.resolve(Number.MAX_SAFE_INTEGER),
    now,
  });
  if (!opened.ok) {
    throw new Error(opened.message);
  }
  const { storage } = opened;
  const ids = await install(plan, storage, now());
  if (plan.network) {
    await storage.settings.set(referenceAddresses, ["192.0.2.1", "192.0.2.2"]);
  }
  const checks: Seen[] = [];
  const lives: { from: number; to: number }[] = [];
  const received = new Map<string, Received>();
  const recorded: Check[] = [];
  const struck: number[] = [];
  const strikes = plan.strikes.map((strike) => ({ ...strike }));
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
    const gate = async (
      name: string,
      run: () => unknown,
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
      if (hit && !hit.lands) {
        return await fall(hit);
      }
      let answer: unknown;
      const asked = Promise.resolve(run());
      landing.add(asked);
      try {
        answer = await asked;
      } catch (error) {
        if (dead) {
          return await never;
        }
        throw error;
      } finally {
        landing.delete(asked);
      }
      if (name === "checks.record") {
        recorded.push((args as [{ check: Check }])[0].check);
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
      if (fault?.kind === "unreachable" || cutAt(plan, at)) {
        throw unreachable();
      }
      if (fault) {
        return new Response("", { status: answers[fault.kind] });
      }
      const id = new Headers(init?.headers).get("webhook-id") ?? "";
      if (!received.has(id)) {
        const happened = moments.get(Date.parse(payload.timestamp)) ?? -1;
        const { type } = payload;
        received.set(id, { at, channel: index, happened, monitor, type });
      }
      return new Response("");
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
        monotonic: () => startsAt + at,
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
          // Until only the checks that wait are left.
          for (let calm = 0; !settled && calm < 5; ) {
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
  for (; at <= plan.end; at += step) {
    for (const each of plan.clock.filter((one) => one.at === at)) {
      stepped += 1;
      skew += each.by + stepped;
    }
    moments.set(now(), at);
    for (const { end } of waiting.filter(({ until }) => until <= at)) {
      end();
    }
    waiting = waiting.filter(({ until }) => until > at);
    for (const refusal of plan.refusals) {
      if (refusal.from === at || refusal.to === at) {
        // biome-ignore lint/performance/noAwaitInLoops: the day goes on tick after tick
        await refuse(scratch.location, refusal.table, refusal.from === at);
      }
    }
    if (!process && at >= backAt) {
      await Promise.allSettled(landing);
      process = boot();
    }
    if (process && !(await process.tick())) {
      process = undefined;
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
  const sealing = await sealed(storage, ids, recorded, now());
  await storage.close();
  await scratch.cleanup();
  return {
    checks,
    lives,
    outages,
    plan,
    received: [...received.values()],
    sealing,
    spun,
    struck,
  };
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
      events: [...monitorEventKinds],
      intervalMs: monitor.intervalMs,
      name: `m${index}`,
      reminderMs: monitor.reminderMs,
      retries: 0,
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
  now: number
): Promise<string[]> {
  const wrong: string[] = [];
  const today = Math.floor(now / day) * day;
  if ((await storage.checks.unsealed(today)).length > 0) {
    wrong.push("a closed day is not sealed");
  }
  for (const [index, id] of ids.entries()) {
    const raw = recorded
      .filter(({ monitorId }) => monitorId === id)
      .toSorted((a, b) => a.startedAt - b.startedAt);
    // biome-ignore lint/performance/noAwaitInLoops: one monitor's history after another
    const read = await storage.checks.range(id, 0, Number.MAX_SAFE_INTEGER);
    if (!Bun.deepEquals(read, raw)) {
      wrong.push(
        `m${index} reads ${read.length} checks of the ${raw.length} recorded, or not as they were`
      );
    }
    const closed = raw.filter(({ startedAt }) => startedAt < today);
    for (const span of await wrongRollups(storage, id, closed, today)) {
      wrong.push(`the ${span} rollups of m${index} are not its raw checks`);
    }
  }
  return wrong;
}

/** A moment as hours, minutes and seconds from the start. */
const clockOf = (at: number) =>
  Number.isFinite(at)
    ? new Date(Math.max(at, 0)).toISOString().slice(11, 19)
    : "now";

/**
 * Each way the day breaks a rule: (1) an outage is recorded, and told in a minute if the channel
 * answers; (2) no "recovered" without "down"; (3) no monitor goes unchecked; (4) sealed days equal the
 * raw checks; (5) no reporting probe is silent.
 */
function broken(lived: Day): string[] {
  const { checks, lives, plan, received, sealing, spun, struck } = lived;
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
  // A clock set back moves an open outage's start to that moment, or to the boot after it; it began with the failing checks before.
  const moved = new Set(
    plan.clock
      .filter(({ by }) => by < 0)
      .flatMap(({ at }) => [
        at,
        Math.max(at, lives.find(({ to }) => to > at)?.from ?? at),
      ])
  );
  const outages = lived.outages.map((outage) => {
    if (!moved.has(outage.from)) {
      return outage;
    }
    const before = (checksOf[outage.monitor] ?? []).filter(
      ({ at }) => at < outage.from
    );
    const sound = before.findLastIndex(({ failing }) => !failing);
    return { ...outage, from: before[sound + 1]?.at ?? outage.from };
  });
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
          (checksOf[parent] ?? [])
            .filter((check) => check.at <= to)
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
        each.happened >= outage.from &&
        // As a window ends, a down may go at the tick of the recovery; a reminder then comes too late.
        ((each.type === "monitor.down" && each.happened <= outage.to) ||
          (each.type === "monitor.reminder" && each.happened < outage.to))
    );

  for (const outage of outages) {
    const { from, monitor, to } = outage;
    const {
      channels,
      intervalMs,
      parents,
      probed,
      waitsMs = 0,
    } = plan.monitors[monitor] ?? {
      channels: [],
      intervalMs: 0,
      parents: [],
      probed: false,
    };
    const freeAtOnce = parents.length === 0 && !covered(monitor, from);
    const announced =
      freeAtOnce ||
      (checksOf[monitor] ?? []).some(
        (check) =>
          check.failing &&
          within(outage, check.at) &&
          check.at + 2 * minute < Math.min(to, plan.end) &&
          free(monitor, check.at - minute, check.at + 2 * minute) &&
          calm(check.at - minute, check.at + 2 * minute)
      );
    if (
      Math.min(to, plan.end) - from <= intervalMs ||
      !announced ||
      // What recovers inside a window is not told.
      (to <= plan.end && covered(monitor, to))
    ) {
      continue;
    }
    for (const channel of channels) {
      const told = tellings(outage, channel);
      const name = `the outage of m${monitor} from ${clockOf(from)} to ${clockOf(to)} on c${channel}`;
      const prompt =
        freeAtOnce &&
        !probed &&
        waitsMs === 0 &&
        calm(from - minute, from + 2 * minute) &&
        accepts(channel, monitor, from, from + 2 * minute);
      const first = Math.min(...told.map((each) => each.at));
      // A channel that refused all along, and through the last attempts after the end, could not be told.
      const minutes = Array.from(
        { length: Math.ceil((Math.min(to, plan.end) - from) / minute) },
        (_, index) => from + index * minute
      );
      const could =
        accepts(channel, monitor, from, from + 14 * minute) ||
        accepts(channel, monitor, to, to + 14 * minute) ||
        minutes.some(
          (at) =>
            at + 75 * minute <= Math.min(to, plan.end) &&
            accepts(channel, monitor, at, at + 75 * minute)
        );
      if (told.length === 0 && (could || prompt)) {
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
        life.to,
      ];
      for (const [index, at] of checked.entries()) {
        const since = checked[index - 1] ?? at;
        // A tick the database did not answer starts nothing: those right before the check delayed it, and the one a process died in.
        let lost = 0;
        const last = index === checked.length - 1 ? at : at - step;
        while (struck.includes(last - step * lost)) {
          lost += 1;
        }
        if (at - since > intervalMs + step * (1 + lost)) {
          wrong.push(
            `rule 3: m${monitor} was not checked from ${clockOf(since)} to ${clockOf(at)}`
          );
        }
      }
    }
  }

  for (const [index, each] of received.entries()) {
    if (each.type !== "monitor.recovered") {
      continue;
    }
    const outage = outages.find(
      ({ monitor, to }) => monitor === each.monitor && to === each.happened
    );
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
  return wrong;
}

/** Lives the seed's day and answers what it broke. */
const judged = async (plan: Plan) => broken(await live(plan));

const quieted: { mockRestore: () => void }[] = [];
beforeAll(() => {
  quieted.push(
    // Every fault is a log line of the scheduler's; the rules are what a run is about.
    spyOn(process.stderr, "write").mockImplementation(() => true),
    // Web Crypto answers from other threads, in an order no seed decides.
    spyOn(crypto.subtle, "importKey").mockResolvedValue(key.cryptoKey),
    spyOn(crypto.subtle, "sign").mockResolvedValue(new ArrayBuffer(32))
  );
});
afterAll(() => {
  for (const spy of quieted) {
    spy.mockRestore();
  }
});

const asked = process.env.SIMULATE;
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

const alone = 'rule 2: c got "recovered" of m at T with no "down"';
const late = "rule 1: the outage of m from T to T on c was told late";
const untold = "rule 1: the outage of m from T to T on c was never told";

/** The day breaks these rules and no other: a defect not fixed yet, whose fix empties the list. */
function expectBroken(wrong: readonly string[], known: readonly string[]) {
  expect(shapesOf(wrong), wrong.join("\n")).toEqual([...known].toSorted());
}

/** The seeds the gate runs, and the rules each still breaks. */
const seeds: Readonly<Record<number, readonly string[]>> = {
  2: [late, alone],
  5: [untold, alone],
  9: [],
  15: [untold, alone],
  24: [],
  25: [],
  34: [],
  42: [],
  // The only one that a refused notification forgotten turns red.
  50: [],
  56: [],
  // A reminder as its monitor recovers is not the down that was lost.
  396: [alone],
};

/** The same with reference addresses named and the install's own network cut now and then. */
const referenceSeeds: Readonly<Record<number, readonly string[]>> = {
  1: [untold, alone],
  2: [alone],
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
  // Dies between the outage's write and its notification's.
  "a process that dies at any storage call as an outage opens or ends": {
    known: [untold, alone],
    plan: deaths,
  },
  // The four attempts of a down message are over in 12.5 minutes, and nothing tries again.
  "a channel unreachable for the first twenty minutes of an outage": {
    known: [untold, alone],
    plan: {
      ...plain,
      channels: [[{ from: hour, kind: "unreachable", to: hour + 20 * minute }]],
    },
  },
  // The notification waiting for its retry holds the ones behind it, although the channel answers.
  "a channel cut off for four minutes before another monitor fails": {
    known: [late],
    plan: {
      ...plain,
      channels: [[{ from: hour, kind: "unreachable", to: hour + 4 * minute }]],
      monitors: [
        site([{ from: hour, to: 2 * hour }]),
        site([{ from: hour + 5 * minute, to: 2 * hour }]),
      ],
    },
  },
  // A message the channel will never take is tried four times before the next one goes.
  "a message its channel refuses, ahead of another monitor's": {
    known: [late],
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
  "a clock set back one hour": {
    known: [],
    plan: { ...plain, clock: [{ at: 30 * minute, by: -hour }] },
  },
  // The four attempts are over before the channel is back, as without the step.
  "a clock set back between two outages, a restart, and a channel dead as the second opens":
    {
      known: [untold, alone],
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
  "a database that refuses the checks for an hour": {
    known: [],
    plan: {
      ...plain,
      refusals: [{ from: 50 * minute, table: "checks", to: 110 * minute }],
    },
  },
};

if (asked === undefined) {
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

  for (const [seed, known] of Object.entries(referenceSeeds)) {
    const outcome =
      known.length === 0 ? "no rule breaks" : "known defects only";
    test(`seed ${seed} with reference addresses and cuts: ${outcome}`, async () => {
      expectBroken(await judged(networked(Number(seed))), known);
    });
  }
} else {
  const [first = 1, last = first] = asked.split("-").map(Number);
  test(`the seeds from ${first} to ${last}`, async () => {
    let failed = 0;
    for (let seed = first; seed <= last; seed += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one install after another
      const alike = await judged(planOf(seed));
      const named = await judged(networked(seed));
      const wrong = [
        ...alike,
        ...named.map((line) => `with references: ${line}`),
      ];
      if (wrong.length > 0) {
        failed += 1;
        console.log(
          `SIMULATE=${seed} bun test src/server/scheduler/simulation.test.ts\n${wrong.join("\n")}`
        );
      }
    }
    expect(failed).toBe(0);
  });
}

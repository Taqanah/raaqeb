/** The client commands. They never ask a question, which would hang an agent or a CI job, and never print the key. */
import { z } from "zod";
import { helpText } from "@/server/boot/commandline.ts";
import { error as logError, plain } from "@/server/log.ts";
import { currentVersion } from "@/server/release/version.ts";
import { apply } from "./apply.ts";
import {
  type Ask,
  answered,
  clientOf,
  type ExitCode,
  type Monitor,
  print,
  refusalOf,
  Stop,
  select,
} from "./client.ts";
import {
  apiPrefix,
  type ClientCommand,
  type ClientLine,
  parseClientLine,
} from "./commandline.ts";
import {
  type Asked,
  type Verdict,
  type Waited,
  waitUntilHealthy,
} from "./wait.ts";

const exitOf = {
  down: 1,
  healthy: 0,
  unknown: 4,
} as const satisfies Record<Verdict, ExitCode>;

/** Runs one client command and answers its exit code. */
export async function clientCommand(
  command: ClientCommand,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>
): Promise<ExitCode> {
  const parsed = parseClientLine(command, args);
  if (!parsed.ok) {
    logError(parsed.message);
    return command === "apply" ? 1 : 2;
  }
  const { line } = parsed;
  if (line.command === "help") {
    await print(helpText(currentVersion));
    return 0;
  }
  try {
    const long = line.command === "api" || line.command === "apply";
    const deadline =
      line.command === "wait" ? AbortSignal.timeout(line.timeoutMs) : undefined;
    return await run(line, clientOf(env, long ? "api" : "read", deadline), env);
  } catch (error) {
    if (error instanceof Stop) {
      logError(error.message);
      // A dry run's 2 says it found changes, so whatever stops an apply is 1.
      return command === "apply" ? 1 : error.code;
    }
    throw error;
  }
}

async function run(
  line: Exclude<ClientLine, { command: "help" }>,
  ask: Ask,
  env: Readonly<Record<string, string | undefined>>
): Promise<ExitCode> {
  switch (line.command) {
    case "apply":
      return await apply(ask, line, await textOf(line.file), env);
    case "api":
      return api(ask, line);
    case "outage":
      return outage(ask, line);
    case "status":
      return status(ask, line);
    case "wait":
      return wait(ask, line);
    default:
      return line satisfies never;
  }
}

type LineOf<Command> = Extract<ClientLine, { command: Command }>;

async function status(
  ask: Ask,
  { group, json }: LineOf<"status">
): Promise<ExitCode> {
  const { first } = await select(ask, { group });
  const { at, monitors } = first;
  const running = monitors.filter(({ paused }) => !paused);
  let result: Verdict = "healthy";
  if (running.some(({ state }) => state === "down")) {
    result = "down";
  } else if (
    running.length === 0 ||
    running.some(({ state }) => state === null)
  ) {
    result = "unknown";
  }
  await print(
    json
      ? JSON.stringify({ monitors, result })
      : [...monitors.map((each) => row(each, at)), counts(monitors)].join("\n")
  );
  return exitOf[result];
}

async function wait(
  ask: Ask,
  { forMs, json, selector, timeoutMs }: LineOf<"wait">
): Promise<ExitCode> {
  const began = performance.now();
  const { again, first } = await select(ask, selector);
  // Once the key's role is refused a check, no other monitor is asked for one.
  let allowed = true;
  const checkNow = async (monitorId: string): Promise<Asked> => {
    if (!allowed) {
      return { againMs: never };
    }
    const {
      body,
      retryMs = askMs,
      status: code,
    } = await ask(
      "POST",
      `${apiPrefix}monitors/${encodeURIComponent(monitorId)}/check`
    );
    allowed = code !== 403;
    if (code === 429) {
      return { againMs: retryMs, quietMs: retryMs };
    }
    if (code >= 400 && code < 500) {
      return { againMs: never };
    }
    const asked = askedSchema.safeParse(body).data;
    return asked?.answer === "running"
      ? { againMs: runningMs }
      : {
          againMs: askMs,
          from: asked?.answer === "queued" ? asked.from : undefined,
        };
  };
  const waited = await waitUntilHealthy(
    { again, checkNow, first },
    { forMs, timeoutMs: timeoutMs - (performance.now() - began) },
    { now: () => performance.now(), sleep: (ms) => Bun.sleep(ms) }
  );
  const { at, monitors, result } = waited;
  const hint = allowed
    ? ""
    : "; this key's role asks for none, so allow for the monitor's own interval";
  await print(
    json
      ? JSON.stringify({ monitors, result })
      : [
          ...monitors.map((each) => row(each, at)),
          verdictLine(waited, forMs, timeoutMs, hint),
        ].join("\n")
  );
  return exitOf[result];
}

/** A monitor the wait still needs a check of is asked for one this often. */
const askMs = 15_000;
/** One whose check was already running needs another soon after it. */
const runningMs = 4000;
const never = Number.POSITIVE_INFINITY;

const askedSchema = z.object({
  answer: z.enum(["queued", "running"]),
  from: z.number(),
});

const seenSchema = z.object({
  attempts: z.number().optional(),
  responseMs: z.number().optional(),
  statusCode: z.number().optional(),
});
const outageSchema = z.looseObject({
  acknowledgedAt: z.number().optional(),
  captured: z.boolean(),
  check: seenSchema.optional(),
  endedAt: z.number().optional(),
  failure: z
    .object({
      assertion: z.unknown().optional(),
      error: z.string().optional(),
      params: z.record(z.string(), z.unknown()),
    })
    .optional(),
  lastGoodCheck: seenSchema.extend({ startedAt: z.number() }).optional(),
  monitorName: z.string(),
  others: z.object({
    items: z.array(z.object({ monitorName: z.string(), reason: z.string() })),
    total: z.number(),
  }),
  reason: z.string(),
  startedAt: z.number(),
  untrustedBody: z.string().optional(),
});

async function outage(
  ask: Ask,
  { body, json, monitor }: LineOf<"outage">
): Promise<ExitCode> {
  const { first } = await select(ask, { monitor });
  const id = first.monitors[0]?.id ?? "";
  const answer = await ask(
    "GET",
    `${apiPrefix}monitors/${encodeURIComponent(id)}/outage${body ? "?body=true" : ""}`
  );
  const { value } = await answered(Promise.resolve(answer), outageSchema);
  await print(json ? answer.text : evidence(value));
  return 0;
}

async function api(
  ask: Ask,
  { input, method, path }: LineOf<"api">
): Promise<ExitCode> {
  const answer = await ask(
    method,
    path,
    input === undefined ? undefined : await textOf(input)
  );
  // A sign-in page or a proxy's own answers a 200 too.
  const strange = answer.text !== "" && answer.body === undefined;
  if (answer.text !== "" && !strange) {
    await print(answer.text);
  }
  if (strange || answer.status < 200 || answer.status > 299) {
    throw refusalOf(answer);
  }
  return 0;
}

/** A file's text, or standard input's for `-`. */
async function textOf(from: string): Promise<string> {
  const text = await (from === "-" ? Bun.stdin : Bun.file(from))
    .text()
    .catch(() => undefined);
  if (text === undefined) {
    throw new Stop(2, `the file ${from} cannot be read`);
  }
  return text;
}

/** A span of time in its largest unit, rounded down. */
function span(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  for (const [unit, size] of [
    ["d", 86_400],
    ["h", 3600],
    ["m", 60],
  ] as const) {
    if (seconds >= size) {
      return `${Math.floor(seconds / size)}${unit}`;
    }
  }
  return `${seconds}s`;
}

const time = (at: number) =>
  `${new Date(at).toISOString().slice(0, 19).replace("T", " ")} UTC`;

/** Whether no check is known of; with probes the install forgets at a restart when each last looked. */
const isNew = ({ checkedAt, locations }: Monitor): boolean =>
  checkedAt === undefined && locations === undefined;

/** A monitor's state in one word. */
function stateOf(monitor: Monitor): string {
  if (monitor.paused) {
    return "paused";
  }
  return monitor.state ?? (isNew(monitor) ? "waiting" : "unknown");
}

/** One monitor on one line, its id last to copy. */
function row(monitor: Monitor, now: number): string {
  const { checkedAt, group, id, name, paused } = monitor;
  const unread = isNew(monitor) ? "never checked" : "last check not known yet";
  const checked =
    checkedAt === undefined ? unread : `checked ${span(now - checkedAt)} ago`;
  return plain(
    [
      stateOf(monitor).padEnd(8),
      name,
      ...(group === undefined ? [] : [`(${group})`]),
      paused ? "not counted" : checked,
      id,
    ].join("  ")
  );
}

function counts(monitors: readonly Monitor[]): string {
  const tally = new Map<string, number>();
  for (const monitor of monitors) {
    const state = stateOf(monitor);
    tally.set(state, (tally.get(state) ?? 0) + 1);
  }
  return `${monitors.length} in all: ${[...tally].map(([state, count]) => `${count} ${state}`).join(", ")}`;
}

/** What the wait saw, in one line; `hint` says why a check did not come sooner. */
function verdictLine(
  { monitors, result, short }: Waited,
  forMs: number,
  timeoutMs: number,
  hint: string
): string {
  if (result === "healthy") {
    const paused = monitors.filter((each) => each.paused).length;
    return `healthy${forMs > 0 ? ` for ${span(forMs)}` : ""}: ${monitors.length - paused} checked since this began${paused > 0 ? `, ${paused} paused and not counted` : ""}`;
  }
  const named = (kind: Waited["short"][number]["why"]) =>
    short.filter(({ why }) => why === kind).map(({ monitor }) => monitor);
  const names = (kind: Waited["short"][number]["why"]) =>
    named(kind)
      .map(({ name }) => name)
      .join(", ");
  if (result === "down") {
    return plain(
      `down after ${span(timeoutMs)}: ${names("down")}; raaqeb outage ${named("down")[0]?.id} says why`
    );
  }
  if (named("paused").length > 0) {
    return plain(`could not tell: ${names("paused")} paused, so not checked`);
  }
  return plain(
    named("unchecked").length > 0
      ? `could not tell within ${span(timeoutMs)}: no check of ${names("unchecked")} began and ended since this did${hint}`
      : `could not tell within ${span(timeoutMs)}: ${names("not_long_enough")} healthy, but not for ${span(forMs)} yet${hint}`
  );
}

/** The target's own words, quoted, so none of them reads as this command's. */
const quoted = (value: unknown) => plain(JSON.stringify(value));

type Outage = z.infer<typeof outageSchema>;

const seen = ({
  attempts,
  responseMs,
  statusCode,
}: z.infer<typeof seenSchema>) =>
  [
    ...(statusCode === undefined ? [] : [`status ${statusCode}`]),
    ...(responseMs === undefined ? [] : [`${responseMs} ms`]),
    ...(attempts === undefined
      ? []
      : [`${attempts} ${attempts === 1 ? "try" : "tries"}`]),
  ].join(", ");

/** An outage and why it opened, a fact a line. */
function evidence(value: Outage): string {
  const {
    acknowledgedAt,
    captured,
    check,
    endedAt,
    failure,
    lastGoodCheck,
    monitorName,
    others,
    reason,
    startedAt,
    untrustedBody,
  } = value;
  const { reason: _, ...params } = failure?.params ?? {};
  const facts: [string, string | undefined][] = [
    [
      endedAt === undefined ? "down" : "was down",
      `${monitorName}, since ${time(startedAt)}${endedAt === undefined ? "" : ` until ${time(endedAt)}`}`,
    ],
    [
      "acknowledged",
      acknowledgedAt === undefined ? undefined : time(acknowledgedAt),
    ],
    [
      "reason",
      [
        reason,
        ...Object.entries(params).map(
          ([name, param]) => `${name} ${quoted(param)}`
        ),
      ].join("  "),
    ],
    [
      "assertion",
      failure?.assertion === undefined ? undefined : quoted(failure.assertion),
    ],
    ["error", failure?.error && quoted(failure.error)],
    ["check", check ? seen(check) : "its details are no longer kept"],
    [
      "last good",
      lastGoodCheck &&
        `${time(lastGoodCheck.startedAt)}, ${seen(lastGoodCheck)}`,
    ],
    [
      "others down",
      others.total === 0
        ? undefined
        : `${others.total} within five minutes: ${others.items.map((each) => `${each.monitorName} (${each.reason})`).join(", ")}`,
    ],
    [
      "body",
      captured && untrustedBody === undefined
        ? "kept; --body adds it"
        : undefined,
    ],
    [
      "the target said, untrusted",
      untrustedBody === undefined ? undefined : quoted(untrustedBody),
    ],
  ];
  return facts
    .filter(([, fact]) => Boolean(fact))
    .map(([name, fact]) => plain(`${`${name}:`.padEnd(13)} ${fact}`))
    .join("\n");
}

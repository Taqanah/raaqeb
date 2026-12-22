/** The client commands' calls of the management API. No redirect is followed, so the key never leaves for another origin. */
import { z } from "zod";
import { remoteInstall } from "@/server/boot/remote.ts";
import { userAgent } from "@/server/release/version.ts";
import { apiPrefix, type Selector } from "./commandline.ts";

/** 0 healthy or done, 1 down, 2 usage or nothing matched, 3 the key was refused, 4 could not tell. */
export type ExitCode = 0 | 1 | 2 | 3 | 4;

/** Written whole before the process ends, which a pipe's reader waits for; a reader that left, as `head` does, wants no more. */
export const print = (text: string) =>
  Bun.write(Bun.stdout, `${text}\n`).catch(() => undefined);

/** Why a command ends early. */
export class Stop extends Error {
  readonly code: ExitCode;
  constructor(code: ExitCode, message: string) {
    super(message);
    this.name = "Stop";
    this.code = code;
  }
}

/** What the install answered; the status is 0 when it did not. */
export interface Answer {
  /** The install's time at the latest when it answered. */
  readonly at: number;
  readonly body: unknown;
  /** How long to wait before the next call, when it spent the key's. */
  readonly retryMs?: number;
  readonly status: number;
  readonly text: string;
}

export type Ask = (
  method: string,
  path: string,
  input?: string
) => Promise<Answer>;

/** The parts of a monitor the commands print; an answer may hold more. */
const monitorSchema = z.object({
  checkedAt: z.number().optional(),
  group: z.string().optional(),
  id: z.string(),
  locations: z.array(z.string()).optional(),
  name: z.string(),
  paused: z.boolean(),
  state: z.enum(["up", "degraded", "down"]).nullable(),
});
export type Monitor = z.infer<typeof monitorSchema>;

/** The monitors as one read answered them, and the install's time at the latest when it did. */
export interface Reading {
  readonly at: number;
  readonly monitors: readonly Monitor[];
}

const pageSchema = z.object({
  items: z.array(monitorSchema),
  total: z.number(),
});
const errorSchema = z.object({
  issues: z
    .array(
      z.object({
        message: z.string(),
        path: z.array(z.union([z.string(), z.number()])),
      })
    )
    .optional(),
  link: z.string().optional(),
  reason: z.string(),
});

/** How long an answer is waited for: a read's, and that of a call which may run a check first or write a whole file, longer than the longest check. */
const answerWithinMs = { api: 120_000, read: 15_000 };
export const pageLimit = 100;

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The install the environment names, ready to be asked. */
export function clientOf(
  env: Readonly<Record<string, string | undefined>>,
  kind: keyof typeof answerWithinMs,
  deadline?: AbortSignal
): Ask {
  const target = remoteInstall(env, {
    crossing: "the API key",
    secret: "RAAQEB_KEY",
    server: "RAAQEB_SERVER",
    where: "give an API key, made in the admin area under Settings, API keys",
  });
  if (!target.ok) {
    throw new Stop(2, target.message);
  }
  const { secret, server } = target;
  return async (method, path, input) => {
    const url = new URL(path, server);
    // A path may climb out of the prefix, or start with two slashes and name a host.
    if (url.origin !== server || !url.pathname.startsWith(apiPrefix)) {
      throw new Stop(2, `the path must stay under ${apiPrefix}`);
    }
    try {
      const response = await fetch(url, {
        body: input,
        headers: {
          authorization: `Bearer ${secret}`,
          "user-agent": userAgent,
          ...(input !== undefined && { "content-type": "application/json" }),
        },
        method,
        // Nothing on this machine is reached through a proxy, which plain http would show the key.
        ...(url.protocol === "http:" && { proxy: false }),
        redirect: "manual",
        signal: AbortSignal.any([
          AbortSignal.timeout(answerWithinMs[kind]),
          ...(deadline ? [deadline] : []),
        ]),
        // Bun's own setting would print the key.
        verbose: false,
      });
      const text = await response.text();
      const date = Date.parse(response.headers.get("date") ?? "");
      const retry = Number(response.headers.get("retry-after"));
      return {
        // The header drops the part of a second, so the answer left before the next one.
        at: Number.isNaN(date) ? Date.now() : date + 1000,
        body: parsed(text),
        retryMs: retry > 0 ? retry * 1000 : undefined,
        status: response.status,
        text,
      };
    } catch {
      return { at: Date.now(), body: undefined, status: 0, text: "" };
    }
  };
}

/** What a reason means for whoever asked, where its name does not say what to do. */
const hints: Readonly<Record<string, string>> = {
  no_outage: "the monitor has had no outage: raaqeb status says how it is",
  not_found: "nothing has that id: it was deleted, or the path is wrong",
};

/** The exit code an answer that is not a success stands for, and what to do about it; `placed` words where in the input a refused part is. */
export function refusalOf(
  { body, status }: Answer,
  placed = (path: readonly (number | string)[]) => path.join(".")
): Stop {
  if (status === 0) {
    return new Stop(
      4,
      "no answer from the install at RAAQEB_SERVER: check the address and that it runs"
    );
  }
  if (status === 413) {
    return new Stop(
      2,
      "the input is larger than the install, or a proxy before it, takes in one call: nothing was changed"
    );
  }
  const error = errorSchema.safeParse(body);
  if (!error.success) {
    return new Stop(
      4,
      `what answers at RAAQEB_SERVER is not Raaqeb's management API (HTTP ${status}): give the install's own address, with no redirect in between`
    );
  }
  const { issues = [], link, reason } = error.data;
  if (status === 401) {
    return new Stop(
      3,
      "the install refused the key in RAAQEB_KEY: it is wrong, expired or revoked; make another under Settings, API keys"
    );
  }
  if (status === 403) {
    return new Stop(3, forbidden(reason, link));
  }
  if (status === 429 || status >= 500) {
    return new Stop(
      4,
      `the install could not answer now (${reason}): try again in a minute`
    );
  }
  const known = hints[reason];
  if (known !== undefined) {
    return new Stop(2, known);
  }
  const parts = issues.map(
    ({ message, path }) => `${placed(path) || "the body"}: ${message}`
  );
  return new Stop(
    2,
    parts.length > 0
      ? `the install refused the input. ${parts.join(" ")}`
      : `the install refused it: ${reason}`
  );
}

/** Why the key may not do this, and who may. */
function forbidden(reason: string, link: string | undefined): string {
  if (reason === "second_step") {
    return "the key's account has no second step, which an owner requires: switch it on in the admin area";
  }
  if (reason === "too_many_new_monitors") {
    return "the install was given 50 new monitors in a day, the most while an agent adds them: wait, or ask a person to add it";
  }
  if (reason !== "person_required") {
    return `the key may not do this (${reason}): use one with a higher role`;
  }
  return link === undefined
    ? "an agent's key may not do this: ask a person to do it in the admin area"
    : `an agent's key may not publish: nothing was saved. Ask a person to sign in, open this and publish it: ${link}`;
}

/** A success's body as the schema reads it; anything else stops the command. */
export async function answered<T>(
  asked: Promise<Answer>,
  schema: z.ZodType<T>
): Promise<{ readonly at: number; readonly value: T }> {
  const answer = await asked;
  const { at, body, status } = answer;
  if (status < 200 || status > 299) {
    throw refusalOf(answer);
  }
  const read = schema.safeParse(body);
  if (!read.success) {
    throw refusalOf({ ...answer, body: undefined });
  }
  return { at, value: read.data };
}

/** Every monitor of the group, or of the install. */
async function listed(ask: Ask, group: string | undefined): Promise<Reading> {
  const query = new URLSearchParams({
    limit: String(pageLimit),
    ...(group !== undefined && { group }),
  });
  const monitors: Monitor[] = [];
  let at: number | undefined;
  let total = 0;
  let offset = 0;
  do {
    query.set("offset", String(offset));
    // biome-ignore lint/performance/noAwaitInLoops: one page after another, each saying how many there are
    const page = await answered(
      ask("GET", `${apiPrefix}monitors?${query}`),
      pageSchema
    );
    at ??= page.at;
    ({ total } = page.value);
    // An install that does not know the filter answers every group's.
    monitors.push(
      ...page.value.items.filter(
        (each) => group === undefined || each.group === group
      )
    );
    offset += pageLimit;
  } while (offset < total);
  return { at: at ?? Date.now(), monitors };
}

/** What the selector names, read now and again by the reader it answers; naming nothing stops the command. */
export async function select(
  ask: Ask,
  { group, monitor }: Selector
): Promise<{
  readonly again: () => Promise<Reading>;
  readonly first: Reading;
}> {
  const some = async () => {
    const reading = await listed(ask, group);
    if (reading.monitors.length === 0) {
      throw new Stop(
        2,
        group === undefined
          ? "the install has no monitors yet"
          : `no monitor is in a group named ${group}`
      );
    }
    return reading;
  };
  const all = await some();
  if (monitor === undefined) {
    return { again: some, first: all };
  }
  const byId = all.monitors.filter((each) => each.id === monitor);
  const [found, ...rest] =
    byId.length > 0
      ? byId
      : all.monitors.filter((each) => each.name === monitor);
  if (!found) {
    throw new Stop(
      2,
      `no monitor has the id or the name ${monitor}: raaqeb status lists them`
    );
  }
  if (rest.length > 0) {
    throw new Stop(
      2,
      `${rest.length + 1} monitors are named ${monitor}: give one's id, ${[found, ...rest].map(({ id }) => id).join(" or ")}`
    );
  }
  return {
    again: async () => {
      const { at, value } = await answered(
        ask("GET", `${apiPrefix}monitors/${encodeURIComponent(found.id)}`),
        monitorSchema
      );
      return { at, monitors: [value] };
    },
    first: { at: all.at, monitors: [found] },
  };
}

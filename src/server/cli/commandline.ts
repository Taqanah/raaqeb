/**
 * The client commands' lines: the words and flags each one takes. A command
 * answers one question an operator, a CI job or an agent asks again and
 * again; everything else is `api`, never a command per operation.
 */
import { splitLine } from "@/server/boot/commandline.ts";

interface Shape {
  readonly flags: Readonly<Record<string, "switch" | "value">>;
  /** The most words it takes after its name. */
  readonly most: number;
  readonly usage: string;
}

export const clientCommands = {
  api: {
    flags: { "--input": "value" },
    most: 2,
    usage: "raaqeb api <method> <path> [--input <file>]",
  },
  apply: {
    flags: { "--delete": "switch", "--dry-run": "switch", "--json": "switch" },
    most: 1,
    usage: "raaqeb apply <file> [--dry-run] [--delete] [--json]",
  },
  outage: {
    flags: { "--body": "switch", "--json": "switch" },
    most: 1,
    usage: "raaqeb outage <monitor> [--body] [--json]",
  },
  status: {
    flags: { "--group": "value", "--json": "switch" },
    most: 0,
    usage: "raaqeb status [--group <name>] [--json]",
  },
  wait: {
    flags: {
      "--for": "value",
      "--group": "value",
      "--json": "switch",
      "--timeout": "value",
    },
    most: 1,
    usage:
      "raaqeb wait <monitor> | --group <name> [--for 2m] [--timeout 5m] [--json]",
  },
} as const satisfies Readonly<Record<string, Shape>>;

export type ClientCommand = keyof typeof clientCommands;

export function isClientCommand(word: string): word is ClientCommand {
  return Object.hasOwn(clientCommands, word);
}

/** The monitors a command is about: one by its id or name, a group's, or every one. */
export interface Selector {
  readonly group?: string;
  readonly monitor?: string;
}

export type ClientLine =
  | {
      readonly command: "api";
      readonly input?: string;
      readonly method: string;
      readonly path: string;
    }
  | {
      readonly command: "apply";
      readonly delete: boolean;
      readonly dryRun: boolean;
      readonly file: string;
      readonly json: boolean;
    }
  | { readonly command: "help" }
  | {
      readonly body: boolean;
      readonly command: "outage";
      readonly json: boolean;
      readonly monitor: string;
    }
  | {
      readonly command: "status";
      readonly group?: string;
      readonly json: boolean;
    }
  | {
      readonly command: "wait";
      readonly forMs: number;
      readonly json: boolean;
      readonly selector: Selector;
      readonly timeoutMs: number;
    };

export type ClientLineResult =
  | { readonly line: ClientLine; readonly ok: true }
  | { readonly message: string; readonly ok: false };

const units: Readonly<Record<string, number>> = {
  h: 3_600_000,
  m: 60_000,
  s: 1000,
};
const duration = /^(\d{1,6})([smh])$/;
const methods = ["GET", "POST", "PUT", "DELETE"];
/** The management API's prefix (shared/api/management.ts), written again: that module holds every schema. */
export const apiPrefix = "/api/v1/";

/** `90s`, `2m` or `1h` in milliseconds; nothing for any other text. */
function durationOf(text: string): number | undefined {
  const [, count, unit = ""] = duration.exec(text) ?? [];
  const each = units[unit];
  return each === undefined ? undefined : Number(count) * each;
}

const oneTooMany = (command: ClientCommand, word = "") =>
  clientCommands[command].most === 0
    ? `${command} takes no name; name a group with --group`
    : `unexpected argument: ${word}; quote a name that has spaces`;

/** Reads the words after a client command's name. */
export function parseClientLine(
  command: ClientCommand,
  args: readonly string[]
): ClientLineResult {
  const { flags: kinds, most, usage }: Shape = clientCommands[command];
  const refuse = (why: string) =>
    ({ message: `${why}. Usage: ${usage}`, ok: false }) as const;
  const accept = (line: ClientLine) => ({ line, ok: true }) as const;
  if (args.includes("--help") || args.includes("-h")) {
    return accept({ command: "help" });
  }
  const split = splitLine(args, kinds);
  if (!split.ok) {
    return refuse(split.message);
  }
  const { flags, words } = split;
  const [first, second] = words;
  if (words.length > most) {
    return refuse(oneTooMany(command, words[most]));
  }
  const json = flags.has("--json");
  if (command === "api") {
    const method = first?.toUpperCase() ?? "";
    if (!(methods.includes(method) && second?.startsWith(apiPrefix))) {
      return refuse(
        `api takes ${methods.join(", ")} and a path that starts with ${apiPrefix}`
      );
    }
    return accept({
      command,
      input: flags.get("--input"),
      method,
      path: second,
    });
  }
  if (command === "apply") {
    return first === undefined
      ? refuse("apply needs a file")
      : accept({
          command,
          delete: flags.has("--delete"),
          dryRun: flags.has("--dry-run"),
          file: first,
          json,
        });
  }
  if (command === "outage") {
    return first === undefined
      ? refuse("outage needs a monitor")
      : accept({ body: flags.has("--body"), command, json, monitor: first });
  }
  const selector = { group: flags.get("--group"), monitor: first };
  if (selector.group !== undefined && first !== undefined) {
    return refuse("name a monitor or a group, not both");
  }
  if (command === "status") {
    return accept({ command, group: selector.group, json });
  }
  const times = waitTimes(selector, flags);
  return typeof times === "string"
    ? refuse(times)
    : accept({ command, json, selector, ...times });
}

/** How long a wait lasts and asks for, or why its line is refused. */
function waitTimes(
  { group, monitor }: Selector,
  flags: ReadonlyMap<string, string>
): string | { readonly forMs: number; readonly timeoutMs: number } {
  if (group === undefined && monitor === undefined) {
    return "wait needs a monitor or --group";
  }
  const forMs = durationOf(flags.get("--for") ?? "0s");
  const timeoutMs = durationOf(flags.get("--timeout") ?? "5m");
  if (forMs === undefined || timeoutMs === undefined) {
    return "--for and --timeout take a time as 90s, 5m or 1h";
  }
  return forMs >= timeoutMs
    ? "--timeout must be longer than --for"
    : { forMs, timeoutMs };
}

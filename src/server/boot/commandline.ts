/** The `raaqeb` command line on the install's own machine. The client commands read their own (server/cli/commandline.ts), and the help names both. */
import { z } from "zod";
import { isOrigin } from "@/shared/schemas/address.ts";
import type { BootValues, BootVariable } from "./settings.ts";

export const commands = [
  "serve",
  "health",
  "reset-password",
  "set-address",
  "probe",
] as const;
/** The five commands, and the two answers a flag gives in place of running one. */
export type Command = (typeof commands)[number] | "help" | "version";

export type CommandLine =
  | {
      ok: true;
      /** The public address set-address stores, an origin; nothing for every other command. */
      address?: string;
      command: Command;
      /** The account reset-password names; nothing for every other command, or when it names none. */
      email?: string;
      flags: BootValues;
      /** `--interactive`, which only reset-password takes. */
      interactive: boolean;
    }
  | { ok: false; message: string };

const flagVariables: Readonly<Record<string, BootVariable>> = {
  "--better-auth-secrets": "BETTER_AUTH_SECRETS",
  "--data-dir": "RAAQEB_DATA_DIR",
  "--database-url": "DATABASE_URL",
  "--host": "RAAQEB_HOST",
  "--port": "RAAQEB_PORT",
  "--secret-key": "RAAQEB_SECRET_KEY",
  "--trusted-proxies": "RAAQEB_TRUSTED_PROXIES",
};

/** What `raaqeb --help` prints, on one screen: the version, then each command and flag with a line or two. */
export function helpText(version: string): string {
  return `raaqeb ${version}

usage: raaqeb [command] [flags]

on the install's own machine:
  serve                   run the server; the default
  health                  exit 0 when the server answers at its address
  reset-password [email]  print a reset link for the operator account the email names
  set-address <url>       store the public address, as https://status.example.com
  probe                   check an install's monitors from here, reporting to
                          RAAQEB_PROBE_SERVER with RAAQEB_PROBE_TOKEN

from anywhere, on the install at RAAQEB_SERVER with the API key in RAAQEB_KEY:
  status                  what each monitor's last check found, and when
  wait <monitor>          return once it is healthy by a check that began after this
  outage <monitor>        why it last went down; --body adds what the target answered
  api <method> <path>     any call of the management API; --input <file> sends a body,
                          --input - reads it from standard input
  apply <file>            make the monitors of a file's source match it; --dry-run
                          lists the changes, --delete allows deleting

  <monitor>               an id or an exact name
  --group <name>          every monitor of a group, for status and wait
  --for 2m                wait until healthy for that long
  --timeout 5m            how long to wait at most; 5m by default
  --json                  the answer as JSON, except for api

  exit code: 0 healthy or done, 1 down, 2 usage or nothing matched,
             3 the key was refused, 4 could not tell
  exit code of apply: 0 no change or applied, 2 a dry run found changes, 1 an error

flags:
  --version               print the version
  --help                  print this text

The boot settings also take flags, each the lowercase name of its RAAQEB_ variable (--port, --data-dir).`;
}

function isCommand(word: string): word is (typeof commands)[number] {
  return (commands as readonly string[]).includes(word);
}

/** The flag that answers before the line is read any further. */
const answers: Readonly<Record<string, Command>> = {
  "--help": "help",
  "-h": "help",
  "--version": "version",
};

function refuse(message: string): CommandLine {
  return { message, ok: false };
}

/**
 * Parses the arguments after the program name. Accepts `--flag value` and
 * `--flag=value`. The message of a failed parse names the flag, never a value.
 */
export function parseCommandLine(args: readonly string[]): CommandLine {
  const answer = args.find((arg) => arg in answers);
  if (answer !== undefined) {
    return {
      command: answers[answer] ?? "help",
      flags: {},
      interactive: false,
      ok: true,
    };
  }
  // The one flag that is not a boot setting; its place on the line does not matter.
  const interactive = args.includes("--interactive");
  const line = parseWords(args.filter((arg) => arg !== "--interactive"));
  if (!line.ok) {
    return line;
  }
  if (interactive && line.command !== "reset-password") {
    return refuse("--interactive is only for reset-password");
  }
  if (line.command === "set-address") {
    // Refused here, before the data directory or the database is touched.
    if (line.address === undefined) {
      return refuse(
        "set-address needs the public address, as in: raaqeb set-address https://status.raaqeb.dev"
      );
    }
    if (!isOrigin(line.address)) {
      return refuse(
        "set-address takes an origin: the scheme and host only, with no path and no trailing slash, as https://status.raaqeb.dev"
      );
    }
  }
  return { ...line, interactive };
}

/** A line's words and its flags, `--flag value` or `--flag=value`; `kinds` names each flag it takes and whether a value follows. */
export function splitLine(
  args: readonly string[],
  kinds: Readonly<Record<string, "switch" | "value">>
):
  | {
      readonly flags: ReadonlyMap<string, string>;
      readonly ok: true;
      readonly words: readonly string[];
    }
  | { readonly message: string; readonly ok: false } {
  const words: string[] = [];
  const flags = new Map<string, string>();
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    index += 1;
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg : arg.slice(0, equals);
    const kind = Object.hasOwn(kinds, name) ? kinds[name] : undefined;
    if (!kind) {
      return { message: `unknown flag: ${name}`, ok: false };
    }
    if (kind === "switch") {
      flags.set(name, "");
      continue;
    }
    if (equals !== -1) {
      flags.set(name, arg.slice(equals + 1));
      continue;
    }
    const next = args[index];
    if (next === undefined || next.startsWith("--")) {
      return { message: `${name} needs a value`, ok: false };
    }
    flags.set(name, next);
    index += 1;
  }
  return { flags, ok: true, words };
}

const bootFlags = Object.fromEntries(
  Object.keys(flagVariables).map((name) => [name, "value" as const])
);

/** The command and the boot setting flags. */
function parseWords(args: readonly string[]): CommandLine {
  const line = splitLine(args, bootFlags);
  if (!line.ok) {
    return line;
  }
  const flags: BootValues = {};
  for (const [name, value] of line.flags) {
    const variable = flagVariables[name];
    if (variable) {
      flags[variable] = value;
    }
  }
  return commandOf(line.words, flags);
}

/** The command among the words that are not flags, and the one argument set-address takes. */
function commandOf(words: readonly string[], flags: BootValues): CommandLine {
  const [command = "serve", ...rest] = words;
  if (!isCommand(command)) {
    return refuse(`unknown command: ${command}`);
  }
  const takesOne = command === "set-address" || command === "reset-password";
  const [argument, extra] = takesOne ? rest : [undefined, ...rest];
  if (extra !== undefined) {
    return refuse(`unexpected argument after ${command}: ${extra}`);
  }
  if (
    command === "reset-password" &&
    argument !== undefined &&
    !z.email().safeParse(argument).success
  ) {
    return refuse(
      "reset-password takes the email of an operator account, as in: raaqeb reset-password ops@example.com"
    );
  }
  return {
    ...(argument !== undefined &&
      (command === "set-address"
        ? { address: argument }
        : { email: argument })),
    command,
    flags,
    interactive: false,
    ok: true,
  };
}

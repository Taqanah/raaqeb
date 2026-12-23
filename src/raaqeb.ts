/**
 * The binary's entry, built into dist/server/server.js. It imports the server only for a command that
 * needs it: that import costs 80 MB, and Docker's health check runs one every 30 seconds beside it.
 */
import { helpText, parseCommandLine } from "./server/boot/commandline.ts";
import { isClientCommand } from "./server/cli/commandline.ts";
import { error as logError, info as logInfo, reasonOf } from "./server/log.ts";
import { currentVersion } from "./server/release/version.ts";

/** What a command that keeps running hands back: `serve`'s server or a probe, either stopped by a signal. */
interface Stoppable {
  readonly stop: () => Promise<void>;
}

/** Runs one command: what is running, or the exit code when the command ended. Exit code 2 is a command line the entry does not accept. */
export async function runCommand(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  dir: string
): Promise<Stoppable | number> {
  const [word = "", ...rest] = args;
  if (isClientCommand(word)) {
    const { clientCommand } = await import("./server/cli/command.ts");
    return await clientCommand(word, rest, env);
  }
  const line = parseCommandLine(args);
  if (!line.ok) {
    logError(line.message);
    return 2;
  }
  switch (line.command) {
    case "help":
    case "version":
      await Bun.write(
        Bun.stdout,
        `${line.command === "help" ? helpText(currentVersion) : `raaqeb ${currentVersion}`}\n`
      );
      return 0;
    case "health": {
      const { resolveAddress } = await import("./server/boot/settings.ts");
      const { healthCommand, healthUrl } = await import(
        "./server/scheduler/health.ts"
      );
      const address = resolveAddress(line.flags, env);
      if (!address.ok) {
        logError(address.message);
        return 2;
      }
      return await healthCommand(healthUrl(address.host, address.port), fetch);
    }
    case "probe": {
      const { probeCommand } = await import("./server/probes/command.ts");
      return probeCommand(env);
    }
    default: {
      const { main } = await import("./server.ts");
      return await main(args, env, dir);
    }
  }
}

/**
 * The build this entry serves. Compiled, the entry sits at the root of the
 * embedded dist tree; built, it is dist/server/server.js beside the handler;
 * run from the source tree, as tests do, the build is ../dist.
 */
function ownBuildDir(): string {
  if (Bun.isStandaloneExecutable) {
    return import.meta.dir;
  }
  return import.meta.path.endsWith(".ts")
    ? `${import.meta.dir}/../dist`
    : `${import.meta.dir}/..`;
}

/**
 * The signals that stop `serve` cleanly: SIGTERM, a supervisor's and a
 * container's stop, and SIGINT, Ctrl+C, everywhere; SIGHUP only on Windows,
 * where it means the console window closed. Elsewhere a listener would
 * replace the ignore `nohup` hands down, and a logout would stop the server.
 */
export function stopSignals(
  platform: NodeJS.Platform = process.platform
): NodeJS.Signals[] {
  return platform === "win32"
    ? ["SIGTERM", "SIGINT", "SIGHUP"]
    : ["SIGTERM", "SIGINT"];
}

/** Start writes a server function call that failed, a payload it could not read included, as `console.error(error)`: a stack with the install's paths that any stranger can repeat. It becomes one line, as `escaped` in `src/start.ts` makes any other. */
function oneLineServerFnErrors(): void {
  const write = console.error;
  console.error = (...parts: unknown[]) => {
    const [thrown] = parts;
    if (parts.length === 1 && thrown instanceof Error) {
      logError(`a server function failed: ${reasonOf(thrown)}`);
      return;
    }
    // Better Auth's router prints an error not its own as a stack under this mark, after `onAPIError` wrote its line.
    if (parts[0] === "# SERVER_ERROR: ") {
      return;
    }
    write(...parts);
  };
}

if (import.meta.main) {
  oneLineServerFnErrors();
  if (!isClientCommand(Bun.argv[2] ?? "")) {
    const { loadEnvFile } = await import("./server/boot/envfile.ts");
    await loadEnvFile(process.env);
  }
  const result = await runCommand(
    Bun.argv.slice(2),
    process.env,
    ownBuildDir()
  );
  if (typeof result === "number") {
    process.exit(result);
  }
  // Each stop closes the pool and checkpoints the write-ahead log.
  const stop = () => {
    logInfo("stopping");
    result.stop().then(
      () => process.exit(0),
      () => process.exit(1)
    );
  };
  for (const signal of stopSignals()) {
    process.once(signal, stop);
  }
}

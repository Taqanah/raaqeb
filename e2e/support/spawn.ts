/**
 * An install of a test's own: the built server on a free port with a data
 * directory nothing else reads, for a spec that changes what the shared
 * servers must keep (the install language, the account, an email channel)
 * or reads the server's standard error. Not product code.
 */
import { authFor, operatorName } from "@/server/auth/auth.ts";
import { appCode } from "@/server/auth/fixture.ts";
import { confirmApp, setUpApp } from "@/server/auth/second-step.ts";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { publicAddress } from "@/server/settings/address.ts";
import { installLanguage } from "@/server/settings/language.ts";
import {
  type DatabaseLocation,
  openStorage,
  type Storage,
} from "@/server/storage/storage.ts";
import type { Role } from "@/shared/domain/roles.ts";
import type { Locale } from "@/shared/i18n/locale.ts";
import { binary } from "./built.ts";
import { operatorEmail, operatorPassword } from "./servers.ts";

/** Another operator account with a password and a role, made as an accepted invitation makes one; for a seed's `records`. */
export async function seedAccount(
  storage: Storage,
  account: {
    readonly email: string;
    readonly name: string;
    readonly password: string;
    readonly role: Role;
  }
): Promise<void> {
  const auth = await authFor(storage, {
    betterAuthSecrets: undefined,
    installKey: await scratchInstallKey(),
  });
  await auth.api.signUpEmail({
    body: {
      email: account.email,
      name: account.name,
      password: account.password,
    },
  });
  const made = await storage.operatorAccounts.findByEmail(account.email);
  await storage.operatorAccounts.setRole(made?.id ?? "", account.role);
}

/** An account as `seedAccount` makes it, with an authenticator app in force; answers the app's URI, for its codes. */
export async function seedAccountWithApp(
  storage: Storage,
  account: Parameters<typeof seedAccount>[1]
): Promise<string> {
  await seedAccount(storage, account);
  const auth = await authFor(storage, {
    betterAuthSecrets: undefined,
    installKey: await scratchInstallKey(),
  });
  const { email, password } = account;
  const signedIn = await auth.api.signInEmail({
    body: { email, password },
    returnHeaders: true,
  });
  const headers = new Headers({
    cookie: signedIn.headers
      .getSetCookie()
      .map((set) => set.split(";")[0])
      .join("; "),
  });
  const setUp = await setUpApp(auth, headers, { password });
  if (!setUp.ok) {
    throw new Error(setUp.reason);
  }
  await confirmApp(auth, headers, { code: appCode(setUp.uri) });
  return setUp.uri;
}

/** What the install starts with; nothing seeded leaves it in onboarding. */
export interface InstallSeed {
  /** The operator account with the English install's credentials (`operatorEmail`, `operatorPassword`) and the public address at the install's origin, both as onboarding's account screen stores them. */
  readonly account?: boolean;
  /** The clock the records are written by, for a spec whose history lies in the past; unset, the real one. The account and the settings are written by the real one. */
  readonly clock?: () => number;
  /** The install language; unset, the install keeps Arabic, its default. */
  readonly language?: Locale;
  /** False starts the server without `--trusted-proxies`, so the settings page may edit them; every sign-in then spends the one budget of 127.0.0.1. */
  readonly proxyFlag?: boolean;
  /** Writes the spec's own records, such as a monitor and its checks, before the server starts. */
  readonly records?: (
    storage: Storage,
    location: DatabaseLocation
  ) => Promise<void>;
}

/** A running install: its data directory, its origin, and `stop`, which kills the server by its PID, removes its data directory and answers what the server wrote to standard error, a line each. */
export interface Install {
  readonly dataDir: string;
  readonly origin: string;
  readonly stop: () => Promise<string[]>;
}

/** A port nothing listens on now. */
function freePort(): number {
  const probe = Bun.serve({ fetch: () => new Response(""), port: 0 });
  const { port } = probe;
  probe.stop(true);
  return port ?? 0;
}

async function seed(
  dataDir: string,
  origin: string,
  what: InstallSeed
): Promise<void> {
  const opened = await openStorage({
    backend: "sqlite",
    file: `${dataDir}/raaqeb.sqlite`,
  });
  if (!opened.ok) {
    throw new Error(opened.message);
  }
  try {
    if (what.language) {
      await opened.storage.settings.set(installLanguage, what.language);
    }
    if (what.account) {
      // Reset links and subscriber mail carry this origin; without it they carry bare paths.
      await opened.storage.settings.set(publicAddress, origin);
      const auth = await authFor(opened.storage, {
        betterAuthSecrets: undefined,
        installKey: await scratchInstallKey(),
      });
      await auth.api.signUpEmail({
        body: {
          email: operatorEmail,
          name: operatorName,
          password: operatorPassword,
        },
      });
    }
  } finally {
    await opened.storage.close();
  }
  if (what.records) {
    const location = {
      backend: "sqlite",
      file: `${dataDir}/raaqeb.sqlite`,
    } as const;
    const own = await openStorage(location, { now: what.clock });
    if (!own.ok) {
      throw new Error(own.message);
    }
    try {
      await what.records(own.storage, location);
    } finally {
      await own.storage.close();
    }
  }
}

/** Whether a server says it listens before it ends. */
function listens(
  stdout: ReadableStream<Uint8Array<ArrayBuffer>>
): Promise<boolean> {
  return new Promise((resolve) => {
    let said = "";
    // Read to its end, so a full pipe never blocks the server.
    stdout
      .pipeThrough(new TextDecoderStream())
      .pipeTo(
        new WritableStream({
          write: (text) => {
            said += text;
            if (said.includes("raaqeb: listening")) {
              resolve(true);
            }
          },
        })
      )
      .finally(() => resolve(false))
      .catch(() => undefined);
  });
}

/**
 * The peer is 127.0.0.1, a trusted proxy here, so each test's `x-forwarded-for` keys its own
 * sign-in limit. Call `stop` in a `finally` or an `afterAll`.
 */
export async function spawnInstall(what: InstallSeed = {}): Promise<Install> {
  const port = freePort();
  const dataDir = `test-results/spawn-${crypto.randomUUID()}`;
  const origin = `http://127.0.0.1:${port}`;
  await Bun.$`rm -rf ${dataDir} && mkdir -p ${dataDir}`.quiet();
  if (what.account || what.language || what.records) {
    await seed(dataDir, origin, what);
  }
  const server = Bun.spawn(
    [
      ...(binary ? [binary, "serve"] : ["bun", "dist/server/server.js"]),
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--data-dir",
      dataDir,
      ...(what.proxyFlag === false ? [] : ["--trusted-proxies", "127.0.0.1"]),
    ],
    { stderr: "pipe", stdout: "pipe" }
  );
  // Read from the start, so a full pipe never blocks the server.
  const stderr = new Response(server.stderr).text();
  // The server's own word: another process that took the port since would answer a request to it.
  if (!(await listens(server.stdout))) {
    await Bun.$`rm -rf ${dataDir}`.quiet();
    const why = await stderr;
    if (why.includes("cannot listen")) {
      return spawnInstall(what);
    }
    throw new Error(`the install did not start: ${why}`);
  }
  return {
    dataDir,
    origin,
    stop: async () => {
      server.kill();
      await server.exited;
      await Bun.$`rm -rf ${dataDir}`.quiet();
      return (await stderr).split("\n").filter((line) => line !== "");
    },
  };
}

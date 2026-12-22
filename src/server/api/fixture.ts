/**
 * A built install to call the management API on: its server functions exist only in the build. One older
 * than the source is refused as this file loads, so `bun run flip` answers no verdict without the flip.
 */
import { z } from "zod";
import {
  generateInstallKey,
  type InstallKey,
  importInstallKey,
} from "@/server/boot/installkey.ts";
import { installLanguage } from "@/server/settings/language.ts";
import {
  fixtureUrl,
  runSql,
  scratchDatabase,
} from "@/server/storage/fixture.ts";
import { sqliteFileName } from "@/server/storage/sqlite.ts";
import {
  type DatabaseLocation,
  locateDatabase,
  type Storage,
} from "@/server/storage/storage.ts";
import type { main, Running } from "@/server.ts";
import type { Role } from "@/shared/domain/roles.ts";
import { hashApiKey } from "./keys.ts";

const root = `${import.meta.dir}/../../..`;
const entryFile = Bun.file(`${root}/dist/server/main.js`);
const built = (await entryFile.exists()) ? entryFile.lastModified : 0;
for await (const file of new Bun.Glob("src/**/*.{ts,tsx}").scan(root)) {
  if (
    !file.includes(".test.") &&
    Bun.file(`${root}/${file}`).lastModified > built
  ) {
    throw new Error(
      `dist/ is missing or older than ${file}: run \`bun run build\``
    );
  }
}

// The build is the test's parse boundary: its module has no types.
const entry = z.object({
  main: z.custom<typeof main>((value) => typeof value === "function"),
});

export interface BuiltInstall {
  /** The build it runs, a copy of its own. */
  readonly dist: string;
  /** What opens the secrets behind its records. */
  readonly key: InstallKey;
  readonly location: DatabaseLocation;
  readonly running: Running;
  readonly stop: () => Promise<void>;
  readonly storage: Storage;
}

/** A running install in English over a fresh database, with one account, `owner`; `flags` go on its command line. */
export async function startBuiltInstall(
  flags: readonly string[] = []
): Promise<BuiltInstall> {
  const dataDir = (await Bun.$`mktemp -d`.text()).trim();
  // A build beside the tests, as `bun run e2e` makes, empties `dist/` for a moment, and the server
  // loads some of its files at their first use. The copy stays where its packages are found.
  const dist = `${root}/node_modules/.cache/built-${crypto.randomUUID()}`;
  await Bun.$`mkdir -p ${dist} && cp -R ${root}/dist/client ${root}/dist/migrations ${root}/dist/server ${dist}`;
  const scratch = await scratchDatabase();
  // An empty file is an empty database, which a run on Postgres passes by.
  await Bun.write(`${dataDir}/${sqliteFileName}`, "");
  const databaseUrl = fixtureUrl();
  const secretKey = generateInstallKey();
  const { main: start } = entry.parse(await import(`${dist}/server/main.js`));
  const running = await start(
    ["--port", "0", "--data-dir", dataDir, ...flags],
    { DATABASE_URL: databaseUrl, RAAQEB_SECRET_KEY: secretKey },
    dist
  );
  const location = await locateDatabase({ dataDir, databaseUrl });
  const key = await importInstallKey(secretKey);
  if (typeof running === "number" || !(running.storage && location && key)) {
    throw new Error("the install did not start");
  }
  const { storage } = running;
  await runSql(
    location,
    "INSERT INTO auth_user (id, name, email, email_verified, role, created_at, updated_at) VALUES ('owner', 'Amal', 'owner@example.com', 0, 'owner', 1000, 1000)"
  );
  await storage.settings.set(installLanguage, "en");
  return {
    location,
    dist,
    key,
    running,
    stop: async () => {
      await running.stop();
      await scratch.cleanup();
      await Bun.$`rm -rf ${dataDir} ${dist}`.quiet();
    },
    storage,
  };
}

/** A key of the owner's account with this role, an agent's when asked; its id is its secret. */
export async function makeKey(
  storage: Storage,
  role: Role,
  agent = false
): Promise<string> {
  const key = crypto.randomUUID();
  await storage.apiKeys.create({
    accountId: "owner",
    agent,
    createdAt: Date.now(),
    expiresAt: null,
    id: key,
    name: role,
    role,
    tokenHash: hashApiKey(key),
  });
  return key;
}

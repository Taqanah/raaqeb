/**
 * The `.env` file of the working directory, read by the server's own commands. The binary does not load
 * it by itself: a client command runs in project folders, where a planted one could take its key.
 */
// biome-ignore lint/style/noRestrictedImports: Bun has no parser for the format, only its own loading of the file
import { parseEnv } from "node:util";

type Values = Readonly<Record<string, string | undefined>>;

const dollar = /\\\$|\$\{(\w+)\}|\$(\w+)/g;

/** The file's values the environment does not hold, a `$NAME` in one filled in and `\$` a plain `$`, as Bun reads them. */
export function envFileValues(
  text: string,
  env: Values
): Record<string, string> {
  const values = new Map<string, string>();
  for (const [name, value] of Object.entries(parseEnv(text))) {
    if (value !== undefined && env[name] === undefined) {
      values.set(
        name,
        value.replaceAll(dollar, (_, braced?: string, bare?: string) => {
          const named = braced ?? bare;
          return named === undefined
            ? "$"
            : (env[named] ?? values.get(named) ?? "");
        })
      );
    }
  }
  return Object.fromEntries(values);
}

/** The environment with the file's values added; no file adds none. */
export async function loadEnvFile(
  env: Record<string, string | undefined>
): Promise<void> {
  const text = await Bun.file(".env")
    .text()
    .catch(() => "");
  Object.assign(env, envFileValues(text, env));
}

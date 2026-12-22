/**
 * What the checks that run containers share. An image is tested only when its label names this
 * checkout's commit: on a machine with several checkouts, a pass on another's image would go unseen.
 */
import type { Page } from "@playwright/test";
import { z } from "zod";
import {
  buildName,
  buildTag,
  type Checkout,
  releaseVersion,
  thisCheckout,
} from "./package.ts";

export interface Image {
  readonly id: string;
  readonly name: string;
  /** The commit its label names, `-dirty` when it was built from a tree with changes, or empty without a label. */
  readonly revision: string;
  readonly version: string;
}

/** A port nothing listens on, from the kernel. */
export function freePort(): number {
  const held = Bun.serve({ fetch: () => new Response(), port: 0 });
  const { port } = held;
  held.stop(true);
  return port ?? 0;
}

/** Runs a command and answers its exit code and output, never throwing. */
export async function run(
  command: string[]
): Promise<{ code: number; output: string }> {
  const child = Bun.spawn(command, { stderr: "pipe", stdout: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, output: stdout + stderr };
}

export async function must(command: string[]): Promise<string> {
  const { code, output } = await run(command);
  if (code !== 0) {
    throw new Error(`${command.join(" ")} exited ${code}: ${output}`);
  }
  return output.trim();
}

/** Polls until the check answers true, or throws naming what never happened. */
export async function until(
  what: string,
  check: () => Promise<boolean>,
  timeoutMs = 60_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // biome-ignore lint/performance/noAwaitInLoops: polling, one attempt at a time
    if (await check().catch(() => false)) {
      return;
    }
    await Bun.sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

export async function expectPath(page: Page, path: string): Promise<void> {
  await until(`the page at ${path}`, () =>
    Promise.resolve(new URL(page.url()).pathname === path)
  );
}

const inspected = z.object({
  // Docker leaves the labels out of an image that carries none.
  Config: z.object({ Labels: z.record(z.string(), z.string()).nullish() }),
  Id: z.string(),
});

/** The image Docker holds under a name; one from a registry is pulled first when it holds none. */
export async function inspectImage(name: string): Promise<Image> {
  const inspect = ["docker", "image", "inspect", "--format={{json .}}", name];
  if ((await run(inspect)).code !== 0) {
    if (name.startsWith(`${buildName}:`)) {
      throw new Error(`Docker holds no ${name}: run bun run image`);
    }
    await must(["docker", "pull", "--quiet", name]);
  }
  const { Config, Id } = inspected.parse(JSON.parse(await must(inspect)));
  const label = (key: string) =>
    Config.Labels?.[`org.opencontainers.image.${key}`] ?? "";
  return {
    id: Id,
    name,
    revision: label("revision"),
    version: label("version"),
  };
}

/** Why an image does not stand for this checkout, or nothing when it does. */
export function imageRefusal(
  name: string,
  revision: string | undefined,
  checkout: Checkout
): string | undefined {
  const rest = `run bun run image, or pass --any-revision to test ${name} as it is`;
  if (checkout.dirty) {
    return `this checkout has uncommitted changes, which no image can be shown to hold: commit them and ${rest}`;
  }
  if (revision !== checkout.revision) {
    return `${name} was built from ${revision || "a commit it does not name"}, not from this checkout's ${checkout.revision}: ${rest}`;
  }
}

/** The image a check tests: the one its arguments name, else this checkout's own build. */
export async function imageToTest(
  named: string | undefined,
  args: readonly string[]
): Promise<Image> {
  const checkout = await thisCheckout();
  const manifest = Bun.file(`${import.meta.dir}/../package.json`);
  const name =
    named ?? buildTag(releaseVersion(await manifest.json()), checkout);
  if (args.includes("--any-revision")) {
    return await inspectImage(name);
  }
  const image = checkout.dirty ? undefined : await inspectImage(name);
  const refusal = imageRefusal(name, image?.revision, checkout);
  if (image === undefined || refusal !== undefined) {
    throw new Error(refusal);
  }
  return image;
}

/** A check's last line: how it ended, and the commit of the image it tested. */
export function verdict(check: string, passed: boolean, image: Image): string {
  return `${check}: ${passed ? "passed" : "failed"} at revision ${image.revision || "unknown"}\n`;
}

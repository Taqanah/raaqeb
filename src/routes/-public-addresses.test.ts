/**
 * Every address a stranger can ask for with a token or an id in it, sent one that is too long or
 * malformed: a wrong address is the caller's, never a server error. It calls the built install, as
 * -api.test.ts does.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type BuiltInstall, startBuiltInstall } from "@/server/api/fixture.ts";
import { publish } from "@/server/pages/fixture.ts";
import { createPage } from "@/server/pages/pages.ts";
import type { Storage } from "@/server/storage/storage.ts";
import {
  type MonitorInput,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";

let install: BuiltInstall;
let storage: Storage;
/** What each path parameter is while another one is under test: a published page's, else an id no record has. */
let sound: Readonly<Record<string, string>> = {};

beforeAll(async () => {
  install = await startBuiltInstall(["--trusted-proxies", "127.0.0.1/32"]);
  ({ storage } = install);
  const made = await createPage(storage, {
    locale: "en",
    slug: "open",
    title: "Example status",
  });
  if (!made.ok) {
    throw new Error("the page was not made");
  }
  await publish(storage, made.page.id);
  sound = { pageId: made.page.id, slug: "open" };
});
afterAll(() => install?.stop());

let asked = 0;
/** One request from a client of its own, so no rate rule answers in the route's place. */
function ask(path: string, init: RequestInit = {}): Promise<Response> {
  asked += 1;
  return fetch(`${install.running.server.url.origin}${path}`, {
    ...init,
    headers: {
      "x-forwarded-for": `10.0.${Math.floor(asked / 250)}.${(asked % 250) + 1}`,
      ...init.headers,
    },
  });
}

const parameter = /\$(\w+)/g;
const outside = /^admin|\.test\./;
const ending = /(?:\/index)?\.tsx?$/;

// Every route file outside the admin area and the management API with a parameter in its address.
const files = await Array.fromAsync(
  new Bun.Glob("**/*.{ts,tsx}").scan({ cwd: import.meta.dir })
);
const routes = files
  .filter((file) => !outside.test(file) && file.search(parameter) >= 0)
  .map(
    (file) =>
      `/${file
        .replace(ending, "")
        .replace("{-$locale}/", "")
        .replaceAll("[.]", ".")
        .replace("api/pages/$id", "api/pages/$pageId")}`
  )
  .toSorted((a, b) => a.localeCompare(b));

describe("a token or an id a stranger puts in an address", () => {
  const wrong = [
    ["too long", "a".repeat(600)],
    ["with a NUL in it", "a%00b"],
    ["with a broken escape", "a%zzb"],
  ] as const;
  for (const route of routes) {
    const parameters = [...route.matchAll(parameter)].map(([, name]) => name);
    for (const tried of parameters) {
      for (const [how, value] of wrong) {
        test(`${route} refuses a ${tried} ${how}`, async () => {
          const path = route.replaceAll(parameter, (_, name: string) =>
            name === tried ? value : (sound[name] ?? "made-up")
          );
          for (const method of ["GET", "POST"]) {
            // biome-ignore lint/performance/noAwaitInLoops: one request at a time, so none is told to wait
            const { status } = await ask(path, { method });
            expect(status, `${method} ${status}`).toBeWithin(400, 500);
            expect(status).not.toBe(429);
          }
        });
      }
    }
  }

  test("a reset link with a token too long to be one is a link that is not open", async () => {
    for (const length of [512, 513, 4000]) {
      // biome-ignore lint/performance/noAwaitInLoops: one request at a time, so none is told to wait
      const page = await ask(`/reset-password?token=${"a".repeat(length)}`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('data-slot="reset-link-invalid"');
    }
  });

  test("an invitation link with a token too long to be one is a link that is not open", async () => {
    const page = await ask(`/invitation?token=${"a".repeat(4000)}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('data-slot="invitation-closed"');
  });

  /** A monitor called at its own address, and the token in it. */
  async function called(config: MonitorInput["config"]) {
    const { id } = await storage.monitors.create({
      channels: [],
      config,
      events: [...monitorEventKinds],
      intervalMs: 60_000,
      name: "Backup",
      retries: 0,
      tags: [],
      timeoutMs: 1000,
    });
    return { id, token: (await storage.monitors.heartbeatTokenOf(id)) ?? "" };
  }

  test("a job's heartbeat with a NUL in its message is stored, the failed one with the rest of its words", async () => {
    const { id, token } = await called({
      graceMs: 60_000,
      schedule: { everyMs: 300_000, kind: "every" },
      type: "heartbeat",
    });
    const url = `/api/heartbeat/${token}`;
    expect((await ask(`${url}?message=done%00`)).status).toBe(200);
    expect((await ask(`${url}/fail?message=disk%00full`)).status).toBe(200);
    const recent = await storage.heartbeats.recent(id, 10);
    expect(recent.map((each) => each.failure?.message)).toEqual([
      "disk full",
      undefined,
    ]);
  });

  test("an alerting tool's call with a NUL in its query opens the alert", async () => {
    const { id, token } = await called({
      downValues: ["open"],
      messagePaths: [],
      statePath: "state",
      type: "webhook",
      upValues: ["closed"],
    });
    const answer = await ask(`/api/webhook/${token}?from=a%00b`, {
      body: JSON.stringify({ state: "open" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(answer.status).toBe(200);
    expect(await storage.alerts.first(id)).toBeDefined();
  });

  test("the management API answers for its own addresses, a NUL in one included", async () => {
    const answer = await ask("/api/v1/monitors/a%00b");
    expect(answer.status).toBe(404);
    expect(await answer.json()).toEqual({ reason: "not_found" });
  });

  test.each(["/reset-password", "/invitation", "/sign-in"])(
    "%s refuses a search with a NUL in it",
    async (path) => {
      expect((await ask(`${path}?token=a%00b`)).status).toBe(400);
    }
  );

  test.each(["a".repeat(4000), "a\u0000b", ""])(
    "a password reset posted with a made-up token is an invalid link",
    async (token) => {
      const answer = await ask("/api/auth/reset-password", {
        body: JSON.stringify({ newPassword: "correct horse battery", token }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      expect(answer.status).toBe(400);
      expect(await answer.json()).toMatchObject({ code: "INVALID_TOKEN" });
    }
  );
});

import { afterEach, expect, spyOn, test } from "bun:test";
import {
  authWithOperator,
  cookiesOf,
  type Scratch,
  scratchStorage,
  signIn,
  testSecrets,
} from "@/server/auth/fixture.ts";
import { site } from "@/server/pages/fixture.ts";
import { runSql } from "@/server/storage/fixture.ts";
import { Route as exportRoute } from "./admin/export.ts";
import { Route as historyRoute } from "./admin/monitors/$id/history[.]jsonl[.]zst.ts";

let scratch: Scratch | undefined;

afterEach(async () => {
  await scratch?.cleanup();
  scratch = undefined;
});

/** What a route answers a signed-in operator whose browser came over https to a proxy, which asks Raaqeb over http. */
async function answered(
  route: typeof exportRoute | typeof historyRoute,
  install: Scratch,
  path: string
): Promise<Response> {
  const auth = await authWithOperator(install.storage);
  const cookie = cookiesOf(await signIn(auth));
  const handlers: unknown = route.options.server?.handlers;
  const get: unknown =
    typeof handlers === "object" && handlers !== null
      ? Reflect.get(handlers, "GET")
      : undefined;
  if (typeof get !== "function") {
    throw new Error("the route answers no GET");
  }
  const answer: unknown = await Reflect.apply(get, undefined, [
    {
      context: {
        boot: { ...install.boot, betterAuthSecrets: testSecrets },
        holdOpen: () => undefined,
        storage: install.storage,
      },
      params: { id: "gone" },
      request: new Request(`http://raaqeb.test${path}`, {
        headers: { cookie, "x-forwarded-proto": "https" },
      }),
    },
  ]);
  if (!(answer instanceof Response)) {
    throw new Error("the route answered no response");
  }
  return answer;
}

test("an export refused behind a proxy: back to its page on the address the browser is at", async () => {
  scratch = await scratchStorage();
  // Credentials this install's key cannot open.
  const { id } = await scratch.storage.monitors.create(site, "1.sealed");
  const answer = await answered(exportRoute, scratch, "/admin/export");
  expect(answer.status).toBe(303);
  expect(answer.headers.get("location")).toBe(
    `/admin/settings/export?refused=unreadable&record=${id}`
  );
});

test("a scripted export while a monitor cannot be read: a header counts it and the log names it", async () => {
  scratch = await scratchStorage();
  const { location, storage } = scratch;
  await storage.monitors.create({ ...site, name: "Shop" });
  await runSql(location, "UPDATE monitors SET config = '{'");
  await storage.monitors.create(site);
  const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const answer = await answered(exportRoute, scratch, "/admin/export");
    expect(answer.status).toBe(200);
    expect(answer.headers.get("raaqeb-left-out")).toBe("1");
    const lines = stderr.mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => line.includes("Shop"))).toHaveLength(1);
    await answer.body?.cancel();
  } finally {
    stderr.mockRestore();
  }
});

test("a scripted export of monitors that can all be read: no header of any left out", async () => {
  scratch = await scratchStorage();
  await scratch.storage.monitors.create(site);
  const answer = await answered(exportRoute, scratch, "/admin/export");
  expect(answer.status).toBe(200);
  expect(answer.headers.has("raaqeb-left-out")).toBe(false);
  await answer.body?.cancel();
});

test("a history refused behind a proxy: back to the monitor on the address the browser is at", async () => {
  scratch = await scratchStorage();
  const answer = await answered(
    historyRoute,
    scratch,
    "/admin/monitors/gone/history.jsonl.zst?range=7d"
  );
  expect(answer.status).toBe(303);
  expect(answer.headers.get("location")).toBe(
    "/admin/monitors/gone?range=7d&refused=not_found"
  );
});

import { afterEach, expect, test } from "bun:test";
import {
  authWithOperator,
  cookiesOf,
  type Scratch,
  scratchStorage,
  signIn,
  testSecrets,
} from "@/server/auth/fixture.ts";
import { site } from "@/server/pages/fixture.ts";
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

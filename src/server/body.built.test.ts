/**
 * Calls to the built install's server functions, as a browser's body reaches them: written the way
 * Start's client writes one, an object it meets again as `t: 4` and the `i` of the first.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isCall } from "@/start.ts";
import { type BuiltInstall, startBuiltInstall } from "./api/fixture.ts";

let install: BuiltInstall;
beforeAll(async () => {
  install = await startBuiltInstall();
});
afterAll(() => install?.stop());

const list = (id: number, items: unknown[]) => ({
  a: items,
  i: id,
  o: 0,
  t: 9,
});
const again = (id: number, times: number) =>
  new Array(times).fill({ i: id, t: 4 });
const text = (value: string) => ({ s: value, t: 1 });

/** The call of a function with this value as its input, and what the JSON holds besides. */
const callOf = (data: unknown, beside: object = {}) =>
  JSON.stringify({
    ...beside,
    f: 63,
    m: [1, 2],
    t: { i: 0, o: 0, p: { k: ["data"], v: [data] }, t: 10 },
  });

/** Whether a call is refused for what it holds. With no session, one that is taken is then sent to sign in. */
async function refused(
  body: string,
  { get = false, name = "routes.-pages--savePageFn" } = {}
): Promise<boolean> {
  const url = new URL(`/_serverFn/${name}`, install.running.server.url);
  if (get) {
    url.searchParams.set("payload", body);
  }
  const response = await fetch(url, {
    ...(get ? {} : { body, method: "POST" }),
    headers: {
      "content-type": "application/json",
      "sec-fetch-site": "same-origin",
      "x-tsr-serverfn": "true",
    },
    redirect: "manual",
  });
  await response.text();
  expect(response.status).toBeOneOf([200, 307, 413]);
  return response.status === 413;
}

describe("a server function's call", () => {
  test("a list named a few times is taken, and named three hundred times is refused", async () => {
    const ids = list(1, new Array(300).fill(text("a")));
    expect(await refused(callOf(list(2, [ids, ...again(1, 5)])))).toBe(false);
    expect(await refused(callOf(list(2, [ids, ...again(1, 300)])))).toBe(true);
  });

  test("fifty thousand entries are taken, and one more is refused", async () => {
    // A thousand numbers reached 49 times, in a list of 49 and the rest.
    const holding = (rest: number) =>
      callOf(
        list(2, [
          list(1, new Array(1000).fill(0)),
          ...again(1, 48),
          ...new Array(rest).fill(0),
        ])
      );
    expect(await refused(holding(951))).toBe(false);
    expect(await refused(holding(952))).toBe(true);
  });

  test("a call that holds objects keyed by a number is refused, and by a word is taken", async () => {
    const anyone = { name: "routes.-subscriptions--subscribeFn" };
    const beside = (key: string) => ({
      pad: new Array(100).fill({ [key]: 1 }),
    });
    const savePage = (key: string) => refused(callOf(text("a"), beside(key)));
    expect(await savePage("x99")).toBe(false);
    expect(await savePage("999")).toBe(true);
    expect(await refused(callOf(text("a"), beside("999")), anyone)).toBe(true);
  });

  test("a call that holds itself, once or twice, is refused", async () => {
    expect(await refused(callOf(list(1, again(1, 1))))).toBe(true);
    expect(await refused(callOf(list(1, again(1, 2))))).toBe(true);
  });

  test("a call that hides a list behind another of its id is refused as without it", async () => {
    const ids = list(1, new Array(300).fill(text("a")));
    const long = [ids, ...again(1, 300)];
    const decoy = { i: 1 };
    const marked = { ...text("a"), i: 1 };
    expect(await refused(callOf(list(2, long), { decoy }))).toBe(true);
    expect(await refused(callOf(list(2, [marked, ...long])))).toBe(true);
    expect(await refused(callOf(list(1, again(1, 1)), { decoy }))).toBe(true);
    const deep = [[[[[decoy]]]]];
    expect(await refused(callOf(list(2, long), { deep }))).toBe(true);
  });

  test("a list of holes named again counts each hole", async () => {
    const holes = list(1, new Array(1000).fill(0));
    expect(await refused(callOf(list(2, [holes, ...again(1, 100)])))).toBe(
      true
    );
  });

  test("a list that declares a length far above its items is taken for its items", async () => {
    const declared = { ...list(1, []), l: 1_000_000_000 };
    expect(await refused(callOf(declared))).toBe(false);
  });

  test("a call is refused whichever function it is for, by GET or by POST, with no session", async () => {
    const endless = callOf(list(1, again(1, 1)));
    const name = "routes.-monitors--readMonitorFormFn";
    expect(await refused(endless, { get: true, name })).toBe(true);
    const anyone = "routes.-subscriptions--subscribeFn";
    expect(await refused(endless, { name: anyone })).toBe(true);
  });

  test("a call nested too deep, one that holds too much, and one that is both: each refused with one answer", async () => {
    const answer = async (body: string) => {
      const response = await fetch(
        new URL(
          "/_serverFn/routes.-pages--savePageFn",
          install.running.server.url
        ),
        {
          body,
          headers: {
            "content-type": "application/json",
            "sec-fetch-site": "same-origin",
            "x-tsr-serverfn": "true",
          },
          method: "POST",
        }
      );
      return [response.status, await response.text()];
    };
    const deep = JSON.parse(`${"[".repeat(101)}${"]".repeat(101)}`);
    const endless = list(1, again(1, 1));
    // The entry judges the nesting before the handler counts what a call holds.
    expect(await answer(callOf(0, { deep }))).toEqual([400, "Bad Request"]);
    expect(await answer(callOf(endless, { deep }))).toEqual([
      400,
      "Bad Request",
    ]);
    const [status, refusal] = await answer(callOf(endless));
    expect(status).toBe(413);
    expect(refusal).not.toContain("Bad Request");
  });

  test("an address is a call to the entry exactly where it is one to the count", async () => {
    const id = "routes.-pages--savePageFn";
    const spellings = [
      "_serverFn/",
      "%5FserverFn/",
      "_SERVERFN/",
      "_serverFn%2F",
    ];
    const answers = spellings.map(async (base) => {
      const url = new URL(`/${base}${id}`, install.running.server.url).href;
      const { status } = await fetch(url, {
        body: callOf(list(1, again(1, 1))),
        headers: {
          "content-type": "application/json",
          "sec-fetch-site": "same-origin",
          "x-tsr-serverfn": "true",
        },
        method: "POST",
      });
      return [base, status, isCall(url)];
    });
    expect(await Promise.all(answers)).toEqual([
      ["_serverFn/", 413, true],
      ["%5FserverFn/", 404, false],
      ["_SERVERFN/", 404, false],
      ["_serverFn%2F", 404, false],
    ]);
  });
});

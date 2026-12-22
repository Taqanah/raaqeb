import { describe, expect, test } from "bun:test";
import { managementOperations } from "@/shared/api/management.ts";
import {
  bodyItemsMax,
  itemsIn,
  matchOperation,
  pageOfList,
  refusal,
  statusOf,
  unstorableIn,
} from "./answer.ts";

const templateParameter = /\{(\w+)\}/g;

describe("which operation a request names", () => {
  test("every operation of the table is found at its own method and path, with its parameters", () => {
    for (const [name, operation] of Object.entries(managementOperations)) {
      const path = operation.path.replaceAll(
        templateParameter,
        (_, parameter: string) => `the-${parameter}`
      );
      const params = Object.fromEntries(
        [...operation.path.matchAll(templateParameter)].map(
          ([, parameter = ""]) => [parameter, `the-${parameter}`]
        )
      );
      const found: unknown = matchOperation(
        operation.method.toUpperCase(),
        path
      );
      expect(found).toEqual({
        name,
        ok: true,
        params,
      });
    }
  });

  test("is found whatever the path's case and with a trailing slash, as the router matches it", () => {
    expect(matchOperation("GET", "/API/V1/Monitors/")).toEqual({
      name: "listMonitors",
      ok: true,
      params: {},
    });
  });

  test("a parameter is read decoded", () => {
    expect(
      matchOperation("POST", "/api/v1/groups/Web%20site/monitors")
    ).toEqual({
      name: "addToGroup",
      ok: true,
      params: { groupName: "Web site" },
    });
  });

  test("a parameter's case is kept as sent", () => {
    expect(matchOperation("GET", "/api/v1/monitors/AbC")).toMatchObject({
      params: { monitorId: "AbC" },
    });
  });

  test("a path no operation has is not found", () => {
    for (const path of [
      "/api/v1/",
      "/api/v1/nothing",
      "/api/v1/monitors/a/b/c",
      "/api/v1/monitors//pause",
    ]) {
      expect(matchOperation("GET", path)).toEqual({
        ok: false,
        reason: "not_found",
      });
    }
  });

  test("a method the path does not take names the ones it does", () => {
    expect(matchOperation("PATCH", "/api/v1/monitors/a")).toEqual({
      allow: ["DELETE", "GET", "PUT"],
      ok: false,
      reason: "method_not_allowed",
    });
    expect(matchOperation("DELETE", "/api/v1/monitors")).toEqual({
      allow: ["GET", "POST"],
      ok: false,
      reason: "method_not_allowed",
    });
  });
});

describe("a body's items, counted before it is parsed", () => {
  const count = (body: unknown) => itemsIn(JSON.stringify(body), 100);

  test("a body's items are the entries of its lists and its objects, whatever its texts hold", () => {
    expect(count(1)).toBe(0);
    expect(count({ name: "a, [b], {c}" })).toBe(1);
    expect(count({ name: 'a \\ "b, c"', tags: ["x", "y"] })).toBe(4);
    expect(count([[], {}, [1, 2]])).toBe(5);
    expect(count([{}, {}, {}])).toBe(3);
    expect(itemsIn("[ [ ] , { \n } ]", 100)).toBe(2);
    // A quote inside a text, after an even and an odd number of characters, and a backslash that ends one.
    expect(count(['"', ",,"])).toBe(2);
    expect(count(['a"', ",,"])).toBe(2);
    expect(count(["\\", ",,"])).toBe(2);
  });

  test("a count of items stops at the first past the most asked about", () => {
    expect(itemsIn("[".repeat(1000), 10)).toBe(11);
    expect(itemsIn(`[${"1,".repeat(1000)}`, 10)).toBe(11);
  });

  test("a text that never ends holds no items", () => {
    expect(itemsIn('["a,,,,', 10)).toBe(1);
  });
});

describe("a text of a body that no database stores alike", () => {
  const place = (body: unknown) => unstorableIn(body)?.path;

  test("a NUL or half of a character is named where it sits", () => {
    expect(place({ name: "a\0" })).toEqual(["name"]);
    expect(place({ tags: ["fine 🟢", "\ud83d"] })).toEqual(["tags", 1]);
    expect(place({ title: { en: "\udfe2" } })).toEqual(["title", "en"]);
  });

  test("a map whose key holds one is named itself", () => {
    expect(place({ values: { "a\0": "b" } })).toEqual(["values"]);
  });

  test("whole texts, numbers and nothing are not named", () => {
    expect(place([1, null, true, "سطر\nوآخر 👩‍💻"])).toBeUndefined();
    expect(place(undefined)).toBeUndefined();
  });

  test("the deepest body that is parsed is walked to its end, and its place cut to ten parts", () => {
    const deep = `${"[".repeat(bodyItemsMax)}"\\u0000"${"]".repeat(bodyItemsMax)}`;
    expect(place(JSON.parse(deep))).toEqual(new Array(10).fill(0));
  });

  test("a key longer than any input has ends the place before it", () => {
    const held = { ["k".repeat(100)]: { ["k".repeat(101)]: "\0" } };
    expect(place({ values: held })).toEqual(["values", "k".repeat(100)]);
  });
});

describe("a refusal's status", () => {
  test("follows its reason, and any other refusal of a record's state is a conflict", () => {
    expect(
      Object.fromEntries(
        [
          "malformed",
          "unauthenticated",
          "forbidden",
          "second_step",
          "not_found",
          "not_allowed",
          "method_not_allowed",
          "invalid",
          "rate_limited",
          "corrupt",
          "unavailable",
          "slug_taken",
          "changed",
          "resolved",
          "paused",
        ].map((reason) => [reason, statusOf(reason)])
      )
    ).toEqual({
      changed: 409,
      corrupt: 500,
      forbidden: 403,
      invalid: 422,
      malformed: 400,
      method_not_allowed: 405,
      not_allowed: 403,
      not_found: 404,
      paused: 409,
      rate_limited: 429,
      resolved: 409,
      second_step: 403,
      slug_taken: 409,
      unauthenticated: 401,
      unavailable: 503,
    });
  });
});

describe("a refusal's answer", () => {
  test("is the reason as JSON at its status, never cached", async () => {
    const answer = refusal({ id: "m1", reason: "corrupt" });
    expect(answer.status).toBe(500);
    expect(answer.headers.get("content-type")).toContain("application/json");
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(await answer.json()).toEqual({ id: "m1", reason: "corrupt" });
  });

  test("names the Bearer scheme when the key is missing or wrong", () => {
    expect(
      refusal({ reason: "unauthenticated" }).headers.get("www-authenticate")
    ).toBe("Bearer");
    expect(
      refusal({ reason: "forbidden" }).headers.get("www-authenticate")
    ).toBeNull();
  });

  test("carries the headers it is given, such as when to try again", () => {
    expect(
      refusal({ reason: "rate_limited" }, { "retry-after": "3" }).headers.get(
        "retry-after"
      )
    ).toBe("3");
  });
});

describe("one page of a list", () => {
  const items = ["a", "b", "c", "d", "e"];

  test("is the records from the offset, as many as the limit, with the whole list's count", () => {
    expect(pageOfList(items, { limit: 2, offset: 1 })).toEqual({
      items: ["b", "c"],
      limit: 2,
      offset: 1,
      total: 5,
    });
  });

  test("past the end is empty, and the last page holds what is left", () => {
    expect(pageOfList(items, { limit: 2, offset: 4 }).items).toEqual(["e"]);
    expect(pageOfList(items, { limit: 2, offset: 9 }).items).toEqual([]);
  });
});

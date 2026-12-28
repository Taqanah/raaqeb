import { describe, expect, test } from "bun:test";
import { entriesIn, itemsIn, jsonOf } from "./body.ts";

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

  test("a key of digits, however it is written, counts for the room its number reserves", () => {
    expect(itemsIn('{"999":1}', 10_000)).toBe(1000);
    expect(itemsIn('[{"9" : 1}, {"\\u0039\\u0039\\u0039":1}]', 10_000)).toBe(
      1012
    );
    // No room is reserved for a longer number, a word, or digits that are a value.
    expect(count({ 1000: "999", x99: ["99"] })).toBe(3);
    expect(itemsIn('{"\\\\u0039":"9\\":"}', 100)).toBe(1);
  });

  test("a text that never ends holds no items", () => {
    expect(itemsIn('["a,,,,', 10)).toBe(1);
  });
});

test("a body of exactly the most items is read, and one more is too many", () => {
  expect(jsonOf("[1,2,3]", 3)).toEqual({ body: [1, 2, 3], ok: true });
  expect(jsonOf("[1,2,3,4]", 3)).toEqual({ ok: false, reason: "too_many" });
});

describe("the entries a schema reads in a decoded value", () => {
  test("a list's items and an object's keys and values are entries, and a value alone is none", () => {
    expect(entriesIn(undefined, 100)).toBe(0);
    expect(entriesIn("a", 100)).toBe(0);
    expect(entriesIn(["a", 1, null], 100)).toBe(3);
    expect(entriesIn({ ids: ["a", "b"], name: "x" }, 100)).toBe(6);
  });

  test("a list's holes are entries, since a schema reads each", () => {
    expect(entriesIn(new Array(7), 100)).toBe(7);
  });

  test("an object is counted each time it is reached", () => {
    const shared = ["a", "b", "c"];
    expect(entriesIn([shared, shared, shared], 100)).toBe(12);
  });

  test("a long text or key is one more entry for each two hundred characters", () => {
    const long = "a".repeat(1000);
    expect(entriesIn([long, long], 100)).toBe(12);
    expect(entriesIn({ [long]: 1 }, 100)).toBe(7);
  });

  test("a value that holds itself ends past the most asked about", () => {
    const self: unknown[] = [];
    self.push(self, self);
    expect(entriesIn(self, 50_000)).toBeGreaterThan(50_000);
  });
});

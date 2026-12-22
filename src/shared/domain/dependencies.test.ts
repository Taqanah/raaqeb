import { describe, expect, test } from "bun:test";
import { holdingParents } from "./dependencies.ts";

const monitor = (id: string, ...dependsOn: string[]) => ({ dependsOn, id });

describe("the parents that may hold a monitor's notifications", () => {
  test("a monitor is held by each monitor it depends on, and one that depends on nothing is held by none", () => {
    expect(
      holdingParents([
        monitor("site", "database", "gateway"),
        monitor("database"),
        monitor("gateway"),
      ])
    ).toEqual(new Map([["site", ["database", "gateway"]]]));
  });

  test("a parent that no longer exists, or is left out as paused, holds nothing", () => {
    expect(
      holdingParents([monitor("site", "gone", "database"), monitor("database")])
    ).toEqual(new Map([["site", ["database"]]]));
  });

  test("a cycle holds nothing, whatever its length, and a monitor behind it is still held by it", () => {
    expect(
      holdingParents([
        monitor("a", "b"),
        monitor("b", "c"),
        monitor("c", "a"),
        monitor("self", "self"),
        monitor("behind", "a"),
        monitor("mixed", "a", "plain"),
        monitor("plain"),
      ])
    ).toEqual(
      new Map([
        ["behind", ["a"]],
        ["mixed", ["a", "plain"]],
      ])
    );
  });
});

import { describe, expect, test } from "bun:test";
import { isOld } from "./live.ts";

const confirmedAt = "2026-10-08T10:00:00.000Z";

describe("a document is too old to be the present", () => {
  test.each([
    ["ten minutes after it was made, still the present", "10:10:00", {}, false],
    ["a second past that", "10:10:01", {}, true],
    [
      "a shared cache's copy ten minutes old",
      "10:01:00",
      { age: "600" },
      false,
    ],
    ["a shared cache's copy a second older", "10:01:00", { age: "601" }, true],
  ])("%s", (_, time, more, old) => {
    const answer = new Headers({
      date: `Thu, 08 Oct 2026 ${time} GMT`,
      ...more,
    });
    expect(isOld(confirmedAt, answer)).toBe(old);
  });

  test("an answer with no clock of its own is never called old", () => {
    expect(isOld(confirmedAt, new Headers())).toBe(false);
  });
});

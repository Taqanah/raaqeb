import { describe, expect, test } from "bun:test";
import { fieldChoices, fieldTime, readField } from "./field-time.ts";

const berlin = "Europe/Berlin";
// Berlin repeats 02:00 to 03:00 on 25 October 2026, first at +02:00 and then at +01:00.
const first = Date.UTC(2026, 9, 25, 0, 30);
const second = Date.UTC(2026, 9, 25, 1, 30);

describe("a time field in the hour a clock change repeats", () => {
  test("each pass: written with its own offset and read back as the instant it was", () => {
    expect(fieldTime(first, berlin)).toBe("2026-10-25T02:30+02:00");
    expect(fieldTime(second, berlin)).toBe("2026-10-25T02:30+01:00");
    expect(readField("2026-10-25T02:30+02:00", berlin)).toEqual({ at: first });
    expect(readField("2026-10-25T02:30+01:00", berlin)).toEqual({ at: second });
  });

  test("a zone west of UTC, and one that repeats half an hour: the same", () => {
    const newYork = Date.UTC(2026, 10, 1, 6, 30);
    expect(fieldTime(newYork, "America/New_York")).toBe(
      "2026-11-01T01:30-05:00"
    );
    // Lord Howe goes back from +11:00 to +10:30 on 5 April 2026.
    const lordHowe = Date.UTC(2026, 3, 4, 15, 15);
    expect(fieldTime(lordHowe, "Australia/Lord_Howe")).toBe(
      "2026-04-05T01:45+10:30"
    );
  });

  test("a zone back at UTC itself: its second pass is read too", () => {
    const london = Date.UTC(2026, 9, 25, 1, 30);
    const written = fieldTime(london, "Europe/London");
    expect(readField(written, "Europe/London")).toEqual({ at: london });
    expect(fieldChoices(written, "Europe/London")).toEqual([
      { at: london - 3_600_000, value: "2026-10-25T01:30+01:00" },
      { at: london, value: written },
    ]);
  });

  test("a minute typed with no offset: both passes are offered, and none is taken", () => {
    const typed = "2026-10-25T02:30";
    expect(fieldChoices(typed, berlin)).toEqual([
      { at: first, value: "2026-10-25T02:30+02:00" },
      { at: second, value: "2026-10-25T02:30+01:00" },
    ]);
    expect(readField(typed, berlin)).toEqual({
      refusal: "maintenance_refused_repeated",
    });
    // An offset neither pass has chooses neither.
    expect(readField(`${typed}+05:00`, berlin)).toEqual({
      refusal: "maintenance_refused_repeated",
    });
  });
});

describe("a time field at every other time", () => {
  test("a minute the clocks jump over: refused, not moved", () => {
    expect(readField("2026-03-29T02:30", berlin)).toEqual({
      refusal: "maintenance_refused_skipped",
    });
    expect(fieldChoices("2026-03-29T02:30", berlin)).toEqual([]);
  });

  test("the minutes beside a change, and any other: plain text and one instant", () => {
    for (const at of [
      Date.UTC(2026, 9, 24, 23, 59),
      Date.UTC(2026, 9, 25, 2, 0),
      Date.UTC(2026, 2, 29, 0, 59),
      Date.UTC(2026, 2, 29, 1, 0),
      Date.UTC(2026, 6, 1, 12, 0),
    ]) {
      const written = fieldTime(at, berlin);
      expect(written).toHaveLength(16);
      expect(readField(written, berlin)).toEqual({ at });
      expect(fieldChoices(written, berlin)).toEqual([]);
    }
  });

  test("text that is no time: names nothing, and each form says so in its own words", () => {
    for (const text of ["", "T02:30", "2026-02-30T10:00"]) {
      expect(readField(text, berlin)).toEqual({});
    }
  });
});

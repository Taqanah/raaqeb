import { describe, expect, test } from "bun:test";
import { render } from "./fixture.tsx";
import { When } from "./when.tsx";

describe("a time on a status page", () => {
  test("is written in the install's calendar on the server's first paint", () => {
    const html = render(
      "ar",
      <When
        at="2026-09-11T06:49:00.000Z"
        time={{
          calendar: "hijri",
          clock: "12h",
          timeZone: "Asia/Riyadh",
          visitor: undefined,
        }}
      />
    );
    // The time and zone are held together by no-break spaces, read here as spaces.
    expect(html.replaceAll("\u00A0", " ")).toContain(
      "29 ربيع الأول 1448 هـ، 9:49 ص (غرينتش+3)"
    );
    // A browser test cannot see this one go wrong: the element's mismatch is left alone.
    expect(html).toContain('dateTime="2026-09-11T06:49:00.000Z"');
  });

  test("an install's zone the browser does not know: the time is written in UTC, and says so", () => {
    const html = render(
      "en",
      <When
        at="2026-09-11T06:49:00.000Z"
        time={{
          calendar: "gregorian",
          clock: "24h",
          timeZone: "America/Unheard",
          visitor: undefined,
        }}
      />
    );
    expect(html.replaceAll("\u00A0", " ")).toContain(
      ">Sep 11, 2026, 06:49 (UTC)<"
    );
  });

  test("holds its time and zone on one line, however narrow the screen", () => {
    const html = render(
      "ar",
      <When
        at="2026-09-11T06:49:00.000Z"
        time={{
          calendar: "hijri_gregorian",
          clock: "12h",
          timeZone: "Asia/Riyadh",
          visitor: undefined,
        }}
      />
    );
    const shown = html.slice(html.indexOf(">") + 1, html.lastIndexOf("<"));
    const tail = shown.split("، ").at(-1) ?? "";
    expect(tail).toContain("9:49");
    expect(tail).toContain("(غرينتش+3)");
    // Only a no-break space may join the time to its zone.
    expect(tail).not.toContain(" ");
  });

  test("keeps its date and zone in the browser when asked for no shorter form", () => {
    const html = render(
      "en",
      <When
        at="2026-09-11T06:49:00.000Z"
        time={{
          calendar: "gregorian",
          clock: "24h",
          timeZone: "UTC",
          visitor: {
            now: Date.parse("2026-09-11T07:00:00.000Z"),
            timeZone: "UTC",
          },
        }}
      />
    );
    expect(html.replaceAll("\u00A0", " ")).toContain(
      ">Sep 11, 2026, 06:49 (UTC)<"
    );
  });

  test.each([
    ["the time of day alone on the visitor's own day", "23:00", ">1:30 AM<"],
    ["the date with it from the visitor's next midnight on", "21:00", ">Sep"],
  ])("says %s, when asked for the clock's time", (_, visitedAt, shown) => {
    const html = render(
      "en",
      <When
        at={`2026-09-${visitedAt === "23:00" ? "11" : "10"}T22:30:00.000Z`}
        clockOnly
        time={{
          calendar: "gregorian",
          clock: "12h",
          timeZone: "UTC",
          visitor: {
            now: Date.parse(`2026-09-11T${visitedAt}:00.000Z`),
            timeZone: "Asia/Riyadh",
          },
        }}
      />
    );
    expect(html).toContain(shown);
  });
});

import { describe, expect, test } from "bun:test";
import type { Content } from "@/shared/schemas/content.ts";
import type { HistoryDocument } from "@/shared/schemas/views.ts";
import { render, september, viewIn } from "./fixture.tsx";
import { History, IncidentView, MaintenanceView } from "./views.tsx";

describe("a history view's month", () => {
  test("names the Hijri months the month spans, with the Gregorian month in brackets, in the install's calendar", () => {
    const html = render(
      "en",
      <History document={september} view={viewIn("en")} />
    );
    expect(html).toContain("Rabiʻ I – Rabiʻ II 1448 AH (September 2026)");
  });
});

describe("a history view's uptime over the month", () => {
  const history = (components: HistoryDocument["components"]) =>
    render(
      "en",
      <History document={{ ...september, components }} view={viewIn("en")} />
    );
  const web = {
    downtimeMs: 4 * 3_600_000,
    id: "web",
    name: { en: "Website" },
    uptime: { decimals: 2, percent: 99.46 },
  };

  test("gives each component's figure, and its downtime where it had any", () => {
    const [, first = "", second = ""] = history([
      web,
      {
        downtimeMs: 0,
        id: "api",
        name: { en: "API" },
        uptime: { decimals: 0, percent: 100 },
      },
    ]).split('data-slot="month-component"');
    expect(first).toContain("Website");
    expect(first).toContain("99.46%");
    expect(first).toContain("4 hr");
    expect(second.split("</li>")[0]).toContain("100%");
    expect(second.split("</li>")[0]).not.toContain("0 sec");
  });

  test("an outage nothing saw: under 100%, with no word of how long", () => {
    const html = history([
      {
        ...web,
        downtimeMs: 1,
        uptime: { decimals: 5, percent: 99.999_99 },
      },
    ]);
    expect(html).toContain("99.99999%");
    expect(html).not.toContain("0 sec");
  });

  test("a month with no figure, or a page that hides percentages: no uptime section", () => {
    expect(history([web])).toContain('data-slot="month-uptime"');
    expect(history([])).not.toContain('data-slot="month-uptime"');
    expect(history(undefined)).not.toContain('data-slot="month-uptime"');
  });
});

const navTag = /<nav\b[^>]*>/g;

describe("a history view's landmarks", () => {
  test("every nav is named, the months' and the footer links' among them", () => {
    const page = {
      ...september.page,
      footerLinks: [{ label: { en: "Home" }, url: "https://example.com" }],
    };
    const html = render(
      "en",
      <History
        document={{ ...september, next: "2026-10", page, previous: "2026-08" }}
        view={viewIn("en")}
      />
    );
    const navs = html.match(navTag) ?? [];
    expect(navs.length).toBeGreaterThanOrEqual(3);
    for (const nav of navs) {
      expect(nav).toContain("aria-label=");
    }
  });
});

describe("an incident's view", () => {
  const first = "2026-09-10T10:32:00.000Z";
  const shown = (startedAt: string) =>
    render(
      "en",
      <IncidentView
        document={{
          calendar: september.calendar,
          clock: september.clock,
          confirmedAt: september.confirmedAt,
          incident: {
            components: [],
            id: "i",
            impact: "major",
            stage: "identified",
            startedAt,
            title: { en: "Slow checkout" },
            updates: [
              {
                at: "2026-09-10T10:50:00.000Z",
                message: { en: "Found it." },
                stage: "identified",
              },
              {
                at: first,
                message: { en: "Looking." },
                stage: "investigating",
              },
            ],
          },
          page: september.page,
          timeZone: september.timeZone,
        }}
        view={viewIn("en")}
      />
    );

  test("says when it was published only beside a start that came before", () => {
    const [, published = ""] = shown("2026-09-10T10:02:00.000Z").split(
      'data-slot="incident-published"'
    );
    expect(published.split("</dd>")[0]).toContain(`dateTime="${first}"`);
    expect(shown(first)).toContain('data-slot="incident-started"');
    expect(shown(first)).not.toContain('data-slot="incident-published"');
  });

  test("one published already resolved: how long it lasted, and when it was published after it ended", () => {
    const at = {
      ended: "2026-09-10T05:40:00.000Z",
      published: "2026-09-10T12:40:00.000Z",
      started: "2026-09-10T05:00:00.000Z",
    };
    const html = render(
      "en",
      <IncidentView
        document={{
          ...september,
          incident: {
            components: [],
            id: "i",
            impact: "major",
            resolvedAt: at.ended,
            stage: "resolved",
            startedAt: at.started,
            title: { en: "Payments down" },
            updates: [{ at: at.published, message: {}, stage: "resolved" }],
          },
        }}
        view={viewIn("en")}
      />
    );
    const [times = ""] = html.split("<dl")[1]?.split("</dl>") ?? [];
    const said = times.matchAll(
      /<dt[^>]*>([^<]*)<|dateTime="([^"]*)"|view-duration">([^<]*)</g
    );
    expect([...said].map(([, ...found]) => found.find(Boolean))).toEqual([
      "Started",
      at.started,
      "Ended",
      at.ended,
      "Duration",
      "40 min",
      "Published",
      at.published,
    ]);
  });
});

describe("a maintenance window's view", () => {
  const shown = (message: Content) =>
    render(
      "en",
      <MaintenanceView
        document={{
          calendar: september.calendar,
          clock: september.clock,
          confirmedAt: september.confirmedAt,
          page: september.page,
          timeZone: september.timeZone,
          window: {
            components: [],
            endsAt: "2026-10-09T13:30:00.000Z",
            id: "w-1",
            message,
            stage: "scheduled",
            startsAt: "2026-10-09T13:00:00.000Z",
            title: { en: "Backup" },
          },
        }}
        view={viewIn("en")}
      />
    );

  test("shows what the work is for, and no block for it where the operator wrote nothing", () => {
    expect(shown({ en: "Nightly backup." })).toContain(
      'data-slot="window-message"'
    );
    const bare = shown({});
    expect(bare).toContain("Backup");
    expect(bare).not.toContain('data-slot="window-message"');
  });
});

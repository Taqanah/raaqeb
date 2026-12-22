import { describe, expect, test } from "bun:test";
import type { Content } from "@/shared/schemas/content.ts";
import { render, september, viewIn } from "./fixture.tsx";
import { History, MaintenanceView } from "./views.tsx";

describe("a history view's month", () => {
  test("names the Hijri months the month spans, with the Gregorian month in brackets, in the install's calendar", () => {
    const html = render(
      "en",
      <History document={september} view={viewIn("en")} />
    );
    expect(html).toContain("Rabiʻ I – Rabiʻ II 1448 AH (September 2026)");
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

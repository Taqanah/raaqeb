import { expect, test } from "bun:test";
import type { OverviewDay } from "@/shared/schemas/overview.ts";
import { DayCard } from "@/shared/ui/uptime-bar.tsx";
import { render } from "./fixture.tsx";

const nothing = () => null;
const close = () => undefined;

/** The text of the card of a day with this much downtime. */
function cardOf(downtimeMs: number, uptime: OverviewDay["uptime"]): string {
  return render(
    "en",
    <DayCard
      calendar="gregorian"
      day={{
        date: "2026-09-01",
        downtimeMs,
        incidents: [],
        maintenance: [],
        observedMs: 43_200_000,
        responseMs: null,
        uptime,
      }}
      floating
      footer={undefined}
      id="card"
      labels={{ operational: "Operational" }}
      notice={nothing}
      onClose={close}
      place={{}}
    />
  );
}

test("a day's card says no downtime only of a day at 100%, and no length for an outage nothing saw", () => {
  expect(cardOf(0, { decimals: 0, percent: 100 })).toContain("No downtime");
  const unseen = cardOf(1, { decimals: 5, percent: 99.999_99 });
  expect(unseen).toContain("99.99999%");
  expect(unseen).not.toContain("No downtime");
  expect(unseen).not.toContain("0 sec");
  expect(cardOf(60_000, { decimals: 2, percent: 99.86 })).toContain("1 min");
});

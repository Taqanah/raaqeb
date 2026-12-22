import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import type { Monitor } from "@/shared/schemas/monitor.ts";
import type { LocationState } from "@/shared/schemas/probe.ts";
import { messages as ar } from "../../../locales/ar/messages.ts";
import { LocationsCard } from "./location-card.tsx";

const monitor: Monitor = {
  channels: [],
  config: { host: "db.example.test", port: 5432, type: "tcp" },
  createdAt: 0,
  events: [],
  id: "m1",
  intervalMs: 60_000,
  name: "DB",
  paused: false,
  retries: 0,
  tags: [],
  target: "db.example.test:5432",
  timeoutMs: 5000,
  updatedAt: 0,
};

const card = (outdated: boolean) => {
  const locations: LocationState[] = [
    { location: "p1", name: "Frankfurt", outdated },
  ];
  return renderToString(
    <MessagesProvider i18n={createMessages("ar", ar)}>
      <LocationsCard
        clock={{ calendar: "gregorian", clock: "24h", timeZone: "UTC" }}
        locations={locations}
        monitor={monitor}
        now={0}
      />
    </MessagesProvider>
  );
};

test("a location whose probe is too old for the monitor says so, and another with no result does not", () => {
  expect(card(true)).toContain('data-slot="location-outdated"');
  expect(card(false)).toContain('data-location="p1"');
  expect(card(false)).not.toContain('data-slot="location-outdated"');
});

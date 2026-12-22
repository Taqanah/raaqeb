import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import { noCredentials } from "@/shared/schemas/credentials.ts";
import {
  type CheckType,
  checkTypes,
  type MonitorFormOptions,
} from "@/shared/schemas/monitor.ts";
import { messages as en } from "../../../locales/en/messages.ts";
import { type AdvancedGroupName, advancedGroups, places } from "./advanced.ts";
import { draftOf, type MonitorDraft } from "./draft.ts";
import { FirstScreen, GroupFields } from "./form.tsx";

const noop = () => undefined;
const i18n = createMessages("en", en);
const options: MonitorFormOptions = {
  channels: [
    {
      appliesToNew: true,
      events: ["down"],
      id: "ops",
      name: "Ops",
      type: "webhook",
    },
  ],
  groups: ["Production"],
  monitors: [{ id: "database", name: "Database", target: undefined }],
  probes: [{ id: "riyadh", name: "Riyadh" }],
  retentionDefaultDays: 90,
  tags: ["critical"],
};
const actions = {
  dropsCredentials: false,
  errors: {},
  onAddAssertion: noop,
  onAddHeader: noop,
  onChannel: noop,
  onChoice: noop,
  onDependency: noop,
  onEvent: noop,
  onField: noop,
  onFlag: noop,
  onLocation: noop,
  onRemoveAssertion: noop,
  onRemoveHeader: noop,
  options,
};

/** The controls that name something other than their draft field. */
const markers: readonly (readonly [string, keyof MonitorDraft])[] = [
  ["data-channel=", "channels"],
  ["data-event=", "events"],
  ["data-location=", "locations"],
  ['data-slot="component-monitors"', "dependsOn"],
  ['data-slot="add-header"', "headers"],
  ['data-name="retention"', "ownRetention"],
];
const named = / (?:data-)?name="(\w+)[^"]*"/g;

/** The draft fields the markup holds a control for. */
function fieldsIn(html: string): Set<keyof MonitorDraft> {
  const names = new Set([...html.matchAll(named)].map(([, name]) => name));
  const fields = Object.keys(places) as (keyof MonitorDraft)[];
  return new Set([
    ...fields.filter((field) => names.has(field)),
    ...markers.flatMap(([mark, field]) => (html.includes(mark) ? [field] : [])),
  ]);
}

/** Whether the record puts the field on the first screen for the type. */
const isFirst = (field: keyof MonitorDraft, type: CheckType): boolean => {
  const place = places[field];
  return typeof place === "object"
    ? place.first?.includes(type) === true
    : place === "first";
};

/** Each always beside the length it counts, which the closed section names. */
const units = ["graceUnit", "maxRunUnit"];

const draft = (type: CheckType): MonitorDraft => ({
  ...draftOf(undefined, noCredentials, options.channels),
  type,
  // Over TLS a monitor has more to ask.
  tls: type === "tcp",
  url: type === "http" ? "https://shop.test/" : "",
});
const render = (node: React.ReactNode) =>
  fieldsIn(
    renderToString(<MessagesProvider i18n={i18n}>{node}</MessagesProvider>)
  );
const firstScreen = (type: CheckType, patch: Partial<MonitorDraft> = {}) =>
  render(
    <FirstScreen
      {...actions}
      draft={{ ...draft(type), ...patch }}
      listContainers={never}
      onBadEndpoint={noop}
    />
  );
const never = () => Promise.resolve(undefined);
const groupFields = (type: CheckType, group: AdvancedGroupName) =>
  render(<GroupFields {...actions} draft={draft(type)} group={group} />);

describe("the record of where each field of the monitor form stands", () => {
  for (const type of checkTypes) {
    test(`a new ${type} monitor: the first screen holds only the fields the record puts there`, () => {
      const shown = [...firstScreen(type)];
      expect(shown).toContain("name");
      expect(shown.filter((field) => !isFirst(field, type))).toEqual([]);
    });

    test(`a new ${type} monitor: each group under Advanced holds the fields the record puts there`, () => {
      for (const group of advancedGroups) {
        const recorded = Object.entries(places).flatMap(([field, place]) =>
          typeof place === "object" && place[group]?.includes(type)
            ? [field]
            : []
        );
        const shown = new Set<string>(groupFields(type, group));
        for (const unit of units) {
          shown.delete(unit);
        }
        expect([group, shown]).toEqual([group, new Set(recorded)]);
      }
    });
  }

  test("a field recorded on the first screen: some check type shows it there", () => {
    const shown = new Set<string>([
      ...checkTypes.flatMap((type) => [...firstScreen(type)]),
      ...firstScreen("heartbeat", { scheduleKind: "cron" }),
      ...firstScreen("webhook", { webhookTool: "other" }),
    ]);
    const recorded = Object.entries(places).flatMap(([field, place]) =>
      place === "first" ? [field] : []
    );
    expect(recorded.filter((field) => !shown.has(field))).toEqual([]);
  });
});

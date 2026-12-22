import { expect, test } from "bun:test";
import { channelInputSchema } from "@/shared/schemas/channel.ts";
import { noCredentials } from "@/shared/schemas/credentials.ts";
import {
  type Incident,
  impactLevels,
  incidentStages,
  type NewIncident,
} from "@/shared/schemas/incident.ts";
import { maintenanceStages } from "@/shared/schemas/maintenance.ts";
import {
  type CheckType,
  checkTypes,
  isDatabaseCheckType,
  type StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import {
  defaultCustomization,
  type PageEditor,
  pageAccessModes,
  publicAccess,
} from "@/shared/schemas/page.ts";
import { channelDraftOf, channelInputOf } from "./channels/draft.ts";
import {
  atStage,
  fieldsDraftOf,
  fieldsInputOf,
  fixInputOf,
  newIncidentDraftOf,
  newIncidentInputOf,
  updateDraftOf,
  updateInputOf,
  withStatuses,
} from "./incidents/incident-draft.ts";
import { seriesInputOf } from "./maintenance/series-draft.ts";
import { editInputOf, newWindowInputOf } from "./maintenance/window-draft.ts";
import {
  draftOf,
  inputOf,
  type MonitorDraft,
  scheduleKinds,
  webhookTools,
} from "./monitors/draft.ts";
import { componentDraftOf, componentInputOf } from "./pages/component-draft.ts";
import {
  addGroup,
  newPageInputOf,
  pageDraftOf,
  pageInputOf,
} from "./pages/page-draft.ts";

const text = { ar: "", en: "Slow checkout" };
const now = Date.UTC(2026, 8, 26, 10);
const web = { componentId: "web", status: "major_outage" } as const;

interface Parse {
  readonly ok: boolean;
}

/** Every form's draft, filled, in each state its controls put it in: what its Save sends. */
const saves: Record<string, () => Iterable<Parse>> = {
  "a channel": () => {
    const sent = channelInputOf(
      {
        ...channelDraftOf(undefined, "webhook"),
        locale: "ar",
        name: "Ops",
        events: ["down"],
        headers: [
          {
            key: "n1",
            name: "Authorization",
            storedName: undefined,
            value: "Bearer secret",
          },
        ],
        renewGenerated: true,
        values: { url: "https://hooks.example.test/ops" },
      },
      []
    );
    // Its parse names the fields; the schema is the server's word.
    return [sent, channelInputSchema.safeParse(sent.ok && sent.input)].map(
      (parse) => ({ ok: "ok" in parse ? parse.ok : parse.success })
    );
  },
  "a component": () => [
    componentInputOf(
      { ...componentDraftOf(undefined), monitorIds: ["m1"], name: text },
      "en"
    ),
  ],
  "a maintenance series": () =>
    (["weekly", "monthly"] as const).flatMap((repeat) =>
      (["day", "weekday"] as const).map((monthly) =>
        seriesInputOf(
          { componentIds: ["web"], message: text, title: text },
          {
            day: 26,
            hours: "1",
            minutes: 30,
            monthly,
            repeat,
            time: "15:30",
            timeZone: "Asia/Riyadh",
            week: "last",
            weekday: 6,
            weekdays: [1, 3],
          },
          "en"
        )
      )
    ),
  "a maintenance window": () => {
    const draft = {
      componentIds: ["web"],
      ends: "2026-09-26T17:00",
      message: text,
      starts: "2026-09-26T15:30",
      title: text,
    };
    return [
      newWindowInputOf(draft, "Asia/Riyadh", now, "en"),
      ...maintenanceStages.map((stage) =>
        editInputOf(draft, stage, "Asia/Riyadh", now, "en")
      ),
    ];
  },
  "a monitor": () => monitorDrafts().map(inputOf),
  "a new incident": () => {
    const zone = "Asia/Riyadh";
    const blank: NewIncident = { components: [], prefill: undefined };
    const typed = {
      ...newIncidentDraftOf(blank, "en", zone),
      message: text,
      title: text,
    };
    const open = withStatuses(typed, [web]);
    // A quarter to and a quarter past the hour, both before `now`.
    const [began, ended] = ["2026-09-25T10:45", "2026-09-25T11:15"];
    const resolved = atStage(open, "resolved", ended);
    return [
      open,
      ...impactLevels.map((impact) =>
        withStatuses({ ...typed, impact }, [web], true)
      ),
      { ...open, began },
      { ...resolved, began },
      { ...resolved, began, message: { ar: "", en: "" } },
      atStage(resolved, "monitoring", ended),
      atStage({ ...resolved, began }, "identified", ended),
    ].map((draft) => newIncidentInputOf(draft, "en", zone, now));
  },
  "a new page": () => [
    newPageInputOf({ locale: "en", slug: undefined, title: "Acme status" }, [
      "main",
    ]),
  ],
  "a page": () => {
    const draft = pageDraftOf(editor);
    return pageAccessModes.map((accessMode) =>
      pageInputOf({
        ...draft,
        accessAddresses: "192.0.2.0/24",
        accessMode,
        accessPassword: "correct horse battery",
        layout: addGroup(draft.layout, { ar: "", en: "Services" }),
      })
    );
  },
  "an open incident": () => [
    ...incidentStages.map((stage) =>
      updateInputOf({ ...updateDraftOf(incident), message: text, stage }, "en")
    ),
    ...[undefined, "2026-09-25T10:45"].map((began) =>
      fieldsInputOf(
        { ...fieldsDraftOf(incident, "UTC"), began },
        incident,
        "en",
        "UTC"
      )
    ),
    fixInputOf(text, "en"),
  ],
};

const incident: Incident = {
  createdAt: now,
  id: "i",
  impact: "major",
  resolvedAt: undefined,
  title: { en: "Slow checkout" },
  updatedAt: now,
  updates: [
    {
      author: "owner@example.com",
      createdAt: now,
      id: "u1",
      message: { en: "Looking into it." },
      stage: "investigating",
      statuses: [web],
    },
  ],
};

const unnamed = {
  degraded_performance: "",
  major_outage: "",
  operational: "",
  partial_outage: "",
  under_maintenance: "",
};
const editor: PageEditor = {
  components: [{ id: "web", name: { en: "Web" }, status: "operational" }],
  images: [],
  layout: [{ componentId: "web", kind: "component" }],
  page: {
    access: publicAccess,
    createdAt: 1,
    customDomain: undefined,
    customization: defaultCustomization,
    id: "p1",
    isDefault: true,
    locale: "en",
    published: true,
    slug: "status",
    title: { en: "Status" },
    updatedAt: 2,
  },
  statusNames: { ar: unnamed, en: unnamed },
};

const unreadable = (checkType: CheckType): StoredMonitor => ({
  channels: [],
  config: {
    checkType,
    issue: { code: "wrong_type", path: ["config"] },
    type: "unreadable",
  },
  createdAt: 1,
  events: ["down"],
  id: "m1",
  intervalMs: 60_000,
  name: "Checkout",
  paused: false,
  retries: 2,
  tags: [],
  target: undefined,
  timeoutMs: 10_000,
  updatedAt: 1,
});

function monitorDrafts(): MonitorDraft[] {
  const fresh = draftOf(undefined, noCredentials);
  const filled = (type: CheckType, from = fresh): MonitorDraft => ({
    ...from,
    connectionUrl: isDatabaseCheckType(type)
      ? `${type}://monitor:secret@db.example.test/${type === "redis" ? 0 : "app"}`
      : "",
    container: "web",
    cron: "0 3 * * *",
    dnsName: "example.test",
    host: "example.test",
    name: "Checkout",
    port: "443",
    type,
    udpPayload: "ping",
    url: "https://example.test/health",
    wsUrl: "wss://example.test/socket",
  });
  return [
    ...checkTypes.map((type) => filled(type)),
    // The repair of a monitor that cannot be read, once what it checks is typed again.
    ...checkTypes.map((type) =>
      filled(type, draftOf(unreadable(type), noCredentials))
    ),
    ...scheduleKinds.map((scheduleKind) => ({
      ...filled("heartbeat"),
      scheduleKind,
    })),
    ...webhookTools.map((webhookTool) => ({
      ...filled("webhook"),
      webhookTool,
    })),
  ];
}

for (const [form, sent] of Object.entries(saves)) {
  test(`${form}, filled, in each state its form can be in: the schema takes what Save sends`, () => {
    expect([...sent()].filter((parse) => !parse.ok)).toEqual([]);
  });
}

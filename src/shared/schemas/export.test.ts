import { describe, expect, test } from "bun:test";
import {
  type Configuration,
  configurationSchema,
  exportFileName,
  fromEarlierRecord,
  fromEarlierVersion,
  headerSchema,
  recordSchema,
  versionProbeSchema,
} from "./export.ts";

const empty: Configuration = {
  auditEntries: [],
  channels: [],
  componentGroups: [],
  componentMonitors: [],
  components: [],
  groups: [],
  incidentStatuses: [],
  incidentUpdates: [],
  incidents: [],
  maintenanceComponents: [],
  maintenanceSeries: [],
  maintenanceSeriesComponents: [],
  maintenanceWindows: [],
  monitorChannels: [],
  monitorDependencies: [],
  monitorProbes: [],
  monitorTags: [],
  monitors: [],
  operatorAccounts: [],
  pageComponents: [],
  pageImages: [],
  probes: [],
  settings: [],
  statusPages: [],
  subscriptions: [],
  tags: [],
};

const monitor: Configuration["monitors"][number] = {
  source: null,
  sourceKey: null,
  checkType: "tcp",
  config: '{"host":"db.example.test","port":5432,"type":"tcp"}',
  confirmations: 1,
  failureThreshold: 1,
  heartbeatStartedAt: null,
  successThreshold: 1,
  createdAt: Date.UTC(2026, 8, 1, 10, 30, 0, 125),
  credentials: null,
  degradedMs: null,
  description: null,
  events: '["down","recovered"]',
  fromMain: 1,
  groupId: null,
  heartbeatToken: null,
  id: "0199a1b2-7c3d-7e4f-8a9b-0c1d2e3f4a5b",
  intervalMs: 60_000,
  name: "Database",
  paused: 1,
  pausedAt: Date.UTC(2026, 8, 2),
  resumeAt: 1_726_100_000_000,
  pastGapLimits: '[{"limitMs":600000,"until":1726000000000}]',
  reminderMs: null,
  retentionDays: null,
  retries: 0,
  shareCredentials: 0,
  target: "db.example.test:5432",
  timeoutMs: 10_000,
  updatedAt: Date.UTC(2026, 8, 2),
};

describe("the export file's format", () => {
  test("the file is JSON Lines under zstd", () => {
    expect(exportFileName).toBe("raaqeb-export.jsonl.zst");
  });

  test("the file writes times as ISO 8601 in UTC with milliseconds, flags as booleans, JSON columns as values and bytes as base64", () => {
    const file = configurationSchema.encode({
      ...empty,
      monitors: [monitor],
      pageImages: [
        {
          body: new Uint8Array([1, 2, 3]),
          contentType: "image/png",
          hash: "abc",
          kind: "logo",
          pageId: "p",
          updatedAt: Date.UTC(2026, 8, 3),
        },
      ],
    });
    expect(file.monitors[0]).toMatchObject({
      config: { host: "db.example.test", port: 5432, type: "tcp" },
      createdAt: "2026-09-01T10:30:00.125Z",
      events: ["down", "recovered"],
      paused: true,
      pausedAt: "2026-09-02T00:00:00.000Z",
    });
    expect(file.pageImages[0]?.body).toBe("AQID");
  });

  test("a configuration read back from the file is what storage held", () => {
    const stored = { ...empty, monitors: [monitor] };
    const file = JSON.parse(JSON.stringify(configurationSchema.encode(stored)));
    expect(configurationSchema.parse(file)).toEqual(stored);
  });

  test("a status page carries whether it is published, and a page in an export written before the switch reads as published", () => {
    const page: Configuration["statusPages"][number] = {
      access: "public",
      accessAddresses: "[]",
      accessPassword: null,
      createdAt: Date.UTC(2026, 8, 1),
      customDomain: null,
      customization: "{}",
      id: "p",
      isDefault: 1,
      locale: "ar",
      published: 0,
      slug: "main",
      title: JSON.stringify({ ar: "الرئيسية" }),
      updatedAt: Date.UTC(2026, 8, 1),
    };
    const file = JSON.parse(
      JSON.stringify(
        configurationSchema.encode({ ...empty, statusPages: [page] })
      )
    );
    expect(file.statusPages[0].published).toBe(false);
    expect(configurationSchema.parse(file).statusPages[0]?.published).toBe(0);
    file.statusPages[0].published = undefined;
    expect(configurationSchema.parse(file).statusPages[0]?.published).toBe(1);
  });

  test("content travels as one text per locale, and content with no text in any locale refuses the line", () => {
    const component = {
      createdAt: Date.UTC(2026, 8, 1),
      description: null,
      id: "c",
      name: JSON.stringify({ ar: "الموقع", en: "Website" }),
      status: "operational" as const,
      updatedAt: Date.UTC(2026, 8, 1),
    };
    const file = JSON.parse(
      JSON.stringify(
        configurationSchema.encode({ ...empty, components: [component] })
      )
    );
    expect(file.components[0].name).toEqual({ ar: "الموقع", en: "Website" });
    expect(configurationSchema.parse(file).components[0]?.name).toBe(
      component.name
    );
    for (const name of [{}, { ar: " " }]) {
      file.components[0].name = name;
      expect(configurationSchema.safeParse(file).success).toBe(false);
    }
  });

  test("a JSON column whose value does not fit its schema refuses the line", () => {
    const file = JSON.parse(
      JSON.stringify(
        configurationSchema.encode({ ...empty, monitors: [monitor] })
      )
    );
    file.monitors[0].config = { port: "not a port", type: "tcp" };
    expect(configurationSchema.safeParse(file).success).toBe(false);
  });

  test("only the settings that travel may be in the file", () => {
    const setting = (key: string) => ({
      ...configurationSchema.encode(empty),
      settings: [{ key, updatedAt: "2026-09-01T00:00:00.000Z", value: "x" }],
    });
    expect(configurationSchema.safeParse(setting("time_zone")).success).toBe(
      true
    );
    for (const key of [
      "public_address",
      "better_auth_secrets",
      "operator_language",
      "auth_email_tested",
      "release_check_result",
    ]) {
      expect(configurationSchema.safeParse(setting(key)).success).toBe(false);
    }
  });

  test("a header of version 1 reads as this format with no maintenance series, every window of none and every monitor checked from the main location alone", () => {
    const encoded = configurationSchema.encode({
      ...empty,
      monitors: [monitor],
    });
    // Version 1 wrote none of these five lists.
    const {
      maintenanceSeries: _,
      maintenanceSeriesComponents: __,
      monitorDependencies: _____,
      monitorProbes: ___,
      probes: ____,
      ...older
    } = encoded;
    const window = {
      createdAt: "2026-09-28T12:00:00.000Z",
      endsAt: "2026-09-28T14:00:00.000Z",
      id: "w1",
      message: { ar: "نص" },
      stage: "scheduled",
      startsAt: "2026-09-28T13:00:00.000Z",
      title: { ar: "صيانة" },
      updatedAt: "2026-09-28T12:00:00.000Z",
    };
    // Version 1 wrote a monitor before probes: none of the three columns they added.
    const {
      confirmations: _c,
      failureThreshold: _ft,
      successThreshold: _st,
      fromMain: _f,
      shareCredentials: _s,
      ...before
    } = older.monitors[0] ?? {};
    const first = {
      configuration: {
        ...older,
        maintenanceWindows: [window],
        monitors: [before],
      },
      exportedAt: "2026-09-28T12:00:00.000Z",
      mode: "full",
      raaqeb: "export",
      version: 1,
    };
    const read = headerSchema.parse(fromEarlierVersion(first));
    expect(read.configuration.maintenanceSeries).toEqual([]);
    expect(read.configuration.maintenanceSeriesComponents).toEqual([]);
    expect(read.configuration.maintenanceWindows[0]?.seriesId).toBeNull();
    expect(read.configuration.probes).toEqual([]);
    expect(read.configuration.monitorProbes).toEqual([]);
    expect(read.configuration.monitorDependencies).toEqual([]);
    expect(read.configuration.monitors).toHaveLength(1);
    expect(read.configuration.monitors[0]).toMatchObject({
      confirmations: 1,
      failureThreshold: 1,
      heartbeatStartedAt: null,
      successThreshold: 1,
      fromMain: 1,
      shareCredentials: 0,
    });
    // Anything else stays as it came, for the schema to refuse.
    expect(fromEarlierVersion("not a header")).toBe("not a header");
  });

  test("a version 1 monitor with an event on gets domain expiring after its own, and a silenced one stays silent", () => {
    const { maintenanceSeries: _, ...older } = configurationSchema.encode({
      ...empty,
      monitors: [
        monitor,
        {
          ...monitor,
          events: "[]",
          id: "01900000-0000-7000-8000-000000000002",
        },
      ],
    });
    const read = headerSchema.parse(
      fromEarlierVersion({
        configuration: older,
        exportedAt: "2026-09-28T12:00:00.000Z",
        mode: "full",
        raaqeb: "export",
        version: 1,
      })
    );
    expect(read.configuration.monitors.map((row) => row.events)).toEqual([
      '["down","recovered","domain_expiring"]',
      "[]",
    ]);
  });

  test("a header of version 1 reads with its oldest email channel as the sign-in mail choice, and none without one", () => {
    const channel = {
      appliesToNew: 0,
      config: "{}",
      credentials: null,
      events: '["down"]',
      locale: null,
      name: "Mail",
      type: "email" as const,
      updatedAt: Date.UTC(2026, 8, 1),
    };
    const encoded = configurationSchema.encode({
      ...empty,
      channels: [
        { ...channel, createdAt: Date.UTC(2026, 8, 2), id: "newer" },
        {
          ...channel,
          createdAt: Date.UTC(2026, 8, 3),
          id: "webhook",
          type: "webhook",
        },
        { ...channel, createdAt: Date.UTC(2026, 8, 1), id: "older" },
      ],
    });
    const { maintenanceSeries: _, ...older } = encoded;
    const read = (configuration: typeof older) =>
      headerSchema.parse(
        fromEarlierVersion({
          configuration,
          exportedAt: "2026-09-28T12:00:00.000Z",
          mode: "full",
          raaqeb: "export",
          version: 1,
        })
      ).configuration.settings;
    expect(read(older)).toEqual([
      {
        key: "auth_email_channel",
        updatedAt: Date.UTC(2026, 8, 28, 12),
        value: '"older"',
      },
    ]);
    expect(read({ ...older, channels: older.channels.slice(1, 2) })).toEqual(
      []
    );
  });

  test("a header of another version is not this format, though its version can still be read", () => {
    const other = {
      configuration: configurationSchema.encode(empty),
      exportedAt: "2026-09-28T12:00:00.000Z",
      mode: "full",
      raaqeb: "export",
      version: 4,
    };
    expect(headerSchema.safeParse(other).success).toBe(false);
    expect(versionProbeSchema.parse(other).version).toBe(4);
    // Version 1 is read only once lifted to this format.
    expect(headerSchema.safeParse({ ...other, version: 1 }).success).toBe(
      false
    );
  });

  test("a check record names its result and reason by name and its time in ISO 8601", () => {
    const line = {
      at: "2026-09-28T11:40:00.000Z",
      attempts: 2,
      bytes: 0,
      kind: "check",
      monitor: "m",
      reason: "timeout",
      responseMs: 10_000,
      result: "down",
      statusCode: null,
    } as const;
    const record = recordSchema.parse(line);
    expect(record).toMatchObject({ at: Date.UTC(2026, 8, 28, 11, 40) });
    expect(recordSchema.encode(record)).toEqual(line);
    expect(
      recordSchema.safeParse({ ...line, reason: "no such reason" }).success
    ).toBe(false);
  });

  test("hourly, daily and outage records carry their own fields", () => {
    const rollup = {
      at: "2026-08-18T00:00:00.000Z",
      averageMs: 150,
      checks: 3,
      degraded: 1,
      failed: 1,
      kind: "hourly",
      maxMs: 220,
      minMs: 100,
      monitor: "m",
      observedMs: 3_600_000,
    };
    expect(recordSchema.safeParse(rollup).success).toBe(true);
    expect(recordSchema.safeParse({ ...rollup, kind: "daily" }).success).toBe(
      true
    );
    expect(
      recordSchema.safeParse(
        fromEarlierRecord({
          endedAt: null,
          kind: "outage",
          monitor: "m",
          reason: "dns_failed",
          startedAt: "2026-09-28T11:55:00.000Z",
        })
      ).success
    ).toBe(true);
    expect(recordSchema.safeParse({ ...rollup, kind: "weekly" }).success).toBe(
      false
    );
  });

  test("an outage carries when it was acknowledged; one from a file written before Raaqeb kept it reads as not acknowledged", () => {
    const outage = {
      endedAt: null,
      kind: "outage",
      monitor: "m",
      reason: "dns_failed",
      startedAt: "2026-09-28T11:55:00.000Z",
    };
    expect(recordSchema.parse(fromEarlierRecord(outage))).toMatchObject({
      acknowledgedAt: null,
      announcedAt: Date.parse(outage.startedAt),
    });
    expect(
      recordSchema.parse({
        ...outage,
        acknowledgedAt: "2026-09-28T12:00:00.000Z",
        announcedAt: null,
      })
    ).toMatchObject({
      acknowledgedAt: Date.parse("2026-09-28T12:00:00.000Z"),
      announcedAt: null,
    });
  });
});

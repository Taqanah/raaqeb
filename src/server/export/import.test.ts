import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { authEmailChannel } from "@/server/auth/mail.ts";
import { decrypt } from "@/server/boot/installkey.ts";
import {
  openCredentials,
  sealCredentials,
} from "@/server/monitors/credentials.ts";
import { imagePolicy, pageImageResponse } from "@/server/pages/images.ts";
import { publicAddress } from "@/server/settings/address.ts";
import { calendar, timeZone } from "@/server/settings/clock.ts";
import { readNotificationHold } from "@/server/settings/hold.ts";
import { installLanguage } from "@/server/settings/language.ts";
import {
  outgoingHeartbeatUrl,
  saveOutgoingHeartbeat,
} from "@/server/settings/outgoing-heartbeat.ts";
import { runSql } from "@/server/storage/fixture.ts";
import {
  intervalMaxMs,
  intervalMinMs,
  isReadable,
  reminderMinMs,
  retriesMax,
  timeoutMaxMs,
} from "@/shared/schemas/monitor.ts";
import { pageImageKinds, pageImageMaxBytes } from "@/shared/schemas/page.ts";
import { exportInstall, exportSizes } from "./export.ts";
import {
  checksEvery,
  day,
  fileOf,
  hour,
  type Install,
  linesOf,
  minute,
  monitorPassword,
  now,
  sourceEditorId,
  sourceInstall,
  sourceOwnerId,
  subscriberUrl,
  targetInstall,
  today,
} from "./fixture.ts";
import { importInstall } from "./import.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function source() {
  const install = await sourceInstall();
  cleanups.push(install.cleanup);
  return install;
}

async function target() {
  const install = await targetInstall();
  cleanups.push(install.cleanup);
  return install;
}

/** The install's export as lines of text, compressed again so a test can change them. */
async function exportLines(
  install: Install,
  mode: "full" | "configuration" = "full"
): Promise<string[]> {
  const started = await exportInstall(install.storage, install.key, mode, now);
  if (!started.ok) {
    throw new Error(`the export did not start: ${started.reason}`);
  }
  return (await linesOf(started.body)).map((line) => JSON.stringify(line));
}

/** Every line of the install's export but the header's time. */
async function records(install: Install): Promise<unknown[]> {
  const lines = (await exportLines(install)).map((line) => JSON.parse(line));
  lines[0].exportedAt = undefined;
  return lines;
}

async function count(install: Install, table: string): Promise<number> {
  const [row] = await runSql(
    install.location,
    `SELECT count(*) AS n FROM ${table}`
  );
  return Number(row?.n);
}

/** Whether the install is as empty as a fresh one: no monitor, page, component, incident, window or history. */
async function empty(install: Install): Promise<boolean> {
  for (const table of [
    "monitors",
    "status_pages",
    "components",
    "incidents",
    "maintenance_windows",
    "maintenance_covers",
    "groups",
    "tags",
    "checks",
    "outages",
    "hourly_rollups",
    "daily_rollups",
    "sealed_days",
  ]) {
    // biome-ignore lint/performance/noAwaitInLoops: one count after another is plenty for a test
    if ((await count(install, table)) > 0) {
      return false;
    }
  }
  return true;
}

/** A version 2 first line rewritten as version 1 wrote it: no maintenance series, no window of one, and no sign-in mail channel. */
function asVersion1(header: {
  configuration: {
    settings: { key: string }[];
    maintenanceComponents: { windowId: string }[];
    maintenanceSeries?: unknown;
    maintenanceSeriesComponents?: unknown;
    maintenanceWindows: { id: string; seriesId?: string | null }[];
    operatorAccounts?: unknown;
  };
  version: number;
}) {
  header.version = 1;
  header.configuration.operatorAccounts = undefined;
  header.configuration.maintenanceSeries = undefined;
  header.configuration.maintenanceSeriesComponents = undefined;
  header.configuration.settings = header.configuration.settings.filter(
    (row) => row.key !== "auth_email_channel"
  );
  // A version 1 window has no series, so the series' occurrence goes with it.
  header.configuration.maintenanceWindows =
    header.configuration.maintenanceWindows
      .filter((each) => each.seriesId === null)
      .map((each) => {
        const { seriesId: _, ...window } = each;
        return window;
      });
  header.configuration.maintenanceComponents =
    header.configuration.maintenanceComponents.filter((link) =>
      header.configuration.maintenanceWindows.some(
        (each) => each.id === link.windowId
      )
    );
  return header;
}

describe("an import", () => {
  test("what each channel was told of a slow period: the same on the new install, a doubt too", async () => {
    const from = await source();
    const into = await target();
    const told = ({ location }: Install) =>
      runSql(
        location,
        "SELECT told_slow FROM monitor_channels ORDER BY monitor_id, channel_id"
      );
    await runSql(from.location, "UPDATE monitor_channels SET told_slow = 2");
    const before = await told(from);
    expect(before).toContainEqual({ told_slow: 2 });
    const file = fileOf(await exportLines(from));
    expect(
      await importInstall(into.storage, into.key, file, now)
    ).toMatchObject({ ok: true });
    expect(await told(into)).toEqual(before);
  });

  test("of an export from a SQLite install into an empty install round-trips every record and answers how many monitors, pages and records it wrote", async () => {
    const from = await source();
    const into = await target();
    const answer = await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from)),
      now
    );
    const written = await records(from);
    const images = written.filter(
      (line) => z.object({ kind: z.literal("image") }).safeParse(line).success
    );
    expect(images).toHaveLength(1);
    expect(answer).toEqual({
      monitors: 3,
      ok: true,
      pages: 2,
      records: written.length - 1 - images.length,
    });
    expect(await records(into)).toEqual(written);
  });

  test("carries a database monitor's connection URL in clear in the file and seals it again with this install's key", async () => {
    const from = await source();
    const url = "mysql://watcher:s3cret@db.example.test/app?sslmode=require";
    const database = await from.storage.monitors.create(
      {
        channels: [],
        config: { address: "db.example.test:3306", type: "mysql" },
        events: [],
        intervalMs: 60_000,
        name: "قاعدة الطلبات",
        retries: 0,
        tags: [],
        timeoutMs: 10_000,
      },
      await sealCredentials(from.key, { headers: [], url })
    );
    const lines = await exportLines(from, "configuration");
    expect(lines[0]).toContain(JSON.stringify(url).slice(1, -1));
    const into = await target();
    expect(
      (await importInstall(into.storage, into.key, fileOf(lines), now)).ok
    ).toBe(true);
    const sealed = await into.storage.monitors.credentialsOf(database.id);
    expect(sealed).not.toContain("s3cret");
    expect(await openCredentials(into.key, sealed ?? "")).toEqual({
      headers: [],
      url,
    });
    expect((await into.storage.monitors.find(database.id))?.target).toBe(
      "db.example.test:3306"
    );
  });

  test("carries each piece of content in both locales, an empty translation still empty", async () => {
    const from = await source();
    const into = await target();
    await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from, "configuration")),
      now
    );
    const components = await into.storage.components.list();
    expect(components.map((each) => [each.name, each.description])).toEqual([
      [{ ar: "الموقع", en: "Website" }, { en: "The site visitors use" }],
      [{ ar: "المدفوعات", en: "Payments" }, undefined],
    ]);
    const [main, english] = await into.storage.pages.list();
    expect(main?.title).toEqual({ ar: "حالة الخدمات", en: "Service status" });
    expect(english?.title).toEqual({ en: "Service status" });
    expect(await into.storage.pages.layout(main?.id ?? "")).toMatchObject([
      { kind: "group", name: { ar: "الأساس", en: "Core" } },
      { kind: "component" },
    ]);
    const incidents = await into.storage.incidents.list();
    expect(incidents.map((each) => each.title)).toEqual([
      { ar: "أخطاء الدفع", en: "Checkout errors" },
      { en: "Slow pages" },
    ]);
    expect(incidents[0]?.updates.map((each) => each.message)).toEqual([
      { ar: "نتحقق من الأمر.", en: "We are looking into it." },
      { en: "Fixed." },
    ]);
  });

  test("carries a Docker monitor's endpoint and container as they were, with its target", async () => {
    const from = await source();
    const docker = await from.storage.monitors.create(
      {
        channels: [],
        config: {
          container: "orders-api",
          endpoint: "http://socket-proxy:2375",
          type: "docker",
        },
        events: [],
        intervalMs: 60_000,
        name: "واجهة الطلبات",
        retries: 0,
        tags: [],
        timeoutMs: 10_000,
      },
      undefined
    );
    const lines = await exportLines(from, "configuration");
    const into = await target();
    expect(
      (await importInstall(into.storage, into.key, fileOf(lines), now)).ok
    ).toBe(true);
    const imported = await into.storage.monitors.find(docker.id);
    expect(imported?.config).toEqual(docker.config);
    expect(imported?.target).toBe("orders-api");
  });

  test("seals every credential again with this install's key, which the other install's key cannot open", async () => {
    const from = await source();
    const into = await target();
    await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from)),
      now
    );
    const sealed = await into.storage.monitors.credentialsOf(from.ids.api);
    expect(sealed).toBeDefined();
    expect((await openCredentials(into.key, sealed ?? ""))?.auth).toEqual({
      kind: "basic",
      password: monitorPassword,
      user: "raaqeb",
    });
    expect(await decrypt(from.key, sealed ?? "")).toBeUndefined();
    const [subscription] = await runSql(
      into.location,
      "SELECT credentials FROM subscriptions WHERE channel = 'webhook'"
    );
    expect(await decrypt(into.key, String(subscription?.credentials))).toBe(
      subscriberUrl
    );
  });

  test("carries the gap limits a monitor had, so its checks are judged as they were", async () => {
    const from = await source();
    const into = await target();
    const api = await from.storage.monitors.find(from.ids.api);
    if (!(api && isReadable(api))) {
      throw new Error("the fixture's API monitor is missing");
    }
    await from.storage.monitors.update(api.id, { ...api, intervalMs: minute });
    await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from)),
      now
    );
    const imported = await into.storage.monitors.find(api.id);
    expect(imported?.pastGapLimits).toEqual([
      { limitMs: 40 * minute, until: expect.any(Number) },
    ]);
    expect(await into.storage.monitors.list()).toEqual(
      await from.storage.monitors.list()
    );
  });

  test("carries an HTTP monitor's own proxy, its user name and password in clear in the file and sealed again with this install's key", async () => {
    const from = await source();
    const api = await from.storage.monitors.find(from.ids.api);
    if (api?.config.type !== "http") {
      throw new Error("the fixture's API monitor is an HTTP monitor");
    }
    const proxy = "http://proxy.example.test:3128";
    await from.storage.monitors.update(
      api.id,
      { ...api, config: { ...api.config, proxy } },
      await sealCredentials(from.key, {
        headers: [],
        proxyAuth: { password: "proxy password 9", user: "ops" },
      })
    );
    const lines = await exportLines(from);
    const header = JSON.parse(lines[0] ?? "{}");
    const row = header.configuration.monitors.find(
      (each: { id: string }) => each.id === api.id
    );
    expect(row.config).toMatchObject({ proxy });
    expect(row.credentials.proxyAuth).toEqual({
      password: "proxy password 9",
      user: "ops",
    });
    const into = await target();
    expect(
      (await importInstall(into.storage, into.key, fileOf(lines), now)).ok
    ).toBe(true);
    expect((await into.storage.monitors.find(api.id))?.config).toMatchObject({
      proxy,
    });
    const sealed = await into.storage.monitors.credentialsOf(api.id);
    expect(sealed).not.toContain("proxy password 9");
    expect((await openCredentials(into.key, sealed ?? ""))?.proxyAuth).toEqual({
      password: "proxy password 9",
      user: "ops",
    });
  });

  test("keeps a webhook subscriber apart by the SHA-256 of its URL, computed again from the URL", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from, "configuration");
    const header = JSON.parse(lines[0] ?? "{}");
    for (const row of header.configuration.subscriptions) {
      if (row.channel === "webhook") {
        row.address = "not the hash";
      }
    }
    await importInstall(
      into.storage,
      into.key,
      fileOf([JSON.stringify(header)]),
      now
    );
    const [subscription] = await runSql(
      into.location,
      "SELECT address FROM subscriptions WHERE channel = 'webhook'"
    );
    expect(subscription?.address).toBe(
      new Bun.CryptoHasher("sha256").update(subscriberUrl).digest("hex")
    );
  });

  test("seals each monitor's closed days and leaves today's checks in the head", async () => {
    const from = await source();
    const into = await target();
    await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from)),
      now
    );
    const head = await runSql(
      into.location,
      "SELECT DISTINCT started_at - started_at % 86400000 AS day FROM checks"
    );
    expect(head.map((row) => Number(row.day))).toEqual([today]);
    const sealed = await runSql(
      into.location,
      "SELECT day FROM sealed_days WHERE monitor_id = ? ORDER BY day",
      [from.ids.api]
    );
    expect(sealed.map((row) => Number(row.day))).toEqual([
      today - 3 * day,
      today - 2 * day,
      today - day,
    ]);
    expect(
      await into.storage.checks.rollups(from.ids.api, "day", today - day, today)
    ).toHaveLength(1);
  });

  test("gives a day that came as hourly rollups its daily rollup, summed from them", async () => {
    const from = await source();
    const into = await target();
    await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from)),
      now
    );
    expect(
      await into.storage.checks.rollups(
        from.ids.api,
        "day",
        today - 40 * day,
        today - 39 * day
      )
    ).toEqual([
      {
        at: today - 40 * day,
        averageMs: 150,
        checks: 9,
        degraded: 3,
        failed: 3,
        maxMs: 220,
        minMs: 100,
        monitorId: from.ids.api,
        observedMs: 3 * hour,
      },
    ]);
  });

  test("writes the settings that travel over the install's own and keeps the rest of its own", async () => {
    const from = await source();
    const into = await target();
    await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from)),
      now
    );
    expect(await into.storage.settings.get(installLanguage)).toBe("en");
    expect(await into.storage.settings.get(timeZone)).toBe("Asia/Riyadh");
    expect(await into.storage.settings.get(calendar)).toBe("hijri");
    expect(await into.storage.settings.get(publicAddress)).toBe(
      "https://target.example.test"
    );
  });

  test("carries no outgoing heartbeat, which a copy would send in the stopped original's place", async () => {
    const from = await source();
    await saveOutgoingHeartbeat(
      from.storage,
      from.key,
      "https://ping.example.test/a-secret-token"
    );
    const into = await target();
    const lines = await exportLines(from);
    expect(lines.join("\n")).toContain("install_language");
    expect(lines.join("\n")).not.toContain("heartbeat_url");
    await importInstall(into.storage, into.key, fileOf(lines), now);
    expect(await into.storage.settings.get(outgoingHeartbeatUrl)).toBe(
      undefined
    );
  });

  test("carries the channel the source chose for sign-in mail, never its oldest email channel, and no choice when the source made none", async () => {
    const from = await source();
    // An owner rotated mail: the older "Ops mail" may be an admin's, the newer one is chosen.
    const ops = await from.storage.channels.find(from.ids.email);
    const chosen = await from.storage.channels.create(
      {
        ...(ops ?? { config: {}, locale: undefined }),
        appliesToNew: false,
        name: "Owner's new mail",
        type: "email",
      },
      await from.storage.channels.credentialsOf(from.ids.email)
    );
    await from.storage.settings.remove(authEmailChannel);
    const unchosen = fileOf(await exportLines(from));
    await from.storage.settings.set(authEmailChannel, chosen.id);
    const carried = await target();
    await importInstall(
      carried.storage,
      carried.key,
      fileOf(await exportLines(from)),
      now
    );
    expect(await carried.storage.settings.get(authEmailChannel)).toBe(
      chosen.id
    );
    const none = await target();
    await importInstall(none.storage, none.key, unchosen, now);
    expect(await none.storage.settings.get(authEmailChannel)).toBeUndefined();
  });

  test("of a version 1 file, from an install whose one operator made every channel, makes its oldest email channel the choice, as a version 2 file carries its own", async () => {
    const from = await source();
    const header = JSON.stringify(
      asVersion1(
        JSON.parse((await exportLines(from, "configuration"))[0] ?? "{}")
      )
    );
    const fresh = await target();
    await importInstall(fresh.storage, fresh.key, fileOf([header]), now);
    expect(await fresh.storage.settings.get(authEmailChannel)).toBe(
      from.ids.email
    );
    const chose = await target();
    await chose.storage.settings.set(authEmailChannel, "a deleted channel");
    await importInstall(chose.storage, chose.key, fileOf([header]), now);
    expect(await chose.storage.settings.get(authEmailChannel)).toBe(
      from.ids.email
    );
  });

  test("with the hold asked for, leaves the install under a notification hold since the import; without it, under none", async () => {
    const from = await source();
    const held = await target();
    expect(
      await importInstall(
        held.storage,
        held.key,
        fileOf(await exportLines(from)),
        now,
        true
      )
    ).toMatchObject({ ok: true });
    expect(await readNotificationHold(held.storage)).toBe(now);
    const free = await target();
    await importInstall(
      free.storage,
      free.key,
      fileOf(await exportLines(from)),
      now
    );
    expect(await readNotificationHold(free.storage)).toBeUndefined();
  });

  test("with the hold asked for, refused or failing, leaves no hold behind", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from);
    const broken = [...lines.slice(0, 40), "{not json", ...lines.slice(40)];
    await importInstall(into.storage, into.key, fileOf(broken), now, true);
    expect(await readNotificationHold(into.storage)).toBeUndefined();
    await importInstall(into.storage, into.key, fileOf(lines), now, false);
    expect(
      await importInstall(into.storage, into.key, fileOf(lines), now, true)
    ).toMatchObject({ ok: false, reason: "not_empty" });
    expect(await readNotificationHold(into.storage)).toBeUndefined();
  });

  test("a held install's own export carries no hold, so an import of it holds only when asked", async () => {
    const from = await source();
    const held = await target();
    await importInstall(
      held.storage,
      held.key,
      fileOf(await exportLines(from)),
      now,
      true
    );
    expect(await readNotificationHold(held.storage)).toBe(now);
    const into = await target();
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf(await exportLines(held)),
        now,
        false
      )
    ).toMatchObject({ ok: true });
    expect(await readNotificationHold(into.storage)).toBeUndefined();
  });

  test("creates each operator account the install lacks, with its role, name, deactivation and preferences, and no password, session or second step", async () => {
    const from = await source();
    const into = await target();
    await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from, "configuration")),
      now
    );
    expect(
      await into.storage.operatorAccounts.find(sourceOwnerId)
    ).toMatchObject({
      app: false,
      deactivatedAt: null,
      email: "owner@source.example.test",
      role: "owner",
      secondStep: false,
    });
    expect(
      await into.storage.operatorAccounts.find(sourceEditorId)
    ).toMatchObject({
      deactivatedAt: expect.any(Number),
      name: "Huda",
      preferences: {
        calendar: "hijri",
        clock: "24h",
        operatorLanguage: "en",
        timeZone: "Asia/Riyadh",
      },
      role: "editor",
    });
    expect(await count(into, "auth_account")).toBe(0);
    expect(await count(into, "auth_session")).toBe(0);
    expect(await count(into, "auth_two_factor")).toBe(0);
  });

  test("keeps the account the install has at an address the file carries as the install has it, and its own operator's", async () => {
    const from = await source();
    const into = await target();
    await runSql(
      into.location,
      "INSERT INTO auth_user (id, name, email, email_verified, role, created_at, updated_at) VALUES ('mine', 'Mine', 'HUDA@source.example.test', 1, 'owner', 0, 0)"
    );
    await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from, "configuration")),
      now
    );
    const accounts = await into.storage.operatorAccounts.list();
    expect(accounts.map((each) => [each.id, each.email, each.role])).toEqual([
      ["mine", "HUDA@source.example.test", "owner"],
      [sourceOwnerId, "owner@source.example.test", "owner"],
    ]);
  });

  test("of a file with no operator accounts, as one written before them, creates none", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from, "configuration");
    const header = JSON.parse(lines[0] ?? "{}");
    header.configuration.operatorAccounts = undefined;
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([JSON.stringify(header)]),
        now
      )
    ).toMatchObject({ ok: true });
    expect(await count(into, "auth_user")).toBe(0);
  });

  test("moves the change counter once, at its end", async () => {
    const from = await source();
    const into = await target();
    const before = await into.storage.changeCounter();
    await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from)),
      now
    );
    expect(await into.storage.changeCounter()).toBe(before + 1);
  });

  test("makes the export size read again, so the page after an import does not show the empty install's", async () => {
    const from = await source();
    const into = await target();
    const before = await exportSizes(into.storage, into.key, now);
    await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from)),
      now
    );
    // A minute later: the kept answer of five would still hold.
    const filled = await exportSizes(into.storage, into.key, now + minute);
    expect(before.ok && filled.ok && filled.full > before.full).toBe(true);
  });

  test("of the configuration mode writes the configuration and no history", async () => {
    const from = await source();
    const into = await target();
    const answer = await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from, "configuration")),
      now
    );
    expect(answer).toEqual({ monitors: 3, ok: true, pages: 2, records: 0 });
    expect(await count(into, "monitors")).toBe(3);
    expect(await count(into, "checks")).toBe(0);
  });

  test("is refused by an install that holds a monitor, a page or a component, and writes nothing", async () => {
    const from = await source();
    const into = await target();
    await into.storage.components.create({
      description: undefined,
      monitorIds: [],
      name: { ar: "Web" },
      status: "operational",
    });
    const before = await into.storage.changeCounter();
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf(await exportLines(from)),
        now
      )
    ).toEqual({ ok: false, reason: "not_empty" });
    expect(await count(into, "monitors")).toBe(0);
    expect(await into.storage.settings.get(installLanguage)).toBe("ar");
    expect(await into.storage.changeCounter()).toBe(before);
  });

  test("carries the status a component had before an incident, and reads one from a file written before Raaqeb kept it as unknown", async () => {
    const from = await source();
    const exported = await exportLines(from, "configuration");
    const header = JSON.parse(exported[0] ?? "{}");
    const kept = header.configuration.incidentStatuses.filter(
      (each: { statusBefore: string | null }) => each.statusBefore !== null
    );
    expect(
      kept.map((each: { statusBefore: string }) => each.statusBefore)
    ).toEqual(["degraded_performance"]);
    const into = await target();
    for (const each of header.configuration.incidentStatuses) {
      each.statusBefore = undefined;
    }
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([JSON.stringify(header)]),
        now
      )
    ).toMatchObject({ ok: true });
    const [row] = await runSql(
      into.location,
      "SELECT count(*) AS n FROM incident_statuses WHERE status_before IS NOT NULL"
    );
    expect(Number(row?.n)).toBe(0);
    expect(
      (await into.storage.incidents.list()).flatMap((incident) =>
        incident.updates.flatMap((update) =>
          update.statuses.filter((each) => "before" in each)
        )
      )
    ).toEqual([]);
  });

  test("carries when an outage was acknowledged, and reads an outage from a file written before Raaqeb kept it as not acknowledged", async () => {
    const from = await source();
    const lines = await exportLines(from);
    const into = await target();
    await importInstall(into.storage, into.key, fileOf(lines), now);
    expect(
      (await into.storage.outages.ongoing()).map((each) => each.acknowledgedAt)
    ).toEqual([now - 2 * minute]);
    const older = await target();
    const withoutField = lines.map((line) => {
      const record = JSON.parse(line);
      if (record.kind !== "outage") {
        return line;
      }
      record.acknowledgedAt = undefined;
      return JSON.stringify(record);
    });
    expect(withoutField.join("\n")).not.toContain("acknowledgedAt");
    expect(
      await importInstall(older.storage, older.key, fileOf(withoutField), now)
    ).toMatchObject({ ok: true });
    const outages = await older.storage.outages.ongoing();
    expect(outages).toHaveLength(1);
    expect(outages[0]?.acknowledgedAt).toBeUndefined();
  });

  test("of a version 1 file, written before domain expiring, switches the event on for each monitor with an event on, as the migration does, and keeps a silenced one silent", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from, "configuration");
    const header = JSON.parse(lines[0] ?? "{}");
    asVersion1(header);
    const rows: { events: string[]; id: string }[] =
      header.configuration.monitors;
    for (const row of rows) {
      row.events = row.events.filter((kind) => kind !== "domain_expiring");
    }
    const [silent, ...others] = rows;
    if (!silent) {
      throw new Error("the fixture has monitors");
    }
    silent.events = [];
    expect(
      (
        await importInstall(
          into.storage,
          into.key,
          fileOf([JSON.stringify(header)]),
          now
        )
      ).ok
    ).toBe(true);
    expect((await into.storage.monitors.find(silent.id))?.events).toEqual([]);
    for (const row of others) {
      // biome-ignore lint/performance/noAwaitInLoops: one monitor at a time
      const monitor = await into.storage.monitors.find(row.id);
      expect<unknown>(monitor?.events).toEqual([
        ...row.events,
        "domain_expiring",
      ]);
    }
  });

  test("of a version 1 file, a 0.1 or 0.2 backup with no proxy on any monitor, imports as it always did", async () => {
    const from = await source();
    const into = await target();
    // Such a backup carries its page images in the header.
    const header = JSON.parse(await imagesInHeader(from));
    expect(header.version).toBe(3);
    expect(header.configuration.pageImages).toHaveLength(1);
    const result = await importInstall(
      into.storage,
      into.key,
      fileOf([JSON.stringify(asVersion1(header))]),
      now
    );
    expect(result.ok).toBe(true);
    const api = await into.storage.monitors.find(from.ids.api);
    expect(api?.config).not.toHaveProperty("proxy");
    expect(await count(into, "monitors")).toBe(await count(from, "monitors"));
    expect(await count(into, "page_images")).toBe(1);
  });

  test("of a file of version 1, written before maintenance series, imports its windows with no series", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from, "configuration");
    const header = asVersion1(JSON.parse(lines[0] ?? "{}"));
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([JSON.stringify(header)]),
        now
      )
    ).toMatchObject({ ok: true });
    expect(await into.storage.maintenance.listSeries()).toEqual([]);
    expect(
      (await into.storage.maintenance.list()).map((each) => each.title)
    ).toEqual([{ ar: "ترقية", en: "Upgrade" }]);
  });

  test("of a file written before thresholds gives each monitor one check either way", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from, "configuration");
    const header = JSON.parse(lines[0] ?? "{}");
    header.version = 2;
    // Version 2 wrote no pause end and no past gap limits.
    expect(header.configuration.monitors[0]).toHaveProperty("resumeAt");
    header.configuration.monitors = header.configuration.monitors.map(
      ({
        pastGapLimits: _limits,
        resumeAt: _,
        ...monitor
      }: Record<string, unknown>) => monitor
    );
    for (const monitor of header.configuration.monitors) {
      monitor.failureThreshold = undefined;
      monitor.successThreshold = undefined;
    }
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([JSON.stringify(header)]),
        now
      )
    ).toMatchObject({ ok: true });
    expect(await into.storage.monitors.list()).toEqual(
      (await from.storage.monitors.list()).map((monitor) => ({
        ...monitor,
        failureThreshold: undefined,
        successThreshold: undefined,
      }))
    );
  });

  test("keeps a monitor its file's, and what a monitor depends on", async () => {
    const from = await source();
    const into = await target();
    const [monitor] = await from.storage.monitors.list();
    const managed = { key: "shop", source: "checkout" };
    if (!(monitor && isReadable(monitor))) {
      throw new Error("the source has no monitor");
    }
    await from.storage.monitors.applyManaged({
      create: [],
      remove: [],
      update: [
        {
          credentials: await from.storage.monitors.credentialsOf(monitor.id),
          fields: monitor,
          id: monitor.id,
          managed,
          seenAt: monitor.updatedAt,
        },
      ],
    });
    await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from)),
      now
    );
    expect(await into.storage.monitors.find(monitor.id)).toMatchObject({
      managed,
      name: monitor.name,
    });
    const dependent = (await into.storage.monitors.list()).find(
      ({ name }) => name === "DNS"
    );
    expect(dependent?.dependsOn).toEqual([monitor.id]);
  });

  test.each([
    // Version 2 wrote no pause end and no past gap limits, and neither it nor 3 what manages a monitor or what it depends on.
    [2, ["pastGapLimits", "resumeAt", "source", "sourceKey"]],
    [3, ["source", "sourceKey"]],
  ])(
    "of a version %i file imports its monitors as they were",
    async (version, later) => {
      const from = await source();
      const into = await target();
      const lines = await exportLines(from, "configuration");
      const header = JSON.parse(lines[0] ?? "{}");
      header.version = version;
      const { monitorDependencies: _none, ...older } = header.configuration;
      header.configuration = older;
      for (const monitor of header.configuration.monitors) {
        for (const field of later) {
          expect(monitor).toHaveProperty(field);
          delete monitor[field];
        }
      }
      expect(
        await importInstall(
          into.storage,
          into.key,
          fileOf([JSON.stringify(header)]),
          now
        )
      ).toMatchObject({ ok: true });
      expect(await into.storage.monitors.list()).toEqual(
        (await from.storage.monitors.list()).map(
          ({ dependsOn: _, ...monitor }) => monitor
        )
      );
    }
  );

  test("a file written before a channel could choose: its channels take every event", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from, "configuration");
    const header = JSON.parse(lines[0] ?? "{}");
    expect(header.configuration.channels[1].events).toEqual([
      "down",
      "recovered",
    ]);
    header.configuration.channels = header.configuration.channels.map(
      ({ events: _, ...channel }: Record<string, unknown>) => channel
    );
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([JSON.stringify(header)]),
        now
      )
    ).toMatchObject({ ok: true });
    const every = [
      "down",
      "recovered",
      "degraded_started",
      "degraded_ended",
      "certificate_expiring",
      "domain_expiring",
    ];
    expect<unknown>(
      (await into.storage.channels.list()).map((each) => each.events)
    ).toEqual([every, every]);
  });

  test("of a monitor with more past gap limits than Raaqeb keeps: refused, with as many as it keeps taken", async () => {
    const from = await source();
    const header = JSON.parse(
      (await exportLines(from, "configuration"))[0] ?? "{}"
    );
    const withLimits = (length: number) => {
      header.configuration.monitors[0].pastGapLimits = Array.from(
        { length },
        (_, index) => ({ limitMs: minute, until: index })
      );
      return fileOf([JSON.stringify(header)]);
    };
    const into = await target();
    expect(
      await importInstall(into.storage, into.key, withLimits(101), now)
    ).toEqual({
      issue: {
        code: "too_many",
        path: [
          "configuration",
          "monitors",
          expect.any(Number),
          "pastGapLimits",
        ],
        values: { max: 100 },
      },
      line: 1,
      ok: false,
      reason: "invalid",
    });
    expect(
      await importInstall(into.storage, into.key, withLimits(100), now)
    ).toMatchObject({ ok: true });
  });

  test("a file written before incidents had a start: its incidents import with none", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from, "configuration");
    const header = JSON.parse(lines[0] ?? "{}");
    expect(header.configuration.incidents[0]).toHaveProperty("beganAt");
    header.configuration.incidents = header.configuration.incidents.map(
      ({ beganAt: _, ...incident }: Record<string, unknown>) => incident
    );
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([JSON.stringify(header)]),
        now
      )
    ).toMatchObject({ ok: true });
    const written = await from.storage.incidents.list();
    expect(written.some((each) => each.beganAt !== undefined)).toBe(true);
    expect(await into.storage.incidents.list()).toEqual(
      written.map(({ beganAt: _, ...incident }) => incident)
    );
  });

  test("of a file of another version is refused as such", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from, "configuration");
    const header = JSON.parse(lines[0] ?? "{}");
    header.version = 4;
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([JSON.stringify(header)]),
        now
      )
    ).toEqual({ ok: false, reason: "version" });
  });

  test("of bytes that are not an export is refused at its first line", async () => {
    const into = await target();
    expect(
      await importInstall(
        into.storage,
        into.key,
        new Blob(["not zstd"]).stream(),
        now
      )
    ).toEqual({ line: 1, ok: false, reason: "invalid" });
    expect(
      await importInstall(into.storage, into.key, fileOf(["{}"]), now)
    ).toEqual({ line: 1, ok: false, reason: "invalid" });
    expect(
      await importInstall(into.storage, into.key, fileOf([]), now)
    ).toEqual({ line: 1, ok: false, reason: "invalid" });
  });

  test("a file written before it named the monitors it leaves out: imports, and names none", async () => {
    const from = await source();
    const into = await target();
    const header = JSON.parse(
      (await exportLines(from, "configuration"))[0] ?? "{}"
    );
    expect(header.leftOut).toEqual([]);
    const { leftOut: _, ...before } = header;
    const answer = await importInstall(
      into.storage,
      into.key,
      fileOf([JSON.stringify(before)]),
      now
    );
    expect(answer).toMatchObject({
      monitors: header.configuration.monitors.length,
      ok: true,
    });
    expect(answer).not.toHaveProperty("leftOut");
  });

  test.each([
    ["a text in place of the list", "API", []],
    ["a name that is no text", ["API", 7], [1]],
  ])(
    "a first line whose left out monitors are %s: refused at its place",
    async (_, leftOut, at) => {
      const from = await source();
      const into = await target();
      const header = JSON.parse(
        (await exportLines(from, "configuration"))[0] ?? "{}"
      );
      const file = fileOf([JSON.stringify({ ...header, leftOut })]);
      expect(await importInstall(into.storage, into.key, file, now)).toEqual({
        issue: { code: "wrong_type", path: ["leftOut", ...at] },
        line: 1,
        ok: false,
        reason: "invalid",
      });
      expect(await empty(into)).toBe(true);
    }
  );

  test("with a monitor's key its check type does not have: refused with the rule and its place", async () => {
    const from = await source();
    const into = await target();
    const header = JSON.parse(
      (await exportLines(from, "configuration"))[0] ?? "{}"
    );
    const at = header.configuration.monitors.findIndex(
      (row: { checkType: string }) => row.checkType === "http"
    );
    header.configuration.monitors[at].config.asertions = [];
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([JSON.stringify(header)]),
        now
      )
    ).toEqual({
      issue: {
        code: "unknown_key",
        path: ["configuration", "monitors", at, "config"],
        values: { keys: "asertions" },
      },
      line: 1,
      ok: false,
      reason: "invalid",
    });
    expect(await empty(into)).toBe(true);
  });

  test("that fails at a line takes out everything it wrote, leaves the install's settings and counter as they were, and names the line", async () => {
    const from = await source();
    const into = await target();
    await from.storage.transfer.writeCover({
      endsAt: today,
      spans: [{ from: today - hour, monitorIds: [from.ids.api], to: today }],
      windowId: "a window of a component since deleted",
    });
    const lines = await exportLines(from);
    const broken = [...lines.slice(0, 40), "{not json", ...lines.slice(40)];
    const before = await into.storage.changeCounter();
    expect(
      await importInstall(into.storage, into.key, fileOf(broken), now)
    ).toEqual({ line: 41, ok: false, reason: "invalid" });
    expect(await empty(into)).toBe(true);
    expect(await count(into, "channels")).toBe(0);
    expect(await count(into, "subscriptions")).toBe(0);
    expect(await into.storage.settings.get(installLanguage)).toBe("ar");
    expect(await into.storage.changeCounter()).toBe(before);
  });

  test("refuses a window's cover whose span ends before it starts, at its line", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from);
    const cover = JSON.stringify({
      endsAt: "2026-09-27T04:00:00.000Z",
      kind: "cover",
      spans: [
        {
          from: "2026-09-27T04:00:00.000Z",
          monitors: [from.ids.api],
          to: "2026-09-27T02:00:00.000Z",
        },
      ],
      window: "w",
    });
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([...lines, cover]),
        now
      )
    ).toEqual({ line: lines.length + 1, ok: false, reason: "invalid" });
    expect(await empty(into)).toBe(true);
  });

  test("that fails at a line takes out the operator accounts it wrote too", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from);
    const broken = [...lines.slice(0, 40), "{not json", ...lines.slice(40)];
    await importInstall(into.storage, into.key, fileOf(broken), now);
    expect(await count(into, "auth_user")).toBe(0);
  });

  test("that fails at a line and cannot take out what it wrote is unavailable, so the operator does not read a clean refusal", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from);
    const broken = [...lines.slice(0, 40), "{not json", ...lines.slice(40)];
    const stuck: typeof into.storage = {
      ...into.storage,
      transfer: {
        ...into.storage.transfer,
        remove: () => Promise.reject(new Error("the database went away")),
      },
    };
    const log = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await importInstall(stuck, into.key, fileOf(broken), now)).toEqual(
        { ok: false, reason: "unavailable" }
      );
      expect(String(log.mock.calls[0]?.[0])).toContain(
        "the import could not take out what it wrote"
      );
    } finally {
      log.mockRestore();
    }
  });

  test("whose write the database refused is the file's fault while the database answers, and unavailable once it stopped answering", async () => {
    const from = await source();
    const into = await target();
    const file = fileOf(await exportLines(from, "configuration"));
    const refusing = (counter: () => Promise<number>): typeof into.storage => ({
      ...into.storage,
      changeCounter: counter,
      transfer: {
        ...into.storage.transfer,
        restore: () =>
          Promise.reject(new Error("FOREIGN KEY constraint failed")),
      },
    });
    const log = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(
        await importInstall(
          refusing(() => into.storage.changeCounter()),
          into.key,
          file,
          now
        )
      ).toEqual({ line: 1, ok: false, reason: "invalid" });
      expect(
        await importInstall(
          refusing(() => Promise.reject(new Error("the database went away"))),
          into.key,
          fileOf(await exportLines(from, "configuration")),
          now
        )
      ).toEqual({ ok: false, reason: "unavailable" });
    } finally {
      log.mockRestore();
    }
  });

  test("refuses a record of a monitor its configuration does not hold", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from);
    const stray = JSON.parse(lines[5] ?? "{}");
    stray.monitor = "no-such-monitor";
    const broken = [
      ...lines.slice(0, 5),
      JSON.stringify(stray),
      ...lines.slice(6),
    ];
    expect(
      await importInstall(into.storage, into.key, fileOf(broken), now)
    ).toEqual({ line: 6, ok: false, reason: "invalid" });
    expect(await empty(into)).toBe(true);
  });

  test("refuses history after a header of the configuration mode", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from);
    const header = JSON.parse(lines[0] ?? "{}");
    header.mode = "configuration";
    // The page image on line 2 belongs to the configuration; the history after it does not.
    expect(lines[1]).toContain('"kind":"image"');
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([JSON.stringify(header), ...lines.slice(1)]),
        now
      )
    ).toEqual({ line: 3, ok: false, reason: "invalid" });
    expect(await empty(into)).toBe(true);
  });

  test("keeps a channel the install already has under the same id, and takes out none of the install's own when it fails", async () => {
    const from = await source();
    const into = await target();
    const first = await importInstall(
      into.storage,
      into.key,
      fileOf(await exportLines(from, "configuration")),
      now
    );
    expect(first.ok).toBe(true);
    await into.storage.monitors.remove([
      from.ids.api,
      from.ids.backup,
      from.ids.dns,
    ]);
    await Promise.all(
      (await into.storage.pages.list()).map((page) =>
        into.storage.pages.remove(page.id)
      )
    );
    await Promise.all(
      (await into.storage.components.list()).map((component) =>
        into.storage.components.remove(component.id)
      )
    );
    await Promise.all(
      (await into.storage.incidents.list()).map((incident) =>
        into.storage.incidents.remove(incident.id)
      )
    );
    await Promise.all(
      (await into.storage.maintenance.list()).map((window) =>
        into.storage.maintenance.remove(window.id)
      )
    );
    await into.storage.channels.update(from.ids.email, {
      appliesToNew: false,
      config: {},
      locale: undefined,
      name: "Renamed here",
      type: "email",
    });
    const lines = await exportLines(from);
    const broken = [...lines, "{not json"];
    expect(
      (await importInstall(into.storage, into.key, fileOf(broken), now)).ok
    ).toBe(false);
    expect((await into.storage.channels.find(from.ids.email))?.name).toBe(
      "Renamed here"
    );
    expect(
      await importInstall(into.storage, into.key, fileOf(lines), now)
    ).toMatchObject({ ok: true });
    expect((await into.storage.channels.find(from.ids.email))?.name).toBe(
      "Renamed here"
    );
  });

  test("runs one at a time: of two at once, the second meets the first one's monitors", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from);
    const answers = await Promise.all([
      importInstall(into.storage, into.key, fileOf(lines), now),
      importInstall(into.storage, into.key, fileOf(lines), now),
    ]);
    expect(answers.map((answer) => answer.ok).sort()).toEqual([false, true]);
    expect(answers).toContainEqual({ ok: false, reason: "not_empty" });
  });

  test("round-trips a monitor with more records than one batch writes", async () => {
    const from = await source();
    const into = await target();
    await checksEvery(
      from.storage,
      from.ids.dns,
      today - day,
      today - day + 1300 * minute,
      minute
    );
    const lines = await exportLines(from);
    expect(
      lines.filter((line) => line.includes(from.ids.dns)).length
    ).toBeGreaterThan(1300);
    await importInstall(into.storage, into.key, fileOf(lines), now);
    expect(await records(into)).toEqual(await records(from));
  });

  test("round-trips a file whose monitors' records are interleaved", async () => {
    const from = await source();
    const into = await target();
    const [header = "", ...history] = await exportLines(from);
    const api = history.filter((line) => line.includes(from.ids.api));
    const rest = history.filter((line) => !line.includes(from.ids.api));
    const half = Math.floor(api.length / 2);
    const mixed = [header, ...api.slice(0, half), ...rest, ...api.slice(half)];
    expect(
      await importInstall(into.storage, into.key, fileOf(mixed), now)
    ).toMatchObject({ ok: true });
    expect(await records(into)).toEqual(await records(from));
  });

  test("refuses a configuration the database will not hold together, at its first line, and writes nothing", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from, "configuration");
    const header = JSON.parse(lines[0] ?? "{}");
    header.configuration.pageComponents[0].componentId = "no-such-component";
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([JSON.stringify(header)]),
        now
      )
    ).toEqual({ line: 1, ok: false, reason: "invalid" });
    expect(await empty(into)).toBe(true);
  });

  test("never writes a refused batch's values to the log, since they hold tokens and addresses", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from, "configuration");
    const header = JSON.parse(lines[0] ?? "{}");
    for (const row of header.configuration.subscriptions) {
      row.pageId = "no-such-page";
    }
    const token = String(header.configuration.subscriptions[0]?.token);
    const written: string[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    try {
      expect(
        await importInstall(
          into.storage,
          into.key,
          fileOf([JSON.stringify(header)]),
          now
        )
      ).toEqual({ line: 1, ok: false, reason: "invalid" });
    } finally {
      spy.mockRestore();
    }
    expect(written.join("")).toContain("constraint");
    expect(written.join("")).not.toContain(token);
    expect(written.join("")).not.toContain("visitor@example.test");
  });

  test("refuses a setting whose value does not fit the setting, at the header, and writes nothing", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from, "configuration");
    const header = JSON.parse(lines[0] ?? "{}");
    for (const row of header.configuration.settings) {
      if (row.key === "retention_days") {
        row.value = -1;
      }
    }
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([JSON.stringify(header)]),
        now
      )
    ).toEqual({ line: 1, ok: false, reason: "invalid" });
    expect(await empty(into)).toBe(true);
    expect(await into.storage.settings.get(installLanguage)).toBe("ar");
  });

  /** A row of the file's JSON, which a test edits as a hand would. */
  type Row = Record<string, unknown>;

  /** A channel's values in the file: field name to text. */
  const values = (value: unknown) =>
    z.record(z.string(), z.string()).parse(value);

  /** What an empty install answers to the configuration export of `from` with one row of `table` edited, the row found by `pick`, and whether the install is still empty after. */
  async function importEdited(
    from: Install,
    table: "channels" | "monitors",
    pick: (row: Row) => boolean,
    edit: (row: Row) => void
  ): Promise<{ answer: unknown; empty: boolean }> {
    const header = JSON.parse(
      (await exportLines(from, "configuration"))[0] ?? "{}"
    );
    const row = header.configuration[table].find(pick);
    if (!row) {
      throw new Error(`no such row of ${table}`);
    }
    edit(row);
    const into = await target();
    const answer = await importInstall(
      into.storage,
      into.key,
      fileOf([JSON.stringify(header)]),
      now
    );
    return { answer, empty: await empty(into) };
  }

  const refusedAtHeader = {
    answer: { line: 1, ok: false, reason: "invalid" },
    empty: true,
  };

  // One test per edit: each needs an install of its own, and installs are what the time goes to.
  test.each<[string, number]>([
    ["intervalMs", 0],
    ["intervalMs", intervalMinMs - 1],
    ["intervalMs", intervalMaxMs + 1],
    ["timeoutMs", 0],
    ["timeoutMs", timeoutMaxMs + 1],
    ["retries", retriesMax + 1],
    ["degradedMs", 0],
    ["reminderMs", reminderMinMs - 1],
    ["retentionDays", 0],
  ])(
    "refuses a monitor whose %s is %d, outside what its form takes, at the header, and writes nothing",
    async (field, value) => {
      const answer = await importEdited(
        await source(),
        "monitors",
        () => true,
        (row) => {
          row[field] = value;
        }
      );
      expect(answer).toMatchObject({
        ...refusedAtHeader,
        answer: { issue: { path: ["configuration", "monitors", 0, field] } },
      });
      expect(answer.answer).toMatchObject(refusedAtHeader.answer);
    }
  );

  const email = (row: Row) => row.type === "email";
  const webhook = (row: Row) => row.type === "webhook";
  test.each<[string, (row: Row) => boolean, (row: Row) => void]>([
    [
      "a required value missing",
      email,
      (row) => {
        row.config = { ...values(row.config), host: undefined };
      },
    ],
    [
      "a value that does not fit its field",
      email,
      (row) => {
        row.config = { ...values(row.config), port: "0" };
      },
    ],
    [
      "a webhook address that is no URL",
      webhook,
      (row) => {
        row.credentials = { ...values(row.credentials), url: "not a url" };
      },
    ],
    [
      "a secret in clear",
      email,
      (row) => {
        row.config = { ...values(row.config), ...values(row.credentials) };
        row.credentials = null;
      },
    ],
    [
      "a name its type does not declare",
      email,
      (row) => {
        row.config = { ...values(row.config), extra: "x" };
      },
    ],
  ])(
    "refuses a channel with %s, at the header, and writes nothing",
    async (_, pick, edit) => {
      expect(
        await importEdited(await source(), "channels", pick, edit)
      ).toEqual(refusedAtHeader);
    }
  );

  /** The configuration mode's export as a file written before the images had lines of their own carries it: every image in the header. */
  async function imagesInHeader(from: Install): Promise<string> {
    const [first, ...images] = (await exportLines(from, "configuration")).map(
      (line) => JSON.parse(line)
    );
    first.configuration.pageImages = images.map(
      ({ image, kind: _, page, ...row }) => ({
        ...row,
        kind: image,
        pageId: page,
      })
    );
    return JSON.stringify(first);
  }

  /** The configuration's header, images in it, with its one page image's type and bytes replaced, and the image's page. */
  async function withImage(
    from: Install,
    contentType: string,
    body: Uint8Array
  ): Promise<{ header: string; pageId: string }> {
    const header = JSON.parse(await imagesInHeader(from));
    const [image] = header.configuration.pageImages;
    image.contentType = contentType;
    image.body = body.toBase64();
    return { header: JSON.stringify(header), pageId: image.pageId };
  }

  const pngBytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  test("takes a page image for what its bytes say, never the type or hash the file names, and serves it under its sandbox policy", async () => {
    const from = await source();
    const into = await target();
    const png = new Uint8Array([...pngBytes, 9, 9, 9]);
    const { header, pageId } = await withImage(from, "text/html", png);
    const lines = JSON.parse(header);
    lines.configuration.pageImages[0].hash = "not-its-hash";
    expect(
      (
        await importInstall(
          into.storage,
          into.key,
          fileOf([JSON.stringify(lines)]),
          now
        )
      ).ok
    ).toBe(true);
    const served = await pageImageResponse(
      into.storage,
      pageId,
      "logo",
      new Request("http://status.example.test/"),
      () => Promise.resolve(false)
    );
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("content-security-policy")).toBe(imagePolicy);
    expect(served.headers.get("etag")).toBe(
      `"${new Bun.CryptoHasher("sha256").update(png).digest("hex")}"`
    );
  });

  test("refuses a page image whose bytes are no image of its kind, such as HTML with a script, at the header, and writes nothing", async () => {
    const from = await source();
    const into = await target();
    const { header, pageId } = await withImage(
      from,
      "text/html",
      new TextEncoder().encode(
        "<!doctype html><script>fetch('/admin/monitors')</script>"
      )
    );
    expect(
      await importInstall(into.storage, into.key, fileOf([header]), now)
    ).toEqual({ line: 1, ok: false, reason: "invalid" });
    expect(await empty(into)).toBe(true);
    const served = await pageImageResponse(
      into.storage,
      pageId,
      "logo",
      new Request("http://status.example.test/"),
      () => Promise.resolve(true)
    );
    expect(served.status).toBe(404);
  });

  test("refuses a page image larger than an upload of its kind may be, at the header", async () => {
    const from = await source();
    const into = await target();
    const large = new Uint8Array(pageImageMaxBytes.logo + 1);
    large.set(pngBytes);
    const { header } = await withImage(from, "image/png", large);
    expect(
      await importInstall(into.storage, into.key, fileOf([header]), now)
    ).toEqual({ line: 1, ok: false, reason: "invalid" });
    expect(await empty(into)).toBe(true);
  });

  test("refuses an image line whose bytes are no image of its kind, or whose page the file does not hold, at its line, writing nothing and logging nothing", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from);
    const image = JSON.parse(lines[1] ?? "{}");
    const edited = [
      {
        ...image,
        body: new TextEncoder()
          .encode("<!doctype html><script>alert(1)</script>")
          .toBase64(),
      },
      { ...image, page: "no-such-page" },
    ];
    // Refused as a file that is not an export, never as a write the database turned down, which the log reports.
    const log = spyOn(process.stderr, "write");
    try {
      for (const line of edited) {
        expect(
          // biome-ignore lint/performance/noAwaitInLoops: one import after another into one install
          await importInstall(
            into.storage,
            into.key,
            fileOf([lines[0] ?? "", JSON.stringify(line), ...lines.slice(2)]),
            now
          )
        ).toEqual({ line: 2, ok: false, reason: "invalid" });
        expect(await empty(into)).toBe(true);
        expect(await count(into, "page_images")).toBe(0);
      }
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  test("refuses an image line given twice, and takes out the image it wrote", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from);
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf([lines[0] ?? "", lines[1] ?? "", ...lines.slice(1)]),
        now
      )
    ).toEqual({ line: 3, ok: false, reason: "invalid" });
    expect(await empty(into)).toBe(true);
    expect(await count(into, "page_images")).toBe(0);
  });

  test("refuses a line past 8 MB as too large to read, by its number, and writes nothing", async () => {
    const into = await target();
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf(["x".repeat(8 * 1024 * 1024 + 1)]),
        now
      )
    ).toEqual({ line: 1, ok: false, reason: "line_too_large" });
    expect(await empty(into)).toBe(true);
  });

  test("takes a header as large as an older version wrote one: a page's three images at their size limits", async () => {
    const from = await source();
    const into = await target();
    const [{ id: pageId } = { id: "" }] = await from.storage.pages.list();
    for (const kind of pageImageKinds) {
      const body = new Uint8Array(pageImageMaxBytes[kind]);
      body.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      // biome-ignore lint/performance/noAwaitInLoops: three writes, one after another
      await from.storage.pages.setImage(pageId, {
        body,
        contentType: "image/png",
        hash: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
        kind,
      });
    }
    expect(
      (
        await importInstall(
          into.storage,
          into.key,
          fileOf([await imagesInHeader(from)]),
          now
        )
      ).ok
    ).toBe(true);
  });

  test("takes back the export of four pages, each with its three images at their size limits", async () => {
    const from = await source();
    const into = await target();
    const pages = await from.storage.pages.list();
    const [, english] = pages;
    for (const slug of ["third", "fourth"]) {
      if (english) {
        // biome-ignore lint/performance/noAwaitInLoops: two pages, one after another
        pages.push(await from.storage.pages.create({ ...english, slug }));
      }
    }
    for (const [index, page] of pages.entries()) {
      for (const kind of pageImageKinds) {
        const body = new Uint8Array(pageImageMaxBytes[kind]).fill(index);
        body.set(pngBytes);
        // biome-ignore lint/performance/noAwaitInLoops: one image after another
        await from.storage.pages.setImage(page.id, {
          body,
          contentType: "image/png",
          hash: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
          kind,
        });
      }
    }
    expect(pages).toHaveLength(4);
    expect(
      await importInstall(
        into.storage,
        into.key,
        fileOf(await exportLines(from)),
        now
      )
    ).toMatchObject({ ok: true, pages: 4 });
    for (const page of pages) {
      // biome-ignore lint/performance/noAwaitInLoops: one page after another
      expect(await into.storage.pages.images(page.id)).toEqual(
        await from.storage.pages.images(page.id)
      );
    }
  });

  test("refuses a blank line among the records, by its number", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from);
    const broken = [...lines.slice(0, 3), "", ...lines.slice(3)];
    expect(
      await importInstall(into.storage, into.key, fileOf(broken), now)
    ).toEqual({ line: 4, ok: false, reason: "invalid" });
    expect(await empty(into)).toBe(true);
  });

  test("keeps a day's daily rollup as the file gives it when the file carries its hours too", async () => {
    const from = await source();
    const into = await target();
    const lines = await exportLines(from);
    const hourly = lines.findIndex(
      (line) =>
        line.includes('"kind":"hourly"') &&
        line.includes(new Date(today - 40 * day).toISOString())
    );
    const daily = JSON.stringify({
      at: new Date(today - 40 * day).toISOString(),
      averageMs: 999,
      checks: 1,
      degraded: 0,
      failed: 0,
      kind: "daily",
      maxMs: 999,
      minMs: 999,
      monitor: from.ids.api,
      observedMs: 1000,
    });
    const withDaily = [
      ...lines.slice(0, hourly),
      daily,
      ...lines.slice(hourly),
    ];
    await importInstall(into.storage, into.key, fileOf(withDaily), now);
    expect(
      await into.storage.checks.rollups(
        from.ids.api,
        "day",
        today - 40 * day,
        today - 39 * day
      )
    ).toMatchObject([{ averageMs: 999, checks: 1 }]);
  });

  test("hands storage at most a batch of records at a time, so the history never sits in memory", async () => {
    const from = await source();
    const into = await target();
    await checksEvery(
      from.storage,
      from.ids.dns,
      today - day,
      today - day + 1300 * minute,
      minute
    );
    const sizes: number[] = [];
    const write = into.storage.transfer.writeChecks;
    const counting = {
      ...into.storage,
      transfer: {
        ...into.storage.transfer,
        writeChecks: (rows: Parameters<typeof write>[0]) => {
          sizes.push(rows.length);
          return write(rows);
        },
      },
    };
    await importInstall(
      counting,
      into.key,
      fileOf(await exportLines(from)),
      now
    );
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeGreaterThan(1300);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(500);
  });

  test("without a database is unavailable", async () => {
    const into = await target();
    expect(await importInstall(undefined, into.key, fileOf([]), now)).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });
});

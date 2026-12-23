import { afterEach, expect, test } from "bun:test";
import { type Scratch, scratchStorage } from "@/server/auth/fixture.ts";
import { saveSso } from "@/server/auth/sso.ts";
import { applyMonitors } from "@/server/monitors/apply.ts";
import { releaseMonitor } from "@/server/monitors/monitors.ts";
import { saveStorageSettings } from "@/server/settings/storage.ts";
import { runSql } from "@/server/storage/fixture.ts";
import { deactivate } from "@/server/team/team.ts";
import { changedNothing } from "@/shared/domain/audit.ts";
import { retentionDefaultDays } from "@/shared/schemas/monitor.ts";
import { monitorsFileSchema } from "@/shared/schemas/monitors-file.ts";

// What the audit log leaves out (src/routes/-admin.ts), by the answers of commands no management
// API call reaches: nothing written says so, and whatever may have written something never does.

let open: Scratch | undefined;
afterEach(async () => {
  await open?.cleanup();
  open = undefined;
});
async function scratch(): Promise<Scratch> {
  open = await scratchStorage();
  for (const [id, role] of [
    ["owner", "owner"],
    ["member", "editor"],
  ] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: one account after the other
    await runSql(
      open.location,
      "INSERT INTO auth_user (id, name, email, email_verified, role, created_at, updated_at) VALUES (?, '', ?, 0, ?, 1, 1)",
      [id, `${id}@example.com`, role]
    );
  }
  return open;
}

test("a monitor let go from its file twice: the second says that nothing changed", async () => {
  const { boot, storage } = await scratch();
  const entry = {
    config: { host: "127.0.0.1", port: 1, type: "tcp" },
    intervalMs: 60_000,
    key: "api",
    name: "API",
    retries: 0,
    timeoutMs: 1000,
  };
  const file = monitorsFileSchema.parse({ monitors: [entry], source: "shop" });
  const apply = () =>
    applyMonitors(storage, boot.installKey, file, {
      delete: false,
      dryRun: false,
    });
  expect(changedNothing(await apply())).toBe(false);
  expect(changedNothing(await apply())).toBe(true);

  const [monitor] = await storage.monitors.list();
  const release = () => releaseMonitor(storage, monitor?.id ?? "");
  expect(changedNothing(await release())).toBe(false);
  expect(changedNothing(await release())).toBe(true);
});

test("a setting saved at its default while the stored one cannot be read: a change", async () => {
  const { storage } = await scratch();
  await saveStorageSettings(storage, { retentionDays: 3000 });
  const unread = {
    ...storage,
    settings: {
      ...storage.settings,
      get: () => Promise.reject(new Error("the database is away")),
    },
  };
  const saved = await saveStorageSettings(unread, {
    retentionDays: retentionDefaultDays,
  });
  expect(saved).toMatchObject({ ok: true });
  expect(changedNothing(saved)).toBe(false);
});

test("required single sign-on saved the same: a change, since it ends the open password sessions", async () => {
  const { boot, location, storage } = await scratch();
  const save = (clientSecret?: string) =>
    saveSso(storage, boot.installKey, {
      clientId: "raaqeb",
      clientSecret,
      defaultRole: "viewer",
      discoveryUrl: "https://id.example.test/.well-known/openid-configuration",
      domains: [],
      enabled: true,
      name: "Example",
      requireSso: true,
      roleClaim: "",
      roleRules: [],
      signUp: "invitation",
    });
  await save("the client secret");
  await runSql(
    location,
    "INSERT INTO auth_session (id, user_id, token, expires_at, created_at, updated_at) VALUES ('open', 'member', 'open', 9000000000000, 1, 1)"
  );
  const saved = await save();
  expect(await storage.operatorAccounts.sessions("member", 0)).toEqual([]);
  expect(saved).toMatchObject({ ok: true });
  expect(changedNothing(saved)).toBe(false);
});

test("a deactivated account deactivated again: a change, since the time it holds moves", async () => {
  const { storage } = await scratch();
  const at = (now: number) =>
    deactivate(
      storage,
      { id: "owner", role: "owner" },
      { id: "member" },
      now,
      () => Promise.resolve("right")
    );
  await at(1000);
  const again = await at(2000);
  expect(await storage.operatorAccounts.find("member")).toMatchObject({
    deactivatedAt: 2000,
  });
  expect(again).toMatchObject({ ok: true });
  expect(changedNothing(again)).toBe(false);
});

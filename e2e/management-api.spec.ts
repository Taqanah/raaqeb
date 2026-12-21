// The management API on an install of its own: every operation of the
// table called by a key of every role, and with no key, an expired key and
// a revoked one; then a key's calls doing what the admin does, reading back
// no secret.

import { hashApiKey } from "@/server/api/keys.ts";
import {
  type ManagementOperation,
  managementOperations,
} from "@/shared/api/management.ts";
import { keyCan, type Role, roles } from "@/shared/domain/roles.ts";
import { expect, test } from "./support/fixtures.ts";
import { type Install, seedAccount, spawnInstall } from "./support/spawn.ts";

let install: Install;
let probeId = "";

const secretOf = (name: string) => `rqk_e2e-${name}-key-for-the-table`;

test.beforeAll(async () => {
  install = await spawnInstall({
    account: true,
    language: "en",
    records: async (storage) => {
      const accountOf = async (role: Role) => {
        const email = `${role}@example.com`;
        await seedAccount(storage, {
          email,
          name: role,
          password: "correct horse battery",
          role,
        });
        return (await storage.operatorAccounts.findByEmail(email))?.id ?? "";
      };
      for (const role of roles) {
        // biome-ignore lint/performance/noAwaitInLoops: five accounts, made in turn
        const accountId = await accountOf(role);
        await storage.apiKeys.create({
          accountId,
          createdAt: Date.now(),
          expiresAt: null,
          id: `key-${role}`,
          name: role,
          role,
          tokenHash: hashApiKey(secretOf(role)),
        });
      }
      probeId = (await storage.probes.create("Edge", "hash-of-no-token")).id;
      const owner =
        await storage.operatorAccounts.findByEmail("owner@example.com");
      for (const [id, expiresAt] of [
        ["expired", Date.now() - 1000],
        ["revoked", null],
      ] as const) {
        // biome-ignore lint/performance/noAwaitInLoops: two keys, made in turn
        await storage.apiKeys.create({
          accountId: owner?.id ?? "",
          createdAt: Date.now() - 2000,
          expiresAt,
          id,
          name: id,
          role: "owner",
          tokenHash: hashApiKey(secretOf(id)),
        });
      }
      await storage.apiKeys.revoke("revoked");
    },
  });
});

test.afterAll(async () => {
  await install.stop();
});

/** A request of the operation with made-up ids and an empty body, which the server refuses before it changes anything. */
function made(operation: ManagementOperation, secret?: string) {
  const path = operation.path.replaceAll(/\{\w+\}/g, "made-up");
  return fetch(`${install.origin}${path}`, {
    body: operation.body === undefined ? undefined : "{}",
    headers: {
      ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }),
      ...(operation.body === undefined
        ? {}
        : { "content-type": "application/json" }),
    },
    method: operation.method.toUpperCase(),
  });
}

const operations: [string, ManagementOperation][] =
  Object.entries(managementOperations);

test("every operation lets exactly the roles its permission names call it, and refuses the rest with forbidden", async () => {
  for (const [name, operation] of operations) {
    for (const role of roles) {
      // biome-ignore lint/performance/noAwaitInLoops: one call at a time, so no key's limit is spent
      const response = await made(operation, secretOf(role));
      const where = `${name} as ${role}: ${response.status}`;
      if (keyCan(role, operation.permission)) {
        expect([401, 403, 429], where).not.toContain(response.status);
      } else {
        expect(response.status, where).toBe(403);
        expect(await response.json(), where).toEqual({ reason: "forbidden" });
      }
    }
  }
});

test("every operation refuses a call with no key, an expired key or a revoked one, naming the Bearer scheme", async () => {
  for (const [name, operation] of operations) {
    for (const secret of [
      undefined,
      secretOf("expired"),
      secretOf("revoked"),
      "rqk_nobody-holds-this",
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: one call at a time
      const response = await made(operation, secret);
      const where = `${name} with ${secret ?? "no key"}`;
      expect(response.status, where).toBe(401);
      expect(response.headers.get("www-authenticate"), where).toBe("Bearer");
      expect(await response.json(), where).toEqual({
        reason: "unauthenticated",
      });
    }
  }
});

const call = (
  method: string,
  path: string,
  body?: unknown,
  role: Role = "owner"
) =>
  fetch(`${install.origin}/api/v1${path}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      authorization: `Bearer ${secretOf(role)}`,
      "content-type": "application/json",
    },
    method,
  });

test("a key creates, reads, lists, pauses, groups and deletes a monitor as the admin form does", async () => {
  const input = {
    config: { type: "http", url: "http://127.0.0.1:1/" },
    intervalMs: 3_600_000,
    name: "API site",
    retries: 0,
    timeoutMs: 1000,
  };
  const created = await call("POST", "/monitors", input, "editor");
  expect(created.status).toBe(201);
  const monitor = await created.json();
  expect(monitor).toMatchObject({ name: "API site", paused: false });

  const listed = await (await call("GET", "/monitors?limit=1")).json();
  expect(listed).toMatchObject({ limit: 1, offset: 0, total: 1 });
  expect(listed.items[0].id).toBe(monitor.id);

  expect((await call("POST", `/monitors/${monitor.id}/pause`)).status).toBe(
    204
  );
  // Pausing again changes nothing and answers the same.
  expect((await call("POST", `/monitors/${monitor.id}/pause`)).status).toBe(
    204
  );
  expect(
    await (
      await call("GET", `/monitors/${monitor.id}`, undefined, "viewer")
    ).json()
  ).toMatchObject({ id: monitor.id, paused: true });
  // A length gives the pause an end.
  const lasting = { durationMs: 1_800_000 };
  expect(
    (await call("POST", `/monitors/${monitor.id}/pause`, lasting)).status
  ).toBe(204);
  const paused = await (await call("GET", `/monitors/${monitor.id}`)).json();
  expect(paused.resumeAt - paused.updatedAt).toBe(1_800_000);
  // Any other body pauses with no end, as every body did before a pause could end.
  for (const body of [{}, { reason: "deploy" }, "not json"]) {
    // biome-ignore lint/performance/noAwaitInLoops: each body pauses the monitor the next one pauses again
    const answered = await fetch(
      `${install.origin}/api/v1/monitors/${monitor.id}/pause`,
      {
        body: typeof body === "string" ? body : JSON.stringify(body),
        headers: { authorization: `Bearer ${secretOf("owner")}` },
        method: "POST",
      }
    );
    expect(answered.status).toBe(204);
    const read = await (await call("GET", `/monitors/${monitor.id}`)).json();
    expect(read.paused).toBe(true);
    expect(read.resumeAt).toBeUndefined();
    await call("POST", `/monitors/${monitor.id}/pause`, lasting);
  }
  const outOfRange = await call("POST", `/monitors/${monitor.id}/pause`, {
    durationMs: 1000,
  });
  expect(outOfRange.status).toBe(422);
  expect((await outOfRange.json()).issues[0].path).toEqual(["durationMs"]);

  expect(
    (await call("POST", "/groups/Core/monitors", { monitorIds: [monitor.id] }))
      .status
  ).toBe(204);
  expect(await (await call("GET", "/groups")).json()).toMatchObject({
    items: [{ monitorIds: [monitor.id], name: "Core" }],
  });

  const refused = await call("PUT", `/monitors/${monitor.id}`, {
    ...input,
    intervalMs: 1,
  });
  expect(refused.status).toBe(422);
  const { issues } = await refused.json();
  expect(issues).toContainEqual(
    expect.objectContaining({ path: ["intervalMs"] })
  );

  expect((await call("DELETE", `/monitors/${monitor.id}`)).status).toBe(204);
  // Deleting again is the same answer: the monitor is gone either way.
  expect((await call("DELETE", `/monitors/${monitor.id}`)).status).toBe(204);
  expect((await call("GET", `/monitors/${monitor.id}`)).status).toBe(404);
});

test("a key reads the probes with their ids and states, and a monitor is placed on one by its id", async () => {
  const listed = await (
    await call("GET", "/probes", undefined, "viewer")
  ).json();
  expect(listed).toMatchObject({
    items: [{ id: probeId, name: "Edge", state: "never" }],
    total: 1,
  });
  const created = await call("POST", "/monitors", {
    config: { host: "127.0.0.1", port: 1, type: "tcp" },
    intervalMs: 3_600_000,
    locations: ["main", probeId],
    name: "Placed",
    retries: 0,
    timeoutMs: 1000,
  });
  expect(created.status).toBe(201);
  const monitor = await created.json();
  expect(monitor.locations).toEqual(["main", probeId]);
  expect((await call("DELETE", `/monitors/${monitor.id}`)).status).toBe(204);
});

test("a change answers the monitor as its read does, with the names of its stored credentials", async () => {
  const input = {
    config: { type: "http", url: "http://127.0.0.1:1/" },
    credentials: {
      auth: { kind: "basic", password: "hunter2-secret", user: "ops" },
      headers: [{ name: "X-Api-Key", value: "header-secret" }],
    },
    intervalMs: 3_600_000,
    name: "Credentialed",
    retries: 0,
    timeoutMs: 1000,
  };
  const created = await (await call("POST", "/monitors", input)).json();
  const changed = await call("PUT", `/monitors/${created.id}`, {
    ...input,
    credentials: { auth: { kind: "basic", user: "ops" }, headers: [] },
    name: "Credentialed again",
  });
  expect(changed.status).toBe(200);
  const text = await changed.text();
  expect(text).not.toContain("hunter2-secret");
  expect(text).not.toContain("header-secret");
  const read = await (await call("GET", `/monitors/${created.id}`)).json();
  expect(JSON.parse(text)).toEqual(read);
  expect(read).toMatchObject({
    credentials: { auth: { kind: "basic", user: "ops" }, headers: [] },
    name: "Credentialed again",
  });
  expect((await call("DELETE", `/monitors/${created.id}`)).status).toBe(204);
});

test("a refusal as invalid names the parts of the input a rule refused, as the docs promise", async () => {
  const issuesOf = async (response: Response) => {
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.reason).toBe("invalid");
    return body.issues;
  };
  expect(
    await issuesOf(
      await call("POST", "/channels", {
        appliesToNew: false,
        name: "Alerts",
        type: "ntfy",
        values: { server: "https://ntfy.example.test/path", topic: "alerts" },
      })
    )
  ).toEqual([expect.objectContaining({ path: ["values", "server"] })]);
  expect(
    await issuesOf(
      await call("POST", "/channels", {
        appliesToNew: false,
        name: "Pager",
        type: "pagerduty",
        values: { routingKey: "0123456789abcdef0123456789abcdef0" },
      })
    )
  ).toEqual([expect.objectContaining({ path: ["values", "routingKey"] })]);

  const component = async (name: string) =>
    (
      await (
        await call("POST", "/components", {
          monitorIds: [],
          name: { en: name },
          status: "operational",
        })
      ).json()
    ).id;
  const web = await component("Web");
  const api = await component("API");
  const incident = await (
    await call("POST", "/incidents", {
      impact: "major",
      message: { en: "We are looking." },
      stage: "investigating",
      statuses: [
        { componentId: web, status: "major_outage" },
        { componentId: api, status: "major_outage" },
      ],
      title: { en: "Slow checkout" },
    })
  ).json();
  expect(
    await issuesOf(
      await call("POST", `/incidents/${incident.id}/updates`, {
        message: { en: "Found it." },
        stage: "identified",
        statuses: [{ componentId: web, status: "operational" }],
      })
    )
  ).toEqual([expect.objectContaining({ path: ["statuses"] })]);
});

test("a channel's secret is written through the API and never read back", async () => {
  const hook = "https://hooks.slack.com/services/T000/B000/secret-part";
  const created = await call(
    "POST",
    "/channels",
    {
      appliesToNew: false,
      name: "Ops",
      type: "slack",
      values: { url: hook },
    },
    "admin"
  );
  expect(created.status).toBe(201);
  const channel = await created.json();
  const read = await call("GET", `/channels/${channel.id}`);
  const text = await read.text();
  expect(read.status).toBe(200);
  expect(text).not.toContain("secret-part");
  expect(JSON.parse(text)).toMatchObject({ kept: ["url"], name: "Ops" });
  expect(await (await call("GET", "/channels")).text()).not.toContain(
    "secret-part"
  );
  expect((await call("DELETE", `/channels/${channel.id}`)).status).toBe(204);
});

test("a body that is not JSON is malformed, a path no operation has is not found, and a method the path does not take names the ones it does", async () => {
  const malformed = await fetch(`${install.origin}/api/v1/monitors`, {
    body: "{",
    headers: {
      authorization: `Bearer ${secretOf("owner")}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toEqual({ reason: "malformed" });
  const missing = await call("GET", "/nothing-here");
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ reason: "not_found" });
  const method = await call("PATCH", "/monitors");
  expect(method.status).toBe(405);
  expect(method.headers.get("allow")).toBe("GET, POST");
});

test("a key asks what is down and since when, takes the outage once, and reads the monitor's uptime", async () => {
  // Nothing listens there, so its first check opens an outage.
  const created = await call("POST", "/monitors", {
    config: { type: "http", url: "http://127.0.0.1:1/" },
    intervalMs: 3_600_000,
    name: "Down site",
    retries: 0,
    timeoutMs: 1000,
  });
  const { id: monitorId } = await created.json();
  const open = async () => {
    const path = `/outages?state=open&monitorId=${monitorId}`;
    const listed = await call("GET", path, undefined, "viewer");
    expect(listed.status).toBe(200);
    return listed.json();
  };
  await expect.poll(async () => (await open()).total).toBe(1);
  const {
    items: [outage],
  } = await open();
  expect(outage).toEqual({
    monitorId,
    monitorName: "Down site",
    reason: "connection_refused",
    startedAt: expect.any(Number),
  });
  const { startedAt } = outage;
  expect((await call("GET", "/outages?state=closed")).status).toBe(422);

  const path = `/monitors/${monitorId}/acknowledge`;
  const taken = await call("POST", path, { startedAt }, "responder");
  expect(taken.status).toBe(200);
  const { acknowledgedAt } = await taken.json();
  const again = await call("POST", path, { startedAt });
  expect(again.status).toBe(409);
  expect(await again.json()).toEqual({ reason: "acknowledged" });
  expect((await open()).items[0].acknowledgedAt).toBe(acknowledgedAt);

  const day = new Date(startedAt).toISOString().slice(0, 10);
  const uptime = await call(
    "GET",
    `/monitors/${monitorId}/uptime?from=${day}&to=${day}`
  );
  expect(uptime.status).toBe(200);
  expect(await uptime.json()).toMatchObject({ from: day, outages: 1 });
  const noDays = await call("GET", `/monitors/${monitorId}/uptime`);
  expect(noDays.status).toBe(422);
  expect((await noDays.json()).issues[0].path).toEqual(["from"]);
  const refusedAt = async (from: string, to: string) => {
    const answer = await call(
      "GET",
      `/monitors/${monitorId}/uptime?from=${from}&to=${to}`
    );
    expect(answer.status).toBe(422);
    return (await answer.json()).issues[0].path;
  };
  expect(await refusedAt("2026-02-31", day)).toEqual(["from"]);
  expect(await refusedAt("2999-01-01", "2999-01-02")).toEqual(["from"]);
  expect(await refusedAt(day, "2020-01-01")).toEqual(["to"]);
  expect(await refusedAt("2020-01-01", day)).toEqual(["to"]);
  // A range is 366 days at most, both ends counted.
  const yearOf = (to: string) =>
    call("GET", `/monitors/${monitorId}/uptime?from=2024-10-12&to=${to}`);
  expect((await yearOf("2025-10-12")).status).toBe(200);
  expect(await refusedAt("2024-10-12", "2025-10-13")).toEqual(["to"]);
  expect(
    (await call("GET", `/monitors/gone/uptime?from=${day}&to=${day}`)).status
  ).toBe(404);
  await call("DELETE", `/monitors/${monitorId}`);
});

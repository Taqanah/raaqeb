/** The admin of a built install whose session cannot be read: run `bun run build` first, as the gate does. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { type BuiltInstall, startBuiltInstall } from "@/server/api/fixture.ts";
import { runSql } from "@/server/storage/fixture.ts";
import { authFor } from "./auth.ts";
import { secondStepRequired } from "./second-step.ts";

const email = "mona@example.com";
const password = "correct horse battery";

let install: BuiltInstall;
let cookie: string;
beforeAll(async () => {
  install = await startBuiltInstall();
  const auth = await authFor(install.storage, {
    betterAuthSecrets: undefined,
    installKey: install.key,
  });
  const { user } = await auth.api.signUpEmail({
    body: { email, name: "Mona", password },
  });
  await install.storage.operatorAccounts.setRole(user.id, "owner");
  cookie = await signIn();
});
afterAll(() => install?.stop());

/** Calls the install as a browser that holds the cookie; a redirect is the answer. */
const call = (path: string, held = cookie, init: RequestInit = {}) =>
  fetch(new URL(path, install.running.server.url), {
    ...init,
    headers: { cookie: held, ...init.headers },
    redirect: "manual",
  });

async function signIn(): Promise<string> {
  const { origin } = install.running.server.url;
  const answer = await fetch(`${origin}/api/auth/sign-in/email`, {
    body: JSON.stringify({ email, password }),
    headers: { "content-type": "application/json", origin },
    method: "POST",
  });
  expect(answer.status).toBe(200);
  return answer.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
}

/** Runs `during` while the database answers neither the settings, the change counter nor a session. */
async function silent(during: () => Promise<void>): Promise<void> {
  const gone = () => Promise.reject(new Error("gone"));
  const { location, storage } = install;
  const spies = [
    spyOn(storage, "changeCounter").mockImplementation(gone),
    spyOn(storage.settings, "get").mockImplementation(gone),
    spyOn(storage.operatorAccounts, "exists").mockImplementation(gone),
  ];
  await runSql(location, "ALTER TABLE auth_session RENAME TO away");
  try {
    await during();
  } finally {
    await runSql(location, "ALTER TABLE away RENAME TO auth_session");
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
}

describe("an admin address while the session cannot be read", () => {
  test("an operator with a session: a 503 that says why, and the same address opens once it is back", async () => {
    const open = await call("/admin/monitors");
    expect(open.status).toBe(200);
    expect(await open.text()).toContain(email);
    await silent(async () => {
      const answer = await call("/admin/monitors");
      expect(answer.status).toBe(503);
      expect(answer.headers.getSetCookie()).toEqual([]);
      const shown = await answer.text();
      expect(shown).toContain('data-stop="database"');
      expect(shown).not.toContain(email);
      expect(shown).not.toContain('data-slot="sidebar"');
    });
    const back = await call("/admin/monitors");
    expect(back.status).toBe(200);
    expect(await back.text()).toContain(email);
  });

  test("a visitor with no session cookie: the sign-in form", async () => {
    await silent(async () => {
      const answer = await call("/admin/monitors", "theme=dark");
      expect(answer.status).toBe(307);
      expect(answer.headers.get("location")).toBe("/sign-in");
    });
  });

  test("a server function called with a session: neither its answer nor the sign-in form", async () => {
    const read = async () => {
      const answer = await call(
        "/_serverFn/routes.-admin--readSession",
        cookie,
        {
          headers: {
            "sec-fetch-site": "same-origin",
            "x-tsr-serverfn": "true",
          },
        }
      );
      return await answer.text();
    };
    expect(await read()).toContain(email);
    await silent(async () => {
      const answer = await read();
      expect(answer).toContain("the database is not answering");
      expect(answer).not.toContain(email);
      expect(answer).not.toContain("/sign-in");
    });
  });

  test("a download or an import: refused, and never sent to the sign-in form", async () => {
    await silent(async () => {
      const answers = await Promise.all([
        call("/admin/export"),
        call("/admin/monitors/any/history.jsonl.zst"),
        call("/admin/reports/report.csv"),
        call("/admin/import", cookie, {
          body: "x",
          headers: { origin: install.running.server.url.origin },
          method: "POST",
        }),
      ]);
      expect(
        answers.map(({ headers, status }) => [status, headers.get("location")])
      ).toEqual([
        [303, "/admin/settings/export?refused=unavailable"],
        [303, "/admin/monitors/any?refused=unavailable"],
        [503, null],
        [503, null],
      ]);
      const bodies = await Promise.all(answers.map((each) => each.text()));
      expect(bodies).toEqual(["", "", "", ""]);
    });
  });
});

describe("an admin address while the database answers", () => {
  test("a session that ended: the sign-in form", async () => {
    const ended = await signIn();
    expect((await call("/admin/monitors", ended)).status).toBe(200);
    const { origin } = install.running.server.url;
    await call("/api/auth/sign-out", ended, {
      headers: { origin },
      method: "POST",
    });
    const answer = await call("/admin/monitors", ended);
    expect(answer.status).toBe(307);
    expect(answer.headers.get("location")).toBe("/sign-in");
  });
});

/** Runs `during` while the database drops one statement: the read of the setting stored under `key`. */
async function dropping(
  key: string,
  during: () => Promise<void>
): Promise<void> {
  const { settings } = install.storage;
  const get = settings.get.bind(settings);
  const spy = spyOn(settings, "get").mockImplementation((setting) =>
    setting.key === key ? Promise.reject(new Error("gone")) : get(setting)
  );
  try {
    await during();
  } finally {
    spy.mockRestore();
  }
}

/** Posts a new component as the form does, and answers what came back. */
async function createsComponent(name: string): Promise<string> {
  const text = (s: string) => ({ s, t: 1 });
  const object = (i: number, fields: Record<string, unknown>) => ({
    i,
    o: 0,
    p: { k: Object.keys(fields), v: Object.values(fields) },
    t: 10,
  });
  const input = object(1, {
    monitorIds: { a: [], i: 2, o: 0, t: 9 },
    name: object(3, { en: text(name) }),
    status: text("operational"),
  });
  const answer = await call(
    "/_serverFn/routes.-pages--createComponentFn",
    cookie,
    {
      body: JSON.stringify({ f: 63, m: [], t: object(0, { data: input }) }),
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        "x-tsr-serverfn": "true",
      },
      method: "POST",
    }
  );
  return await answer.text();
}

/** The names of the components stored. */
const componentNames = async () =>
  (await install.storage.components.list()).map(({ name }) => name.en);

describe("an operator who owes the second step an owner requires, while that setting cannot be read", () => {
  beforeAll(async () => {
    await createsComponent("Before");
    await install.storage.settings.set(secondStepRequired, true);
  });
  afterAll(() => install.storage.settings.remove(secondStepRequired));

  test("an admin address: a 503 that says the database is away, with nothing of the admin", async () => {
    const owed = await call("/admin/monitors");
    expect(owed.status).toBe(307);
    expect(owed.headers.get("location")).toBe("/admin/settings/sign-in");
    await dropping(secondStepRequired.key, async () => {
      for (const path of ["/admin/monitors", "/admin/settings/account"]) {
        // biome-ignore lint/performance/noAwaitInLoops: one page after the other
        const answer = await call(path);
        expect(answer.status, path).toBe(503);
        expect(answer.headers.getSetCookie(), path).toEqual([]);
        const shown = await answer.text();
        expect(shown, path).toContain('data-stop="database"');
        expect(shown, path).not.toContain(email);
      }
    });
    // Their own account is open to them once it can be read, with the same session.
    expect((await call("/admin/settings/account")).status).toBe(200);
  });

  test("a save: refused, and nothing is stored", async () => {
    expect(await componentNames()).toEqual(["Before"]);
    await dropping(secondStepRequired.key, async () => {
      expect(await createsComponent("During")).toContain(
        "the database is not answering"
      );
    });
    expect(await componentNames()).toEqual(["Before"]);
  });

  test("a download: refused as for a database that is away", async () => {
    await dropping(secondStepRequired.key, async () => {
      const exported = await call("/admin/export");
      expect(exported.status).toBe(303);
      expect(exported.headers.get("location")).toBe(
        "/admin/settings/export?refused=unavailable"
      );
      expect((await call("/admin/reports/report.csv")).status).toBe(503);
    });
  });
});

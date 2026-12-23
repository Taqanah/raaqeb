// A save that cannot go through while a form holds text nobody stored: the page stays, the text
// stays, and what went wrong is said beside Save. Each test has an install of its own.

import type { Page, Route } from "@playwright/test";
import { runSql } from "@/server/storage/fixture.ts";
import type { Storage } from "@/server/storage/storage.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { answerTo, buildHeader } from "@/start.ts";
import { chooseChannelType } from "./support/channel-type.ts";
import { english, expect, expectPath, test } from "./support/fixtures.ts";
import { chooseCheckType, seedMonitors } from "./support/monitors.ts";
import { operatorEmail, operatorPassword } from "./support/servers.ts";
import { type Install, seedAccount, spawnInstall } from "./support/spawn.ts";
import { openAdvanced } from "./support/status-page.ts";

const written = "Payments API";
const member = "member@example.com";

/** Two forms that share nothing but the way they save. */
const forms = {
  channel: async (page: Page, origin: string) => {
    await page.goto(`${origin}/admin/channels/new`);
    await chooseChannelType(page, "webhook");
    await page.fill("input[name=url]", "http://127.0.0.1:1/hook");
  },
  monitor: async (page: Page, origin: string) => {
    await page.goto(`${origin}/admin/monitors/new`);
    await page.fill("input[name=url]", "http://127.0.0.1:1/");
  },
};
type Form = keyof typeof forms;
const kinds = Object.keys(forms) as Form[];

const inDatabase = ({ dataDir }: Install, sql: string) =>
  runSql({ backend: "sqlite", file: `${dataDir}/raaqeb.sqlite` }, sql);

const writes = "**/_serverFn/**";

/** Answers the page's writes with `answer`, and lets its reads through. */
const onWrites = (page: Page, answer: (route: Route) => Promise<void>) =>
  page.route(writes, async (route) => {
    await (route.request().method() === "GET"
      ? route.continue()
      : answer(route));
  });

/** The server's answer to the page's call from a caller with no session, which changes nothing. */
async function refusedCall(route: Route): Promise<Response> {
  const { cookie: _, ...headers } = await route.request().allHeaders();
  return await fetch(route.request().url(), {
    body: route.request().postData(),
    headers,
    method: route.request().method(),
  });
}

const giveBack = async (route: Route, answer: Response, build?: string) =>
  await route.fulfill({
    body: await answer.text(),
    headers: {
      ...Object.fromEntries(answer.headers),
      ...(build ? { [buildHeader]: build } : {}),
    },
    status: answer.status,
  });

/** What the guard answers when it cannot read the session, once `late` is over. */
const withoutSession = (page: Page, late = Promise.resolve()) =>
  onWrites(page, async (route) => {
    const answer = await refusedCall(route);
    await late;
    await giveBack(route, answer);
  });

/** The answer to an error that escapes Start's handler, whose JSON holds no reason; it names the server's build, or `build`. */
const failing = (page: Page, build?: string) =>
  onWrites(page, async (route) => {
    const { headers } = await refusedCall(route);
    await giveBack(
      route,
      answerTo("the handler failed"),
      build ?? headers.get(buildHeader) ?? undefined
    );
  });

/** What keeps a save from going through, by what the form then says and, after a space, how it came. */
const stops = {
  database: async (page: Page, _install: Install) => {
    await withoutSession(page);
    await page.route("**/health", (route) =>
      route.fulfill({
        json: { database: "unreachable", ok: false },
        status: 503,
      })
    );
  },
  role: (_page: Page, install: Install) =>
    inDatabase(
      install,
      `UPDATE auth_user SET role = 'viewer' WHERE email = '${operatorEmail}'`
    ),
  second_step: (_page: Page, install: Install) =>
    inDatabase(
      install,
      "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('second_step_required', 'true', 0)"
    ),
  signed_out: (page: Page, _install: Install) => page.context().clearCookies(),
  // A proxy that keeps `/health` to itself.
  unanswered: async (page: Page, _install: Install) => {
    await withoutSession(page);
    await page.route("**/health", (route) =>
      route.fulfill({ body: "<html>", status: 502 })
    );
  },
  // What a build that no longer has the function answers (src/start.ts).
  updated: (page: Page, _install: Install) =>
    onWrites(page, (route) =>
      route.fulfill({
        body: "Not Found",
        headers: { [buildHeader]: "next" },
        status: 404,
      })
    ),
  "updated by a failure": (page: Page, _install: Install) =>
    failing(page, "next"),
  // The server's own answer to what its schema refuses, as a new build gives an old form that lacks a field: a 200.
  "updated by a refusal": (page: Page, _install: Install) =>
    onWrites(page, async (route) => {
      const answer = await fetch(route.request().url(), {
        body: '{"t":{"t":2,"s":0},"f":127,"m":[]}',
        headers: await route.request().allHeaders(),
        method: "POST",
      });
      expect(answer.status).toBe(200);
      await giveBack(route, answer, "next");
    }),
};

async function signIn(page: Page): Promise<void> {
  await page.fill("input[name=email]", operatorEmail);
  await page.fill("input[name=password]", operatorPassword);
  await page.click("form button[type=submit]");
  await expectPath(page, "/admin/monitors");
}

/** Ends whatever stopped the saves of this page. */
async function recovered(
  page: Page,
  install: Install,
  cookies: Awaited<ReturnType<ReturnType<Page["context"]>["cookies"]>>
): Promise<void> {
  await page.unrouteAll();
  await page.context().addCookies(cookies);
  await inDatabase(
    install,
    `UPDATE auth_user SET role = 'owner' WHERE email = '${operatorEmail}'`
  );
  await inDatabase(
    install,
    "DELETE FROM settings WHERE key = 'second_step_required'"
  );
}

/** Monitors to choose from and a second operator. */
const seeded = async (storage: Storage) => {
  await seedMonitors(storage);
  await seedAccount(storage, {
    email: member,
    name: "Member",
    password: operatorPassword,
    role: "viewer",
  });
};

/** Those, and an email channel nobody chose for sign-in mail. */
const withMail = async (storage: Storage) => {
  await seeded(storage);
  await storage.channels.create({
    appliesToNew: false,
    config: {},
    locale: undefined,
    name: "Mail",
    type: "email",
  });
};

/** Hands `walk` the form of an install of its own, with a name typed in it. */
async function halfFilled(
  page: Page,
  form: Form,
  walk: (install: Install) => Promise<void>,
  records?: typeof seeded
): Promise<void> {
  const install = await spawnInstall({
    account: true,
    language: "en",
    records,
  });
  try {
    await page.goto(`${install.origin}/sign-in`);
    await signIn(page);
    await forms[form](page, install.origin);
    await page.fill("input[name=name]", written);
    await walk(install);
  } finally {
    await install.stop();
  }
}

const reasonOf = (stop: string) => stop.split(" ")[0] ?? "";
const save = (page: Page) => page.click("form button[type=submit]");
const said = (page: Page) =>
  page.locator("[data-slot=save-outcome] [data-stop]");
const typed = (page: Page) => page.locator("input[name=name]");
const saved = (page: Page, form: Form) =>
  expect
    .poll(() => new URL(page.url()).pathname)
    .not.toBe(`/admin/${form}s/new`);

for (const form of kinds) {
  for (const [stop, befall] of Object.entries(stops)) {
    test(`a new ${form} saved when ${stop.replace("_", " ")}: the page and its text stay, and it says why`, async ({
      page,
    }) => {
      await halfFilled(page, form, async (install) => {
        await befall(page, install);
        await save(page);
        await expect(said(page)).toHaveAttribute("data-stop", reasonOf(stop));
        await expect(typed(page)).toHaveValue(written);
        await expectPath(page, `/admin/${form}s/new`);
      });
    });
  }
}

test("signed out with a form open: the link signs in in a new tab, and the save then goes through", async ({
  page,
}) => {
  await halfFilled(page, "monitor", async (install) => {
    await stops.signed_out(page, install);
    await save(page);
    const opened = page.context().waitForEvent("page");
    await expect(said(page)).toBeVisible();
    // By the keyboard, back from Save past Cancel.
    await page.locator("form button[type=submit]").focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(said(page).getByRole("link")).toBeFocused();
    await page.keyboard.press("Enter");
    const other = await opened;
    await expectPath(other, "/sign-in");
    await signIn(other);
    await other.close();
    await expect(typed(page)).toHaveValue(written);
    await save(page);
    await saved(page, "monitor");
  });
});

for (const stop of ["database", "updated"] as const) {
  test(`a save stopped by ${stop}, tried again once that is over: it goes through`, async ({
    page,
  }) => {
    await halfFilled(page, "channel", async (install) => {
      await stops[stop](page, install);
      await save(page);
      await expect(said(page)).toHaveAttribute("data-stop", stop);
      await page.unrouteAll();
      await save(page);
      await saved(page, "channel");
    });
  });
}

test("a test run from a half-filled form when signed out: the page and its text stay", async ({
  page,
}) => {
  await halfFilled(page, "monitor", async (install) => {
    await stops.signed_out(page, install);
    await page.click("[data-slot=test-now]");
    await expect(
      page.locator("[data-slot=test-panel] [data-stop=signed_out]")
    ).toBeVisible();
    await expect(typed(page)).toHaveValue(written);
  });
});

/** Lists containers while signed out, signs in again, and opens the page of a link in the sidebar. */
async function stoppedThenOn(
  page: Page,
  install: Install,
  nav: string
): Promise<void> {
  await chooseCheckType(page, "docker");
  await openAdvanced(page);
  const cookies = await page.context().cookies();
  await stops.signed_out(page, install);
  await page.click("[data-slot=list-containers]");
  await expect(page.locator("[data-stop=signed_out]")).toBeVisible();
  await expect(typed(page)).toHaveValue(written);
  await page.context().addCookies(cookies);
  await page.click(`a[data-nav=${nav}]`);
  await expectPath(page, `/admin/${nav}`);
}

const unsaved = (page: Page) =>
  expect(
    page.locator("[data-slot=save-outcome][data-state=unsaved]")
  ).toHaveText(english("app_unsaved"));

test("a stop said on one form: another form opened after it says only that it has unsaved changes", async ({
  page,
}) => {
  await halfFilled(page, "monitor", async (install) => {
    await stoppedThenOn(page, install, "channels");
    await page.locator("a[href='/admin/channels/new']").first().click();
    // The address changes before the page does.
    await expect(page.locator("[data-slot=channel-type-picker]")).toBeVisible();
    await page.fill("input[name=name]", written);
    await unsaved(page);
  });
});

/** What a form refuses by itself, sending nothing, and its words for it. */
const ownRefusals = {
  "a bulk tag with a comma": {
    nav: "monitors",
    press: async (page: Page) => {
      await page.click("[data-slot=monitor-select-all]");
      await page.click("[data-slot=monitor-bulk] [data-action=change]");
      await page.click("[data-change=add_tag]");
      await page.fill("[data-slot=monitor-change-dialog] [name=tag]", "a,b");
      await page.click("[data-slot=monitor-change-apply]");
    },
    words: "monitor_bulk_tag_comma",
  },
  "an invitation to no address": {
    nav: "team",
    press: async (page: Page) => {
      await page.click("[data-slot=team-invite]");
      await page.fill("[data-slot=team-invite-dialog] [name=email]", "nobody");
      await page.click("[data-slot=team-invite-send]");
    },
    words: "team_refused_invalid",
  },
  "ownership handed on with no password": {
    nav: "team",
    press: async (page: Page) => {
      await page
        .locator("[data-slot=team-member]", { hasText: member })
        .locator("[data-slot=team-actions]")
        .click();
      await page.click("[data-action=transfer]");
      await page.click("[data-slot=team-transfer] button[type=submit]");
    },
    words: "auth_password_required",
  },
} as const;

for (const [name, { nav, press, words }] of Object.entries(ownRefusals)) {
  test(`${name}, after a stop on another form: refused in its own words`, async ({
    page,
  }) => {
    await halfFilled(
      page,
      "monitor",
      async (install) => {
        await stoppedThenOn(page, install, nav);
        await press(page);
        await expect(page.locator("[role=dialog] [role=alert]")).toHaveText(
          english(words)
        );
      },
      seeded
    );
  });
}

test("a save left while it is being sent: its late answer says nothing on the next form", async ({
  page,
}) => {
  await halfFilled(page, "channel", async () => {
    const late = Promise.withResolvers<void>();
    await withoutSession(page, late.promise);
    await save(page);
    await page.click("a[data-nav=components]");
    await page.locator("a[href='/admin/components/new']").first().click();
    await page.fill("input[name=name-en]", written);
    const judged = page.waitForResponse("**/health");
    late.resolve();
    await judged;
    // The answer's own render has nothing to wait for.
    await page.waitForTimeout(300);
    await unsaved(page);
    await expect(page.locator("[data-stop]")).toHaveCount(0);
    await expect(page.locator("input[name=name-en]")).toHaveValue(written);
  });
});

test("an invitation closed while it is being sent, then opened again: it says nothing of the one before", async ({
  page,
}) => {
  await halfFilled(page, "channel", async (install) => {
    await page.goto(`${install.origin}/admin/team`);
    await places.invitation.fill(page);
    const late = Promise.withResolvers<void>();
    await withoutSession(page, late.promise);
    await page.click(places.invitation.send);
    await page.keyboard.press("Escape");
    const dialog = page.locator("[data-slot=team-invite-dialog]");
    await expect(dialog).toHaveCount(0);
    const judged = page.waitForResponse("**/health");
    late.resolve();
    await judged;
    await page.click("[data-slot=team-invite]");
    await expect(dialog.locator(places.invitation.send)).toBeEnabled();
    await expect(dialog.locator("[role=alert]")).toHaveCount(0);
    await page.fill(places.invitation.typed, "nobody");
    await page.click(places.invitation.send);
    await expect(dialog.locator("[role=alert]")).toHaveText(
      english("team_refused_invalid")
    );
  });
});

test("a health check that never answers: Save says so within seconds, and not that the session ended", async ({
  page,
}) => {
  await halfFilled(page, "channel", async () => {
    await withoutSession(page);
    await page.route("**/health", () => new Promise(() => undefined));
    await save(page);
    await expect(said(page)).toHaveAttribute("data-stop", "unanswered", {
      timeout: 10_000,
    });
    await expect(typed(page)).toHaveValue(written);
  });
});

test("the search opened over a half-filled form when signed out: the page and its text stay", async ({
  page,
}) => {
  await halfFilled(page, "monitor", async (install) => {
    await stops.signed_out(page, install);
    const judged = page.waitForResponse("**/health");
    await page.keyboard.press("Control+k");
    await judged;
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-slot=palette]")).toHaveCount(0);
    await expect(typed(page)).toHaveValue(written);
    // The search saved nothing, so the form has nothing to say of it.
    await unsaved(page);
  });
});

const blame = /did not answer|not answering/;

/** That a failed call is said, in a part of the page, with no cause nobody checked. */
async function causeless(
  page: Page,
  where = "body",
  words: MessageId = "app_save_failed"
): Promise<void> {
  await expect(page.locator(where).getByText(english(words))).toBeVisible();
  await expect(page.getByText(blame)).toHaveCount(0);
}

/** Where text is typed outside the forms' own save: how to fill each, what is typed in it, and what sends it. */
const places = {
  "bulk change": {
    fill: async (page: Page) => {
      await page.click("[data-slot=monitor-select-all]");
      await page.click("[data-slot=monitor-bulk] [data-action=change]");
      await page.click("[data-change=add_tag]");
      await page.fill("[data-slot=monitor-change-dialog] [name=tag]", written);
    },
    path: "/admin/monitors",
    send: "[data-slot=monitor-change-apply]",
    typed: "[data-slot=monitor-change-dialog] [name=tag]",
  },
  invitation: {
    fill: async (page: Page) => {
      await page.click("[data-slot=team-invite]");
      await page.fill("[data-slot=team-invite-dialog] [name=email]", member);
    },
    path: "/admin/team",
    send: "[data-slot=team-invite-send]",
    typed: "[data-slot=team-invite-dialog] [name=email]",
  },
  "new API key": {
    fill: (page: Page) =>
      page.fill("[data-slot=api-key-form] [name=name]", written),
    path: "/admin/settings/api-keys",
    send: "[data-slot=api-key-create]",
    typed: "[data-slot=api-key-form] [name=name]",
  },
  "new location": {
    fill: (page: Page) =>
      page.fill("[data-slot=add-probe] [name=name]", written),
    path: "/admin/settings/locations",
    send: "[data-slot=probe-add]",
    typed: "[data-slot=add-probe] [name=name]",
  },
  "ownership password": {
    fill: async (page: Page) => {
      await page
        .locator("[data-slot=team-member]", { hasText: member })
        .locator("[data-slot=team-role]")
        .selectOption("owner");
      await page.fill("[data-slot=team-role-change] [name=password]", written);
    },
    path: "/admin/team",
    send: "[data-slot=team-role-change] button[type=submit]",
    typed: "[data-slot=team-role-change] [name=password]",
  },
} as const;

for (const [name, place] of Object.entries(places)) {
  test(`${name}: whatever stops it, the page and its text stay, and it says why`, async ({
    page,
  }) => {
    const install = await spawnInstall({
      account: true,
      language: "en",
      records: seeded,
    });
    try {
      await page.goto(`${install.origin}/sign-in`);
      await signIn(page);
      await page.goto(install.origin + place.path);
      await place.fill(page);
      const text = await page.inputValue(place.typed);
      const cookies = await page.context().cookies();
      // Neither a changed role nor a second step now required stops what an operator does to their own account.
      const reached = Object.entries(stops).filter(
        ([stop]) =>
          name !== "new API key" || !["role", "second_step"].includes(stop)
      );
      for (const [stop, befall] of reached) {
        // biome-ignore lint/performance/noAwaitInLoops: one stop after another, on one page
        await befall(page, install);
        await page.click(place.send);
        await expect(page.locator("[data-stop]")).toHaveAttribute(
          "data-stop",
          reasonOf(stop)
        );
        await expect(page.locator(place.typed)).toHaveValue(text);
        await expectPath(page, place.path);
        await recovered(page, install, cookies);
      }
      await failing(page);
      await page.click(place.send);
      await causeless(page);
      await expect(page.locator("[data-stop]")).toHaveCount(0);
      await expect(page.locator(place.typed)).toHaveValue(text);
    } finally {
      await install.stop();
    }
  });
}

test("an authenticator app set up when signed out: the page stays, and it says why", async ({
  page,
}) => {
  const install = await spawnInstall({ account: true, language: "en" });
  try {
    await page.goto(`${install.origin}/sign-in`);
    await signIn(page);
    await page.goto(`${install.origin}/admin/settings/sign-in`);
    const card = page.locator("[data-slot=authenticator-form]");
    await card.locator("[name=password]").fill(operatorPassword);
    await stops.signed_out(page, install);
    await card.locator("button[type=submit]").click();
    await expect(card.locator("[data-stop=signed_out]")).toBeVisible();
    await expectPath(page, "/admin/settings/sign-in");
  } finally {
    await install.stop();
  }
});

const importFile = {
  buffer: Buffer.from("no export"),
  mimeType: "application/zstd",
  name: "raaqeb-export.jsonl.zst",
};

/** What the export page sends, neither of them a server function, and where each says why it did not go. */
const transfers = {
  "an export downloaded beside a chosen file": {
    press: "[data-slot=export-download]",
    says: "[data-slot=export-refused]",
  },
  "an import": {
    press: "[data-slot=import-submit]",
    says: "[data-slot=import-answer]",
  },
};

for (const [name, { press, says }] of Object.entries(transfers)) {
  for (const stop of [
    "signed_out",
    "role",
    "second_step",
    "database",
  ] as const) {
    test(`${name} when ${stop.replace("_", " ")}: the page stays with the file chosen, and says why`, async ({
      page,
    }) => {
      await halfFilled(page, "channel", async (install) => {
        const path = "/admin/settings/export";
        await page.goto(install.origin + path);
        const picker = page.locator("input[name=file]");
        await picker.setInputFiles(importFile);
        const chosen = await picker.inputValue();
        const cookies = await page.context().cookies();
        await stops[stop](page, install);
        if (stop === "database") {
          // A session that cannot be read is no session to the routes.
          await inDatabase(install, "ALTER TABLE auth_session RENAME TO away");
        }
        await page.click(press);
        await expect(page.locator(`${says} [data-stop]`)).toHaveAttribute(
          "data-stop",
          stop
        );
        await expect(picker).toHaveValue(chosen);
        await expect(page.getByText(importFile.name).last()).toBeVisible();
        await expectPath(page, path);
        if (stop === "database") {
          await inDatabase(install, "ALTER TABLE away RENAME TO auth_session");
        }
        await recovered(page, install, cookies);
        // The file still chosen is the one sent.
        await page.click(transfers["an import"].press);
        await expect(page.locator(transfers["an import"].says)).toHaveAttribute(
          "data-state",
          "invalid"
        );
      });
    });
  }
}

/** A command pressed beside a name typed in a form that saves by itself. */
const besides = {
  "another API key revoked": {
    make: async (page: Page) => {
      await page.fill(places["new API key"].typed, "Old");
      await page.click(places["new API key"].send);
      await page.click("[data-slot=api-key-done]");
    },
    row: "[data-slot=api-key-revoke]",
    place: places["new API key"],
    press: async (page: Page) => {
      await page.click("[data-slot=api-key-revoke]");
      await page.click("[data-slot=api-key-revoke-confirm]");
    },
  },
  "another location deleted": {
    make: async (page: Page) => {
      await page.fill(places["new location"].typed, "Old");
      await page.click(places["new location"].send);
      await page.click("[data-slot=probe-token-done]");
    },
    row: "[data-slot=probe-delete]",
    place: places["new location"],
    press: async (page: Page) => {
      await page.click("[data-slot=probe-delete]");
      await page.click("[data-slot=confirm-delete-probe]");
    },
  },
  "the search opened": {
    make: () => Promise.resolve(),
    row: "[data-slot=api-key-form]",
    place: places["new API key"],
    press: async (page: Page) => {
      const read = page.waitForResponse("**/_serverFn/**");
      await page.keyboard.press("Control+k");
      await read;
      await page.keyboard.press("Escape");
    },
  },
} as const;

for (const [name, { make, place, press, row }] of Object.entries(besides)) {
  // The search only reads, and the stand-in for an update answers writes.
  for (const stop of name === "the search opened"
    ? (["signed_out"] as const)
    : (["signed_out", "updated"] as const)) {
    test(`${name} beside a typed name, ${stop.replace("_", " ")}: the page and the name stay`, async ({
      page,
    }) => {
      await halfFilled(page, "channel", async (install) => {
        await page.goto(install.origin + place.path);
        await make(page);
        // What it acts on; a session that ends before the page has read it is a test of its own, below.
        await expect(page.locator(row)).toBeVisible();
        await page.fill(place.typed, written);
        await stops[stop](page, install);
        await press(page);
        if (name !== "the search opened") {
          await expect(page.locator("[data-stop]")).toHaveAttribute(
            "data-stop",
            stop
          );
        }
        // Whatever would have moved the page has had its time.
        await page.waitForTimeout(500);
        await expect(page.locator(place.typed)).toHaveValue(written);
        await expectPath(page, place.path);
      });
    });
  }
}

/** What the page's own read is answered with, once the operator has typed. */
const readAnswers = {
  "a failure": async (route: Route) => {
    const { headers } = await refusedCall(route);
    await giveBack(
      route,
      answerTo("the handler failed"),
      headers.get(buildHeader) ?? undefined
    );
  },
  "an ended session": async (route: Route) =>
    await giveBack(route, await refusedCall(route)),
  "an update": async (route: Route) =>
    await giveBack(route, new Response("Not Found", { status: 404 }), "next"),
};

/** Holds the page's reads, or `only` those of one function, until `answer` is called, which gives each the same answer. */
async function heldReads(page: Page, only = "") {
  const answered = Promise.withResolvers<(route: Route) => Promise<void>>();
  const reading = Promise.withResolvers<void>();
  await page.route(writes, async (route) => {
    const request = route.request();
    if (request.method() === "GET" && request.url().includes(only)) {
      reading.resolve();
      const give = await answered.promise;
      await give(route);
    } else {
      await route.continue();
    }
  });
  return {
    answer: async (give: (route: Route) => Promise<void>) => {
      await reading.promise;
      answered.resolve(give);
      // Whatever would have moved the page has its time.
      await page.waitForTimeout(1000);
      await page.unrouteAll({ behavior: "wait" });
    },
    asked: reading.promise,
  };
}

for (const [what, { make, place }, record] of [
  ["a location made", besides["another location deleted"], "probe"],
  ["an API key made", besides["another API key revoked"], "api-key"],
] as const) {
  for (const [ended, give] of Object.entries(readAnswers)) {
    test(`${what}, the next one typed while the page reads itself, and ${ended} answers: the text stays`, async ({
      page,
    }) => {
      await halfFilled(page, "channel", async (install) => {
        await page.goto(install.origin + place.path);
        // Done, the last press, has the page read itself again.
        const reads = await heldReads(page);
        await make(page);
        await page.fill(place.typed, written);
        await reads.answer(give);
        await expect(page.locator(place.typed)).toHaveValue(written);
        await expectPath(page, place.path);
        // Why is said beside the button the operator presses next.
        const cookies = await page.context().cookies();
        await stops.signed_out(page, install);
        await page.click(place.send);
        await expect(page.locator("[data-stop]")).toHaveAttribute(
          "data-stop",
          "signed_out"
        );
        // Signed in again, the save goes through, and the page reads itself as before.
        await page.context().addCookies(cookies);
        await page.click(place.send);
        await page.click(
          `[data-slot=${record}-done], [data-slot=${record}-token-done]`
        );
        await expect(page.getByText(written, { exact: true })).toBeVisible();
        await expect(page.getByText("Old", { exact: true })).toBeVisible();
      });
    });
  }
}

// The router shows what it read together, so one read that fails decides for all of them.
for (const only of ["readDocument", "readShell", "readOperatorClockFn"]) {
  test(`a name typed while the page reads itself, and only ${only} fails: the text stays`, async ({
    page,
  }) => {
    const { make, place } = besides["another location deleted"];
    await halfFilled(page, "channel", async (install) => {
      await page.goto(install.origin + place.path);
      const reads = await heldReads(page, only);
      await make(page);
      await page.fill(place.typed, written);
      await reads.answer(readAnswers["a failure"]);
      await expect(page.locator(place.typed)).toHaveValue(written);
      await expectPath(page, place.path);
    });
  });
}

// The router shares what it asks between pages, so the next one must not be given what this one was refused.
for (const ended of ["an ended session", "a failure"] as const) {
  test(`a link followed from a typed name once ${ended} is over: it opens its own page`, async ({
    page,
  }) => {
    const { make, place } = besides["another location deleted"];
    await halfFilled(page, "channel", async (install) => {
      await page.goto(install.origin + place.path);
      const reads = await heldReads(page);
      await make(page);
      await page.fill(place.typed, written);
      await stops.signed_out(page, install);
      await reads.answer(readAnswers[ended]);
      await expect(page.locator(place.typed)).toHaveValue(written);
      const other = await page.context().newPage();
      await other.goto(`${install.origin}/sign-in`);
      await signIn(other);
      await other.close();
      await page.click("a[data-nav=incidents]");
      // What the list offers an install with no component.
      await expect(
        page.locator("main a[href='/admin/components/new']")
      ).toBeVisible();
      await expectPath(page, "/admin/incidents");
    });
  });
}

/** Pages with text typed after a change that has them read themselves again: the change, the text, and a table the read needs. */
const unread = {
  "a component's name": {
    change: async (page: Page) => {
      await page.fill("input[name=name-en]", "Old");
      await page.click("[data-slot=save-component]");
    },
    open: makeComponent,
    table: "components",
    type: (page: Page) => page.fill("input[name=name-en]", written),
    typed: "input[name=name-en]",
  },
  "a location's name": {
    change: besides["another location deleted"].make,
    open: (page: Page, origin: string) =>
      page.goto(origin + places["new location"].path),
    table: "probes",
    type: places["new location"].fill,
    typed: places["new location"].typed,
  },
  "a password on the sign-in settings": {
    // Sent or not, a test message has the page read itself again.
    change: (page: Page) => page.click("[data-slot=auth-email-test]"),
    open: (page: Page, origin: string) =>
      page.goto(`${origin}/admin/settings/sign-in`),
    table: "channels",
    type: (page: Page) =>
      page.fill("[data-slot=authenticator-form] [name=password]", written),
    typed: "[data-slot=authenticator-form] [name=password]",
  },
  "an invitation's address": {
    change: async (page: Page) => {
      await page
        .locator("[data-slot=team-member]", { hasText: member })
        .locator("[data-slot=team-role]")
        .selectOption("editor");
      await page.click("[data-slot=team-role-change] [data-slot=team-confirm]");
      await expect(page.locator("[data-slot=team-role-change]")).toHaveCount(0);
    },
    open: (page: Page, origin: string) =>
      page.goto(origin + places.invitation.path),
    table: "invitations",
    type: async (page: Page) => {
      await places.invitation.fill(page);
      await page.fill(places.invitation.typed, written);
    },
    typed: places.invitation.typed,
  },
};

for (const [
  name,
  { change, open, table, type, typed: field },
] of Object.entries(unread)) {
  test(`${name} typed while the page reads itself, and its table is away: the text stays`, async ({
    page,
  }) => {
    await halfFilled(
      page,
      "channel",
      async (install) => {
        await open(page, install.origin);
        const { pathname } = new URL(page.url());
        const reads = await heldReads(page);
        await change(page);
        // The change is stored by then, so only the read finds the table away.
        await reads.asked;
        await type(page);
        await inDatabase(install, `ALTER TABLE ${table} RENAME TO away`);
        await reads.answer((route) => route.continue());
        await expect(page.locator(field)).toHaveValue(written);
        await expectPath(page, pathname);
      },
      withMail
    );
  });
}

test("a tag typed in the bulk change while the list refreshes, and an ended session answers: it stays", async ({
  page,
}) => {
  await halfFilled(
    page,
    "channel",
    async (install) => {
      await page.clock.install();
      await page.goto(`${install.origin}/admin/monitors`);
      const reads = await heldReads(page);
      await page.clock.fastForward(61_000);
      await places["bulk change"].fill(page);
      await reads.answer(readAnswers["an ended session"]);
      await page.clock.runFor(1000);
      await expect(page.locator(places["bulk change"].typed)).toHaveValue(
        written
      );
      await expectPath(page, "/admin/monitors");
    },
    seeded
  );
});

test("a link passed over beside a typed name when signed out: the name stays, and the click still leaves", async ({
  page,
}) => {
  const place = places["new location"];
  await halfFilled(page, "channel", async (install) => {
    await page.goto(install.origin + place.path);
    await page.fill(place.typed, written);
    await stops.signed_out(page, install);
    const link = page.locator("a[data-nav=incidents]");
    const read = page.waitForResponse("**/_serverFn/**");
    await link.hover();
    await read;
    await page.waitForTimeout(500);
    await expect(page.locator(place.typed)).toHaveValue(written);
    // Leaving is the operator's to choose.
    await link.click();
    await expectPath(page, "/sign-in");
  });
});

/** Makes a component and opens its page. */
async function makeComponent(page: Page, origin: string): Promise<void> {
  await page.goto(`${origin}/admin/components/new`);
  await page.fill("input[name=name-en]", "Checkout");
  await page.click("[data-slot=save-component]");
  await expect(page.locator("[data-slot=delete-component]")).toBeVisible();
}

const affectsComponent = (page: Page) =>
  page.locator("[data-component] [role=checkbox]").first().click();

/** Records ended from their own form: what makes one, the field then changed, and what ends it. */
const ends = {
  "a channel deleted": {
    changed: "input[name=name]",
    make: async (page: Page, origin: string) => {
      await forms.channel(page, origin);
      await page.fill("input[name=name]", "Old");
      await save(page);
    },
    press: ["delete-channel", "confirm-delete"],
    saves: "form button[type=submit]",
  },
  "a component deleted": {
    changed: "input[name=name-en]",
    make: makeComponent,
    press: ["delete-component", "confirm-delete"],
    saves: "[data-slot=save-component]",
  },
  "a maintenance window cancelled": {
    changed: "input[name=title-en]",
    make: async (page: Page, origin: string) => {
      await makeComponent(page, origin);
      await page.goto(`${origin}/admin/maintenance/new`);
      await page.fill("input[name=title-en]", "Upgrade");
      await affectsComponent(page);
      await page.click("[data-slot=create-window]");
    },
    press: ["cancel-window", "confirm-cancel"],
    saves: "[data-slot=save-window]",
  },
  "a status page deleted": {
    changed: "input[name=slug]",
    make: async (page: Page, origin: string) => {
      await page.goto(`${origin}/admin/pages/new`);
      await page.fill("input[name=title]", "Old");
      await page.click("[data-slot=new-page-form] button[type=submit]");
    },
    press: ["delete-page", "confirm-delete"],
    saves: "[data-slot=save-page]",
  },
  "an incident deleted": {
    changed: "[data-slot=incident-update-form] textarea[name=message-en]",
    make: async (page: Page, origin: string) => {
      await makeComponent(page, origin);
      await page.goto(`${origin}/admin/incidents/new`);
      await page.fill("input[name=title-en]", "Cards failing");
      await page.fill("textarea[name=message-en]", "Payments fail.");
      await affectsComponent(page);
      await page.click("[data-slot=create-incident]");
    },
    press: ["delete-incident", "confirm-delete"],
    saves: "[data-slot=post-update]",
  },
} as const;

for (const [name, { changed, make, press }] of Object.entries(ends)) {
  test(`${name} over its unsaved form when signed out: it says why, and the text stays`, async ({
    page,
  }) => {
    await halfFilled(page, "channel", async (install) => {
      await make(page, install.origin);
      const [button, confirm] = press;
      await expect(page.locator(`[data-slot=${button}]`)).toBeVisible();
      const text = "changed-text";
      await page.fill(changed, text);
      await stops.signed_out(page, install);
      await page.click(`[data-slot=${button}]`);
      await page.click(`[data-slot=${confirm}]`);
      await expect(page.locator("[data-stop]")).toHaveAttribute(
        "data-stop",
        "signed_out"
      );
      await expect(page.locator(changed)).toHaveValue(text);
    });
  });
}

test("a provider's address tested when signed out: it says so, and never that the address did not answer", async ({
  page,
}) => {
  await halfFilled(page, "channel", async (install) => {
    await page.goto(`${install.origin}/admin/settings/single-sign-on`);
    await page.click("label[for=enabled]");
    const address = "http://127.0.0.1:1/.well-known/openid-configuration";
    await page.fill("input[name=discoveryUrl]", address);
    await stops.signed_out(page, install);
    await page.click("[data-slot=sso-test]");
    await expect(
      page.locator("[data-slot=sso-tested] [data-stop]")
    ).toHaveAttribute("data-stop", "signed_out");
    await expect(page.locator("input[name=discoveryUrl]")).toHaveValue(address);
  });
});

for (const [name, { changed, make, press, saves }] of Object.entries(ends)) {
  test(`${name}, and its form saved, when the server fails: neither blames the database`, async ({
    page,
  }) => {
    await halfFilled(page, "channel", async (install) => {
      await make(page, install.origin);
      const [button, confirm] = press;
      await expect(page.locator(`[data-slot=${button}]`)).toBeVisible();
      await page.fill(changed, "changed-text");
      await failing(page);
      // By the keyboard: the notice that the record was made may lie over Save.
      await page.locator(saves).press("Enter");
      await causeless(page, "[data-slot=save-outcome]");
      await page.click(`[data-slot=${button}]`);
      await page.click(`[data-slot=${confirm}]`);
      await causeless(page, "[role=alert]", "app_action_failed");
    });
  });
}

/** Forms and commands with nothing of a stop to say, when the server fails. */
const failures = {
  "a new monitor": {
    path: "/admin/monitors/new",
    press: async (page: Page) => {
      await page.fill("input[name=name]", written);
      await page.fill("input[name=url]", "http://127.0.0.1:1/");
      await save(page);
    },
    words: "app_save_failed",
  },
  "a new monitor's test": {
    path: "/admin/monitors/new",
    press: async (page: Page) => {
      await page.fill("input[name=url]", "http://127.0.0.1:1/");
      await page.fill("input[name=name]", written);
      await page.click("[data-slot=test-now]");
    },
    words: "monitor_test_unavailable",
  },
  "a new channel": {
    path: "/admin/channels/new",
    press: async (page: Page) => {
      await chooseChannelType(page, "webhook");
      await page.fill("input[name=name]", written);
      await page.fill("input[name=url]", "http://127.0.0.1:1/hook");
      await save(page);
    },
    words: "app_save_failed",
  },
  "a role change": {
    path: "/admin/team",
    press: async (page: Page) => {
      await page
        .locator("[data-slot=team-member]", { hasText: member })
        .locator("[data-slot=team-role]")
        .selectOption("editor");
      await page.click("[data-slot=team-role-change] [data-slot=team-confirm]");
    },
    words: "app_save_failed",
  },
  "the general settings": {
    path: "/admin/settings",
    press: async (page: Page) => {
      await page.fill(
        "input[name=publicAddress]",
        "https://status.example.com"
      );
      await page.click("[data-slot=general-form] button[type=submit]");
    },
    words: "app_save_failed",
  },
  "the metrics token": {
    path: "/admin/settings/metrics",
    press: (page: Page) => page.click("[data-slot=metrics-on]"),
    words: "app_save_failed",
  },
} as const;

for (const [name, { path, press, words }] of Object.entries(failures)) {
  test(`${name}, when the server fails: it says it could not be done`, async ({
    page,
  }) => {
    await halfFilled(
      page,
      "channel",
      async (install) => {
        await page.goto(install.origin + path);
        await failing(page);
        await press(page);
        await causeless(page, "body", words);
        await expectPath(page, path);
      },
      seeded
    );
  });
}

/** One monitor nothing answers, down at its first check. */
const shop = async (storage: Storage) => {
  await storage.monitors.create({
    channels: [],
    config: { host: "127.0.0.1", port: 1, type: "tcp" },
    events: [],
    intervalMs: 60_000,
    name: "Shop",
    retries: 0,
    tags: [],
    timeoutMs: 10_000,
  });
};

const bulk = (action: string) =>
  `[data-slot=monitor-bulk] [data-action=${action}]`;

/** The commands on monitors, each pressed on its page: the list, or the monitor's own. */
const commands = {
  "getting started dismissed": {
    onList: true,
    press: ["[data-slot=dismiss-getting-started]"],
  },
  "the list's acknowledge": {
    onList: true,
    press: ["[data-slot=monitor-menu]", "[data-action=acknowledge]"],
  },
  "the list's delete": {
    onList: true,
    press: [
      "[data-slot=monitor-select-all]",
      bulk("delete"),
      "[data-slot=monitor-delete-confirm]",
    ],
  },
  "the list's pause": {
    onList: true,
    press: [
      "[data-slot=monitor-select-all]",
      bulk("pause"),
      "[data-pause='0']",
    ],
  },
  "the list's resume": {
    onList: true,
    press: ["[data-slot=monitor-select-all]", bulk("resume")],
  },
  "the monitor's acknowledge": {
    onList: false,
    press: ["[data-slot=acknowledge-outage]"],
  },
  "the monitor's check": { onList: false, press: ["[data-slot=check-now]"] },
  "the monitor's pause": {
    onList: false,
    press: ["[data-slot=pause-monitor]", "[data-pause='0']"],
  },
} as const;

/** Opens the monitor's page and waits for it to be down. */
async function goneDown(page: Page, install: Install): Promise<void> {
  await page.goto(`${install.origin}/admin/monitors`);
  await page.click("[data-monitor] a");
  await page.click("[data-slot=check-now]");
  await expect(page.locator("[data-slot=problem]")).toBeVisible();
  await expect(page.locator("[data-slot=check-now]")).toBeEnabled();
}

test("an outage someone else acknowledged, acknowledged from a list left open: nothing is blamed", async ({
  page,
}) => {
  await halfFilled(
    page,
    "channel",
    async (install) => {
      await goneDown(page, install);
      await page.goto(`${install.origin}/admin/monitors`);
      await page.click("[data-slot=monitor-menu]");
      await inDatabase(install, "UPDATE outages SET acknowledged_at = 1");
      const [answer] = await Promise.all([
        page.waitForResponse(
          (response) => response.request().method() === "POST"
        ),
        page.click("[data-action=acknowledge]"),
      ]);
      expect(await answer.text()).toContain("acknowledged");
      // Read again, the list offers it no more.
      await page.click("[data-slot=monitor-menu]");
      await expect(page.locator("[role=menuitem]").first()).toBeVisible();
      await expect(page.locator("[data-action=acknowledge]")).toHaveCount(0);
      await expect(page.locator("main [role=alert]")).toHaveCount(0);
    },
    shop
  );
});

for (const [name, { onList, press }] of Object.entries(commands)) {
  test(`${name}, when the server fails: it could not be done, and nothing is blamed`, async ({
    page,
  }) => {
    await halfFilled(
      page,
      "channel",
      async (install) => {
        await goneDown(page, install);
        if (onList) {
          await page.goto(`${install.origin}/admin/monitors`);
        }
        await failing(page);
        for (const each of press) {
          // biome-ignore lint/performance/noAwaitInLoops: one press after another
          await page.click(each);
        }
        await causeless(page, "[role=alert]", "app_action_failed");
      },
      shop
    );
  });
}

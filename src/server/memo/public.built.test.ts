/** The built install's status pages while its database does not answer: run `bun run build` first, as the gate does. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { type BuiltInstall, startBuiltInstall } from "@/server/api/fixture.ts";
import { publish } from "@/server/pages/fixture.ts";
import { createPage, savePage } from "@/server/pages/pages.ts";
import type { PageAccess } from "@/shared/schemas/page.ts";

let install: BuiltInstall;
beforeAll(async () => {
  install = await startBuiltInstall();
});
afterAll(() => install?.stop());

const get = (path: string) => fetch(new URL(path, install.running.server.url));

/** A published page's id. */
async function page(slug: string, title: string): Promise<string> {
  const created = await createPage(install.storage, {
    locale: "en",
    slug,
    title,
  });
  if (!created.ok) {
    throw new Error(created.reason);
  }
  await publish(install.storage, created.page.id);
  return created.page.id;
}

/** Saves the page with another title and another access. */
async function resave(
  pageId: string,
  title: string,
  mode: PageAccess["mode"]
): Promise<void> {
  const stored = await install.storage.pages.find(pageId);
  if (!stored) {
    throw new Error("no page");
  }
  const saved = await savePage(install.storage, pageId, {
    ...stored,
    access: { addresses: mode === "addresses" ? ["127.0.0.1"] : [], mode },
    layout: [],
    title: { en: title },
  });
  if (!saved.ok) {
    throw new Error(saved.reason);
  }
}

/** Runs `during` while neither the change counter nor a page can be read. */
async function silent(during: () => Promise<void>): Promise<void> {
  const gone = () => Promise.reject(new Error("gone"));
  const { storage } = install;
  const spies = [
    spyOn(storage, "changeCounter").mockImplementation(gone),
    spyOn(storage.pages, "find").mockImplementation(gone),
  ];
  try {
    await during();
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
}

describe("a public page while the database does not answer", () => {
  test("a view a visitor opened before: a 503 that shows it, which no cache keeps", async () => {
    await page("seen", "Seen services");
    const before = await get("/status/seen");
    expect(before.status).toBe(200);
    expect(await before.text()).toContain("<title>Seen services</title>");
    await silent(async () => {
      const answer = await fetch(
        new URL("/status/seen", install.running.server.url),
        { headers: { "if-none-match": before.headers.get("etag") ?? "" } }
      );
      expect(answer.status).toBe(503);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(await answer.text()).toContain("<title>Seen services</title>");
    });
    expect((await get("/status/seen")).status).toBe(200);
  });

  test("a view nobody opened yet: a 503 that shows the error page", async () => {
    await page("unseen", "Unseen services");
    // Any answer reads the pages, so the entry knows this one.
    await get("/health");
    await silent(async () => {
      const answer = await get("/status/unseen");
      expect(answer.status).toBe(503);
      expect(await answer.text()).toContain("<html");
    });
  });

  test("a badge, a summary and a document read before: a plain 503, never an old copy", async () => {
    const id = await page("read", "Read services");
    const paths = [
      "/status/read/badge.svg",
      "/status/read/api/v2/summary.json",
      `/api/pages/${id}/overview`,
    ];
    const statuses = async () =>
      (await Promise.all(paths.map(get))).map(({ status }) => status);
    expect(await statuses()).toEqual([200, 200, 200]);
    await silent(async () => {
      expect(await statuses()).toEqual([503, 503, 503]);
      const badge = await get("/status/read/badge.svg");
      expect(await badge.text()).toBe("Service Unavailable");
    });
  });
});

describe("a page whose access changed before the database stopped answering", () => {
  /** A public page that was private under another title, and was read then. */
  const oncePrivate = async (slug: string) => {
    const id = await page(slug, "Opened services");
    await resave(id, "Secret services", "addresses");
    expect(await (await get(`/status/${slug}`)).text()).toContain(
      "<title>Secret services</title>"
    );
    await resave(id, "Opened services", "public");
    await get("/health");
  };

  test("a page read while private, then made public: a silent database shows no private copy", async () => {
    await oncePrivate("opened");
    await silent(async () => {
      const answer = await get("/status/opened");
      expect(answer.status).toBe(503);
      const shown = await answer.text();
      expect(shown).toContain("<html");
      expect(shown).not.toContain("Secret services");
    });
  });

  test("a page read while private, then made public: a slow refresh shows no private copy", async () => {
    await oncePrivate("reopened");
    // Longer than a visitor waits before an old copy is shown.
    const { pages } = install.storage;
    const find = pages.find.bind(pages);
    const slow = spyOn(pages, "find").mockImplementation(async (pageId) => {
      await Bun.sleep(900);
      return await find(pageId);
    });
    try {
      expect(await (await get("/status/reopened")).text()).toContain(
        "<title>Opened services</title>"
      );
    } finally {
      slow.mockRestore();
    }
  });

  test("a page made private whose table cannot be read after the change: a 503 without its copy", async () => {
    const id = await page("closed", "Closed services");
    expect(await (await get("/status/closed")).text()).toContain(
      "<title>Closed services</title>"
    );
    await resave(id, "Closed services", "signed_in");
    const gone = () => Promise.reject(new Error("gone"));
    const { pages } = install.storage;
    const spies = [
      spyOn(pages, "list").mockImplementation(gone),
      spyOn(pages, "find").mockImplementation(gone),
    ];
    try {
      const answer = await get("/status/closed");
      expect(answer.status).toBe(503);
      const shown = await answer.text();
      expect(shown).toContain("<html");
      expect(shown).not.toContain("Closed services");
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });
});

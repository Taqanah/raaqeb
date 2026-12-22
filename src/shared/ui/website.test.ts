import { describe, expect, test } from "bun:test";
import { channelTypes } from "@/shared/schemas/channel.ts";
import { checkTypes } from "@/shared/schemas/monitor.ts";
import {
  channelTypeDocs,
  checkTypeDocs,
  websiteDocs,
  websiteHome,
} from "./website.ts";

describe("Raaqeb's website", () => {
  test("opens in Arabic at its bare address", () => {
    expect(websiteHome("ar")).toBe("https://raaqeb.dev/");
  });

  test("opens in English under /en", () => {
    expect(websiteHome("en")).toBe("https://raaqeb.dev/en");
  });

  test("has a docs page in Arabic under /docs and in English under /en/docs", () => {
    expect(websiteDocs("ar", "operate/commands")).toBe(
      "https://raaqeb.dev/docs/operate/commands"
    );
    expect(websiteDocs("en", "operate/commands")).toBe(
      "https://raaqeb.dev/en/docs/operate/commands"
    );
    expect(websiteDocs("ar")).toBe("https://raaqeb.dev/docs");
    expect(websiteDocs("en")).toBe("https://raaqeb.dev/en/docs");
  });
});

const docs = `${import.meta.dir}/../../../website/content/docs`;

describe("the docs page of a type", () => {
  test("the docs page of every check type and channel type: it exists in both languages", async () => {
    const pages = new Set([
      ...checkTypes.map((type) => checkTypeDocs[type]),
      ...channelTypes.map((type) => channelTypeDocs[type]),
    ]);
    expect(pages.size).toBeGreaterThan(10);
    const missing: string[] = [];
    for (const page of pages) {
      for (const file of [`${page}.mdx`, `${page}.en.mdx`]) {
        // biome-ignore lint/performance/noAwaitInLoops: a few files, read in turn
        if (!(await Bun.file(`${docs}/${file}`).exists())) {
          missing.push(file);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

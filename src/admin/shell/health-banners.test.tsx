import { describe, expect, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import { messages as en } from "../../../locales/en/messages.ts";
import { HealthBanners } from "./health-banners.tsx";

const nothing = () => undefined;

function banners(
  shown: Partial<ComponentProps<typeof HealthBanners>> = {}
): string {
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute(),
  });
  return renderToStaticMarkup(
    <MessagesProvider i18n={createMessages("en", en)}>
      <RouterContextProvider router={router}>
        <HealthBanners
          channels={[]}
          checks="ok"
          onChannels={nothing}
          {...shown}
        />
      </RouterContextProvider>
    </MessagesProvider>
  );
}

describe("the banners of what fails in the install", () => {
  test("checks not recorded or not judged: shows from the first paint, and nothing while they are", () => {
    expect(banners({ checks: "failing" })).toContain(
      "Checks are not being recorded"
    );
    expect(banners({ checks: "no_network" })).toContain(
      "Raaqeb has no network"
    );
    expect(banners()).toBe("");
  });

  test("two channels that do not deliver: each by name, with a link to its page", () => {
    const html = banners({
      channels: [
        { id: "c1", name: "Ops chat" },
        { id: "c2", name: "البريد" },
      ],
    });
    expect(html).toContain('data-slot="channels-banner"');
    expect(html).toContain('href="/admin/channels/c1"');
    expect(html).toContain("<bdi>البريد</bdi>");
    expect(html).not.toContain('data-slot="recording-banner"');
  });
});

import { expect, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import { SidebarProvider } from "@/shared/ui/sidebar.tsx";
import { messages as en } from "../../../locales/en/messages.ts";
import { SubscriberListPage } from "./subscriber-list.tsx";

const tag = /<[^>]*>/g;
const nothing = () => undefined;
const nothingBack = () => Promise.resolve(undefined);
const at = Date.UTC(2026, 11, 21, 2, 39);

/** The page's text with one subscriber, signed up at 02:39 in UTC. */
function text(timeZone: string): string {
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute(),
  });
  return renderToStaticMarkup(
    <MessagesProvider i18n={createMessages("en", en)}>
      <RouterContextProvider router={router}>
        <SidebarProvider>
          <SubscriberListPage
            clock={{ calendar: "gregorian", clock: "24h", timeZone }}
            list={{
              now: at,
              page: { id: "p", title: { en: "Shop" } },
              subscribers: [
                {
                  address: "reader@example.com",
                  channel: "email",
                  confirmedAt: at,
                  createdAt: at,
                  id: "s",
                  lastSend: undefined,
                  locale: "en",
                  requestedAt: at,
                  state: "confirmed",
                },
              ],
            }}
            onRemoved={nothing}
            remove={nothingBack}
          />
        </SidebarProvider>
      </RouterContextProvider>
    </MessagesProvider>
  ).replace(tag, "");
}

test("a sign-up's time names its zone once, also one the browser does not know", () => {
  expect(text("Asia/Riyadh")).toContain("Dec 21, 2026, 05:39 (GMT+3)");
  expect(text("America/Unheard")).toContain("Dec 21, 2026, 02:39 (UTC)");
});

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import type { ChecksVerdict } from "@/shared/schemas/health.ts";
import { messages as en } from "../../../locales/en/messages.ts";
import { RecordingBanner } from "./recording-banner.tsx";

function banner(checks: ChecksVerdict): string {
  return renderToStaticMarkup(
    <MessagesProvider i18n={createMessages("en", en)}>
      <RecordingBanner checks={checks} />
    </MessagesProvider>
  );
}

describe("the banner while checks are not recorded or not judged", () => {
  test("shows from the first paint, and nothing while they are", () => {
    expect(banner("failing")).toContain("Checks are not being recorded");
    expect(banner("no_network")).toContain("Raaqeb has no network");
    expect(banner("ok")).toBe("");
  });
});

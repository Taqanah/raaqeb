import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import { messages as en } from "../../../locales/en/messages.ts";
import { RecordingBanner } from "./recording-banner.tsx";

function banner(failing: boolean): string {
  return renderToStaticMarkup(
    <MessagesProvider i18n={createMessages("en", en)}>
      <RecordingBanner failing={failing} />
    </MessagesProvider>
  );
}

describe("the banner while checks are not recorded", () => {
  test("shows from the first paint, and nothing while they are", () => {
    expect(banner(true)).toContain('data-slot="recording-banner"');
    expect(banner(false)).toBe("");
  });
});

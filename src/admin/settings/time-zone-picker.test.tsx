import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import { messages as en } from "../../../locales/en/messages.ts";
import { TimeZonePicker } from "./time-zone-picker.tsx";

// No runtime knows it, as an older browser does not know the server's newest.
const unheard = "America/Unheard";

function picker(chosen: string, zones: readonly string[]): string {
  return renderToStaticMarkup(
    <MessagesProvider i18n={createMessages("en", en)}>
      <TimeZonePicker
        defaultValue={chosen}
        labelledBy="zone"
        name="timeZone"
        suggested={[]}
        zones={zones}
      />
    </MessagesProvider>
  );
}

test("the zone field opens on a list with a zone the browser does not know", () => {
  expect(picker("Asia/Riyadh", ["Asia/Riyadh", unheard])).toContain("GMT+3");
});

test("a stored zone the browser does not know shows by its name and stays the choice", () => {
  for (const zones of [["Asia/Riyadh", unheard], ["Asia/Riyadh"]]) {
    const html = picker(unheard, zones);
    expect(html).toContain(unheard);
    expect(html).toContain(`value="${unheard}"`);
  }
});

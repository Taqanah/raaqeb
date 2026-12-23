import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import { messages as ar } from "../../../locales/ar/messages.ts";
import { messages as en } from "../../../locales/en/messages.ts";
import { Imported } from "./export-forms.tsx";

describe.each([
  ["ar", ar, "Shop، Docs"],
  ["en", en, "Shop, Docs"],
] as const)(
  "what the page says of an import that went through, in %s",
  (locale, messages, names) => {
    const shown = (leftOut?: string[]) =>
      renderToString(
        <MessagesProvider i18n={createMessages(locale, messages)}>
          <Imported
            answer={{ leftOut, monitors: 7, ok: true, pages: 1, records: 90 }}
          />
        </MessagesProvider>
      );

    test("a file that leaves monitors out: their names after the counts", () => {
      const html = shown(["Shop", "Docs"]);
      expect(html).toContain('data-slot="import-left-out"');
      expect(html.indexOf(names)).toBeGreaterThan(html.indexOf("90"));
    });

    test("a file that leaves none out: the counts alone", () => {
      expect(shown()).toContain("90");
      expect(shown()).not.toContain("import-left-out");
    });
  }
);

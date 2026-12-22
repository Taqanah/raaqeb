import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import { messages as en } from "../../../locales/en/messages.ts";
import { Advanced } from "./advanced.tsx";

const i18n = createMessages("en", en);
const section = /<details[^>]*>/;
const openSection = /<details[^>]* open=""/;

function render(holds: boolean): string {
  return renderToStaticMarkup(
    <MessagesProvider i18n={i18n}>
      <Advanced footer={<button type="submit">Save</button>} holds={holds}>
        <input name="domain" />
      </Advanced>
    </MessagesProvider>
  );
}

describe("a form's Advanced section", () => {
  test("a section with every option at its default is closed, its fields still in the form", () => {
    const html = render(false);
    expect(html).toMatch(section);
    expect(html).not.toMatch(openSection);
    const [inside, outside] = html.split("</details>");
    expect(inside).toContain('name="domain"');
    expect(outside).toContain("Save");
  });

  test("a section holding an option away from its default is open when the form loads", () => {
    expect(render(true)).toMatch(openSection);
  });
});

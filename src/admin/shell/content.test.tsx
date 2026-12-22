import { describe, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import { messages as ar } from "../../../locales/ar/messages.ts";
import { messages as en } from "../../../locales/en/messages.ts";
import { ContentField, ContentInputs, ContentList } from "./content.tsx";

const i18n = createMessages("en", en);
const arabic = createMessages("ar", ar);
const required = i18n._("app_required");
const optional = i18n._("app_optional");
const noop = () => undefined;
const describedBy = /aria-describedby="([^"]*)"/g;
const hintId = /id="([^"]+)"[^>]*>Visitors read it\.</;
const buttonTag = /<button[^>]*>/;
const ownId = / id="([^"]+)"/;
const refusalId = /id="([^"]+)"[^>]*>Type a title\.</;

function field(error?: string): string {
  return renderToStaticMarkup(
    <MessagesProvider i18n={i18n}>
      <ContentField
        description="Visitors read it."
        error={error}
        id="title"
        label="Title"
        max={100}
        onChange={noop}
        required="ar"
        value={{ ar: "", en: "" }}
      />
    </MessagesProvider>
  );
}

describe("a content field's description of its inputs", () => {
  test("each locale's input is described by the field's hint, then its refusal", () => {
    const html = field("Type a title.");
    const hint = hintId.exec(html)?.[1];
    const refusal = refusalId.exec(html)?.[1];
    expect(hint).toBeDefined();
    expect(refusal).toBeDefined();
    expect([...html.matchAll(describedBy)].map((each) => each[1])).toEqual([
      `${hint} ${refusal}`,
      `${hint} ${refusal}`,
    ]);
  });

  test("with no refusal the inputs are described by the hint alone", () => {
    const html = field();
    const hint = hintId.exec(html)?.[1];
    expect(hint).toBeDefined();
    expect([...html.matchAll(describedBy)].map((each) => each[1])).toEqual([
      hint,
      hint,
    ]);
  });
});

function render(node: ReactNode): string {
  return renderToStaticMarkup(
    <MessagesProvider i18n={i18n}>{node}</MessagesProvider>
  );
}

describe("a content field's marks on its inputs", () => {
  test("the install language's input is marked required and the other locale's optional", () => {
    const html = render(
      <ContentField
        id="name"
        label="Name"
        max={100}
        onChange={noop}
        required="ar"
        value={{ ar: "", en: "" }}
      />
    );
    expect(html.split(required)).toHaveLength(2);
    expect(html.split(optional)).toHaveLength(2);
    expect(html.indexOf(required)).toBeLessThan(html.indexOf(optional));
  });

  test("optional content, empty in every locale, marks no input required", () => {
    const html = render(
      <ContentField
        id="description"
        label="Description"
        max={100}
        onChange={noop}
        optional
        required="ar"
        value={{ ar: "", en: "" }}
      />
    );
    expect(html).not.toContain(required);
  });

  test("a name either locale may hold alone marks both inputs optional and none required", () => {
    const html = render(
      <ContentField
        id="name"
        independent
        label="Name"
        max={100}
        onChange={noop}
        required="ar"
        value={{ ar: "", en: "" }}
      />
    );
    expect(html).not.toContain(required);
    expect(html.split(optional)).toHaveLength(3);
  });

  test("compact inputs name the install language's input required in its label and placeholder", () => {
    const html = render(
      <ContentInputs
        id="row"
        invalid={false}
        label="Name"
        max={100}
        onChange={noop}
        required="en"
        value={{ ar: "مساعدة", en: "" }}
      />
    );
    expect(html).toContain(`aria-label="Name · English · ${required}"`);
    expect(html).toContain(`placeholder="Name · English · ${required}"`);
    expect(html).toContain(`aria-label="Name · العربية · ${optional}"`);
  });
});

/** The names of the inputs a field shows, and the locales it offers to add. */
function shown(html: string): { add: string[]; inputs: string[] } {
  const all = (pattern: RegExp) =>
    [...html.matchAll(pattern)].map((match) => match[1] ?? "");
  return {
    add: all(/data-locale="(\w+)"/g),
    inputs: all(/ name="([\w-]+)"/g),
  };
}

describe("a content field that folds", () => {
  const title = (value: { ar: string; en: string }, i = i18n) =>
    shown(
      renderToStaticMarkup(
        <MessagesProvider i18n={i}>
          <ContentField
            folds
            id="title"
            label="Title"
            max={100}
            onChange={noop}
            required="en"
            value={value}
          />
        </MessagesProvider>
      )
    );

  test("shows the required locale's input and offers the other, whatever the operator reads", () => {
    const one = { add: ["ar"], inputs: ["title-en"] };
    expect(title({ ar: "", en: "" })).toEqual(one);
    expect(title({ ar: "", en: "Status" }, arabic)).toEqual(one);
  });

  test("shows both inputs once the other locale holds text, the required one still missing or not", () => {
    const both = { add: [], inputs: ["title-en", "title-ar"] };
    expect(title({ ar: "الحالة", en: "Status" })).toEqual(both);
    expect(title({ ar: "الحالة", en: "" })).toEqual(both);
  });

  test("the button that adds a locale is named with its field, and comes after the field's input", () => {
    const html = render(
      <>
        <ContentField
          folds
          id="title"
          label="Title"
          max={100}
          onChange={noop}
          required="en"
          value={{ ar: "", en: "" }}
        />
        <ContentInputs
          id="group"
          invalid={false}
          label="Group name"
          max={100}
          onChange={noop}
          required="en"
          value={{ ar: "", en: "Platform" }}
        />
      </>
    );
    const [button = ""] = html.match(buttonTag) ?? [];
    const own = ownId.exec(button)?.[1];
    expect(own).toBeDefined();
    expect(button).toContain(`aria-labelledby="${own} title-label"`);
    expect(html).toContain('id="title-label">Title<');
    expect(html).toContain('aria-label="Add Arabic · Group name · Platform"');
    expect(html.indexOf('name="title-en"')).toBeLessThan(html.indexOf(button));
  });

  test("a compact row folds the same way", () => {
    const row = (other: string) =>
      shown(
        render(
          <ContentInputs
            id="row"
            invalid={false}
            label="Name"
            max={100}
            onChange={noop}
            required="en"
            value={{ ar: other, en: "Help" }}
          />
        )
      );
    expect(row("")).toEqual({ add: ["ar"], inputs: ["row-en"] });
    expect(row("مساعدة")).toEqual({ add: [], inputs: ["row-en", "row-ar"] });
  });
});

describe("a list of content", () => {
  test('isolates each name and separates them with the locale\'s comma, so no Arabic "and" touches a Latin name', () => {
    expect(
      renderToStaticMarkup(
        <MessagesProvider i18n={arabic}>
          <ContentList
            contents={[{ ar: "الموقع" }, { ar: "API" }, { ar: "الدفع" }]}
          />
        </MessagesProvider>
      )
    ).toBe("<bdi>الموقع</bdi>، <bdi>API</bdi>، <bdi>الدفع</bdi>");
  });
});

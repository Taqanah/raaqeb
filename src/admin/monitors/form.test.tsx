import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import { noCredentials } from "@/shared/schemas/credentials.ts";
import type { DatabaseCheckType } from "@/shared/schemas/monitor.ts";
import { messages as en } from "../../../locales/en/messages.ts";
import { DatabaseOptions } from "./check-options.tsx";
import { draftOf, type MonitorDraft } from "./draft.ts";
import { DatabaseTarget, DependsOnSection } from "./form.tsx";

const noop = () => undefined;
const i18n = createMessages("en", en);
// As the rendered HTML writes it, an apostrophe as `&#x27;`.
const askForTls = i18n
  ._("monitor_field_connection_url_mysql_hint")
  .replaceAll("'", "&#x27;");

function target(
  type: DatabaseCheckType,
  fields: Partial<MonitorDraft> = {}
): string {
  const draft = { ...draftOf(undefined, noCredentials), ...fields, type };
  return renderToString(
    <MessagesProvider i18n={i18n}>
      <DatabaseTarget draft={draft} errors={{}} onField={noop} />
      <DatabaseOptions draft={draft} errors={{}} onField={noop} />
    </MessagesProvider>
  );
}

describe("a database monitor's connection URL", () => {
  test("for MySQL suggests ?sslmode=require, since Raaqeb signs in to MySQL 8 only over an encrypted connection", () => {
    expect(target("mysql")).toContain(askForTls);
  });

  test("for Postgres, Redis or MongoDB says nothing of MySQL", () => {
    expect(target("postgres")).not.toContain(askForTls);
    expect(target("redis")).not.toContain(askForTls);
    expect(target("mongodb")).not.toContain(askForTls);
  });
});

describe("the line under a database monitor's expected value", () => {
  test("an empty value: accepted for `=` alone, so no other comparison offers it", () => {
    const mayBeEmpty = i18n._("monitor_field_answer_expected_hint");
    expect(target("redis")).toContain(mayBeEmpty);
    for (const comparison of ["<", "<=", ">", ">="] as const) {
      expect(target("redis", { comparison })).not.toContain("leave it empty");
    }
  });
});

describe("the monitors a monitor depends on, in the form", () => {
  const section = (errors: Parameters<typeof DependsOnSection>[0]["errors"]) =>
    renderToString(
      <MessagesProvider i18n={i18n}>
        <DependsOnSection
          errors={errors}
          linked={[]}
          monitors={[{ id: "database", name: "Database", target: undefined }]}
          onLink={noop}
        />
      </MessagesProvider>
    );

  test("a choice of too many is refused at the list, naming the limit", () => {
    const html = section({
      dependsOn: { id: "monitor_error_too_many", values: { max: 20 } },
    });
    expect(html).toContain('data-error-for="dependsOn"');
    expect(html).toContain(i18n._("monitor_error_too_many", { max: 20 }));
    expect(section({})).not.toContain("data-error-for");
  });
});

describe("a MongoDB monitor's command", () => {
  test("is named a command, says which commands it may run and suggests ping", () => {
    const html = target("mongodb");
    expect(html).toContain(i18n._("monitor_field_command"));
    expect(html).toContain(
      i18n._("monitor_field_command_mongodb_hint").replaceAll("'", "&#x27;")
    );
    expect(html).toContain('placeholder="{&quot;ping&quot;: 1}"');
  });
});

import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import { noCredentials } from "@/shared/schemas/credentials.ts";
import { messages as ar } from "../../../locales/ar/messages.ts";
import { messages as en } from "../../../locales/en/messages.ts";
import { draftOf, type MonitorDraft } from "./draft.ts";
import { ExchangeFields } from "./socket-parts.tsx";

const noop = () => undefined;

describe.each([
  ["ar", ar],
  ["en", en],
] as const)("what a check sends and expects, in %s", (locale, messages) => {
  const i18n = createMessages(locale, messages);
  /** Whether the fields say that an empty expected value accepts any reply. */
  const says = (patch: Partial<MonitorDraft>) =>
    renderToString(
      <MessagesProvider i18n={i18n}>
        <ExchangeFields
          draft={{ ...draftOf(undefined, noCredentials), ...patch }}
          errors={{}}
          onField={noop}
        />
      </MessagesProvider>
    ).includes(i18n._("monitor_field_reply_expected_hint"));

  test.each(["tcp", "udp", "websocket"] as const)(
    "a text to send over %s with no expected value: any reply is said to pass",
    (type) => {
      expect(says({ send: "PING", type })).toBe(true);
      expect(says({ expected: " ", send: "PING", type })).toBe(true);
      expect(says({ expected: "+PONG", send: "PING", type })).toBe(false);
    }
  );

  test("a new TCP monitor, which sends nothing: no extra hint", () => {
    expect(says({ type: "tcp" })).toBe(false);
  });
});

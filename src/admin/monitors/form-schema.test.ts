import { expect, test } from "bun:test";
import { noCredentials } from "@/shared/schemas/credentials.ts";
import type { CheckType } from "@/shared/schemas/monitor.ts";
import {
  authKinds,
  draftOf,
  inputOf,
  jsonOperators,
  type MonitorDraft,
  newAssertion,
  ruleChoices,
  withField,
} from "./draft.ts";

const filled = (
  type: CheckType,
  patch: Partial<MonitorDraft> = {}
): MonitorDraft => ({
  ...draftOf(undefined, noCredentials),
  host: "example.test",
  name: "Checkout",
  oauthClientId: "raaqeb",
  oauthClientSecret: "secret",
  oauthTokenUrl: "https://example.test/token",
  password: "secret",
  port: "443",
  token: "secret",
  type,
  url: "https://example.test/health",
  user: "monitor",
  ...patch,
});

/** What the schema refuses of each draft the form can hold, by the state it is in. */
const refused = (drafts: Iterable<readonly [string, MonitorDraft]>) =>
  [...drafts].flatMap(([state, draft]) => {
    const parsed = inputOf(draft);
    return parsed.ok ? [] : [[state, parsed.errors]];
  });

// Every check type, schedule and alerting tool is in ../form-drafts.test.ts.
test("each sign-in, and each limit away from its default: the schema takes what Save sends", () => {
  expect(
    refused([
      ...authKinds.map((auth) => [auth, filled("http", { auth })] as const),
      [
        "thresholds",
        filled("tcp", { failureThreshold: "3", successThreshold: "2" }),
      ],
      ["longest run", filled("heartbeat", { grace: "5", maxRun: "20" })],
    ])
  ).toEqual([]);
});

test("each success rule and JSON comparison, chosen in the form: the schema takes what Save sends", () => {
  const rule = filled("http", {
    assertions: [
      {
        ...newAssertion("status", "a"),
        ms: "800",
        name: "content-type",
        path: "queue.size",
        pattern: "^ok$",
        text: "ok",
        value: "5",
      },
    ],
  });
  const json = withField(rule, "assertions.0.kind", "json");
  expect(
    refused([
      ...ruleChoices.map((choice) => {
        const chosen = withField(rule, "assertions.0.kind", choice);
        return [
          choice,
          choice === "resolved_ip"
            ? withField(chosen, "assertions.0.value", "192.0.2.0/24")
            : chosen,
        ] as const;
      }),
      ...jsonOperators.map(
        (operator) =>
          [
            operator,
            withField(json, "assertions.0.operator", operator),
          ] as const
      ),
    ])
  ).toEqual([]);
});

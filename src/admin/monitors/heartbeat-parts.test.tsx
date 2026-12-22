import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import type { Heartbeat } from "@/shared/schemas/heartbeat.ts";
import { messages as en } from "../../../locales/en/messages.ts";
import { HeartbeatPanel } from "./heartbeat-parts.tsx";

const url = "https://status.example.test/api/heartbeat/abcdefghijklmnop";
const clock = {
  calendar: "gregorian",
  clock: "24h",
  timeZone: "UTC",
} as const;

function panel(recent: readonly Heartbeat[] = []): string {
  return renderToString(
    <MessagesProvider i18n={createMessages("en", en)}>
      <HeartbeatPanel
        clock={clock}
        heartbeat={{ last: recent[0], recent, url }}
      />
    </MessagesProvider>
  );
}

const ran: Heartbeat = {
  arrivedAt: Date.UTC(2026, 9, 19, 2, 30),
  failure: undefined,
  sourceIp: "203.0.113.7",
};
const failed: Heartbeat = {
  arrivedAt: Date.UTC(2026, 9, 19, 2, 40),
  failure: { exitCode: 2, message: "dump failed: disk full" },
  sourceIp: undefined,
};

describe("the heartbeat panel", () => {
  test("the URL and the lines a job runs to end, fail and start each come with a copy button", () => {
    const html = panel();
    expect(html.match(/data-slot="copy"/g)?.length).toBe(4);
    expect(html).toContain('data-copy="heartbeat-url"');
    expect(html).toContain('data-copy="heartbeat-command"');
    expect(html).toContain('data-copy="heartbeat-fail-command"');
    expect(html).toContain(`${url}/fail`);
    expect(html).toContain('data-copy="heartbeat-start-command"');
    expect(html).toContain(`${url}/start`);
  });

  test("says no heartbeat has arrived while the list is empty", () => {
    const html = panel();
    expect(html).toContain("No heartbeat has arrived yet.");
    expect(html).not.toContain('data-slot="heartbeats"');
  });

  test("lists the latest heartbeats, newest first, a failure with its exit code and message and a success with neither", () => {
    const html = panel([failed, ran]);
    expect(html).toContain('data-slot="heartbeats"');
    expect(html.match(/<li/g)).toHaveLength(2);
    // The failure leads, so it is the one the page names as the last.
    expect(html.indexOf("dump failed: disk full")).toBeLessThan(
      html.indexOf("203.0.113.7")
    );
    expect(html).toContain("Failed");
    expect(html).toContain("Succeeded");
    expect(html).toContain("Exit code");
    expect(html).toContain("dump failed: disk full");
    expect(html.match(/data-failed=""/g)).toHaveLength(1);
    const [first = "", second = ""] = html.split("<li").slice(1);
    expect(first).toContain('data-slot="last-heartbeat"');
    expect(first).toContain("dump failed: disk full");
    expect(second).not.toContain('data-slot="last-heartbeat"');
  });

  test("a failure with no exit code shows none", () => {
    const html = panel([
      {
        ...failed,
        failure: { exitCode: undefined, message: undefined },
      },
    ]);
    expect(html).toContain("Failed");
    expect(html).not.toContain("Exit code");
  });
});

describe("an external alert monitor's latest calls", () => {
  const calls = (recent: readonly Heartbeat[]) =>
    renderToString(
      <MessagesProvider i18n={createMessages("en", en)}>
        <HeartbeatPanel
          clock={clock}
          heartbeat={{ last: recent[0], recent, url }}
          kind="webhook"
        />
      </MessagesProvider>
    );

  test("a refused call shows as refused, with the status and the sentence the tool was answered", () => {
    const html = calls([
      {
        arrivedAt: Date.UTC(2026, 9, 19, 2, 40),
        failure: undefined,
        refused: { message: 'no text at "action"', status: 422 },
        sourceIp: "203.0.113.7",
      },
    ]);
    expect(html).toContain('data-slot="call-refused"');
    expect(html).toContain("Refused");
    expect(html).toContain("422");
    expect(html).toContain("no text at &quot;action&quot;");
    expect(html).not.toContain("Exit code");
    expect(html).not.toContain("No call has arrived yet.");
  });

  test("an open and a closed call keep their own words", () => {
    const html = calls([
      { ...failed, failure: { exitCode: undefined, message: "disk full" } },
      ran,
    ]);
    expect(html).toContain("Open");
    expect(html).toContain("Closed");
    expect(html).not.toContain("call-refused");
  });
});

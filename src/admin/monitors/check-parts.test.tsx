import { describe, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { formatResponseTime, formatUnit } from "@/shared/i18n/format.ts";
import type { Locale } from "@/shared/i18n/locale.ts";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import {
  type CredentialsView,
  noCredentials,
} from "@/shared/schemas/credentials.ts";
import type {
  CheckType,
  ManagedBy,
  StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import { messages as ar } from "../../../locales/ar/messages.ts";
import { messages as en } from "../../../locales/en/messages.ts";
import {
  CapturedResponse,
  FailureDetail,
  monitorTypeLabel,
  printableBody,
  UnreadableNotice,
} from "./check-parts.tsx";

function render(locale: Locale, node: ReactNode): string {
  return renderToString(
    <MessagesProvider i18n={createMessages(locale, locale === "ar" ? ar : en)}>
      {node}
    </MessagesProvider>
  );
}

const latinUnit = /\d ms/;

const slow = (
  <FailureDetail
    failure={{
      error: undefined,
      params: { limitMs: 3000, observedMs: 3500, reason: "slow" },
    }}
  />
);

describe("what the list calls a TCP monitor", () => {
  const config = { host: "db.example.test", port: 5432, type: "tcp" } as const;
  test.each([
    ["TCP", config],
    ["TCP", { ...config, tls: false }],
    ["TLS", { ...config, tls: true }],
    ["TLS", { ...config, startTls: "smtp", tls: true }],
  ] as const)("%s: by whether the connection is TLS", (name, shown) => {
    const label = monitorTypeLabel(shown);
    expect(label && createMessages("en", en).t(label)).toBe(name);
  });
});

describe("the failure detail of a slow check", () => {
  for (const locale of ["ar", "en"] as const) {
    test(`shows the limit and the response time in the ${locale} millisecond unit`, () => {
      const html = render(locale, slow);
      expect(html).toContain(formatUnit(locale, 3000, "millisecond"));
      expect(html).toContain(formatUnit(locale, 3500, "millisecond"));
    });
  }

  test("writes no Latin unit in Arabic", () => {
    expect(render("ar", slow)).not.toMatch(latinUnit);
  });

  test("the limit is said in words in Arabic, where a bare sign turns around, and by the sign in English", () => {
    expect(render("ar", slow)).toContain(">أقل من 3,000 ملي ث</dd>");
    expect(render("ar", slow)).not.toContain("&lt;");
    expect(render("en", slow)).toContain(">&lt; 3,000 ms</dd>");
  });
});

describe("the failure detail of a value too long for a pattern", () => {
  test("says the limit in the message's words and the length, a machine token", () => {
    const html = render(
      "ar",
      <FailureDetail
        failure={{
          error: undefined,
          params: { length: 200_000, limit: 8192, reason: "value_too_long" },
        }}
      />
    );
    expect(html).toContain(">8192 على الأكثر</dd>");
    expect(html).toContain(">200000</");
  });
});

test("a database's answer over its limit: the limit is said in words in Arabic, by the sign in English", () => {
  const over = (reason: "assertion_failed" | "not_a_number") => (
    <FailureDetail
      failure={{
        error: undefined,
        params: { expected: "< 1000", observed: "97400", reason },
      }}
    />
  );
  for (const reason of ["assertion_failed", "not_a_number"] as const) {
    expect(render("ar", over(reason))).toContain(">أقل من 1000</dd>");
    expect(render("en", over(reason))).toContain(">&lt; 1000</dd>");
  }
});

test("a job that ran too long: its limit is said in words in Arabic, by the sign in English", () => {
  const overran = (limitMs: number) => (
    <FailureDetail
      failure={{
        error: undefined,
        params: { limitMs, observedMs: undefined, reason: "heartbeat_overran" },
      }}
    />
  );
  expect(render("ar", overran(120_000))).toContain("2 د على الأكثر");
  expect(render("en", overran(120_000))).toContain("&lt;= 2 min");
});

describe("the failure detail of an unexpected status", () => {
  test("keeps the expected and observed codes as machine tokens", () => {
    const html = render(
      "ar",
      <FailureDetail
        failure={{
          error: undefined,
          params: {
            expected: ["2xx", "301"],
            observed: 503,
            reason: "unexpected_status",
          },
        }}
      />
    );
    expect(html).toContain('data-slot="token" dir="ltr">2xx, 301</bdi>');
    expect(html).toContain('data-slot="token" dir="ltr">503</bdi>');
  });
});

describe("the failure detail of a failed assertion", () => {
  const forbidden = (
    <FailureDetail
      failure={{
        assertion: { kind: "body_not_contains", text: "disk array degraded" },
        error: undefined,
        params: {
          expected: "disk array degraded",
          observed: "",
          reason: "assertion_failed",
        },
      }}
    />
  );

  test("a rule that forbids its value says so before it, in either language", () => {
    const words = (locale: "ar" | "en") =>
      render(locale, forbidden).replace(/<[^>]*>/g, "");
    expect(words("en")).toContain("Body does not contain disk array degraded");
    expect(words("ar")).toContain("المحتوى لا يتضمن disk array degraded");
  });

  test("a value that came back empty is said to be empty", () => {
    expect(render("en", forbidden)).toContain(">empty</dd>");
  });
});

describe("the failure detail of a refused connection", () => {
  const refused = (host: string, port: number) => (
    <FailureDetail
      failure={{
        error: undefined,
        params: { host, port, reason: "connection_refused" },
      }}
    />
  );

  for (const locale of ["ar", "en"] as const) {
    test(`shows the host and port it tried as a machine token in ${locale}`, () => {
      expect(render(locale, refused("mail.example.test", 587))).toContain(
        'data-slot="token" dir="ltr">mail.example.test:587</bdi>'
      );
    });
  }

  test("writes an IPv6 host in brackets, as the monitor's target does", () => {
    expect(render("en", refused("2001:db8::1", 5432))).toContain(
      'dir="ltr">[2001:db8::1]:5432</bdi>'
    );
  });

  test("does not bracket a host that arrives bracketed from a URL", () => {
    expect(render("en", refused("[::1]", 8080))).toContain(
      'dir="ltr">[::1]:8080</bdi>'
    );
  });
});

describe("the failure detail of a DNS lookup that failed", () => {
  test("shows the name it looked up as a machine token", () => {
    const html = render(
      "ar",
      <FailureDetail
        failure={{
          error: undefined,
          params: { host: "_dmarc.example.test", reason: "dns_failed" },
        }}
      />
    );
    expect(html).toContain(
      'data-slot="token" dir="ltr">_dmarc.example.test</bdi>'
    );
  });
});

describe("the failure detail of a container that is not running", () => {
  test("shows Docker's state and the exit code as Docker writes them, a machine token", () => {
    const html = render(
      "ar",
      <FailureDetail
        failure={{
          error: undefined,
          params: {
            exitCode: 137,
            reason: "container_not_running",
            state: "exited",
          },
        }}
      />
    );
    expect(html).toContain('data-slot="token" dir="ltr">exited (137)</bdi>');
  });

  test("shows a container that never ran by its state alone, with no exit code", () => {
    const html = render(
      "en",
      <FailureDetail
        failure={{
          error: undefined,
          params: {
            exitCode: 0,
            reason: "container_not_running",
            state: "created",
          },
        }}
      />
    );
    expect(html).toContain('data-slot="token" dir="ltr">created</bdi>');
  });

  test("shows a restarting container's last exit code the same way", () => {
    const html = render(
      "en",
      <FailureDetail
        failure={{
          error: undefined,
          params: { exitCode: 1, reason: "container_restarting" },
        }}
      />
    );
    expect(html).toContain('data-slot="token" dir="ltr">restarting (1)</bdi>');
  });

  test("shows the message a failing heartbeat carried as text that follows its own direction, not as a left-to-right token", () => {
    const html = render(
      "ar",
      <FailureDetail
        failure={{
          error: "فشل النسخ الاحتياطي",
          params: { exitCode: 2, reason: "heartbeat_failed" },
        }}
      />
    );
    expect(html).toContain('dir="auto"');
    expect(html).toContain("فشل النسخ الاحتياطي");
    expect(html).not.toContain(
      'data-slot="token" dir="ltr">فشل النسخ الاحتياطي'
    );
  });

  test("shows an open alert's words as text that follows its own direction, as a failing heartbeat's message", () => {
    const html = render(
      "ar",
      <FailureDetail
        failure={{
          error: "فشل بريد تسجيل الدخول",
          params: { reason: "alert_open" },
        }}
      />
    );
    expect(html).toContain('dir="auto"');
    expect(html).not.toContain(
      'data-slot="token" dir="ltr">فشل بريد تسجيل الدخول'
    );
  });

  test("shows the exit code and the message a failing heartbeat carried, and no exit line when it gave none", () => {
    const withCode = render(
      "en",
      <FailureDetail
        failure={{
          error: "dump failed",
          params: { exitCode: 2, reason: "heartbeat_failed" },
        }}
      />
    );
    expect(withCode).toContain('data-slot="token" dir="ltr">exit 2</bdi>');
    expect(withCode).toContain("dump failed");
    const without = render(
      "en",
      <FailureDetail
        failure={{
          error: undefined,
          params: { reason: "heartbeat_failed" },
        }}
      />
    );
    expect(without).not.toContain("exit ");
  });

  test("shows the status and the error code a token endpoint answered, and nothing when it did not answer", () => {
    const answered = render(
      "en",
      <FailureDetail
        failure={{
          error: undefined,
          params: {
            code: "invalid_client",
            reason: "oauth2_token_failed",
            status: 401,
          },
        }}
      />
    );
    expect(answered).toContain(
      'data-slot="token" dir="ltr">401 invalid_client</bdi>'
    );
    const silent = render(
      "en",
      <FailureDetail
        failure={{
          error: undefined,
          params: { reason: "oauth2_token_failed" },
        }}
      />
    );
    expect(silent).not.toContain('data-slot="token"');
  });

  test("shows the status a proxy refused with, and nothing for a proxy that never answered", () => {
    const refused = render(
      "en",
      <FailureDetail
        failure={{
          error: undefined,
          params: { reason: "proxy_failed", status: 407 },
        }}
      />
    );
    expect(refused).toContain('data-slot="token" dir="ltr">407</bdi>');
    const silent = render(
      "en",
      <FailureDetail
        failure={{ error: undefined, params: { reason: "proxy_failed" } }}
      />
    );
    expect(silent).not.toContain('data-slot="token"');
  });
});

describe("a check's response time", () => {
  test("under 1 ms reads less than 1 ms, never 0, in each locale", () => {
    expect(formatResponseTime("ar", 0)).toBe("أقل من 1 ملي ث");
    expect(formatResponseTime("en", 0)).toBe("< 1 ms");
    expect(formatResponseTime("en", 0.4)).toBe("< 1 ms");
  });

  test("1 ms and over is the plain millisecond unit", () => {
    for (const locale of ["ar", "en"] as const) {
      for (const ms of [1, 245, 10_000]) {
        expect(formatResponseTime(locale, ms)).toBe(
          formatUnit(locale, ms, "millisecond")
        );
      }
    }
  });
});

describe("a capture's body in the view", () => {
  const replacement = "\uFFFD";

  test("a C0 control character shows as the replacement character", () => {
    expect(printableBody("\b\u0002\u0012ARejection([MethodNotAllowed])")).toBe(
      `${replacement.repeat(3)}ARejection([MethodNotAllowed])`
    );
    expect(printableBody("\u0000\u000B\u000C\u001B\u001F")).toBe(
      replacement.repeat(5)
    );
  });

  test("printable text in any script is left alone", () => {
    const text = '{"حالة":"تعمل"} \u00A0é ✓ 😀 ~';
    expect(printableBody(text)).toBe(text);
  });

  test("each edge of the ranges falls on the right side", () => {
    const replaced = [0x00, 0x08, 0x0b, 0x0c, 0x0e, 0x1f, 0x7f, 0x80, 0x9f];
    const kept = [0x09, 0x0a, 0x0d, 0x20, 0x7e, 0xa0];
    for (const point of replaced) {
      expect(printableBody(String.fromCodePoint(point))).toBe("\uFFFD");
    }
    for (const point of kept) {
      const text = String.fromCodePoint(point);
      expect(printableBody(text)).toBe(text);
    }
  });

  test("the capture view shows the body in its printable form", () => {
    const html = render(
      "en",
      <CapturedResponse response={{ body: "\b\u0002ok\u0085", headers: [] }} />
    );
    expect(html).toContain(`${replacement}${replacement}ok${replacement}`);
    expect(html).not.toContain("\b");
  });
});

describe("the notice of a monitor that cannot be read, in its form", () => {
  const again = 'data-slot="secrets-not-kept"';
  const notice = (
    checkType: CheckType,
    credentials?: CredentialsView,
    managed?: ManagedBy
  ) => {
    const monitor: StoredMonitor = {
      channels: [],
      config: {
        checkType,
        issue: { code: "required", path: ["config", "url"] },
        type: "unreadable",
      },
      createdAt: 0,
      events: [],
      id: "m1",
      intervalMs: 60_000,
      managed,
      name: "Site",
      paused: false,
      retries: 0,
      tags: [],
      target: undefined,
      timeoutMs: 10_000,
      updatedAt: 0,
    };
    return render(
      "en",
      <UnreadableNotice credentials={credentials} monitor={monitor} />
    );
  };
  const headers = { ...noCredentials, headers: [{ name: "X-Api-Key" }] };

  test("with a sign-in or a header stored: it says to type them again", () => {
    const auth = { kind: "bearer" } as const;
    expect(notice("http", { ...noCredentials, auth })).toContain(again);
    expect(notice("http", headers)).toContain(again);
  });

  test("with none stored, or on an external alert monitor, which keeps its headers: it says nothing of them", () => {
    expect(notice("http")).not.toContain(again);
    expect(notice("http", noCredentials)).not.toContain(again);
    expect(notice("webhook", headers)).not.toContain(again);
  });

  test("a monitor a file manages, whose form is locked: it says to apply the file, and to type nothing", () => {
    const byFile = 'data-slot="repaired-by-file"';
    const managed = { key: "shop", source: "checkout" };
    expect(notice("http", headers, managed)).toContain(byFile);
    expect(notice("http", headers, managed)).not.toContain(again);
    expect(notice("http", headers)).not.toContain(byFile);
  });
});

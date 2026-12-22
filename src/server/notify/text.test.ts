import { describe, expect, test } from "bun:test";
import type { TimeOptions } from "@/shared/i18n/format.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import type { ChannelPayload } from "./channel.ts";
import { chatText, clip, notificationText, plainText } from "./text.ts";

const monitor = {
  adminUrl: "https://status.example.test/admin/monitors/0199",
  checkType: "http" as const,
  id: "0199",
  name: "API",
  target: "https://api.example.test/health",
};
const timestamp = "2026-09-25T18:49:00.000Z";
const riyadh: TimeOptions = {
  calendar: "gregorian",
  clock: "12h",
  timeZone: "Asia/Riyadh",
};
const utc: TimeOptions = {
  calendar: "gregorian",
  clock: "24h",
  timeZone: "UTC",
};

const sent = (
  notification: NotificationPayload,
  locale: "ar" | "en" = "ar",
  time = riyadh
): ChannelPayload => ({ id: "n1", locale, notification, time });

const down: NotificationPayload = {
  data: { monitor, reason: "timeout" },
  timestamp,
  type: "monitor.down",
};

describe("a notification as text", () => {
  test("a down notification in Arabic is a sentence, then the monitor, its target, the reason in words and the time with its zone, and apart the monitor's link with its words and its line", async () => {
    expect(await notificationText(sent(down))).toEqual({
      lines: [
        "المراقبة: API",
        "الهدف: https://api.example.test/health",
        "السبب: انتهت مهلة الانتظار",
        "الوقت: 25 سبتمبر 2026، 9:49 م (غرينتش+3)",
      ],
      links: [
        {
          line: "الرابط: https://status.example.test/admin/monitors/0199",
          url: "https://status.example.test/admin/monitors/0199",
          words: "فتح المراقبة",
        },
      ],
      sentence: "المراقبة متعطّلة.",
      subject: "API: متعطّل",
    });
  });

  test("a down notification of a monitor checked from several locations names the ones that saw it, the main location in the channel's words", async () => {
    const located: NotificationPayload = {
      data: {
        locations: [
          { id: "main", name: null },
          { id: "p1", name: "Frankfurt" },
        ],
        monitor,
        reason: "timeout",
      },
      timestamp,
      type: "monitor.down",
    };
    expect((await notificationText(sent(located, "en", utc))).lines).toContain(
      "Seen down from: Main, Frankfurt"
    );
    expect((await notificationText(sent(located))).lines).toContain(
      "رُصدت متعطّلة من: الرئيسي، Frankfurt"
    );
    expect(
      (await notificationText(sent(down, "en", utc))).lines.some((each) =>
        each.startsWith("Seen down from")
      )
    ).toBe(false);
  });

  test("the monitor's description is the last line, so a channel's length cut takes it before anything else", async () => {
    const described: NotificationPayload = {
      data: {
        monitor: { ...monitor, description: "Restart api\nThen page Sara" },
        reason: "timeout",
      },
      timestamp,
      type: "monitor.down",
    };
    expect((await notificationText(sent(described))).lines.at(-1)).toBe(
      "الوصف: Restart api\nThen page Sara"
    );
  });

  test("a MongoDB monitor down for TLS required is told to add ?tls=true, never MySQL's fix", async () => {
    const text = await notificationText(
      sent(
        {
          data: {
            monitor: { ...monitor, checkType: "mongodb" },
            reason: "tls_required",
          },
          timestamp,
          type: "monitor.down",
        },
        "en"
      )
    );
    expect(text.lines.join("\n")).toContain("?tls=true");
    expect(text.lines.join("\n")).not.toContain("sslmode");
  });

  test("a probe gone silent names the probe and when it was last heard; reporting again says so", async () => {
    const silent: NotificationPayload = {
      data: {
        lastHeardAt: "2026-09-25T18:47:00.000Z",
        probe: { id: "p1", name: "Frankfurt" },
      },
      timestamp,
      type: "probe.silent",
    };
    const text = await notificationText(sent(silent, "en", utc));
    expect(text.subject).toBe("Frankfurt: silent");
    expect(text.lines).toEqual([
      "Probe: Frankfurt",
      "Last heard: Sep 25, 2026, 18:47 (UTC)",
      "Time: Sep 25, 2026, 18:49 (UTC)",
    ]);
    expect(text.links).toEqual([]);
    const back = await notificationText(
      sent({ ...silent, type: "probe.reporting" }, "en", utc)
    );
    expect(back.subject).toBe("Frankfurt: reporting");
  });

  test("a probe too old for some monitors says to upgrade it, not that it went silent", async () => {
    const outdated: NotificationPayload = {
      data: {
        lastHeardAt: "2026-09-25T18:49:00.000Z",
        outdated: true,
        probe: { id: "p1", name: "Frankfurt" },
      },
      timestamp,
      type: "probe.silent",
    };
    const text = await notificationText(sent(outdated, "en", utc));
    expect(text.subject).toBe("Frankfurt: upgrade needed");
    const silent = await notificationText(
      sent(
        { ...outdated, data: { ...outdated.data, outdated: undefined } },
        "en",
        utc
      )
    );
    expect(text.sentence).not.toBe(silent.sentence);
  });

  test("a failure's exit code and message are lines after the reason, in each language", async () => {
    const failed: NotificationPayload = {
      data: {
        failure: { exitCode: 28, message: "no space left on device" },
        monitor,
        reason: "heartbeat_failed",
      },
      timestamp,
      type: "monitor.down",
    };
    const english = await notificationText(sent(failed, "en", utc));
    expect(english.lines).toEqual([
      "Monitor: API",
      "Target: https://api.example.test/health",
      "Reason: The job reported a failure",
      "Exit code: 28",
      "Message: no space left on device",
      "Time: Sep 25, 2026, 18:49 (UTC)",
    ]);
    const arabic = await notificationText(sent(failed, "ar", utc));
    expect(arabic.lines).toContain("رمز الخروج: 28");
    expect(arabic.lines).toContain("الرسالة: no space left on device");
  });

  test("a failure with only an exit code, or only a message, has only that line", async () => {
    const lines = async (failure: { exitCode?: number; message?: string }) =>
      (
        await notificationText(
          sent(
            {
              data: { failure, monitor, reason: "heartbeat_failed" },
              timestamp,
              type: "monitor.down",
            },
            "en",
            utc
          )
        )
      ).lines.filter(
        (each) => each.startsWith("Exit") || each.startsWith("Message")
      );
    expect(await lines({ exitCode: 2 })).toEqual(["Exit code: 2"]);
    expect(await lines({ message: "x" })).toEqual(["Message: x"]);
  });

  test("the time is written in the install's calendar, so an install can run in Hijri alone", async () => {
    const both = await notificationText(
      sent(down, "en", { ...utc, calendar: "hijri_gregorian" })
    );
    expect(both.lines).toContain(
      "Time: Rab. II 14, 1448 AH (Sep 25, 2026), 18:49 (UTC)"
    );
    const hijri = await notificationText(
      sent(down, "ar", { ...riyadh, calendar: "hijri" })
    );
    expect(hijri.lines).toContain(
      "الوقت: 14 ربيع الآخر 1448 هـ، 9:49 م (غرينتش+3)"
    );
  });

  test("a recovery in English says how long the outage lasted", async () => {
    expect(
      await notificationText(
        sent(
          {
            data: { downtimeMs: 754_000, monitor },
            timestamp,
            type: "monitor.recovered",
          },
          "en",
          utc
        )
      )
    ).toEqual({
      lines: [
        "Monitor: API",
        "Target: https://api.example.test/health",
        "Downtime: 12 min, 34 sec",
        "Time: Sep 25, 2026, 18:49 (UTC)",
      ],
      links: [
        {
          line: "Link: https://status.example.test/admin/monitors/0199",
          url: "https://status.example.test/admin/monitors/0199",
          words: "Open the monitor",
        },
      ],
      sentence: "The monitor is up again.",
      subject: "API is up again",
    });
  });

  test("a heartbeat monitor has no target line, and an install with no public address has no link line", async () => {
    const text = await notificationText(
      sent({
        data: {
          monitor: {
            checkType: "heartbeat",
            id: "0199",
            name: "النسخ الليلي",
            target: null,
          },
          reason: "heartbeat_late",
        },
        timestamp,
        type: "monitor.down",
      })
    );
    expect(text.lines.some((line) => line.startsWith("الهدف"))).toBe(false);
    expect(text.links).toEqual([]);
    expect(text.subject).toBe("النسخ الليلي: متعطّل");
  });

  test("degraded started names its reason, and degraded ended names none", async () => {
    const started = await notificationText(
      sent(
        {
          data: { monitor, reason: "slow" },
          timestamp,
          type: "monitor.degraded_started",
        },
        "en",
        utc
      )
    );
    expect(started.sentence).toBe("The monitor is degraded.");
    expect(started.lines).toContain("Reason: Slow response");
    const ended = await notificationText(
      sent(
        { data: { monitor }, timestamp, type: "monitor.degraded_ended" },
        "en",
        utc
      )
    );
    expect(ended.subject).toBe("API is no longer degraded");
    expect(ended.lines.some((line) => line.startsWith("Reason"))).toBe(false);
  });

  test("a certificate warning gives the time left and the expiry with its zone", async () => {
    const text = await notificationText(
      sent({
        data: {
          certificate: { daysLeft: 13, notAfter: "2026-10-08T12:00:00.000Z" },
          monitor,
        },
        timestamp,
        type: "monitor.certificate_expiring",
      })
    );
    expect(text.lines).toContain("المدة المتبقية: 13 يومًا");
    expect(text.lines).toContain("تنتهي في: 8 أكتوبر 2026، 3:00 م (غرينتش+3)");
  });

  test("a certificate with less than a day left gives the hours left, and an expired one no time left", async () => {
    const lastDay = await notificationText(
      sent({
        data: {
          certificate: { daysLeft: 0, notAfter: "2026-09-25T23:49:00.000Z" },
          monitor,
        },
        timestamp,
        type: "monitor.certificate_expiring",
      })
    );
    expect(lastDay.lines).toContain("المدة المتبقية: 5 س");
    const expired = await notificationText(
      sent({
        data: {
          certificate: { daysLeft: -1, notAfter: "2026-09-25T12:00:00.000Z" },
          monitor,
        },
        timestamp,
        type: "monitor.certificate_expiring",
      })
    );
    expect(
      expired.lines.some((line) => line.startsWith("المدة المتبقية"))
    ).toBe(false);
    expect(expired.lines).toContain(
      "تنتهي في: 25 سبتمبر 2026، 3:00 م (غرينتش+3)"
    );
  });

  test("a domain expiring warning names the domain on its own line, then the time left and the expiry with its zone", async () => {
    const text = await notificationText(
      sent({
        data: {
          domain: {
            daysLeft: 29,
            expiresAt: "2026-10-25T12:00:00.000Z",
            name: "raaqeb.dev",
          },
          monitor,
        },
        timestamp,
        type: "monitor.domain_expiring",
      })
    );
    expect(text).toEqual({
      lines: [
        "المراقبة: API",
        "الهدف: https://api.example.test/health",
        "النطاق: raaqeb.dev",
        "المدة المتبقية: 29 يومًا",
        "ينتهي في: 25 أكتوبر 2026، 3:00 م (غرينتش+3)",
        "الوقت: 25 سبتمبر 2026، 9:49 م (غرينتش+3)",
      ],
      links: [
        {
          line: "الرابط: https://status.example.test/admin/monitors/0199",
          url: "https://status.example.test/admin/monitors/0199",
          words: "فتح المراقبة",
        },
      ],
      sentence: "تسجيل نطاق المراقبة على وشك الانتهاء.",
      subject: "API: تسجيل النطاق على وشك الانتهاء",
    });
  });

  test("a domain registration with less than a day left gives the hours left, and an expired one no time left", async () => {
    const domain = (daysLeft: number, expiresAt: string) =>
      notificationText(
        sent(
          {
            data: {
              domain: { daysLeft, expiresAt, name: "raaqeb.dev" },
              monitor,
            },
            timestamp,
            type: "monitor.domain_expiring",
          },
          "en",
          utc
        )
      );
    expect((await domain(0, "2026-09-25T23:49:00.000Z")).lines).toContain(
      "Time left: 5 hr"
    );
    const expired = await domain(-1, "2026-09-25T12:00:00.000Z");
    expect(expired.lines.some((line) => line.startsWith("Time left"))).toBe(
      false
    );
    expect(expired.lines).toContain("Expires: Sep 25, 2026, 12:00 (UTC)");
    expect(expired.sentence).toBe(
      "The registration of the monitor's domain expires soon."
    );
  });

  test("a down notification with the open-incident link gives it its words and its line after the monitor's link", async () => {
    const text = await notificationText(
      sent({
        data: {
          incidentUrl:
            "https://status.example.test/admin/incidents/new?monitor=0199",
          monitor,
          reason: "timeout",
        },
        timestamp,
        type: "monitor.down",
      })
    );
    expect(text.links).toEqual([
      {
        line: "الرابط: https://status.example.test/admin/monitors/0199",
        url: "https://status.example.test/admin/monitors/0199",
        words: "فتح المراقبة",
      },
      {
        line: "فتح حادثة: https://status.example.test/admin/incidents/new?monitor=0199",
        url: "https://status.example.test/admin/incidents/new?monitor=0199",
        words: "فتح حادثة",
      },
    ]);
  });

  test("a reminder says the monitor is still down, why, and for how long so far", async () => {
    expect(
      await notificationText(
        sent({
          data: { downForMs: 7_200_000, monitor, reason: "timeout" },
          timestamp,
          type: "monitor.reminder",
        })
      )
    ).toEqual({
      lines: [
        "المراقبة: API",
        "الهدف: https://api.example.test/health",
        "السبب: انتهت مهلة الانتظار",
        "مدة التعطّل حتى الآن: 2 س",
        "الوقت: 25 سبتمبر 2026، 9:49 م (غرينتش+3)",
      ],
      links: [
        {
          line: "الرابط: https://status.example.test/admin/monitors/0199",
          url: "https://status.example.test/admin/monitors/0199",
          words: "فتح المراقبة",
        },
      ],
      sentence: "المراقبة ما زالت متعطّلة.",
      subject: "API: ما زال متعطّلًا",
    });
    const english = await notificationText(
      sent(
        {
          data: { downForMs: 5_400_000, monitor, reason: "timeout" },
          timestamp,
          type: "monitor.reminder",
        },
        "en",
        utc
      )
    );
    expect(english.subject).toBe("API is still down");
    expect(english.lines).toContain("Down for: 1 hr, 30 min");
  });

  test("a channel's test names the channel and the time", async () => {
    expect(
      await notificationText(
        sent(
          {
            data: { channel: { id: "c1", name: "Ops mail" } },
            timestamp,
            type: "channel.test",
          },
          "en",
          utc
        )
      )
    ).toEqual({
      lines: ["Channel: Ops mail", "Time: Sep 25, 2026, 18:49 (UTC)"],
      links: [],
      sentence:
        "This is a test message from Raaqeb. Its arrival means the channel works.",
      subject: "Test message from Raaqeb",
    });
  });
});

describe("a notification as a plain-text body", () => {
  test("the sentence, a blank line, then one line each", () => {
    expect(
      plainText({
        lines: ["المراقبة: API", "السبب: انتهت مهلة الانتظار"],
        links: [],
        sentence: "المراقبة متعطّلة.",
        subject: "API: متعطّل",
      })
    ).toBe("المراقبة متعطّلة.\n\nالمراقبة: API\nالسبب: انتهت مهلة الانتظار\n");
  });

  test("each link is its label-value line after the lines, since plain text cannot hold words that open a URL", () => {
    expect(
      plainText({
        lines: ["المراقبة: API"],
        links: [
          {
            line: "الرابط: https://status.example.test/admin/monitors/0199",
            url: "https://status.example.test/admin/monitors/0199",
            words: "فتح المراقبة",
          },
        ],
        sentence: "المراقبة متعطّلة.",
        subject: "API: متعطّل",
      })
    ).toBe(
      "المراقبة متعطّلة.\n\nالمراقبة: API\nالرابط: https://status.example.test/admin/monitors/0199\n"
    );
  });
});

describe("a notification as a chat message", () => {
  test("the subject, a blank line, then the plain-text body with no trailing line break", () => {
    const text = {
      lines: ["المراقبة: API", "السبب: انتهت مهلة الانتظار"],
      links: [],
      sentence: "المراقبة متعطّلة.",
      subject: "API: متعطّل",
    };
    expect(chatText(text)).toBe(
      "API: متعطّل\n\nالمراقبة متعطّلة.\n\nالمراقبة: API\nالسبب: انتهت مهلة الانتظار"
    );
  });

  test("the links are left out, for each chat channel to write in its own markup", () => {
    expect(
      chatText({
        lines: ["المراقبة: API"],
        links: [
          {
            line: "الرابط: https://status.example.test/admin/monitors/0199",
            url: "https://status.example.test/admin/monitors/0199",
            words: "فتح المراقبة",
          },
        ],
        sentence: "المراقبة متعطّلة.",
        subject: "API: متعطّل",
      })
    ).toBe("API: متعطّل\n\nالمراقبة متعطّلة.\n\nالمراقبة: API");
  });
});

describe("a message cut to a platform's limit", () => {
  const bytes = (text: string) => new TextEncoder().encode(text).length;

  test("a text within the limit is unchanged, even at the limit exactly", () => {
    expect(clip("المراقبة متعطّلة.", 100)).toBe("المراقبة متعطّلة.");
    expect(clip("x".repeat(20), 20)).toBe("x".repeat(20));
  });

  test("a longer text is cut to the limit and ends in an ellipsis", () => {
    const cut = clip("x".repeat(30), 20);
    expect(cut).toBe(`${"x".repeat(19)}…`);
    expect(cut.length).toBe(20);
  });

  test("the limit is counted by the measure given, such as UTF-8 bytes", () => {
    // An Arabic letter is two bytes and the ellipsis three.
    const cut = clip("م".repeat(100), 21, bytes);
    expect(cut).toBe(`${"م".repeat(9)}…`);
    expect(bytes(cut)).toBeLessThanOrEqual(21);
  });

  test("a cut never separates a letter from its mark, nor splits a flag", () => {
    expect(clip("مُمُمُ", 4)).toBe("مُ…");
    expect(clip("🇸🇦🇸🇦", 4)).toBe("…");
  });

  test("a cut never splits a character outside the basic plane", () => {
    const cut = clip("🔴".repeat(10), 6);
    expect(cut).toBe("🔴🔴…");
  });
});

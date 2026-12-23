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
  test("a down notification in Arabic: the recorded subject, lines and link", async () => {
    expect(await notificationText(sent(down))).toEqual({
      lines: [
        "الهدف: https://api.example.test/health",
        "الوقت: 25 سبتمبر 2026، 9:49 م (غرينتش+3)",
      ],
      links: [
        {
          line: "الرابط: https://status.example.test/admin/monitors/0199",
          url: "https://status.example.test/admin/monitors/0199",
          words: "فتح المراقبة",
        },
      ],
      subject: "تعطّل: API، انتهت مهلة الانتظار",
    });
  });

  test("a down notification says what the check expected and saw, and its subject the reason with the value", async () => {
    const refused: NotificationPayload = {
      data: {
        expected: "200-299",
        monitor,
        observed: "503",
        reason: "unexpected_status",
      },
      timestamp,
      type: "monitor.down",
    };
    const english = await notificationText(sent(refused, "en", utc));
    expect(english.subject).toBe("API is down: status 503");
    expect(english.lines).toEqual([
      "Target: https://api.example.test/health",
      "Expected: 200-299",
      "Observed: 503",
      "Time: Sep 25, 2026, 18:49 (UTC)",
    ]);
    const arabic = await notificationText(sent(refused));
    expect(arabic.subject).toBe("تعطّل: API، رمز الحالة 503");
    expect(arabic.lines).toContain("المتوقع: 200-299");
    expect(arabic.lines).toContain("المرصود: 503");
  });

  test("a value a target answered: one line in its own direction, and only its start in the subject", async () => {
    const answered = `down\r\nDescription: call +1 555\u2028\u202E${"x".repeat(100)}`;
    const text = await notificationText(
      sent(
        {
          data: {
            expected: "ok",
            monitor,
            observed: answered,
            reason: "assertion_failed",
          },
          timestamp,
          type: "monitor.down",
        },
        "en",
        utc
      )
    );
    const flat = `down Description: call +1 555 ${"x".repeat(100)}`;
    expect(text.lines).toContain(`Observed: ${flat}`);
    expect(text.subject).toBe(
      `API is down: an assertion failed, ${flat.slice(0, 59)}…`
    );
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
    expect(text.subject).toContain("?tls=true");
    expect(text.subject).not.toContain("sslmode");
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
    expect(text.sentence).toContain("until it reports again");
    expect(back.sentence).toBe("The probe is reporting again.");
  });

  test("checks not recorded name the last one that was, and nothing when none ever was", async () => {
    const failing: NotificationPayload = {
      data: { lastRecordedAt: "2026-09-25T18:47:00.000Z" },
      timestamp,
      type: "checks.failing",
    };
    const text = await notificationText(sent(failing, "en", utc));
    expect(text.lines).toEqual([
      "Last recorded check: Sep 25, 2026, 18:47 (UTC)",
      "Time: Sep 25, 2026, 18:49 (UTC)",
    ]);
    const never = await notificationText(
      sent({ ...failing, data: { lastRecordedAt: null } }, "en", utc)
    );
    expect(never.lines).toEqual(["Time: Sep 25, 2026, 18:49 (UTC)"]);
  });

  test("the network's return says from when to when, and how many monitors were not judged", async () => {
    const text = await notificationText(
      sent(
        {
          data: {
            from: "2026-09-25T18:13:00.000Z",
            monitorsNotJudged: 50,
            to: "2026-09-25T18:29:00.000Z",
          },
          timestamp,
          type: "network.recovered",
        },
        "en",
        utc
      )
    );
    expect(text.lines).toEqual([
      "From: Sep 25, 2026, 18:13 (UTC)",
      "To: Sep 25, 2026, 18:29 (UTC)",
      "Monitors not judged: 50",
    ]);
  });

  test("a monitor that cannot be read, then read again: a sentence says why its checks stopped or go on", async () => {
    const { checkType: _, ...named } = monitor;
    const told = (type: "monitor.readable" | "monitor.unreadable") =>
      notificationText({
        ...sent({ data: { monitor: named }, timestamp, type }),
        locale: "en",
      });
    const [stopped, back] = [
      await told("monitor.unreadable"),
      await told("monitor.readable"),
    ];
    expect(stopped.subject).toBe(`${monitor.name} is not checked`);
    expect(stopped.sentence).toContain("cannot be read");
    expect(back.subject).toBe(`${monitor.name} is checked again`);
    expect(back.sentence).toContain("can be read again");
    expect(stopped.links).toHaveLength(1);
  });

  test("a failure's exit code and message are lines, in each language, and its message ends the subject", async () => {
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
      "Target: https://api.example.test/health",
      "Exit code: 28",
      "Message: no space left on device",
      "Time: Sep 25, 2026, 18:49 (UTC)",
    ]);
    expect(english.subject).toBe(
      "API is down: the job reported a failure, no space left on device"
    );
    const arabic = await notificationText(sent(failed, "ar", utc));
    expect(arabic.lines).toContain("رمز الخروج: 28");
    expect(arabic.lines).toContain("الرسالة: no space left on device");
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

  test("a channel that is not delivering: what its receiver answered and the message that was lost", async () => {
    const channel = { id: "c1", name: "Ops Slack" };
    const failing: NotificationPayload = {
      data: {
        channel,
        error: "no_service\r\n\u202Ehidden",
        lost: {
          name: "Payments",
          reason: "timeout",
          type: "monitor.down",
        },
        observed: "404",
        reason: "unexpected_status",
      },
      timestamp,
      type: "channel.failing",
    };
    const text = await notificationText(sent(failing, "en", utc));
    expect(text.subject).toBe("Ops Slack: not delivering, status 404");
    expect(text.lines).toEqual([
      "Channel: Ops Slack",
      "Observed: 404",
      "Error: no_service hidden",
      "Not delivered: Payments is down: timed out",
      "Time: Sep 25, 2026, 18:49 (UTC)",
    ]);
    const arabic = await notificationText(
      sent(
        { ...failing, data: { ...failing.data, error: '{"ok":false}' } },
        "ar",
        utc
      )
    );
    expect(arabic.subject).toStartWith("القناة Ops Slack: ");
    expect(arabic.lines).toContain('الخطأ: \u2066{"ok":false}\u2069');
    const back = await notificationText(
      sent(
        { data: { channel }, timestamp, type: "channel.recovered" },
        "en",
        utc
      )
    );
    expect(back.subject).toBe("Ops Slack: delivering again");
    expect(back.lines).toEqual([
      "Channel: Ops Slack",
      "Time: Sep 25, 2026, 18:49 (UTC)",
    ]);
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
      subject: "API is up again",
    });
  });

  test("the recovery of an untold outage: it says the monitor was down, what the check saw and for how long", async () => {
    const recovery = (locale: "ar" | "en") =>
      notificationText(
        sent(
          {
            data: {
              down: {
                expected: "2xx",
                observed: "503",
                reason: "unexpected_status",
              },
              downtimeMs: 754_000,
              monitor,
            },
            timestamp,
            type: "monitor.recovered",
          },
          locale,
          utc
        )
      );
    const text = await recovery("en");
    expect(text.subject).toBe("API was down and is up again: status 503");
    expect(text.lines).toContain("Expected: 2xx");
    expect(text.lines).toContain("Observed: 503");
    expect(text.lines).toContain("Downtime: 12 min, 34 sec");
    expect((await recovery("ar")).subject).toBe(
      "تعطّل ثم تعافٍ: API، رمز الحالة 503"
    );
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
    expect(text.subject).toBe("تعطّل: النسخ الليلي، تأخرت النبضة");
  });

  test("degraded started says how slow the answer was, and degraded ended gives no reason", async () => {
    const started = await notificationText(
      sent(
        {
          data: { limitMs: 1000, monitor, observedMs: 1250, reason: "slow" },
          timestamp,
          type: "monitor.degraded_started",
        },
        "en",
        utc
      )
    );
    expect(started.subject).toBe("API is degraded: slow response, 1,250 ms");
    expect(started.lines).toContain("Expected: < 1,000 ms");
    const ended = await notificationText(
      sent(
        { data: { monitor }, timestamp, type: "monitor.degraded_ended" },
        "en",
        utc
      )
    );
    expect(ended.subject).toBe("API is no longer degraded");
  });

  const failed = (
    assertion: object,
    expected: string,
    observed: string,
    locale: "ar" | "en"
  ) =>
    notificationText(
      sent(
        {
          data: {
            assertion,
            expected,
            monitor,
            observed,
            reason: "assertion_failed",
          },
          timestamp,
          type: "monitor.down",
        } as NotificationPayload,
        locale,
        utc
      )
    );

  test("a body rule's first line says the rule, never the page's markup", async () => {
    const page = "<!doctype html><html><head>";
    const forbids = { kind: "body_not_contains" };
    expect((await failed(forbids, "degraded", page, "en")).subject).toBe(
      "API is down: an assertion failed, body does not contain degraded"
    );
    expect((await failed(forbids, "degraded", page, "ar")).subject).toBe(
      "تعطّل: API، لم يتحقق معيار، المحتوى لا يتضمن degraded"
    );
    const asks = { kind: "body_contains" };
    expect((await failed(asks, "ready", page, "en")).subject).toBe(
      "API is down: an assertion failed, body contains ready"
    );
    // The value alone is held in order: its rule's Arabic words are not.
    expect((await failed(asks, "ready!", page, "ar")).subject).toBe(
      "تعطّل: API، لم يتحقق معيار، المحتوى يتضمن \u2066ready!\u2069"
    );
  });

  test("a value with a symbol at an end keeps its order in an Arabic line, and is as it was in English", async () => {
    const pattern = { kind: "json_matches", path: "disk" };
    const arabic = await failed(pattern, "^ok$", "{off}", "ar");
    expect(arabic.lines).toContain(
      "المتوقع: قيمة JSON تطابق النمط \u2066disk ~ ^ok$\u2069"
    );
    expect(arabic.lines).toContain("المرصود: \u2066{off}\u2069");
    expect(arabic.subject).toEndWith("، \u2066{off}\u2069");
    const english = await failed(pattern, "^ok$", "{off}", "en");
    expect(english.lines).toContain("Observed: {off}");
    const words = await failed(pattern, "ok", "off", "ar");
    expect(words.lines).toContain("المرصود: off");
  });

  test("a limit in an Arabic line is said in words, since a bare sign turns around there", async () => {
    const data = { limitMs: 1000, monitor, observedMs: 1250, reason: "slow" };
    for (const type of ["monitor.degraded_started", "monitor.down"] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: one message after the other
      const { lines } = await notificationText(
        sent({ data, timestamp, type } as NotificationPayload, "ar", utc)
      );
      expect(lines).toContain("المتوقع: أقل من 1,000 ملي ث");
      expect(lines.join("\n")).not.toContain("<");
    }
  });

  test("a database's limit is said in words in Arabic, by its sign in English", async () => {
    const said = async (locale: "ar" | "en", expected: string) => {
      const data = {
        expected,
        monitor,
        observed: "97400",
        reason: "assertion_failed",
      };
      const { lines } = await notificationText(
        sent(
          { data, timestamp, type: "monitor.down" } as NotificationPayload,
          locale,
          utc
        )
      );
      return lines[1];
    };
    expect(await said("ar", "< 1000")).toBe("المتوقع: أقل من 1000");
    expect(await said("ar", "<= 1000")).toBe("المتوقع: 1000 على الأكثر");
    expect(await said("ar", "> 1000")).toBe("المتوقع: أكثر من 1000");
    expect(await said("ar", ">= 1000")).toBe("المتوقع: 1000 على الأقل");
    for (const limit of ["< 1000", "<= 1000", "> 1000", ">= 1000"]) {
      // biome-ignore lint/performance/noAwaitInLoops: one message after the other
      expect(await said("en", limit)).toBe(`Expected: ${limit}`);
    }
  });

  test("a job that ran too long gives its limit and its time as a person reads them", async () => {
    const said = async (locale: "ar" | "en", observedMs?: number) => {
      const reason = "heartbeat_overran";
      const { lines, subject } = await notificationText(
        sent(
          {
            data: { limitMs: 1_800_000, monitor, observedMs, reason },
            timestamp,
            type: "monitor.down",
          } as NotificationPayload,
          locale,
          utc
        )
      );
      return [subject, ...lines.slice(1, 3)];
    };
    expect(await said("en", 2_520_000)).toEqual([
      "API is down: the job ran too long, 42 min",
      "Expected: <= 30 min",
      "Observed: 42 min",
    ]);
    expect(await said("ar", 2_520_000)).toEqual([
      "تعطّل: API، طالت مدة تشغيل المهمة، 42 د",
      "المتوقع: 30 د على الأكثر",
      "المرصود: 42 د",
    ]);
    // Still running, it has no time yet.
    expect((await said("en"))[0]).toBe("API is down: the job ran too long");
  });

  test("a value too long for a pattern gives its length and the limit, in words in Arabic", async () => {
    const data = {
      expected: "<= 1000",
      monitor,
      observed: "4200",
      reason: "value_too_long",
    };
    const linesIn = async (locale: "ar" | "en") =>
      (
        await notificationText(
          sent(
            { data, timestamp, type: "monitor.down" } as NotificationPayload,
            locale,
            utc
          )
        )
      ).lines;
    expect(await linesIn("ar")).toContain("المتوقع: 1000 على الأكثر");
    const english = await linesIn("en");
    expect(english).toContain("Expected: <= 1000");
    expect(english).toContain("Observed: 4200");
  });

  test("a certificate warning gives the time left and the expiry with its zone", async () => {
    const text = await notificationText(
      sent({
        data: {
          certificate: { daysLeft: 12, notAfter: "2026-10-08T12:00:00.000Z" },
          monitor,
        },
        timestamp,
        type: "monitor.certificate_expiring",
      })
    );
    expect(text.lines).toContain("المدة المتبقية: 12 يومًا");
    expect(text.lines).toContain("تنتهي في: 8 أكتوبر 2026، 3:00 م (غرينتش+3)");
  });

  test("an intermediate's warning: names it, where the monitor's own certificate goes without a name", async () => {
    const about = (intermediate?: string) =>
      notificationText(
        sent(
          {
            data: {
              certificate: {
                daysLeft: 13,
                intermediate,
                notAfter: "2026-10-08T12:00:00.000Z",
              },
              monitor,
            },
            timestamp,
            type: "monitor.certificate_expiring",
          },
          "en",
          utc
        )
      );
    const [own, other] = await Promise.all([about(), about("CN=R3")]);
    expect(other.lines).toContain("Certificate: CN=R3");
    expect(other.sentence).not.toBe(own.sentence);
    expect(other.subject).not.toBe(own.subject);
    expect(own.lines.some((each) => each.startsWith("Certificate"))).toBe(
      false
    );
  });

  test("a certificate already expired, the monitor's own or an intermediate: said so, never as soon", async () => {
    const about = async (notAfter: string, intermediate?: string) => {
      const certificate = { daysLeft: 0, intermediate, notAfter };
      const data = { certificate, monitor };
      const type = "monitor.certificate_expiring";
      const { sentence, subject } = await notificationText(
        sent({ data, timestamp, type }, "en", utc)
      );
      return `${subject} ${sentence}`;
    };
    const later = new Date(Date.parse(timestamp) + 1000).toISOString();
    for (const intermediate of [undefined, "CN=R3"]) {
      // biome-ignore lint/performance/noAwaitInLoops: one certificate after the other
      expect(await about(timestamp, intermediate)).not.toContain("soon");
      expect(await about(timestamp, intermediate)).toContain("has expired");
      expect(await about(later, intermediate)).toContain("soon");
      expect((await about(later, intermediate)).includes("intermediate")).toBe(
        intermediate !== undefined
      );
    }
  });

  test("a certificate with under two days left: the hours, as the form words them, then the minutes", async () => {
    const left = async (daysLeft: number, notAfter: string) => {
      const data = { certificate: { daysLeft, notAfter }, monitor };
      const type = "monitor.certificate_expiring";
      const { lines } = await notificationText(
        sent({ data, timestamp, type }, "en", utc)
      );
      return lines.find((line) => line.startsWith("Time left"));
    };
    const at = Date.parse(timestamp);
    const after = (minutes: number) =>
      new Date(at + minutes * 60_000).toISOString();
    expect(await left(1, after(35 * 60 + 59))).toBe("Time left: 35 hr");
    expect(await left(2, after(48 * 60))).toBe("Time left: 2 days");
    expect(await left(0, after(60))).toBe("Time left: 1 hr");
    expect(await left(0, after(59))).toBe("Time left: 59 min");
    expect(await left(0, after(0))).toBeUndefined();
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
      subject: "قرب انتهاء تسجيل النطاق: API",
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
        "الهدف: https://api.example.test/health",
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
      subject: "استمرار التعطّل: API، انتهت مهلة الانتظار",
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
    expect(english.subject).toBe("API is still down: timed out");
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

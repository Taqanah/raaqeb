import { describe, expect, test } from "bun:test";
import { messages as ar } from "../../../locales/ar/messages.ts";
import { messages as en } from "../../../locales/en/messages.ts";
import { formatDuration, formatUnit } from "./format.ts";
import {
  catalogFromJson,
  catalogText,
  createMessages,
  type MessageId,
} from "./messages.ts";

describe("a locale's messages", () => {
  test("answer the words of that locale for an id", () => {
    expect(createMessages("ar", ar)._("app_name")).toBe("راقب");
    expect(createMessages("en", en)._("app_name")).toBe("Raaqeb");
  });

  test("have the locale active, so plural categories follow it", () => {
    // The id is a real one: an unknown id fails the type check, which is the point of the union.
    const i18n = createMessages("ar", {
      app_name:
        "{count, plural, zero {لا مراقبات} one {مراقبة واحدة} two {مراقبتان} few {# مراقبات} many {# مراقبة} other {# مراقبة}}",
    });
    expect(i18n.locale).toBe("ar");
    expect(i18n._("app_name", { count: 0 })).toBe("لا مراقبات");
    expect(i18n._("app_name", { count: 2 })).toBe("مراقبتان");
    expect(i18n._("app_name", { count: 3 })).toBe("3 مراقبات");
    expect(i18n._("app_name", { count: 11 })).toBe("11 مراقبة");
  });

  test("survive the trip through JSON text into the document", () => {
    const back = catalogFromJson(JSON.stringify(ar));
    expect(back).toEqual(ar);
    expect(createMessages("ar", back)._("onboarding_database_test")).toBe(
      "اختبار الاتصال"
    );
  });

  test("interpolate values", () => {
    const i18n = createMessages("en", { app_name: "Watching {name}" });
    expect(i18n._("app_name", { name: "example.com" })).toBe(
      "Watching example.com"
    );
  });
});

describe("a catalog as the text a document carries", () => {
  test("reads back as the catalog and holds no `<`, which a script element would end on", () => {
    const text = catalogText(ar);
    expect(catalogFromJson(text)).toEqual(ar);
    expect(text).not.toContain("<");
    expect(catalogText(en)).not.toBe(text);
  });
});

/** A size with no isolate (U+2066) opening before it. */
const bareSize = /(?<!\u2066)\b\d+(?:\.\d+)? ?[KMGT]B\b/;

/** A comparison written by its sign, as "< {limit}"; a tag's bracket stands against its name. */
const comparison = /(?<!\w)[<>≤≥]=? /;

/** The dual as `Intl` gives it, the nominative, after a word that asks for another case. */
const wrongDual =
  /(?:^|\s)(?:(?:منذ|خلال|كل|قبل|بعد|لمدة|مدة|من|عن|إلى|على|في|حتى|استمرت?)\s|بـ ?|لـ ?)(?:يومان|ساعتان|دقيقتان)/;

/** Messages no two-unit length reaches: the first four show fixed lengths, the others weekdays. */
const neverTwo: ReadonlySet<string> = new Set<MessageId>([
  "audit_intro",
  "monitor_event_domain_hint",
  "monitor_pause_for",
  "monitor_uptime_window",
  "maintenance_recurrence_weekly",
  "maintenance_repeats_weekly",
]);

describe("the Arabic messages", () => {
  test.each([
    ["two minutes", formatUnit("ar", 2, "minute", "long"), "دقيقتان"],
    ["two hours", formatUnit("ar", 2, "hour", "long"), "ساعتان"],
    ["two days", formatDuration("ar", 2 * 86_400_000), "يومان"],
  ])(
    "a length of %s: no message puts it after a preposition",
    (_, length, dual) => {
      expect(length).toBe(dual);
      const i18n = createMessages("ar", ar);
      const values = {
        days: length,
        duration: length,
        interval: length,
        window: length,
      };
      const lines = Object.keys(ar)
        .filter((id): id is MessageId => !neverTwo.has(id))
        .map((id) => [id, i18n._(id, values)] as const);
      expect(lines.filter(([, line]) => line.includes(dual))).not.toEqual([]);
      expect(lines.filter(([, line]) => wrongDual.test(line))).toEqual([]);
    }
  );

  test('say each limit in words, since an Arabic line turns "< 5" into "> 5"', () => {
    const signs = Object.entries(ar).filter(([, text]) =>
      comparison.test(String(text))
    );
    expect(signs).toEqual([]);
    expect(String(en.reason_value_under)).toMatch(comparison);
  });

  test('hold each size with its unit inside an isolate, or the bidi algorithm reads "4 GB" as "GB 4"', () => {
    const bare = Object.entries(ar).filter(([, text]) =>
      bareSize.test(String(text))
    );
    expect(bare).toEqual([]);
  });
});

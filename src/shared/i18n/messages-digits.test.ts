// In a file of its own: Lingui keeps a locale's number format from its first
// use on, so a count written before WebKit's stands in would hide the fault.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { messages as ar } from "../../../locales/ar/messages.ts";
import { createMessages } from "./messages.ts";

const { NumberFormat } = Intl;

/** WebKit's: a bare "ar" writes ٠ to ٩, where Bun, Chromium and Firefox write 0 to 9. */
class WebKitNumberFormat extends NumberFormat {
  constructor(tags?: string | string[], options?: Intl.NumberFormatOptions) {
    super(
      [tags ?? []].flat().map((tag) => (tag === "ar" ? "ar-u-nu-arab" : tag)),
      options
    );
  }
}

beforeAll(() => {
  Reflect.set(Intl, "NumberFormat", WebKitNumberFormat);
});

afterAll(() => {
  Reflect.set(Intl, "NumberFormat", NumberFormat);
});

test("a plural's count is in 0 to 9 where the browser's own Arabic digits are not", () => {
  expect(new Intl.NumberFormat("ar").format(3)).toBe("٣");
  const i18n = createMessages("ar", ar);
  // Read past Lingui's kept format, which another file in one process may have made.
  const { locale, locales } = i18n;
  expect(new Intl.NumberFormat(locales ?? locale).format(3)).toBe("3");
  expect(i18n._("public_group_size", { count: 3 })).toBe("3 مكوّنات");
  expect(i18n._("public_group_size", { count: 1234 })).toBe("1,234 مكوّنًا");
});

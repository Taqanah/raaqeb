import { expect, test } from "bun:test";
import { noticeOf } from "./code-form.tsx";

test("an ask for a code refused by the count by address: its own notice, apart from a send that failed", () => {
  expect(noticeOf({ failure: "rate_limited", ok: false }, "resent")).toBe(
    "limited"
  );
  expect(noticeOf({ failure: "codes_spent", ok: false }, "resent")).toBe(
    "spent"
  );
  expect(noticeOf({ failure: "unavailable", ok: false }, "resent")).toBe(
    "not_sent"
  );
  expect(noticeOf({ ok: true }, "resent")).toBe("resent");
});

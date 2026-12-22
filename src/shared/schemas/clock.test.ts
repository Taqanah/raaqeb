import { afterEach, expect, test } from "bun:test";
import { timeZoneSchema } from "./clock.ts";

const unheard = "America/Unheard";

afterEach(() => {
  Reflect.deleteProperty(globalThis, "document");
});

test("the server refuses a time zone it does not know", () => {
  expect(timeZoneSchema.safeParse("Asia/Riyadh").success).toBe(true);
  expect(timeZoneSchema.safeParse(unheard).success).toBe(false);
});

test("a form in the browser leaves a zone it does not know to the server", () => {
  Reflect.set(globalThis, "document", {});
  expect(timeZoneSchema.safeParse(unheard).success).toBe(true);
});

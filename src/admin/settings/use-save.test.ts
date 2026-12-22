import { expect, test } from "bun:test";
import { tooManyRequests } from "@/shared/schemas/subscription.ts";
import { thrownReason } from "./use-save.ts";

test("a value the server refused is told from a server that did not answer", () => {
  // As a server function's validator throws: its issues, as JSON.
  const refused = new Error(
    JSON.stringify([{ message: "an IANA time zone name", path: ["timeZone"] }])
  );
  expect(thrownReason(refused)).toBe("invalid");
  expect(thrownReason(new Error(tooManyRequests))).toBe("limited");
  // Nothing says whose fault it was, so it is not the database's.
  expect(thrownReason(new TypeError("Failed to fetch"))).toBe("failed");
});

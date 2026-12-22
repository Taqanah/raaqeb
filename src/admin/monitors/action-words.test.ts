import { expect, test } from "bun:test";
import { actionWords } from "./action-words.ts";

test("a command that did not go through blames the database only when the server's answer did", () => {
  expect(actionWords("unavailable")).toBe("monitor_unavailable");
  // What threw answered no reason at all.
  for (const reason of [undefined, "failed", "not_found"]) {
    expect(actionWords(reason)).toBe("app_action_failed");
  }
});

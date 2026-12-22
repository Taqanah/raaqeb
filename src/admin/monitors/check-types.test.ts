import { describe, expect, test } from "bun:test";
import { checkTypes } from "@/shared/schemas/monitor.ts";
import { checkTypeGroups, matchesCheckType } from "./check-types.ts";

const found = (query: string) =>
  checkTypes.filter((type) => matchesCheckType(type, [type], query));

describe("the check types the form offers", () => {
  test("every check type: it stands in one group", () => {
    expect(Object.values(checkTypeGroups).flat().toSorted()).toEqual(
      [...checkTypes].toSorted()
    );
  });

  test("a search in an engineer's words: it finds the type that does the job", () => {
    expect(found("website")).toEqual(["http"]);
    expect(found("SSL")).toEqual(["tls"]);
    expect(found("mariadb")).toEqual(["mysql"]);
    expect(found("cron")).toEqual(["heartbeat"]);
    expect(found("sql")).toEqual(["postgres", "mysql"]);
    expect(found("grafana")).toEqual(["webhook"]);
  });

  test("the external alert type under the name the form shows: the word webhook still finds it", () => {
    expect(matchesCheckType("webhook", ["External alert"], "webhook")).toBe(
      true
    );
  });

  test("a search in Arabic: it finds the type however the alef or the taa is written", () => {
    expect(found("شهاده")).toEqual(["tls"]);
    expect(found("مهمة")).toEqual(["heartbeat"]);
    expect(found("قاعده")).toEqual(["postgres", "mysql", "redis", "mongodb"]);
  });

  test("a search for nothing Raaqeb checks: no type", () => {
    expect(found("minecraft")).toEqual([]);
  });
});

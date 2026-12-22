import { describe, expect, test } from "bun:test";
import { noCredentials } from "@/shared/schemas/credentials.ts";
import { checkTypes } from "@/shared/schemas/monitor.ts";
import { changedGroups } from "./advanced.ts";
import { draftOf, type MonitorDraft } from "./draft.ts";

const fresh = draftOf(undefined, noCredentials);
const changed = (patch: Partial<MonitorDraft>) =>
  changedGroups({ ...fresh, ...patch });

describe("what the closed Advanced section says is changed", () => {
  test("a new monitor of any check type: nothing", () => {
    for (const type of checkTypes) {
      expect(changed({ type })).toEqual([]);
    }
  });

  test("settings away from their defaults: their groups, in the form's order", () => {
    expect(
      changed({ group: "Production", method: "POST", retries: "0" })
    ).toEqual(["request", "schedule", "organization"]);
    expect(changed({ domainExpiry: false })).toEqual(["capture"]);
    expect(changed({ events: ["down"] })).toEqual(["notifications"]);
    expect(changed({ dependsOn: ["db"] })).toEqual(["dependsOn"]);
    expect(changed({ locations: ["main", "p1"] })).toEqual(["locations"]);
    expect(changed({ clientCertificate: "PEM" })).toEqual(["certificates"]);
  });

  test("only the days of the certificate warning changed: their group, for HTTPS and for TCP", () => {
    const days = { tlsExpiryDays: "30" };
    expect(changed(days)).toEqual(["capture"]);
    expect(changed({ ...days, tls: true, type: "tcp" })).toEqual(["check"]);
  });

  test("a success rule beside the first one, or in its place: the success rules", () => {
    const [status] = fresh.assertions;
    if (!status) {
      throw new Error("a new monitor has a success rule");
    }
    expect(changed({ assertions: [{ ...status, codes: "200" }] })).toEqual([
      "successRules",
    ]);
    expect(changed({ assertions: [status, { ...status, key: "n1" }] })).toEqual(
      ["successRules"]
    );
  });

  test("a value typed for another check type: not in force, so not said", () => {
    expect(changed({ method: "POST", send: "PING", type: "dns" })).toEqual([]);
    expect(changed({ send: "PING", type: "tcp" })).toEqual(["check"]);
    expect(changed({ retries: "0", type: "heartbeat" })).toEqual([]);
    expect(changed({ locations: ["main", "p1"], type: "docker" })).toEqual([]);
    expect(changed({ body: "{}", method: "GET" })).toEqual([]);
  });
});

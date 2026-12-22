import { describe, expect, test } from "bun:test";
import {
  incidentCreateSchema,
  incidentUpdateSchema,
  newIncidentSearchSchema,
} from "./incident.ts";

const opening = {
  impact: "major",
  message: { ar: "نحقق." },
  stage: "investigating",
  statuses: [{ componentId: "web", status: "major_outage" }],
  title: { ar: "بطء" },
};

describe("what the incident forms post", () => {
  test("a component's status sent back as a read answers it: taken without the status before", () => {
    const [status] = opening.statuses;
    const statuses = [{ ...status, before: "operational" }];
    expect(
      incidentCreateSchema.parse({ ...opening, statuses }).statuses
    ).toEqual([{ componentId: "web", status: "major_outage" }]);
  });

  test("a new incident: a resolved one needs its start and end, and an open one its message", () => {
    const { message: _, ...silent } = opening;
    const over = {
      ...silent,
      beganAt: 1,
      resolvedAt: 60_001,
      stage: "resolved",
    };
    const refused = (input: object) =>
      incidentCreateSchema
        .safeParse(input)
        .error?.issues.map(({ message, path }) => [path[0], message]);
    expect(
      refused({ ...opening, stage: "resolved" })?.map(([at]) => at)
    ).toEqual(["beganAt", "resolvedAt"]);
    expect(refused({ ...over, resolvedAt: 60_000 })).toEqual([
      ["resolvedAt", "end_order"],
    ]);
    expect(incidentCreateSchema.parse(over).message).toEqual({});
    expect(
      incidentCreateSchema.parse({ ...over, message: opening.message }).message
    ).toEqual({ ar: "نحقق." });
    expect(
      refused({ ...over, stage: "investigating" })?.map(([at]) => at)
    ).toEqual(["message"]);
  });

  test("an incident cannot set a component under maintenance", () => {
    expect(
      incidentCreateSchema.safeParse({
        ...opening,
        statuses: [{ componentId: "web", status: "under_maintenance" }],
      }).success
    ).toBe(false);
  });

  test("an impact level outside the four is refused", () => {
    expect(
      incidentCreateSchema.safeParse({ ...opening, impact: "severe" }).success
    ).toBe(false);
  });

  test("a resolving update carries the keep choice and never statuses; an open one carries statuses", () => {
    expect(
      incidentUpdateSchema.parse({
        keep: true,
        message: { ar: "حُلّت." },
        stage: "resolved",
      })
    ).toEqual({ keep: true, message: { ar: "حُلّت." }, stage: "resolved" });
    expect(
      incidentUpdateSchema.safeParse({
        keep: true,
        message: { ar: "حُلّت." },
        stage: "resolved",
        statuses: [{ componentId: "web", status: "major_outage" }],
      }).success
    ).toBe(false);
    expect(
      incidentUpdateSchema.safeParse({
        message: { ar: "حُلّت." },
        stage: "resolved",
      }).success
    ).toBe(false);
    expect(
      incidentUpdateSchema.safeParse({
        message: { ar: "نتابع." },
        stage: "monitoring",
        statuses: [],
      }).success
    ).toBe(false);
  });

  test("the new-incident page's search reads a monitor id and ignores anything else", () => {
    expect(newIncidentSearchSchema.parse({ monitor: "m1" })).toEqual({
      monitor: "m1",
    });
    expect(newIncidentSearchSchema.parse({ monitor: 7 })).toEqual({
      monitor: undefined,
    });
    expect(newIncidentSearchSchema.parse({})).toEqual({});
  });
});

import { describe, expect, test } from "bun:test";
import { invalidAt } from "@/shared/schemas/issue.ts";
import { deletedIn } from "./deleted-choice.ts";

describe("the deleted records an answer names", () => {
  test("a refused place names the id the input holds there", () => {
    const input = {
      channels: ["kept", "gone"],
      layout: [{ componentIds: ["a", "lost"], kind: "group" }],
      statuses: [{ componentId: "web", status: "operational" }],
    };
    const answer = invalidAt(
      { code: "no_channel", path: ["channels", 1] },
      { code: "no_component", path: ["layout", 0, "componentIds", 1] },
      { code: "no_component", path: ["statuses", 0, "componentId"] },
      { code: "required", path: ["name"] }
    );
    expect(deletedIn(answer, input)).toEqual(["gone", "lost", "web"]);
  });

  test("a list refused whole names every id in it, an incident's statuses among them", () => {
    const whole = (part: string) =>
      invalidAt({ code: "no_component", path: [part] });
    const input = {
      componentIds: ["a", "b"],
      statuses: [{ componentId: "web", status: "operational" }],
    };
    expect(deletedIn(whole("componentIds"), input)).toEqual(["a", "b"]);
    expect(deletedIn(whole("statuses"), input)).toEqual(["web"]);
  });

  test("an answer that was saved, refused for another reason or never came names none", () => {
    expect(deletedIn({ ok: true }, {})).toEqual([]);
    expect(deletedIn({ ok: false }, {})).toEqual([]);
    expect(deletedIn(undefined, {})).toEqual([]);
    const answer = invalidAt({ code: "no_channel", path: ["channels", 4] });
    expect(deletedIn(answer, { channels: [] })).toEqual([]);
  });
});

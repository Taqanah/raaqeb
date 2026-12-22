import { expect, test } from "bun:test";
import { incidentUpdateSchema } from "./incident.ts";
import { draftFragment, draftOfFragment } from "./incident-link.ts";

/** What would end a link in a sentence or start another part of it. */
const breaksLink = /[#&\s]/;

const update = {
  keep: false,
  message: { ar: "عاد كل شيء & انتهى #x", en: "100% back" },
  stage: "resolved",
} as const;

test("a draft comes back from its fragment as it went in, whatever its words hold", () => {
  const fragment = draftFragment(update);
  expect(fragment).toStartWith("#draft=");
  expect(fragment.slice(1)).not.toMatch(breaksLink);
  expect(draftOfFragment(incidentUpdateSchema, fragment)).toEqual(update);
});

test("a fragment that is no draft of the form is none", () => {
  for (const fragment of [
    "",
    "#section",
    "#draft=",
    "#draft=%",
    "#draft=%7B",
    draftFragment({ ...update, stage: "closed" }),
  ]) {
    expect(draftOfFragment(incidentUpdateSchema, fragment)).toBeUndefined();
  }
});

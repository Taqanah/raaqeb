import { describe, expect, test } from "bun:test";
import { imageRefusal, verdict } from "./containers.ts";

const head = "e7fec3e0000000000000000000000000000000000";
const clean = { dirty: false, revision: head };

describe("the image a check tests", () => {
  test("an image of this checkout's commit: accepted", () => {
    expect(imageRefusal("raaqeb-build:a", head, clean)).toBeUndefined();
  });

  test("an image of another commit, of a changed tree or of no named commit: refused", () => {
    for (const revision of [head.replace("e", "f"), `${head}-dirty`, ""]) {
      expect(imageRefusal("raaqeb-build:a", revision, clean)).toContain(
        "--any-revision"
      );
    }
  });

  test("a checkout with uncommitted changes: refused, whatever the image says", () => {
    const refusal = imageRefusal("raaqeb-build:a", head, {
      ...clean,
      dirty: true,
    });
    expect(refusal).toContain("uncommitted");
  });
});

test("a check's last line: the image's own revision, passed or failed", () => {
  const image = { id: "", name: "", revision: head, version: "" };
  expect(verdict("image:check", true, image)).toBe(
    `image:check: passed at revision ${head}\n`
  );
  expect(verdict("image:check", false, { ...image, revision: "" })).toBe(
    "image:check: failed at revision unknown\n"
  );
});

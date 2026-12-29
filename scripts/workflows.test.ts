import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { targets } from "./package.ts";

// The workflows run only in the public repository, so nothing here can run them.
// These tests hold the rules that keep them safe to run unattended.
// The public-only files sit under public-root/ here and at the root of the public repository.
const overlay = `${import.meta.dir}/../public-root/.github/workflows`;
const folder = (await Bun.file(`${overlay}/release.yml`).exists())
  ? overlay
  : `${import.meta.dir}/../.github/workflows`;

const workflowShape = z.object({
  jobs: z.record(
    z.string(),
    z.object({
      if: z.string().optional(),
      needs: z.union([z.string(), z.array(z.string())]).optional(),
      permissions: z.record(z.string(), z.string()).optional(),
      steps: z.array(
        z.object({ name: z.string().optional(), run: z.string().optional() })
      ),
    })
  ),
  on: z.unknown(),
  permissions: z.record(z.string(), z.string()),
});

async function load(name: "release" | "promote") {
  const text = await Bun.file(`${folder}/${name}.yml`).text();
  return { text, workflow: workflowShape.parse(Bun.YAML.parse(text)) };
}

const workflows = {
  promote: await load("promote"),
  release: await load("release"),
};
const loaded = Object.values(workflows);
const pinned = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(?:\.\d+)*$/;
const usesLine = /^\s*- uses: (.+)$/gm;
const secret = /secrets\.(\w+)/g;
const publishing = /gh release (?:edit|upload)/;
const bunVersion = /^\s*BUN_VERSION: (\S+)$/m;
const resultClause = /^needs\.([\w-]+)\.result (==|!=) '(\w+)'$/;
const byKey = (a: string, b: string) => a.localeCompare(b);

/** Whether a job's condition, clauses joined by `&&`, lets it run once the jobs it needs have ended so; throws on a clause of another form. */
function runs(condition = "", results: Record<string, string> = {}): boolean {
  return condition
    .replace(/^\$\{\{ | \}\}$/g, "")
    .split(" && ")
    .every((clause) => {
      if (clause === "!cancelled()") {
        return results.run !== "cancelled";
      }
      const [, job = "", sign, result] = resultClause.exec(clause) ?? [];
      if (!results[job]) {
        throw new Error(`unread clause: ${clause}`);
      }
      return (results[job] === result) === (sign === "==");
    });
}

describe("the release workflows", () => {
  test("every action is pinned to a full commit with its version in a comment", () => {
    for (const { text } of loaded) {
      const uses = [...text.matchAll(usesLine)].map((m) => m[1]);
      expect(uses.length).toBeGreaterThan(0);
      for (const line of uses) {
        expect(line).toMatch(pinned);
      }
    }
  });

  test("the token can only read unless a job asks for more, and only the jobs that push or draft ask for write scopes", () => {
    const allowed: Record<string, string[]> = {
      image: ["contents", "packages", "id-token", "attestations"],
      promote: ["contents", "packages"],
      release: ["contents", "id-token", "attestations"],
    };
    for (const { workflow } of loaded) {
      expect(workflow.permissions).toEqual({ contents: "read" });
      for (const [job, { permissions }] of Object.entries(workflow.jobs)) {
        expect(Object.keys(permissions ?? {}).sort(byKey)).toEqual(
          (allowed[job] ?? []).sort(byKey)
        );
      }
    }
  });

  test("the workflow's own token is the only secret", () => {
    for (const { text } of loaded) {
      const used = new Set([...text.matchAll(secret)].map((m) => m[1]));
      expect([...used].filter((name) => name !== "GITHUB_TOKEN")).toEqual([]);
    }
  });

  test("a version tag starts the release, which drafts it and publishes nothing", () => {
    const { text, workflow } = workflows.release;
    expect(workflow.on).toEqual({ push: { tags: ["v*"] } });
    expect(text).toContain("gh release create");
    expect(text).toContain("--draft");
    expect(text).not.toMatch(publishing);
  });

  test("the draft's files: every binary as .zst and .gz and none raw, their checksums and the two installers", async () => {
    const script = workflows.release.workflow.jobs.release?.steps.find(
      (step) => step.name === "Create the draft"
    )?.run;
    if (script === undefined) {
      throw new Error("the release job has no step that creates the draft");
    }
    const compressed = targets.flatMap(({ file }) => [
      `dist/bin/${file}.zst`,
      `dist/bin/${file}.gz`,
    ]);
    const others = [
      "dist/bin/SHA256SUMS",
      "deploy/install.sh",
      "deploy/install.ps1",
    ];
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    try {
      for (const path of [
        ...targets.map(({ file }) => `dist/bin/${file}`),
        ...compressed,
        ...others,
      ]) {
        // biome-ignore lint/performance/noAwaitInLoops: a few small files, one after another
        await Bun.write(`${dir}/${path}`, "");
      }
      // gh as a shell function that prints each argument on a line of its own.
      const printed =
        await Bun.$`bash -e -c ${`gh() { printf '%s\\n' "$@"; }\n${script}`}`
          .cwd(dir)
          .env({
            GITHUB_REF_NAME: "v9.9.9",
            GITHUB_REPOSITORY: "example/raaqeb",
          })
          .text();
      const uploaded = printed
        .split("\n")
        .filter(
          (line) => line.startsWith("dist/") || line.startsWith("deploy/")
        );
      expect(uploaded.toSorted(byKey)).toEqual(
        [...compressed, ...others].toSorted(byKey)
      );
    } finally {
      await Bun.$`rm -rf ${dir}`;
    }
  });

  test("the image and the draft wait for every platform's smoke test", () => {
    const { workflow } = workflows.release;
    expect(workflow.jobs.image?.needs).toEqual([
      "build",
      "smoke-mac",
      "smoke-windows",
    ]);
    expect(workflow.jobs.release?.needs).toEqual(["build", "image"]);
  });

  test.each([
    ["every smoke test passed", {}, true],
    ["macOS got no machine", { "smoke-mac": "cancelled" }, true],
    ["macOS failed", { "smoke-mac": "failure" }, false],
    ["Windows failed", { "smoke-windows": "failure" }, false],
    ["Windows got no machine", { "smoke-windows": "cancelled" }, false],
    ["the build failed", { build: "failure", "smoke-mac": "skipped" }, false],
    ["a person cancelled the run", { run: "cancelled" }, false],
  ])(
    "%s: whether the image is pushed and the release drafted",
    (_, ended, goes) => {
      const { jobs } = workflows.release.workflow;
      const results: Record<string, string> = {
        build: "success",
        "smoke-mac": "success",
        "smoke-windows": "success",
        ...ended,
      };
      expect(runs(jobs.image?.if, results)).toBe(goes);
      results.image = goes ? "success" : "skipped";
      expect(runs(jobs.release?.if, results)).toBe(goes);
    }
  );

  test("the release compiles with the Bun the repository pins", async () => {
    const { devDependencies } = await Bun.file(
      `${import.meta.dir}/../package.json`
    ).json();
    expect(workflows.release.text.match(bunVersion)?.[1]).toBe(
      devDependencies["@types/bun"]
    );
  });

  test("a published pre-release moves no image tag", () => {
    const { text } = workflows.promote;
    expect(text).toContain("!github.event.release.prerelease");
  });
});

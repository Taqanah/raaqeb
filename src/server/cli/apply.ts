/**
 * `raaqeb apply`. `${NAME}` is filled in after the file is parsed, so a value never changes its shape, and
 * the plan prints each such value as its name: a job's log is read by more people than its secrets.
 */
import { z } from "zod";
import { plain } from "@/server/log.ts";
import { type Answer, type Ask, print, refusalOf, Stop } from "./client.ts";
import { apiPrefix, type ClientLine } from "./commandline.ts";

const named = /\$\{([A-Z_][A-Z0-9_]*)\}/g;
/** Below this a value is no secret, and hiding it would garble the plan. */
const shortestHidden = 4;
/** Longer for a variable the file does not name, or `CI=true` would hide every field that was on. */
const shortestLeft = 8;

const planSchema = z.object({
  applied: z.boolean(),
  changes: z.array(
    z.object({
      action: z.enum(["create", "update", "delete"]),
      credentials: z.enum(["same", "changed", "removed"]).optional(),
      fields: z
        .array(
          z.object({
            field: z.string(),
            from: z.string().optional(),
            /** The variables whose values it holds, which are shown in place of both values. */
            hidden: z.array(z.string()).optional(),
            to: z.string().optional(),
          })
        )
        .optional(),
      id: z.string().optional(),
      key: z.string(),
      name: z.string(),
      namesake: z
        .object({ id: z.string(), source: z.string().optional() })
        .optional(),
    })
  ),
  same: z.number(),
});
type Plan = z.infer<typeof planSchema>;
type Namesake = NonNullable<Plan["changes"][number]["namesake"]>;

/** The value with every text in it, however deep, put through `change`. */
function mapTexts(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === "string") {
    return change(value);
  }
  if (Array.isArray(value)) {
    return value.map((each) => mapTexts(each, change));
  }
  return typeof value === "object" && value !== null
    ? Object.fromEntries(
        Object.entries(value).map(([key, each]) => [
          key,
          mapTexts(each, change),
        ])
      )
    : value;
}

/** What the text holds, or why it is not YAML. */
function yamlOf(text: string): unknown {
  try {
    return Bun.YAML.parse(text);
  } catch (error) {
    return error instanceof Error ? error : new Error("it cannot be read");
  }
}

/** Hides the values the environment gave the file in a plan's texts. */
interface Hidden {
  /** The text with each such value as its variable. */
  readonly text: (text: string) => string;
  /** The variables, as `${NAME}`, whose values a field's old or new text holds. */
  readonly variables: (from?: string, to?: string) => string[];
}

/** Each value of at least `shortest` characters as it is and as a plan writes it inside a JSON text, with its variable; the longest first, so a value inside another leaves no part of it. */
const formsOf = (values: ReadonlyMap<string, string>, shortest: number) =>
  [...values]
    .filter(([, value]) => value.length >= shortest)
    .toSorted(([, a], [, b]) => b.length - a.length)
    .flatMap(([name, value]) =>
      [value, JSON.stringify(value).slice(1, -1)].map(
        (form) => [form, `\${${name}}`] as const
      )
    );

/** The file as the install takes it, and what hides the values the environment gave it. */
export function readFile(
  text: string,
  env: Readonly<Record<string, string | undefined>>
): {
  readonly hidden: Hidden;
  readonly monitors: unknown;
} {
  const parsed = yamlOf(text);
  if (parsed instanceof Error) {
    throw new Stop(2, `the file is not YAML: ${parsed.message}`);
  }
  const used = new Map<string, string>();
  const missing = new Set<string>();
  const monitors = mapTexts(parsed, (each) =>
    each.replaceAll(named, (whole, name: string) => {
      const value = env[name];
      if (value === undefined) {
        missing.add(name);
        return whole;
      }
      used.set(name, value);
      return value;
    })
  );
  if (missing.size > 0) {
    throw new Stop(
      2,
      `the file names ${[...missing].join(", ")}, which the environment does not set`
    );
  }
  const forms = formsOf(used, shortestHidden);
  const others = new Map<string, string>();
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !used.has(name)) {
      others.set(name, value);
    }
  }
  const left = formsOf(others, shortestLeft);
  return {
    hidden: {
      variables: (from = "", to = "") => [
        ...new Set(
          [
            ...forms.filter(
              ([form]) => from.includes(form) || to.includes(form)
            ),
            // The file may have named another variable when the install was given the old text.
            ...left.filter(([form]) => from.includes(form)),
          ].map(([, name]) => name)
        ),
      ],
      text: (each) =>
        forms.reduce((said, [form, name]) => said.replaceAll(form, name), each),
    },
    monitors,
  };
}

/** Applies a file: 0 when the install already matches it or was made to, 2 when a dry run found changes, 1 for anything else. */
export async function apply(
  ask: Ask,
  line: Extract<ClientLine, { command: "apply" }>,
  text: string,
  env: Readonly<Record<string, string | undefined>>
): Promise<0 | 2> {
  const { hidden, monitors } = readFile(text, env);
  const query = new URLSearchParams({
    ...(line.delete && { delete: "true" }),
    ...(line.dryRun && { dryRun: "true" }),
  });
  const answer = await ask(
    "POST",
    `${apiPrefix}monitors/apply?${query}`,
    JSON.stringify(monitors)
  );
  const read = planSchema.safeParse(answer.body);
  if (answer.status !== 200 || !read.success) {
    throw refusedFile(answer, monitors);
  }
  const plan = shown(read.data, hidden);
  await print(line.json ? JSON.stringify(plan) : planText(plan, line.delete));
  return line.dryRun && plan.changes.length > 0 ? 2 : 0;
}

/** The plan with no value of a variable in it: where one stands on either side of a change, the other may be the one it replaced. */
const shown = (plan: Plan, hidden: Hidden): Plan => ({
  ...plan,
  changes: plan.changes.map((each) => ({
    ...each,
    fields: each.fields?.map((change) => {
      const names = hidden.variables(change.from, change.to);
      return names.length > 0 ? { field: change.field, hidden: names } : change;
    }),
    key: hidden.text(each.key),
    name: hidden.text(each.name),
  })),
});

/** The refusal of a body that holds too many values, whatever they are; one of too many bytes is a 413. */
const tooLargeSchema = z.object({
  issues: z.tuple([
    z.object({ code: z.literal("too_many"), path: z.tuple([]) }),
  ]),
});

/** Why a file was refused, each part named by its monitor's key. */
function refusedFile(answer: Answer, sent: unknown): Stop {
  if (answer.status === 413 || tooLargeSchema.safeParse(answer.body).success) {
    return new Stop(
      2,
      "the file holds more than one call takes, and nothing was changed: split it into files, each with a source of its own"
    );
  }
  const reason = z.object({ reason: z.string() }).safeParse(answer.body);
  switch (reason.data?.reason) {
    case "deletes":
      return new Stop(
        2,
        "the file no longer holds monitors it manages, and nothing was changed: --dry-run lists them, --delete deletes them with their history, and Release in a monitor's form keeps one"
      );
    case "changed":
      return new Stop(
        2,
        "a monitor of the file changed while it was applied, and nothing was written: run it again"
      );
    default:
      return refusalOf(answer, (path) => placeIn(sent, path));
  }
}

const entriesSchema = z.object({ monitors: z.array(z.unknown()) });
const keyedSchema = z.object({ key: z.string() });

/** `shop: config.url` for a part of the monitor with that key. */
function placeIn(sent: unknown, path: readonly (number | string)[]): string {
  const [list, index, ...rest] = path;
  const entry =
    list === "monitors" && typeof index === "number"
      ? entriesSchema.safeParse(sent).data?.monitors[index]
      : undefined;
  const key = keyedSchema.safeParse(entry).data?.key;
  return key === undefined ? path.join(".") : [key, ...rest].join(".");
}

const signs = { create: "+", delete: "-", update: "~" } as const;

/** What to do about a monitor of the same name as a new one. */
function namesakeLine({ changes }: Plan, { id, source }: Namesake): string {
  if (source === undefined) {
    return `a monitor made by hand has this name: add id: ${id} to take it over instead`;
  }
  return changes.some((each) => each.action === "delete" && each.id === id)
    ? `the monitor of this name leaves the file: add id: ${id} to keep it and its history under this key`
    : `the source ${source} manages a monitor of this name: check the file's own source`;
}

/** The plan, a line a monitor and a line a field, and how many of each; `deletes` when it was told to delete. */
function planText(plan: Plan, deletes: boolean): string {
  const { applied, changes, same } = plan;
  const count = (action: Plan["changes"][number]["action"]) =>
    changes.filter((each) => each.action === action).length;
  const lines = changes.flatMap((each) => [
    `${signs[each.action]} ${each.key}  ${each.name}`,
    ...(each.fields ?? []).map(
      ({ field, from = "none", hidden, to = "none" }) =>
        hidden
          ? `    ${field}: changed, ${hidden.join(", ")} not shown`
          : `    ${field}: ${from} -> ${to}`
    ),
    ...(each.credentials === undefined || each.credentials === "same"
      ? []
      : [`    credentials: ${each.credentials}`]),
    ...(each.namesake ? [`    ${namesakeLine(plan, each.namesake)}`] : []),
  ]);
  const said = applied ? "applied" : "would apply";
  const gone = count("delete");
  return [
    ...lines.map(plain),
    changes.length === 0
      ? `no change: ${same} match the file`
      : `${said}: ${count("create")} added, ${count("update")} changed, ${gone} deleted, ${same} the same`,
    ...(applied || deletes || gone === 0
      ? []
      : [
          "it is refused without --delete, which deletes those monitors with their history",
        ]),
  ].join("\n");
}

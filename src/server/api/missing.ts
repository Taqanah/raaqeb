/** The refusal of a management API call whose lists name records that do not exist. */
import type { Storage } from "@/server/storage/storage.ts";
import type { RuleCode } from "@/shared/schemas/broken-rule.ts";
import { type Invalid, type Issue, invalidAt } from "@/shared/schemas/issue.ts";
import { mainLocation } from "@/shared/schemas/monitor.ts";

type Records = Pick<Storage, "channels" | "components" | "monitors" | "probes">;
/** What a server function knows of who called it. */
interface Caller {
  readonly operator: { readonly apiKey?: unknown };
  readonly storage: Records;
}
type Listed = Extract<
  RuleCode,
  "no_channel" | "no_component" | "no_location" | "no_monitor"
>;

const idsOf = (records: readonly { readonly id: string }[]) =>
  records.map(({ id }) => id);

/** The ids of the records each refusal is about. */
const existing: Readonly<
  Record<Listed, (storage: Records) => Promise<string[]>>
> = {
  no_channel: async ({ channels }) => idsOf(await channels.list()),
  no_component: async ({ components }) => idsOf(await components.list()),
  no_location: async ({ probes }) => [
    mainLocation,
    ...idsOf(await probes.list()),
  ],
  no_monitor: async ({ monitors }) => idsOf(await monitors.choices()),
};

/** Where an input lists records: the names on the way to an id, `*` for every item of a list. */
type Place = readonly [code: Listed, ...path: string[]];

/** The lists each kind of record is saved with; an incident's own write judges its components (incidents.ts). */
export const listsOf = {
  component: [["no_monitor", "monitorIds", "*"]],
  monitor: [
    ["no_channel", "channels", "*"],
    ["no_location", "locations", "*"],
    ["no_monitor", "dependsOn", "*"],
  ],
  // A maintenance window or a series.
  notice: [["no_component", "componentIds", "*"]],
  page: [
    ["no_component", "layout", "*", "componentId"],
    ["no_component", "layout", "*", "componentIds", "*"],
  ],
} as const satisfies Readonly<Record<string, readonly Place[]>>;

interface Named {
  readonly id: string;
  readonly path: (number | string)[];
}

/** Every id a value holds at the place, each with its path as sent. */
function namedAt(
  value: unknown,
  [step, ...rest]: readonly string[],
  path: (number | string)[] = []
): Named[] {
  if (step === undefined) {
    return typeof value === "string" ? [{ id: value, path }] : [];
  }
  if (typeof value !== "object" || value === null) {
    return [];
  }
  if (step !== "*") {
    return namedAt(Reflect.get(value, step), rest, [...path, step]);
  }
  return Array.isArray(value)
    ? value.flatMap((item, index) => namedAt(item, rest, [...path, index]))
    : [];
}

/** The refusal naming each record that does not exist at the first place the input names it; nothing when all exist, or when the database does not answer, which the save then says. */
export async function missingFrom(
  { operator, storage }: Caller,
  places: readonly Place[],
  input: unknown
): Promise<Invalid | undefined> {
  // A form leaves out a record deleted since it opened: it has no way yet to say so.
  if (!operator.apiKey) {
    return;
  }
  try {
    const found = await Promise.all(
      places.map(async ([code, ...place]): Promise<Issue[]> => {
        const named = namedAt(input, place);
        if (named.length === 0) {
          return [];
        }
        const known = new Set(await existing[code](storage));
        // A notice needs one component that exists: with none, its own write refuses the whole list.
        if (
          place[0] === "componentIds" &&
          named.every(({ id }) => !known.has(id))
        ) {
          return [];
        }
        return named
          .filter(({ id }) => !known.has(id) && known.add(id))
          .map(({ path }) => ({ code, path }));
      })
    );
    const issues = found.flat();
    return issues.length > 0 ? invalidAt(...issues) : undefined;
  } catch {
    // The save asks the same database and answers for it.
  }
}

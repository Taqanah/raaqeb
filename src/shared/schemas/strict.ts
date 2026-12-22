/** A schema whose objects refuse a key they do not name, at every depth. */
import { z } from "zod";
import { fewNames } from "./rule.ts";

/** Zod repeats every key in the issue and its message, and Start in an error's text: 8 MB each. */
const fewKeys = new z.core.$ZodCheck({ check: "custom", when: () => true });
fewKeys._zod.check = ({ issues }) => {
  for (const [at, issue] of issues.entries()) {
    if (issue.code === "unrecognized_keys") {
      const keys = fewNames(issue.keys);
      const more = issue.more ?? issue.keys.length - keys.length;
      issues[at] = { ...issue, keys, more };
    }
  }
};

/** A part of a schema's definition: a schema, a list or a shape of them, or anything else as it is. */
function strictPart(part: unknown): unknown {
  if (part instanceof z.core.$ZodType) {
    return strict(part);
  }
  return Array.isArray(part) ? part.map(strictPart) : part;
}

/**
 * For what a caller sends, and for a monitor's stored config, which would check less with a part
 * dropped. Any other stored row keeps the loose schema: another version may have written the key.
 */
// @__NO_SIDE_EFFECTS__
export function strict<Schema extends z.core.$ZodType>(schema: Schema): Schema {
  const { checks, shape, ...parts } = Object.fromEntries(
    Object.entries(schema._zod.def)
  );
  return z.core.clone(
    schema,
    {
      ...Object.fromEntries(
        Object.entries(parts).map(([name, part]) => [name, strictPart(part)])
      ),
      checks,
      ...(shape && {
        catchall: z.never(),
        checks: [fewKeys, ...(Array.isArray(checks) ? checks : [])],
        shape: Object.fromEntries(
          Object.entries(shape).map(([key, part]) => [key, strictPart(part)])
        ),
      }),
    },
    // The parent's description still describes it.
    { parent: true }
  );
}

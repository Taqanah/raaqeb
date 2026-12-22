/**
 * How a schema names the code of a rule it writes. Apart from the codes'
 * messages (broken-rule.ts), since the public page's scripts carry schemas
 * and word no rule.
 */
import type { z } from "zod";
import type { RuleCode } from "./broken-rule.ts";

/** A rule's code, as the message of the check that states it. */
export const rule = (code: RuleCode): RuleCode => code;

/** Refuses the part at `path` for a rule that reads more than one field. */
export function refuse(
  context: Pick<z.core.$RefinementCtx, "addIssue">,
  code: RuleCode,
  path: (number | string)[] = []
): void {
  context.addIssue({ code: "custom", message: code, path });
}

/** Refuses text longer than `maximum` bytes, which Zod's own length counts in characters. */
export function refuseSize(
  context: Pick<z.core.$RefinementCtx, "addIssue">,
  maximum: number
): void {
  context.addIssue({
    code: "too_big",
    inclusive: true,
    maximum,
    origin: "bytes",
  });
}

const namesShown = 5;
const nameLength = 40;

/** A name the caller sent, cut, since an answer must not grow with the body it refuses. */
export const sentName = (name: string): string =>
  name.length > nameLength ? `${name.slice(0, nameLength)}…` : name;

/** The first few of the names a caller sent. */
export const fewNames = (names: readonly string[]): string[] =>
  names.slice(0, namesShown).map(sentName);

/** The first few names, and how many more there are, `more` of them already left out. */
export function sentNames(names: readonly string[], more = 0): string {
  const few = fewNames(names);
  const left = names.length - few.length + more;
  return [...few, ...(left > 0 ? [`+${left}`] : [])].join(", ");
}

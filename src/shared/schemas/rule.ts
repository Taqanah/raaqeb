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

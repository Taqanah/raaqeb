/**
 * What a refusal as `invalid` names: the parts of the input a rule beyond
 * its shape refused, as the management API's `issues` lists them (where in
 * the body, and which rule). The shape's own refusals come from its schema.
 */
import type { MessageId } from "@/shared/i18n/messages.ts";
import type { RuleCode, RuleValues } from "./broken-rule.ts";

/** One part of an input that was refused. */
export interface Issue {
  readonly code: RuleCode;
  /** The words of the field itself, in place of the code's own message. */
  readonly id?: MessageId;
  /** Where in the body, as keys and indexes. */
  readonly path: readonly (string | number)[];
  readonly values?: RuleValues;
}

/** An input refused for a rule its shape cannot hold, with the parts it names. */
export interface Invalid {
  readonly issues: readonly Issue[];
  readonly ok: false;
  readonly reason: "invalid";
}

/** The refusal naming these parts. */
export function invalidAt(...issues: readonly Issue[]): Invalid {
  return { issues, ok: false, reason: "invalid" };
}

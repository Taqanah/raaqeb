/** A link that opens an incident form filled in. The words travel in its fragment, which no browser sends, so no log holds them and no address limit cuts them. */
import type { z } from "zod";

const prefix = "#draft=";

/** Whether a page's fragment was meant to carry a form's input, readable or not. */
export const carriesDraft = (fragment: string): boolean =>
  fragment.startsWith(prefix);

/** The fragment that carries the form's input. */
export function draftFragment(input: unknown): string {
  return `${prefix}${encodeURIComponent(JSON.stringify(input))}`;
}

/** The input a page's fragment carries, or nothing when it carries none the form could post. */
export function draftOfFragment<Input>(
  schema: z.ZodType<Input>,
  fragment: string
): Input | undefined {
  if (!carriesDraft(fragment)) {
    return;
  }
  try {
    const read: unknown = JSON.parse(
      decodeURIComponent(fragment.slice(prefix.length))
    );
    return schema.safeParse(read).data;
  } catch {
    return undefined;
  }
}

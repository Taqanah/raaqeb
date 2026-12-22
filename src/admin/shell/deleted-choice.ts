/**
 * A record chosen in a form and deleted since the form opened. The save is refused at its id; the
 * form then takes it out of what is chosen, names it in the save's line and reads its lists again,
 * so the next press saves the rest.
 */
import { type Dispatch, type SetStateAction, useCallback } from "react";
import { useContentIn } from "@/admin/shell/content.tsx";
import type { Content } from "@/shared/schemas/content.ts";
import type { Issue } from "@/shared/schemas/issue.ts";
import type { SaveEvent } from "./save-flow.ts";

const deletedCodes: ReadonlySet<string> = new Set([
  "no_channel",
  "no_component",
  "no_location",
  "no_monitor",
]);

/** A save's answer, as far as a refused part goes. */
interface Answer {
  readonly issues?: readonly Issue[];
  readonly ok: boolean;
}

/** The ids of the records an answer says no longer exist, read from the input that was sent; all of a list's when the answer names the list. */
export function deletedIn(
  answer: Answer | undefined,
  input: unknown
): string[] {
  return (answer?.issues ?? [])
    .filter(({ code }) => deletedCodes.has(code))
    .flatMap(({ path }) => {
      let at = input;
      for (const step of path) {
        at =
          typeof at === "object" && at !== null
            ? Reflect.get(at, step)
            : undefined;
      }
      // A list holds ids, or an incident's statuses, each with its component's.
      return (Array.isArray(at) ? at : [at]).map((each) =>
        typeof each === "object" && each !== null
          ? Reflect.get(each, "componentId")
          : each
      );
    })
    .filter((id) => typeof id === "string");
}

/** Takes in a save's answer: true when it named deleted records, which the form then no longer holds. */
export function useDeletedChoice<Draft>({
  choices,
  draft,
  onStale,
  remove,
  report,
  setDraft,
}: {
  /** The records the form offers, to name one after it is gone. */
  readonly choices: readonly {
    readonly id: string;
    readonly name: Content | string;
  }[];
  readonly draft: Draft;
  /** Reads the form's lists again. */
  readonly onStale: () => void;
  /** The draft without the record. */
  readonly remove: (draft: Draft, id: string) => Draft;
  readonly report: (event: SaveEvent<Draft, "invalid">) => boolean;
  readonly setDraft: Dispatch<SetStateAction<Draft>>;
}): (answer: Answer | undefined, input: unknown) => boolean {
  const text = useContentIn();
  return useCallback(
    (answer, input) => {
      const ids = deletedIn(answer, input);
      if (ids.length === 0) {
        return false;
      }
      const without = (current: Draft) => ids.reduce(remove, current);
      setDraft(without);
      report({
        deleted: ids.map((id) => {
          const name = choices.find((each) => each.id === id)?.name ?? id;
          return typeof name === "string" ? name : text(name);
        }),
        draft: without(draft),
        kind: "failed",
        reason: "invalid",
      });
      onStale();
      return true;
    },
    [choices, draft, onStale, remove, report, setDraft, text]
  );
}

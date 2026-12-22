/**
 * A settings form's save. A rejected call becomes a refusal the form words, so the form never throws
 * into the router. `useDraftSave` lets Save rest until the values differ from what was last loaded or
 * saved; `useSave` is for a command, which has no values to compare.
 */
import { useCallback, useState } from "react";
import {
  type SaveState,
  type SaveView,
  useSaveFlow,
} from "@/admin/shell/save-flow.ts";
import { rejectionOf } from "@/shared/schemas/subscription.ts";
import { held, Stopped } from "@/shared/ui/held-page.ts";

export type SaveCall<Input, Refusal extends string> = (
  input: Input
) => Promise<
  { readonly ok: true } | { readonly ok: false; readonly reason: Refusal }
>;

/** Why a call that threw failed: a value the server's schema refused, whose issues reach the caller as its error's message in JSON, a rate rule, or anything else, as the server unreachable. */
export function thrownReason(thrown: unknown): Rejection | Stopped {
  if (thrown instanceof Stopped) {
    return thrown;
  }
  if (thrown instanceof Error && thrown.message.startsWith("[")) {
    return "invalid";
  }
  return rejectionOf(thrown) === "limited" ? "limited" : "failed";
}

export type Rejection = "failed" | "invalid" | "limited";

/** What every settings form says of a save. "failed" names no cause: only the server's own answer, "unavailable", says that its database is away. */
export const saveWords = {
  failed: "app_save_failed",
  invalid: "setting_invalid",
  limited: "auth_rate_limited",
  unavailable: "setting_unavailable",
} as const;

export function useSave<Input, Refusal extends string>(
  save: SaveCall<Input, Refusal>,
  onSaved?: (input: Input) => void
): {
  readonly state: SaveState<Refusal | Rejection>;
  readonly fail: (reason: Refusal) => void;
  readonly submit: (input: Input) => void;
} {
  const [state, setState] = useState<SaveState<Refusal | Rejection>>({
    kind: "idle",
  });
  const fail = useCallback((reason: Refusal) => {
    setState({ kind: "failed", reason });
  }, []);
  const submit = useCallback(
    (input: Input) => {
      setState({ kind: "pending" });
      held(save(input)).then(
        (result) => {
          if (result.ok) {
            setState({ kind: "saved" });
            onSaved?.(input);
          } else {
            setState({ kind: "failed", reason: result.reason });
          }
        },
        (thrown: unknown) =>
          setState({ kind: "failed", reason: thrownReason(thrown) })
      );
    },
    [onSaved, save]
  );
  return { fail, state, submit };
}

/** A settings form's save of the values in `draft`; `start` is the baseline when the shown values are not the stored ones (no channel chosen yet), and `emptied` the draft a form holds once it saved, when the save empties its fields (a password). */
export function useDraftSave<Input, Refusal extends string, Draft>(
  save: SaveCall<Input, Refusal>,
  draft: Draft,
  {
    emptied,
    onSaved,
    start = draft,
  }: {
    readonly emptied?: Draft;
    readonly onSaved?: (input: Input) => void;
    readonly start?: Draft;
  } = {}
): SaveView<Refusal | Rejection> & {
  readonly fail: (reason: Refusal) => void;
  readonly submit: (input: Input) => void;
} {
  const flow = useSaveFlow<Draft, Refusal | Rejection>(draft, start);
  const { report } = flow;
  const fail = useCallback(
    (reason: Refusal) => report({ draft, kind: "failed", reason }),
    [draft, report]
  );
  const submit = useCallback(
    (input: Input) => {
      if (!report({ draft, kind: "pending" })) {
        return;
      }
      save(input).then(
        (result) => {
          if (result.ok) {
            report({ draft: emptied ?? draft, kind: "saved" });
            onSaved?.(input);
          } else {
            report({ draft, kind: "failed", reason: result.reason });
          }
        },
        (thrown: unknown) =>
          report({ draft, kind: "failed", reason: thrownReason(thrown) })
      );
    },
    [draft, emptied, onSaved, report, save]
  );
  return { ...flow, fail, submit };
}

import { useEffect } from "react";

/** Why a call that would have left the page was stopped. */
export type Stop =
  | "database"
  | "role"
  | "second_step"
  | "signed_out"
  | "unanswered"
  | "updated";

/** What a stopped call throws, so why reaches the form that made it and no other. The rule is in src/start.ts. */
export class Stopped extends Error {
  readonly stop: Stop;
  constructor(why: Stop, options?: ErrorOptions) {
    super(`the call was stopped: ${why}`, options);
    this.stop = why;
  }
}

/** Why a call that threw was stopped, or `other` for any other failure. */
export const stopOr = <const Other>(
  thrown: unknown,
  other: Other
): Stopped | Other => (thrown instanceof Stopped ? thrown : other);

/** The refusal a form reads in place of an answer when its call threw. Never "unavailable": only the server's own answer says that its database is away. */
export const refusedBy = (thrown: unknown) =>
  ({ ok: false, reason: stopOr(thrown, "failed") }) as const;

export type Refused = ReturnType<typeof refusedBy>;

/** How many forms and commands hold text nobody stored yet. */
let holds = 0;

/** Holds the page until the answer is called, once: a form's text, or a command on its way. */
export function holdPage(): () => void {
  holds += 1;
  return () => {
    holds -= 1;
  };
}

/** Holds the page while the form has something nobody stored. */
export function useHold(on: boolean): void {
  useEffect(() => (on ? holdPage() : undefined), [on]);
}

/** Holds the page while the command runs. */
export function held<Answer>(command: Promise<Answer>): Promise<Answer> {
  return command.finally(holdPage());
}

export const isPageHeld = (): boolean => holds > 0;

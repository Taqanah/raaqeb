/**
 * A refused form hands the focus to its first marked field, opening each closed section that holds
 * one, since a field in a closed section takes no focus. The fields are read after render, never in
 * render scope (ADR-0006).
 */
import { type RefObject, useEffect } from "react";

export function useFocusRefused(
  form: RefObject<HTMLFormElement | null>,
  refusal: unknown
): void {
  useEffect(() => {
    if (!refusal) {
      return;
    }
    const marked = [
      ...(form.current?.querySelectorAll<HTMLElement>("[aria-invalid=true]") ??
        []),
    ];
    // A group of choices is refused by a message alone, with no one field to mark.
    const messages = [
      ...(form.current?.querySelectorAll<HTMLElement>(
        "[data-slot=field-error]"
      ) ?? []),
    ];
    for (const refused of [...marked, ...messages]) {
      openAround(refused);
    }
    const [first] = marked;
    (first ?? controlOf(messages[0]))?.focus();
    // The focus brings the input's edge in; its message stands under it.
    (
      first?.closest("[data-slot=field], [data-slot=content-field]") ??
      messages[0]
    )?.scrollIntoView({ block: "nearest" });
  }, [form, refusal]);
}

/** Opens the closed section that holds the element, if any. */
export function openAround(element: Element): void {
  const section = element.closest("details");
  if (section) {
    section.open = true;
  }
}

const controls =
  "input:not([aria-hidden=true]), select, button, [role=checkbox], [role=switch]";

/** The first control of the group a message refuses. */
function controlOf(message: HTMLElement | undefined): HTMLElement | undefined {
  const group =
    message?.closest("[data-slot=field-group], [data-slot=field]") ??
    message?.parentElement;
  return group?.querySelector<HTMLElement>(controls) ?? undefined;
}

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
    for (const field of marked) {
      const section = field.closest("details");
      if (section) {
        section.open = true;
      }
    }
    const [first] = marked;
    first?.focus();
    // The focus brings the input's edge in; its message stands under it.
    first
      ?.closest("[data-slot=field], [data-slot=content-field]")
      ?.scrollIntoView({ block: "nearest" });
  }, [form, refusal]);
}

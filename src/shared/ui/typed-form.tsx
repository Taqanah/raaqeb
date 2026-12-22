import {
  type ComponentProps,
  type InputEvent,
  type ReactNode,
  useCallback,
  useState,
} from "react";
import { useHold } from "./held-page.ts";

/** What holds no text. */
const others = "[type=checkbox], [type=hidden], [type=radio]";

/** A form that saves by itself, outside the shared save (save-flow.ts): it holds the page while text is typed in it, so a command beside it cannot take the text away. */
export function TypedForm(props: ComponentProps<"form">): ReactNode {
  const [typed, setTyped] = useState(false);
  useHold(typed);
  const onInput = useCallback((event: InputEvent<HTMLFormElement>) => {
    const fields = event.currentTarget.querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement
    >(`input:not(${others}), textarea`);
    setTyped([...fields].some(({ value }) => value !== ""));
  }, []);
  const onReset = useCallback(() => setTyped(false), []);
  return <form onInput={onInput} onReset={onReset} {...props} />;
}

/**
 * A part of a form that nobody may change as it stands. `fieldset disabled` reaches native controls alone:
 * Base UI draws a radio, a switch and a checkbox as a span, so those read the lock here.
 */
import { createContext, type ReactNode, use } from "react";

const LockContext = createContext(false);

/** Whether the control stands in a locked part of its form. */
export const useLocked = (): boolean => use(LockContext);

export function LockedFields({
  children,
  className,
  locked = false,
}: {
  readonly children: ReactNode;
  readonly className: string;
  readonly locked: boolean | undefined;
}): ReactNode {
  // A part of a locked form stays locked.
  const held = useLocked() || locked;
  return (
    <LockContext value={held}>
      <fieldset className={className} disabled={held}>
        {children}
      </fieldset>
    </LockContext>
  );
}

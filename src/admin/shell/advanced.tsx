/**
 * A form's "Advanced" section: its options with a working default, in its last card over Save.
 * A native details, so it opens before hydration and its closed fields stay in the form.
 * A refused save opens it on the field (use-focus-refused.ts).
 */
import { type ReactNode, useState } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { Card } from "@/shared/ui/card.tsx";
import { ChevronDownIcon, ChevronEndIcon } from "@/shared/ui/icons.tsx";

export function Advanced({
  children,
  footer,
  holds,
}: {
  readonly children: ReactNode;
  /** The form's save footer, shown whether the section is open or closed. */
  readonly footer: ReactNode;
  /** Whether what the form loaded holds a value inside other than its default. */
  readonly holds: boolean;
}): ReactNode {
  const { t } = useMessages();
  // As loaded: following the draft, it would close under the operator who empties its last field.
  const [open] = useState(holds);
  return (
    <Card>
      <details className="group/advanced" data-slot="advanced" open={open}>
        {/* The ring is drawn inside: the card cuts what leaves its edge. */}
        <summary className="-my-(--card-spacing) flex cursor-pointer list-none items-center gap-2 rounded-t-xl p-(--card-spacing) font-medium text-base focus-visible:-outline-offset-2 [&::-webkit-details-marker]:hidden">
          <ChevronEndIcon className="size-icon text-muted-foreground group-open/advanced:hidden" />
          <ChevronDownIcon className="hidden size-icon text-muted-foreground group-open/advanced:block" />
          {t("app_advanced")}
        </summary>
        <div className="mt-(--card-spacing) flex flex-col gap-(--card-spacing)">
          {children}
        </div>
      </details>
      {footer}
    </Card>
  );
}

/** Options that belong together inside the section, under a line and, where the section holds several groups, a title. */
export function AdvancedGroup({
  children,
  title,
}: {
  readonly children: ReactNode;
  readonly title?: string;
}): ReactNode {
  return (
    <div className="flex flex-col gap-5 border-t px-(--card-spacing) pt-(--card-spacing)">
      {title ? <h2 className="font-medium text-base">{title}</h2> : null}
      {children}
    </div>
  );
}

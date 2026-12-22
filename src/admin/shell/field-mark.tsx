/** The one mark beside a label: whether the field may stay empty. */
import type { ReactNode } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";

export const markWords = {
  optional: "app_optional",
  required: "app_required",
} as const;
export type Mark = keyof typeof markWords;

export function FieldMark({ mark }: { readonly mark: Mark }): ReactNode {
  const { t } = useMessages();
  return (
    <span className="font-normal text-muted-foreground text-xs">
      · {t(markWords[mark])}
    </span>
  );
}

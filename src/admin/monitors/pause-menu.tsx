/** The Pause button's menu, on a monitor's page and on the selection bar: until resumed, or for a length after which the monitor resumes by itself. */
import { type ReactElement, type ReactNode, useCallback } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { pauseChoicesMs } from "@/shared/schemas/monitor.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/shared/ui/dropdown-menu.tsx";
import { intervalLabel } from "./form-parts.tsx";

export function PauseMenu({
  button,
  children,
  onPause,
}: {
  /** The button that opens the menu, with `children` as what it shows. */
  readonly button: ReactElement;
  readonly children: ReactNode;
  readonly onPause: (durationMs: number | undefined) => void;
}): ReactNode {
  const { locale, t } = useMessages();
  const choose = useCallback(
    (event: { readonly currentTarget: HTMLElement }) =>
      onPause(Number(event.currentTarget.dataset.pause) || undefined),
    [onPause]
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={button}>{children}</DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem data-pause="0" onClick={choose}>
          {t("monitor_pause_until_resumed")}
        </DropdownMenuItem>
        {pauseChoicesMs.map((ms) => (
          <DropdownMenuItem data-pause={ms} key={ms} onClick={choose}>
            {t("monitor_pause_for", { duration: intervalLabel(locale, ms) })}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

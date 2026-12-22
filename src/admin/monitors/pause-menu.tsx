/** The choices of a pause, on a monitor's page, on the selection bar and in a row's menu: a length after which the monitor resumes by itself, or until resumed. */
import { type ReactElement, type ReactNode, useCallback } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { pauseChoicesMs } from "@/shared/schemas/monitor.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/shared/ui/dropdown-menu.tsx";
import { intervalLabel } from "./form-parts.tsx";

export function PauseMenu({
  button,
  children,
  onPause,
}: {
  /** The button that opens the menu, with `children` as what it shows; without one the choices open from an item of the menu around them. */
  readonly button?: ReactElement;
  readonly children: ReactNode;
  readonly onPause: (durationMs: number | undefined) => void;
}): ReactNode {
  const { locale, t } = useMessages();
  const choose = useCallback(
    (event: { readonly currentTarget: HTMLElement }) =>
      onPause(Number(event.currentTarget.dataset.pause) || undefined),
    [onPause]
  );
  const items = (
    <>
      {pauseChoicesMs.map((ms) => (
        <DropdownMenuItem data-pause={ms} key={ms} onClick={choose}>
          {t("monitor_pause_for", { duration: intervalLabel(locale, ms) })}
        </DropdownMenuItem>
      ))}
      <DropdownMenuItem data-pause="0" onClick={choose}>
        {t("monitor_pause_until_resumed")}
      </DropdownMenuItem>
    </>
  );
  return button ? (
    <DropdownMenu>
      <DropdownMenuTrigger render={button}>{children}</DropdownMenuTrigger>
      <DropdownMenuContent align="end">{items}</DropdownMenuContent>
    </DropdownMenu>
  ) : (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-action="pause">
        {children}
      </DropdownMenuSubTrigger>
      <DropdownMenuContent side="inline-end">{items}</DropdownMenuContent>
    </DropdownMenuSub>
  );
}

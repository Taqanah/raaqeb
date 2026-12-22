/**
 * A save that leaves its page, or an action whose menu closed, says it went through here, since
 * the form or the menu that would hold the line is gone. A refusal stays beside its form instead.
 */
import { Toast } from "@base-ui/react/toast";
import { type MouseEvent, type ReactNode, useCallback } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { CheckIcon, XIcon } from "@/shared/ui/icons.tsx";

/** What the admin's pages and the region that shows their toasts share. */
export function Toasts({
  children,
}: {
  readonly children: ReactNode;
}): ReactNode {
  return <Toast.Provider limit={1}>{children}</Toast.Provider>;
}

/** Base UI holds a toast open under the pointer, and one that opens under a pointer at rest would stay. */
function ignoreRest(
  event: MouseEvent & { readonly preventBaseUIHandler: () => void }
): void {
  if (event.movementX === 0 && event.movementY === 0) {
    event.preventBaseUIHandler();
  }
}

/** Over the page's header row: a form's Save comes to rest at the bottom of the screen, and what scrolls under the pinned row is covered already. */
export function ToastRegion(): ReactNode {
  const { t } = useMessages();
  return (
    <Toast.Viewport
      aria-label={t("app_toasts")}
      className="group/toasts sticky top-0 z-50 flex h-0 justify-center px-4 outline-none"
      data-slot="toasts"
      onMouseEnter={ignoreRest}
      onMouseMove={ignoreRest}
    >
      <ToastList />
    </Toast.Viewport>
  );
}

function ToastList(): ReactNode {
  const { t } = useMessages();
  const { toasts } = Toast.useToastManager();
  return toasts.map((toast) => (
    <Toast.Root
      className="group-focus-visible/toasts:focus-ring mt-2 flex h-fit max-w-96 items-center gap-3 rounded-xl bg-popover px-4 py-3 text-popover-foreground shadow-lg ring-(--rim) ring-1 transition-[opacity,transform] duration-200 data-limited:hidden data-ending-style:-translate-y-2 data-starting-style:-translate-y-2 data-ending-style:opacity-0 data-starting-style:opacity-0"
      data-slot="toast"
      key={toast.id}
      swipeDirection="up"
      toast={toast}
    >
      <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-action text-action-foreground">
        <CheckIcon className="size-3.5" strokeWidth={3} />
      </span>
      <Toast.Title className="min-w-0 flex-1 font-medium text-sm" />
      <Toast.Close
        aria-label={t("app_close")}
        className="shrink-0 rounded-sm text-muted-foreground hover:text-foreground"
      >
        <XIcon className="size-4" />
      </Toast.Close>
    </Toast.Root>
  ));
}

/** Says a save or an action went through, once its page or its menu is gone. */
export function useSavedToast(): (title: string) => void {
  const { add } = Toast.useToastManager();
  return useCallback(
    (title: string) => {
      add({ title });
    },
    [add]
  );
}

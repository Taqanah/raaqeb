/** The getting-started checklist: the steps stand in the order they depend on each other, and a closed card never comes back. */
import { Link } from "@tanstack/react-router";
import { type ReactNode, useCallback, useRef, useState } from "react";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import type { GettingStarted } from "@/shared/schemas/monitor.ts";
import type { SaveResult } from "@/shared/schemas/settings.ts";
import { Button } from "@/shared/ui/button.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "@/shared/ui/card.tsx";
import { cn } from "@/shared/ui/cn.ts";
import { CheckIcon, ChevronEndIcon, XIcon } from "@/shared/ui/icons.tsx";
import { actionWords } from "./action-words.ts";

const steps: readonly {
  readonly line: keyof GettingStarted;
  readonly label: MessageId;
  /** Its form; the channel step's depends on what the install has. */
  readonly to?: string;
}[] = [
  {
    label: "monitor_getting_started_monitor",
    line: "monitor",
    to: "/admin/monitors/new",
  },
  {
    label: "monitor_getting_started_channel",
    line: "channel",
  },
  {
    label: "monitor_getting_started_link",
    line: "link",
    to: "/admin/components/new",
  },
  {
    label: "monitor_getting_started_published",
    line: "published",
    to: "/admin/pages/new",
  },
];

export function GettingStartedCard({
  channelStep,
  dismiss,
  lines,
}: {
  /** Where the channel step is done: the new channel's form, or the form of a monitor that can choose one the install has. */
  readonly channelStep: { readonly hash?: string; readonly to: string };
  /** Stores the dismissal; the page reads the list again once it is stored. */
  readonly dismiss: () => Promise<SaveResult | undefined>;
  readonly lines: GettingStarted;
}): ReactNode {
  const { t } = useMessages();
  const [pending, setPending] = useState(false);
  const [refused, setRefused] = useState<MessageId | undefined>();
  const card = useRef<HTMLDivElement>(null);
  const onDismiss = useCallback(async () => {
    // What follows the card stays when it goes; its first control takes the focus the dismiss button held.
    const next = card.current?.nextElementSibling;
    setPending(true);
    const result = await dismiss().catch(() => undefined);
    setPending(false);
    setRefused(result?.ok ? undefined : actionWords(result?.reason));
    if (result?.ok) {
      next
        ?.querySelector<HTMLElement>("a[href], button, input, select")
        ?.focus();
    }
  }, [dismiss]);
  return (
    <Card data-slot="getting-started" ref={card}>
      {/* The title alone, no description, so the card above a list is as short as it can be. */}
      <CardHeader className="grid-cols-[1fr_auto] items-center">
        <CardTitle>{t("monitor_getting_started_title")}</CardTitle>
        <Button
          aria-label={t("monitor_getting_started_dismiss")}
          className="-my-2 -me-2"
          data-slot="dismiss-getting-started"
          disabled={pending}
          onClick={onDismiss}
          size="icon"
          title={t("monitor_getting_started_dismiss")}
          type="button"
          variant="ghost"
        >
          <XIcon />
        </Button>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ol className="flex flex-col divide-y">
          {steps.map(({ label, line, to }) => {
            const done = lines[line];
            return (
              <li
                className="flex min-h-control items-center gap-3 py-1"
                data-done={done}
                data-line={line}
                key={line}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "flex size-5 shrink-0 items-center justify-center rounded-full",
                    done
                      ? "bg-status-up text-card"
                      : "border-2 border-border-strong"
                  )}
                >
                  {done ? (
                    <CheckIcon className="size-3" strokeWidth={3} />
                  ) : null}
                </span>
                {done ? (
                  <span className="text-muted-foreground">
                    {t(label)}
                    <span className="sr-only">
                      {" "}
                      {t("monitor_getting_started_done")}
                    </span>
                  </span>
                ) : (
                  <Link
                    className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-sm font-medium hover:underline"
                    {...(to ? { to } : channelStep)}
                  >
                    {t(label)}
                    <ChevronEndIcon className="size-icon shrink-0 text-muted-foreground" />
                  </Link>
                )}
              </li>
            );
          })}
        </ol>
        {refused ? (
          <p className="text-destructive text-sm" role="alert">
            {t(refused)}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

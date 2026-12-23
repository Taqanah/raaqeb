/** Asked again every minute: the admin area may be open when checks stop being recorded or a channel stops delivering, and a green list then says nothing. */
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import {
  type ChecksVerdict,
  healthReportSchema,
} from "@/shared/schemas/health.ts";
import { Alert, AlertTitle } from "@/shared/ui/alert.tsx";

const askEveryMs = 60_000;

/** How the checks stand and whether a channel fails now, as the health answer says; nothing when it does not. */
async function askHealth(): Promise<
  { channels: boolean; checks: ChecksVerdict } | undefined
> {
  const response = await fetch("/health", {
    headers: { accept: "application/json" },
  });
  const report = healthReportSchema.safeParse(await response.json());
  return report.success && "checks" in report.data
    ? {
        channels: report.data.channels === "failing",
        checks: report.data.checks,
      }
    : undefined;
}

export function HealthBanners({
  channels,
  checks: first,
  onChannels,
}: {
  /** The channels not delivering, as the server read them with the shell. */
  readonly channels: readonly { readonly id: string; readonly name: string }[];
  /** As the server read it with the shell. */
  readonly checks: ChecksVerdict;
  /** A channel fails, or the last one named may not any more: the health answer names none, so the shell is read again. */
  readonly onChannels: () => void;
}): ReactNode {
  const { t } = useMessages();
  const [checks, setChecks] = useState(first);
  useEffect(() => setChecks(first), [first]);
  const named = channels.length > 0;
  useEffect(() => {
    const timer = setInterval(() => {
      askHealth()
        .then((now) => {
          setChecks((was) => now?.checks ?? was);
          if (now?.channels || (now && named)) {
            onChannels();
          }
        })
        .catch(() => undefined);
    }, askEveryMs);
    return () => clearInterval(timer);
  }, [named, onChannels]);
  return (
    <>
      {checks === "ok" ? null : (
        <Alert
          className="rounded-none border-x-0 border-t-0"
          data-slot="recording-banner"
          variant="destructive"
        >
          <AlertTitle>
            {t(
              checks === "failing"
                ? "app_checks_failing_banner"
                : "app_no_network_banner"
            )}
          </AlertTitle>
        </Alert>
      )}
      {named ? (
        <Alert
          className="rounded-none border-x-0 border-t-0"
          data-slot="channels-banner"
          variant="warning"
        >
          <AlertTitle className="flex flex-wrap gap-x-2">
            <span>{t("app_channels_failing_banner")}</span>
            {channels.map(({ id, name }) => (
              <Link key={id} params={{ id }} to="/admin/channels/$id">
                <bdi>{name}</bdi>
              </Link>
            ))}
          </AlertTitle>
        </Alert>
      ) : null}
    </>
  );
}

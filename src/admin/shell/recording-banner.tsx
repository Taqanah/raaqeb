/** Asked again every minute: the admin area may be open when checks stop being recorded, and a green list then says nothing. */
import { type ReactNode, useEffect, useState } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { healthReportSchema } from "@/shared/schemas/health.ts";
import { Alert, AlertTitle } from "@/shared/ui/alert.tsx";

const askEveryMs = 60_000;

/** Whether the checks fail now, as the health answer says; nothing when it does not. */
async function askFailing(): Promise<boolean | undefined> {
  const response = await fetch("/health", {
    headers: { accept: "application/json" },
  });
  const report = healthReportSchema.safeParse(await response.json());
  return report.success && "checks" in report.data
    ? report.data.checks === "failing"
    : undefined;
}

export function RecordingBanner({
  failing: first,
}: {
  /** As the server read it with the shell. */
  readonly failing: boolean;
}): ReactNode {
  const { t } = useMessages();
  const [failing, setFailing] = useState(first);
  useEffect(() => setFailing(first), [first]);
  useEffect(() => {
    const timer = setInterval(() => {
      askFailing()
        .then((now) => setFailing((was) => now ?? was))
        .catch(() => undefined);
    }, askEveryMs);
    return () => clearInterval(timer);
  }, []);
  return failing ? (
    <Alert
      className="rounded-none border-x-0 border-t-0"
      data-slot="recording-banner"
      variant="destructive"
    >
      <AlertTitle>{t("app_checks_failing_banner")}</AlertTitle>
    </Alert>
  ) : null;
}

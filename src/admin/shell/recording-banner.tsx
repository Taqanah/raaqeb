/** Asked again every minute: the admin area may be open when checks stop being recorded, and a green list then says nothing. */
import { type ReactNode, useEffect, useState } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import {
  type ChecksVerdict,
  healthReportSchema,
} from "@/shared/schemas/health.ts";
import { Alert, AlertTitle } from "@/shared/ui/alert.tsx";

const askEveryMs = 60_000;

/** How the checks stand now, as the health answer says; nothing when it does not. */
async function askChecks(): Promise<ChecksVerdict | undefined> {
  const response = await fetch("/health", {
    headers: { accept: "application/json" },
  });
  const report = healthReportSchema.safeParse(await response.json());
  return report.success && "checks" in report.data
    ? report.data.checks
    : undefined;
}

export function RecordingBanner({
  checks: first,
}: {
  /** As the server read it with the shell. */
  readonly checks: ChecksVerdict;
}): ReactNode {
  const { t } = useMessages();
  const [checks, setChecks] = useState(first);
  useEffect(() => setChecks(first), [first]);
  useEffect(() => {
    const timer = setInterval(() => {
      askChecks()
        .then((now) => setChecks((was) => now ?? was))
        .catch(() => undefined);
    }, askEveryMs);
    return () => clearInterval(timer);
  }, []);
  return checks === "ok" ? null : (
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
  );
}

/**
 * The linked identities' banner: one line above every admin page of an owner
 * while an identity that signs in could be a stranger's, linking to the list
 * where it is judged and removed.
 */
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { Alert, AlertTitle } from "@/shared/ui/alert.tsx";

export function IdentitiesBanner({
  count,
}: {
  readonly count: number;
}): ReactNode {
  const { t } = useMessages();
  return (
    <Alert
      className="rounded-none border-x-0 border-t-0"
      data-slot="identities-banner"
    >
      <AlertTitle className="flex flex-wrap items-center gap-2">
        <span>{t("app_identities_banner", { count })}</span>
        <Link hash="team-identities" to="/admin/team">
          {t("team_identities")}
        </Link>
      </AlertTitle>
    </Alert>
  );
}

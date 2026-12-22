/**
 * The form's page when its read was refused: the database did not answer.
 */
import type { ReactNode } from "react";
import { Page } from "@/admin/shell/page.tsx";
import { useMessages } from "@/shared/i18n/react.tsx";
import { Alert, AlertDescription } from "@/shared/ui/alert.tsx";

export function FormRefused(): ReactNode {
  const { t } = useMessages();
  return (
    <Page
      parent={{ label: t("monitor_list_title"), to: "/admin/monitors" }}
      title={t("monitor_edit_title")}
    >
      <Alert variant="destructive">
        <AlertDescription>{t("monitor_unavailable")}</AlertDescription>
      </Alert>
    </Page>
  );
}

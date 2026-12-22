/** The admin's links to the website's docs, each to the page in the language the admin is read in. */
import type { ReactNode } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { ExternalLinkIcon } from "@/shared/ui/icons.tsx";
import { websiteDocs } from "@/shared/ui/website.ts";

/** Under a type's choice: the docs of the type chosen. */
export function DocsLink({
  name,
  page,
}: {
  readonly name: string;
  readonly page: string;
}): ReactNode {
  const { locale, t } = useMessages();
  return (
    <a
      className="flex items-center gap-1.5 self-start text-muted-foreground text-sm underline-offset-4 hover:underline [&_svg]:size-3.5"
      data-slot="docs-link"
      href={websiteDocs(locale, page)}
      rel="noreferrer"
      target="_blank"
    >
      {t("app_docs_for", { name })}
      <ExternalLinkIcon />
    </a>
  );
}

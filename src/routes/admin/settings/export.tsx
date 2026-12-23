import { createFileRoute } from "@tanstack/react-router";
import { createServerFn, useServerFn } from "@tanstack/react-start";
import { useEffect, useState } from "react";
import { ExportCard, ImportCard } from "@/admin/settings/export-forms.tsx";
import { formWidth } from "@/admin/shell/page.tsx";
import { CardsSkeleton } from "@/admin/shell/page-skeleton.tsx";
import { permitted } from "@/routes/-admin.ts";
import { exportSizes, leftOutOf } from "@/server/export/export.ts";
import {
  type ExportSizes,
  exportPageSearchSchema,
} from "@/shared/schemas/export-page.ts";
import { cn } from "@/shared/ui/cn.ts";

// Each mode's file size, read after the page opens: the full one reads all history.
const readSizes = createServerFn({ method: "GET" })
  .middleware([permitted("transfer")])
  .handler(
    ({ context }): Promise<ExportSizes> =>
      exportSizes(context.storage, context.boot.installKey, Date.now())
  );

// The permission check sends a caller whose session ended to sign-in, and one who may not export to the admin.
const readExportPage = createServerFn({ method: "GET" })
  .middleware([permitted("transfer")])
  .handler(
    ({ context }): Promise<string[]> =>
      // A database that does not answer has none to name, and the sizes say so.
      leftOutOf(context.storage).catch(() => [])
  );

// The export and import page: the download's refusal comes back
// in the search, since the download is a plain GET.
export const Route = createFileRoute("/admin/settings/export")({
  component: ExportPage,
  loader: ({ abortController: { signal } }) => readExportPage({ signal }),
  pendingComponent: () => <CardsSkeleton header />,
  validateSearch: exportPageSearchSchema,
});

function ExportPage() {
  const { record, refused } = Route.useSearch();
  const leftOut = Route.useLoaderData();
  const sizesFn = useServerFn(readSizes);
  const check = useServerFn(readExportPage);
  const [sizes, setSizes] = useState<ExportSizes | undefined>();
  useEffect(() => {
    sizesFn()
      .then(setSizes)
      .catch(() => setSizes({ ok: false, reason: "unavailable" }));
  }, [sizesFn]);
  return (
    <div className={cn("flex flex-col gap-6", formWidth)}>
      <ExportCard
        check={check}
        leftOut={leftOut}
        record={record}
        refused={refused}
        sizes={sizes}
      />
      <ImportCard check={check} />
    </div>
  );
}

import { createFileRoute } from "@tanstack/react-router";
import { downloadHeaders, signedIn } from "@/routes/-transfer.ts";
import { exportInstall } from "@/server/export/export.ts";
import { seeOther } from "@/server/see-other.ts";
import { exportFileName, exportModeSchema } from "@/shared/schemas/export.ts";

// The export's download: the settings page's form asks for it by
// a plain GET, so the browser saves the stream as it arrives. A refusal
// before the first byte goes back to the page, which words it.
const settingsPage = "/admin/settings/export";

/** How many monitors the file lacks since they cannot be read, so a scripted backup can tell; absent when it lacks none. */
const leftOutHeader = "raaqeb-left-out";

/** How long a download may take before its first byte. */
const downloadStartsWithinSeconds = 60;

export const Route = createFileRoute("/admin/export")({
  server: {
    handlers: {
      GET: async ({ context, request }) => {
        const operator = await signedIn(context, request, "transfer");
        if (!operator) {
          return seeOther("/sign-in");
        }
        if (operator === "unread") {
          return seeOther(`${settingsPage}?refused=unavailable`);
        }
        // The configuration is read, opened and written before the first byte, which Bun's idle timer would otherwise cut at about ten seconds.
        context.holdOpen(downloadStartsWithinSeconds);
        const mode = exportModeSchema
          .catch("full")
          .parse(new URL(request.url).searchParams.get("mode"));
        const started = await exportInstall(
          context.storage,
          context.boot.installKey,
          mode,
          Date.now()
        );
        if (!started.ok) {
          const search = new URLSearchParams({
            refused: started.reason,
            ...(started.record && { record: started.record }),
          });
          return seeOther(`${settingsPage}?${search}`);
        }
        const headers = downloadHeaders(exportFileName, operator.setCookie);
        if (started.leftOut > 0) {
          headers.set(leftOutHeader, `${started.leftOut}`);
        }
        return new Response(started.body, { headers });
      },
    },
  },
});

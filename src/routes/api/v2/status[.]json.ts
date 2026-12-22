import { createFileRoute } from "@tanstack/react-router";
import { resourceAnswer } from "@/routes/-resources.ts";

// The page's status alone, as Statuspage's status.json has it, of the page at the bare host: the default page, or a custom domain's.
export const Route = createFileRoute("/api/v2/status.json")({
  server: {
    handlers: {
      GET: ({ context }) => resourceAnswer(context),
      HEAD: ({ context }) => resourceAnswer(context),
    },
  },
});

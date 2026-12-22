import { createFileRoute } from "@tanstack/react-router";
import { resourceAnswer } from "@/routes/-resources.ts";

// The page's components alone, as Statuspage's components.json has them, of the page at the bare host: the default page, or a custom domain's.
export const Route = createFileRoute("/api/v2/components.json")({
  server: {
    handlers: {
      GET: ({ context }) => resourceAnswer(context),
      HEAD: ({ context }) => resourceAnswer(context),
    },
  },
});

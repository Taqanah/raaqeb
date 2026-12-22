import { createFileRoute } from "@tanstack/react-router";
import { resourceAnswer } from "@/routes/-resources.ts";

// The page's components alone, as Statuspage's components.json has them, at /status/<slug>, with no locale prefix.
export const Route = createFileRoute("/status/$slug/api/v2/components.json")({
  server: {
    handlers: {
      GET: ({ context }) => resourceAnswer(context),
      HEAD: ({ context }) => resourceAnswer(context),
    },
  },
});

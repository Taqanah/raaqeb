import { createFileRoute } from "@tanstack/react-router";
import { resourceAnswer } from "@/routes/-resources.ts";

// The page's status alone, as Statuspage's status.json has it, at /status/<slug>, with no locale prefix.
export const Route = createFileRoute("/status/$slug/api/v2/status.json")({
  server: {
    handlers: {
      GET: ({ context }) => resourceAnswer(context),
      HEAD: ({ context }) => resourceAnswer(context),
    },
  },
});

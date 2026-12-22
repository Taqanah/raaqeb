import { createFileRoute } from "@tanstack/react-router";
import { ingestStart } from "@/routes/-heartbeat.ts";

// The address that says the job started, so its run is timed and one that never ends is noticed.
export const Route = createFileRoute("/api/heartbeat/$token/start")({
  server: {
    handlers: {
      GET: ({ context, params, request }) =>
        ingestStart(context.storage, params.token, request),
      HEAD: ({ context, params, request }) =>
        ingestStart(context.storage, params.token, request),
      POST: ({ context, params, request }) =>
        ingestStart(context.storage, params.token, request),
    },
  },
});

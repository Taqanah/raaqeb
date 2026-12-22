import { createFileRoute } from "@tanstack/react-router";
import { clientAddressHeader } from "@/server/boot/proxies.ts";
import { receiveAlertCall } from "@/server/monitors/webhook.ts";

// An external alert monitor's ingest: public, the token is the key, with the headers the monitor asks for.
export const Route = createFileRoute("/api/webhook/$token")({
  server: {
    handlers: {
      POST: ({ context, params, request }) =>
        receiveAlertCall(
          context,
          params.token,
          request,
          // The entry wrote the caller's address behind the trusted proxies into one header, overwriting whatever the client sent.
          request.headers.get(clientAddressHeader) ?? undefined
        ),
    },
  },
});

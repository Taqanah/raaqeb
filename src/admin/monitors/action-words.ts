import type { MessageId } from "@/shared/i18n/messages.ts";

/** What a command on monitors says when it did not go through, by the reason of the server's answer; nothing for a call that threw. */
export const actionWords = (reason: unknown): MessageId =>
  reason === "unavailable" ? "monitor_unavailable" : "app_action_failed";

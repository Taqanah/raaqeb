/** The draft a link carried into an incident form (shared/schemas/incident-link.ts): read once after mount, since the server never sees a fragment, and taken out of the address, so a reload or a shared address does not fill the form again. */
import { useEffect, useState } from "react";
import type { z } from "zod";
import type { MessageId } from "@/shared/i18n/messages.ts";
import {
  carriesDraft,
  draftOfFragment,
} from "@/shared/schemas/incident-link.ts";

/** Hands the form the input the link carried; answers what the form says of the link, nothing when it opened without one. */
export function useLinkedDraft<Input>(
  schema: z.ZodType<Input>,
  fill: (input: Input) => void
): MessageId | undefined {
  const [notice, setNotice] = useState<MessageId>();
  useEffect(() => {
    const { hash, pathname, search } = window.location;
    if (!carriesDraft(hash)) {
      return;
    }
    window.history.replaceState(window.history.state, "", pathname + search);
    try {
      const input = draftOfFragment(schema, hash);
      if (input !== undefined) {
        fill(input);
        setNotice("incident_drafted");
        return;
      }
    } catch {
      // A number the schema takes and no clock has, as the start of an incident.
    }
    setNotice("auth_reset_invalid_link");
  }, [fill, schema]);
  return notice;
}

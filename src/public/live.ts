/**
 * The refresh asks for the document itself and hands the answer to the loader: a loader that fails
 * swaps the view for a new copy, which empties a half-typed form and which no screen reader hears.
 */
import { rootRouteId, useMatch } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { createAhead, useLiveRefresh } from "@/shared/ui/use-live-refresh.ts";

/** A document this old is not the present: a healthy install makes a new one every five minutes. */
export const confirmedForMs = 10 * 60_000;

const ahead = createAhead<{
  readonly response: Response;
  readonly url: string;
}>();

const viewMatch = (match: { readonly routeId: string }) =>
  match.routeId !== rootRouteId;

export async function askDocument(url: string): Promise<Response> {
  const held = ahead.take();
  return held?.url === url
    ? held.response
    : await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
}

/** Judged by the answer's own clock, its `Date` or a shared cache's `Age`: the visitor's may be wrong. */
export function isOld(confirmedAt: string, answer: Headers): boolean {
  const answeredAt = Date.parse(answer.get("date") ?? "");
  return (
    answeredAt - Date.parse(confirmedAt) > confirmedForMs ||
    Number(answer.get("age")) * 1000 > confirmedForMs
  );
}

interface Shown {
  readonly confirmedAt: string;
  /** The install itself says it confirms nothing now, however new the document. */
  readonly unconfirmed?: boolean | undefined;
  readonly url: string;
}

/** `answer` is absent when the refresh failed. */
interface Refreshed {
  readonly answer?: Headers;
  readonly url: string;
}

/** Answers whether what the view shows is no longer confirmed: the last refresh failed, or its document was old or says so itself. */
export function useViewRefresh(shown?: Shown): boolean {
  // A document the loader could not read shows the view again from its last data.
  const unread = useMatch({
    select: (match) => match.status === "error",
    shouldThrow: false,
    strict: false,
  });
  const [last, setLast] = useState<Refreshed | undefined>(undefined);
  const [openedAt] = useState(shown?.confirmedAt);
  const url = shown?.url;
  const source = useMemo(
    () =>
      url === undefined
        ? undefined
        : {
            ahead,
            // Once the new document shows, so an old one replaced a moment later is never called old.
            landed: ({ response }: { readonly response: Response }) =>
              setLast({ answer: response.headers, url }),
            // Old by the visitor's clock alone, which only an answer can settle.
            overdue: () =>
              openedAt !== undefined &&
              Date.now() - Date.parse(openedAt) > confirmedForMs,
            read: async () => {
              const response = await askDocument(url).catch(() => undefined);
              // A not-found is the loader's to show.
              if (!(response && (response.ok || response.status === 404))) {
                setLast({ url });
                throw new Error("the view could not be read");
              }
              return { response, url };
            },
          },
    [openedAt, url]
  );
  useLiveRefresh({ filter: viewMatch, source });
  if (!shown || unread) {
    return unread === true;
  }
  if (shown.unconfirmed) {
    return true;
  }
  // A refresh of another view, before a link led here, says nothing of this one.
  if (last?.url !== shown.url) {
    return false;
  }
  return !last.answer || isOld(shown.confirmedAt, last.answer);
}

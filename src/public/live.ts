/**
 * The refresh asks for the document itself and hands the answer to the loader: a loader that fails
 * swaps the view for a new copy, which empties a half-typed form and which no screen reader hears.
 */
import { rootRouteId, useMatch, useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useState } from "react";

export const refreshPeriodMs = 60_000;

/** Two refreshes closer than this are one: a tab coming back fires both focus and visibility. */
const settleMs = 1000;

/** A document this old is not the present: a healthy install makes a new one every five minutes. */
export const confirmedForMs = 10 * 60_000;

let handed: { readonly response: Response; readonly url: string } | undefined;

export async function askDocument(url: string): Promise<Response> {
  const held = handed;
  handed = undefined;
  return held?.url === url
    ? held.response
    : await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(refreshPeriodMs / 2),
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
  readonly url: string;
}

/** `answer` is absent when the refresh failed. */
interface Refreshed {
  readonly answer?: Headers;
  readonly url: string;
}

/** Answers whether what the view shows is no longer confirmed: the last refresh failed, or its document was old. */
export function useLiveRefresh(shown?: Shown): boolean {
  const router = useRouter();
  // A document the loader could not read shows the view again from its last data.
  const unread = useMatch({
    select: (match) => match.status === "error",
    shouldThrow: false,
    strict: false,
  });
  const [last, setLast] = useState<Refreshed | undefined>(undefined);
  // `sync` waits for the loader, which has then taken the answer.
  const invalidate = () =>
    router.invalidate({
      filter: (match) => match.routeId !== rootRouteId,
      sync: true,
    });
  const refresh = useEffectEvent(async () => {
    if (shown) {
      const response = await askDocument(shown.url).catch(() => undefined);
      // A not-found is the loader's to show.
      if (!(response && (response.ok || response.status === 404))) {
        setLast({ url: shown.url });
        return;
      }
      handed = { response, url: shown.url };
      await invalidate();
      handed = undefined;
      // Once the new document shows, so an old one replaced a moment later is never called old.
      setLast({ answer: response.headers, url: shown.url });
    } else {
      await invalidate();
    }
  });
  const looksOld = useEffectEvent(
    () =>
      shown !== undefined &&
      Date.now() - Date.parse(shown.confirmedAt) > confirmedForMs
  );
  useEffect(() => {
    let asked = Date.now();
    const ask = () => {
      const now = Date.now();
      if (document.visibilityState !== "visible" || now - asked < settleMs) {
        return;
      }
      asked = now;
      refresh().catch(() => undefined);
    };
    // Old by the visitor's clock alone, which only an answer can settle.
    if (looksOld()) {
      refresh().catch(() => undefined);
    }
    const timer = setInterval(ask, refreshPeriodMs);
    window.addEventListener("focus", ask);
    document.addEventListener("visibilitychange", ask);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", ask);
      document.removeEventListener("visibilitychange", ask);
    };
  }, []);
  if (!shown || unread) {
    return unread === true;
  }
  // A refresh of another view, before a link led here, says nothing of this one.
  if (last?.url !== shown.url) {
    return false;
  }
  return !last.answer || isOld(shown.confirmedAt, last.answer);
}

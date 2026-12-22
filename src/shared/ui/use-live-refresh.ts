/**
 * The page reads itself again every period and when its tab comes back, never while hidden. One that
 * hands in its own read keeps what it shows when a refresh fails: the router hears of it only once
 * answered.
 */
import { isNotFound, isRedirect, useRouter } from "@tanstack/react-router";
import { useLayoutEffect } from "react";
import { z } from "zod";

/** A tab coming back fires both focus and visibility, and each switch of windows fires them again. */
const returnFloorMs = 5000;
/** As long as a read that reached no server is tried again (src/start.ts). */
const giveUpMs = 30_000;

/** A refresh's answer for the route's loader, in place of its own read. Given in an effect alone, so never on the server. */
export interface Ahead<Data> {
  readonly give: (data: Data | undefined) => void;
  readonly take: () => Data | undefined;
}

export function createAhead<Data>(): Ahead<Data> {
  let given: Data | undefined;
  return {
    give: (data) => {
      given = data;
    },
    take: () => {
      const taken = given;
      given = undefined;
      return taken;
    },
  };
}

const refreshes = new WeakSet<AbortSignal>();

/** Whether the read with this signal is a page's own refresh, which the router does not know of. */
export const isRefresh = (signal: AbortSignal): boolean =>
  refreshes.has(signal);

/** The one field it needs: a page left open over an upgrade asks a server that names more, or fewer. */
const databaseAway = z.object({ database: z.literal("unreachable") });

/** Whether the router should hear of the failure. The redirect to sign-in also answers a database that is away, so `/health` tells the two apart. */
async function settles(failure: unknown): Promise<boolean> {
  if (!isRedirect(failure)) {
    return isNotFound(failure);
  }
  const answer = await fetch("/health");
  return !databaseAway.safeParse(await answer.json().catch(() => undefined))
    .success;
}

export function useLiveRefresh<Data>({
  filter,
  periodMs = 60_000,
  source,
}: {
  /** Stable, as `source` is: a new one starts the period again. */
  readonly filter?: (match: { readonly routeId: string }) => boolean;
  readonly periodMs?: number;
  /** `read` throws when the page should keep what it shows. */
  readonly source?: {
    readonly ahead: Ahead<Data>;
    /** Called once the page shows the answer. */
    readonly landed?: (data: Data) => void;
    /** Whether the page asks as soon as it opens. */
    readonly overdue?: () => boolean;
    readonly read: (signal: AbortSignal) => Promise<Data>;
  };
}): void {
  const router = useRouter();
  // A layout effect ends with the commit that replaces the page, so no answer lands between the two.
  useLayoutEffect(() => {
    let last = Date.now();
    let reading: AbortController | undefined;
    const read = async (signal: AbortSignal) => {
      let data: Data | undefined;
      try {
        data = await source?.read(signal);
      } catch (failure) {
        if (!(await settles(failure))) {
          return;
        }
      }
      // The page a navigation is on its way to has a loader that would not take this one's answer.
      if (signal.aborted || router.state.status === "pending") {
        return;
      }
      source?.ahead.give(data);
      // `sync` waits for the loader, which has then taken the answer.
      await router.invalidate({ filter, sync: source?.landed !== undefined });
      if (source?.landed && data !== undefined) {
        source.ahead.take();
        source.landed(data);
      }
    };
    const start = () => {
      last = Date.now();
      reading?.abort();
      const own = new AbortController();
      refreshes.add(own.signal);
      reading = own;
      read(own.signal)
        .catch(() => undefined)
        .finally(() => {
          if (reading === own) {
            reading = undefined;
          }
        });
    };
    const refresh = (floorMs: number) => {
      const since = Date.now() - last;
      const waiting =
        reading || router.state.matches.some((match) => match.isFetching);
      if (
        document.visibilityState === "visible" &&
        since >= floorMs &&
        !(waiting && since < giveUpMs)
      ) {
        start();
      }
    };
    // An action's invalidate loads the same address: an answer asked for before it is older. The list's filter changes the address and reads nothing.
    const unsubscribe = router.subscribe("onBeforeLoad", ({ hrefChanged }) => {
      if (!hrefChanged) {
        reading?.abort();
      }
    });
    // A hidden tab asks too, so an old copy opened behind another tab is known as old when the visitor turns to it.
    if (source?.overdue?.()) {
      start();
    }
    const tick = () => refresh(0);
    const comeBack = () => refresh(returnFloorMs);
    const timer = setInterval(tick, periodMs);
    window.addEventListener("focus", comeBack);
    document.addEventListener("visibilitychange", comeBack);
    return () => {
      reading?.abort();
      unsubscribe();
      clearInterval(timer);
      window.removeEventListener("focus", comeBack);
      document.removeEventListener("visibilitychange", comeBack);
    };
  }, [filter, periodMs, router, source]);
}

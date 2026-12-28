import { type AnyRouter, isRedirect } from "@tanstack/react-router";
import {
  type CustomFetch,
  createCsrfMiddleware,
  createMiddleware,
  createStart,
  getRouterInstance,
} from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import {
  bodyItemsMax,
  entriesIn,
  jsonOf,
  sendsFormKinds,
  serverFunctions,
} from "@/server/body.ts";
import { error as logError, loggedPath, reasonOf } from "@/server/log.ts";
import { isDatabaseAway, saysDatabaseAway } from "@/shared/api/health.ts";
import { isPageHeld, type Stop, Stopped } from "@/shared/ui/held-page.ts";
import { isRefresh } from "@/shared/ui/use-live-refresh.ts";

// A custom createStart() drops Start's default CSRF middleware, so it is
// re-added here for server functions and pinned by e2e/csrf.spec.ts.
const csrf = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

const unknownFunction =
  /^Server function (?:info not found for |not accessible from client: )/;

/** A 404 no cache keeps: a build after this one may have the function. */
const notFound = () =>
  new Response("Not Found", {
    headers: { "cache-control": "no-store" },
    status: 404,
  });

/** The answer for an error that escaped Start's handler: 404 for a function this build has not, else the 500 Start answers. */
export function answerTo(message: string): Response {
  return unknownFunction.test(message)
    ? notFound()
    : Response.json(
        { message: "HTTPError", status: 500, unhandled: true },
        { status: 500 }
      );
}

/** The 404 for a server function's address with no function's name in it: every id holds `--` (scripts/server-function-id.ts). Start fails on an empty name before any middleware, and finds an id by plain property, so `constructor` would pass for one. */
export function unnamedFunction(pathname: string): Response | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Start refuses an address it cannot decode.
    return;
  }
  const [, base, name] = decoded.split("/");
  return base === "_serverFn" && name !== undefined && !name.includes("--")
    ? notFound()
    : undefined;
}

// Start writes an error that escapes the handler as a multi-line stack with the
// install's paths; caught here, it is one line and a plain answer. First, so it covers the CSRF check too.
const escaped = createMiddleware().server(async ({ next, request }) => {
  try {
    return await next();
  } catch (thrown) {
    // A client that left gets no answer and no line; Start ends the request with the signal's reason.
    if (request.signal.aborted) {
      throw thrown;
    }
    const message = thrown instanceof Error ? reasonOf(thrown) : String(thrown);
    logError(
      `the request ${request.method} ${loggedPath(request.url)} failed: ${message}`
    );
    return answerTo(message);
  }
});

/** The most items a function call's JSON holds, and the most entries its schema then reads: Start writes each value as an object with its kind, which takes up to five, so it allows what the management API's bodies may hold. */
const callItemsMax = 5 * bodyItemsMax;

/** The status a server function call is refused with before Start parses its payload, or nothing: Start parses it whole whoever sent it, and logs a failure as a stack trace with the install's paths. */
export async function refusedPayload(
  request: Request
): Promise<400 | 413 | undefined> {
  const type = request.headers.get("content-type") ?? "";
  // The forms first, as Start does. Raaqeb posts one only to upload an image, with no context for Start to parse.
  if (
    type.includes("application/x-www-form-urlencoded") ||
    (type.includes("multipart/form-data") &&
      (await request.clone().text()).includes("__TSS_CONTEXT"))
  ) {
    return 400;
  }
  let payload: string | null = null;
  if (request.method === "GET") {
    payload = new URL(request.url).searchParams.get("payload") || null;
  } else if (type.includes("application/json")) {
    // ponytail: the body is parsed twice, here and by Start; the entry caps it at 64 KiB for a stranger, at 8 MiB for a session.
    payload = await request.clone().text();
  }
  const read = payload === null ? undefined : jsonOf(payload, callItemsMax);
  if (!read) {
    return;
  }
  if (!read.ok) {
    return read.reason === "malformed" ? 400 : 413;
  }
  return sendsFormKinds(read.body) ? undefined : 400;
}

// After the CSRF check, so a forged call is still a 403.
const refused = createMiddleware().server(
  async ({ handlerType, next, request }) => {
    const status =
      handlerType === "serverFn" ? await refusedPayload(request) : undefined;
    return status
      ? new Response(status === 400 ? "Bad Request" : "Payload Too Large", {
          status,
        })
      : await next();
  }
);

/** Whether a server function runs for a call to its own address, not for the management API or a page. */
export const isCall = (url: string): boolean =>
  new URL(url).pathname.startsWith(serverFunctions);

/** The longest message an error answers a server function call with. */
const messageMax = 4096;

/** What a server function answers, or the error it throws with the message cut short: Start writes every fault a schema found into it, and no form reads them. The management API's calls keep theirs whole, since it names the faults it answers. */
export async function shortened<Answer>(
  run: () => Answer | Promise<Answer>,
  url: string
): Promise<Answer> {
  try {
    return await run();
  } catch (thrown) {
    if (thrown instanceof Error && isCall(url)) {
      thrown.message = thrown.message.slice(0, messageMax);
    }
    throw thrown;
  }
}

// Runs for every server function, once its call is decoded and before its own validator reads it.
const bounded = createMiddleware({ type: "function" }).server(
  async ({ data, next }) => {
    const { url } = getRequest();
    // Counted here and not in the JSON, where one object may be named many times and only Start knows which.
    if (isCall(url) && entriesIn(data, callItemsMax) > callItemsMax) {
      throw new Response("Payload Too Large", { status: 413 });
    }
    return await shortened(() => next(), url);
  }
);

/** Why the guard sent a call to this page (sessionOf in src/routes/-admin.ts); nothing for a page it never names. */
async function stopOf(to: unknown): Promise<Stop | undefined> {
  switch (to) {
    case "/sign-in": {
      const away = await isDatabaseAway().catch(() => undefined);
      if (away === undefined) {
        return "unanswered";
      }
      return away ? "database" : "signed_out";
    }
    case "/admin/settings/sign-in":
      return "second_step";
    case "/admin":
      return "role";
    default:
  }
}

/** What stopped a call that threw. An error a server function throws is answered 200, so `reloadingFetch` cannot tell it from an answer; from another build it is the update. */
async function stopIn(thrown: unknown): Promise<Stop | undefined> {
  if (isRedirect(thrown)) {
    return await stopOf(thrown.options.to);
  }
  if (saysDatabaseAway(thrown)) {
    return "database";
  }
  return build !== undefined && served !== build ? "updated" : undefined;
}

/** Whether a read answered that the database is away, by its reason or with nothing: its page then drops the form. */
function saysAway(answer: object): boolean {
  // Start's type for the answer leaves the result out.
  const result: unknown = Reflect.get(answer, "result");
  return (
    result === undefined ||
    (typeof result === "object" &&
      result !== null &&
      "reason" in result &&
      result.reason === "unavailable")
  );
}

/**
 * A save never takes the operator off the page: what went wrong is said beside Save, and leaving is
 * theirs to choose. So while a page holds what nobody stored, no answer moves or reloads it
 * (`reloadingFetch` too); a read made for a page, which carries a signal, is dropped as they leave.
 */
const staying = createMiddleware({ type: "function" }).client(
  async ({ method, next, signal }) => {
    try {
      const answer = await next();
      if (method === "GET" && signal && isPageHeld() && saysAway(answer)) {
        await untilPageWaits(signal);
      }
      return answer;
    } catch (thrown) {
      if (method === "GET" && signal) {
        if (isPageHeld()) {
          await untilPageWaits(signal);
        }
        throw thrown;
      }
      const stop = isPageHeld() ? await stopIn(thrown) : undefined;
      throw stop === undefined ? thrown : new Stopped(stop, { cause: thrown });
    }
  }
);

// This build's id, which vite.config.ts makes new on every build; a run from the source tree has none.
declare const __RAAQEB_BUILD__: string | undefined;
const build =
  typeof __RAAQEB_BUILD__ === "string" ? __RAAQEB_BUILD__ : undefined;

/** The header naming the server's build on every server function's answer. */
export const buildHeader = "x-raaqeb-build";

/** The build the server last named; this tab's own until it names another. */
let served = build;

/** Where a tab remembers the server's build it last reloaded for. */
const reloadedFor = "raaqeb:reloaded-for";

/** Where a tab remembers its own build it last reloaded away from after a failed chunk. */
const chunkReloadedFrom = "raaqeb:chunk-reloaded-from";

/** True once per build under `key`, so a build that still fails after the reload cannot loop the tab. */
function once(
  key: string,
  id: string,
  storage: Pick<Storage, "getItem" | "setItem">
): boolean {
  if (storage.getItem(key) === id) {
    return false;
  }
  storage.setItem(key, id);
  return true;
}

/**
 * Whether a tab running the build `own` reloads after a chunk failed to load:
 * once per build of the tab, since the failure does not say which build the
 * server runs, and a network failure looks the same.
 */
export function reloadOnce(
  own: string | undefined,
  storage: Pick<Storage, "getItem" | "setItem">
): boolean {
  return own !== undefined && once(chunkReloadedFrom, own, storage);
}

/** The waits before each retry of a read that reached no server: about 30 seconds in all, a deploy's restart. */
const retryPausesMs = [1000, 2000, 4000, 8000, 15_000];

/** Waits `ms` milliseconds on the tab's own clock, or rejects at once when `signal` fires. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true }
    );
  });
}

/** The response, unless it is a failure in JSON that Start did not write: its client would hand that to the caller as an answer, with no reason a form could word. */
function worded(response: Response): Response {
  if (
    response.status >= 500 &&
    response.headers.get("content-type")?.includes("json") &&
    !response.headers.has("x-tss-serialized")
  ) {
    throw new Error(`the server failed: ${response.status}`);
  }
  return response;
}

/**
 * The server functions' fetch: an answer that failed on another build reloads
 * the page once per server build instead of reaching the caller, whose
 * function id or chunks that build may no longer have. A successful
 * answer always reaches the caller: function ids hold across builds, so an
 * old tab's save may succeed, and reloading would lose it.
 *
 * A read (GET) that reached no server, a failed connection or a failed answer
 * naming no build, as from a proxy in front of a restarting server, is tried
 * again after each of the pauses, then handed to the caller. A write
 * is never tried again, so no save applies twice, nor is a read whose caller
 * left: a route loader hands in its abort signal, which the router fires
 * when a later load replaces it. A tab with no build of its own cannot tell
 * the server's failure from a proxy's, so it never retries.
 */
export function reloadingFetch(
  own: string | undefined,
  storage: Pick<Storage, "getItem" | "setItem">,
  reload: () => void,
  base: CustomFetch = fetch,
  wait: (ms: number, signal?: AbortSignal) => Promise<void> = pause,
  awaited: (signal: AbortSignal) => Promise<void> = () => Promise.resolve()
): CustomFetch {
  const judged = async (
    response: Response,
    init: RequestInit | undefined
  ): Promise<Response> => {
    const sent = response.headers.get(buildHeader);
    served = sent ?? served;
    if (response.ok || own === undefined || sent === null || sent === own) {
      return worded(response);
    }
    if (isPageHeld() && !(init?.method === "GET" && init.signal)) {
      throw new Stopped("updated");
    }
    // Only a read made for a page carries a signal: a component that reads waits for its answer.
    if (init?.signal) {
      await awaited(init.signal);
    }
    if (!once(reloadedFor, sent, storage)) {
      return worded(response);
    }
    reload();
    // The page is going away; the caller never renders the other build's answer.
    return await new Promise<never>(() => undefined);
  };
  return async (input, init) => {
    const pauses =
      own !== undefined && init?.method === "GET" ? retryPausesMs : [];
    for (const ms of pauses) {
      // biome-ignore lint/performance/noAwaitInLoops: each attempt waits for the one before it
      const response = await base(input, init).catch((thrown: unknown) => {
        // A caller that left, as a superseded load does, wants no answer and no retry.
        if (init?.signal?.aborted) {
          throw thrown;
        }
        return null;
      });
      if (response && (response.ok || response.headers.has(buildHeader))) {
        return await judged(response, init);
      }
      // Nor after a failed answer.
      init?.signal?.throwIfAborted();
      await wait(ms, init?.signal ?? undefined);
    }
    return await judged(await base(input, init), init);
  };
}

// First, so the 404 for a function id this build lacks names the build too.
const stamped = createMiddleware().server(async ({ handlerType, next }) => {
  const result = await next();
  if (handlerType === "serverFn" && build !== undefined) {
    result.response.headers.set(buildHeader, build);
  }
  return result;
});

// Read on use, never on load: a browser that blocks storage throws on the read.
const tabStorage: Pick<Storage, "getItem" | "setItem"> = {
  getItem: (key) => sessionStorage.getItem(key),
  setItem: (key, value) => sessionStorage.setItem(key, value),
};

/** The tab's router; none while the page's first code still loads. Typed by hand, since the router's own type is made from this file's. */
const routerNow = async (): Promise<AnyRouter | undefined> =>
  await getRouterInstance();

/**
 * Resolves once a page waits for the read with this signal: at once for the page on screen or the one
 * a click opens; at the next click for a link the mouse only passed over, and for the page on screen
 * once it holds typed text, when it rejects. Until then the router keeps what it shows.
 */
export function pageWaits(
  router: Pick<AnyRouter, "invalidate" | "state" | "subscribe"> | undefined,
  signal: AbortSignal
): Promise<void> {
  const waits = ({ state }: Pick<AnyRouter, "state">) =>
    isPageHeld()
      ? state.location.pathname !== state.resolvedLocation?.pathname
      : state.status === "pending" ||
        state.matches.some((match) => match.isFetching) ||
        isRefresh(signal);
  if (!router || waits(router)) {
    return Promise.resolve();
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  const held = isPageHeld();
  return new Promise((resolve, reject) => {
    const leave = () => {
      stop();
      signal.removeEventListener("abort", drop);
    };
    const drop = () => {
      leave();
      reject(signal.reason);
    };
    // A filter changes the address too, and leaves the page where it is.
    const stop = router.subscribe("onBeforeLoad", ({ pathChanged }) => {
      if (!pathChanged) {
        return;
      }
      leave();
      if (held) {
        // The router hands the next page the reads both share, so it would be shown this answer.
        reject(new DOMException("the page was left", "AbortError"));
        router.invalidate().catch(() => undefined);
      } else {
        resolve();
      }
    });
    signal.addEventListener("abort", drop);
  });
}

// A route chunk this build no longer serves fails its import, which Vite's preload helper announces.
if (typeof window !== "undefined") {
  window.addEventListener("vite:preloadError", async () => {
    const state = (await routerNow())?.state;
    const leaving =
      !state || state.location.href !== state.resolvedLocation?.href;
    if (leaving && reloadOnce(build, tabStorage)) {
      window.location.reload();
    }
  });
}

const untilPageWaits = async (signal: AbortSignal): Promise<void> =>
  await pageWaits(await routerNow(), signal);

export const startInstance = createStart(() => ({
  functionMiddleware: [staying, bounded],
  requestMiddleware: [stamped, escaped, csrf, refused],
  serverFns: {
    fetch: reloadingFetch(
      build,
      tabStorage,
      () => window.location.reload(),
      undefined,
      undefined,
      untilPageWaits
    ),
  },
}));

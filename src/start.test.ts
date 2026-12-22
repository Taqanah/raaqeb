import { describe, expect, mock, test } from "bun:test";
import type { CustomFetch } from "@tanstack/react-start";
import { holdPage, Stopped } from "@/shared/ui/held-page.ts";
import {
  answerTo,
  buildHeader,
  pageWaits,
  refusedPayload,
  reloadingFetch,
  reloadOnce,
  shortened,
  unnamedFunction,
} from "./start.ts";

/** sessionStorage's two calls over a Map, which outlives a reload as the tab's own does. */
function tabStorage(): Pick<Storage, "getItem" | "setItem"> {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
  };
}

/** A server answering every server function call with the status given and the build it names, or none. */
function serverOf(build: string | undefined, status: number) {
  return () =>
    Promise.resolve(
      new Response("{}", {
        headers: build === undefined ? {} : { [buildHeader]: build },
        status,
      })
    );
}

/** What the caller gets within a few milliseconds: the answer, or nothing while the page reloads. */
async function settled(answer: Promise<Response>): Promise<Response | "held"> {
  return await Promise.race([
    answer,
    Bun.sleep(20).then(() => "held" as const),
  ]);
}

/** Why the call was stopped, or nothing for any other end. */
const stopIn = (call: Promise<unknown>) =>
  call.then(
    () => undefined,
    (thrown: unknown) => (thrown instanceof Stopped ? thrown.stop : undefined)
  );

describe("an answer from a server function", () => {
  test("that failed on this tab's build reaches the caller and reloads nothing", async () => {
    const reload = mock(() => undefined);
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      reload,
      serverOf("b1", 500)
    );
    const answer = await settled(call("/_serverFn/x"));
    expect(answer).toBeInstanceOf(Response);
    expect(reload).toHaveBeenCalledTimes(0);
  });

  test("that failed naming no build reaches the caller and reloads nothing", async () => {
    const reload = mock(() => undefined);
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      reload,
      serverOf(undefined, 500)
    );
    const answer = await settled(call("/_serverFn/x"));
    expect(answer).toBeInstanceOf(Response);
    expect(reload).toHaveBeenCalledTimes(0);
  });

  test("that failed naming no build after a reload for another build reaches the caller", async () => {
    const storage = tabStorage();
    const reload = mock(() => undefined);
    const first = reloadingFetch("b1", storage, reload, serverOf("b2", 500));
    await settled(first("/_serverFn/x"));
    const unnamed = reloadingFetch(
      "b1",
      storage,
      reload,
      serverOf(undefined, 500)
    );
    expect(await settled(unnamed("/_serverFn/x"))).toBeInstanceOf(Response);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("that succeeded on another build reaches the caller unchanged and reloads nothing, so a save is never lost", async () => {
    const reload = mock(() => undefined);
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      reload,
      serverOf("b2", 200)
    );
    const answer = await settled(call("/_serverFn/x"));
    expect(answer).toBeInstanceOf(Response);
    expect(answer instanceof Response && answer.status).toBe(200);
    expect(reload).toHaveBeenCalledTimes(0);
  });

  test("that failed on another build reloads the page and is held from the caller", async () => {
    const reload = mock(() => undefined);
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      reload,
      serverOf("b2", 500)
    );
    expect(await settled(call("/_serverFn/x"))).toBe("held");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("that failed on another build after a reload for that build reaches the caller, so the tab never loops", async () => {
    const storage = tabStorage();
    const reload = mock(() => undefined);
    // The reload brought back the old build, as a cache still serving it would.
    const first = reloadingFetch("b1", storage, reload, serverOf("b2", 500));
    await settled(first("/_serverFn/x"));
    const afterReload = reloadingFetch(
      "b1",
      storage,
      reload,
      serverOf("b2", 500)
    );
    const answer = await settled(afterReload("/_serverFn/x"));
    expect(answer).toBeInstanceOf(Response);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("that failed on a later deploy reloads again, though the reload for the deploy before brought back the old build", async () => {
    const storage = tabStorage();
    const reload = mock(() => undefined);
    const first = reloadingFetch("b1", storage, reload, serverOf("b2", 500));
    await settled(first("/_serverFn/x"));
    const later = reloadingFetch("b1", storage, reload, serverOf("b3", 500));
    expect(await settled(later("/_serverFn/x"))).toBe("held");
    expect(reload).toHaveBeenCalledTimes(2);
  });

  test("that failed on another build reloads a tab whose chunk reload went to a network blip on its own build", async () => {
    const storage = tabStorage();
    const reload = mock(() => undefined);
    expect(reloadOnce("b1", storage)).toBe(true);
    const call = reloadingFetch("b1", storage, reload, serverOf("b2", 500));
    expect(await settled(call("/_serverFn/x"))).toBe("held");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("that failed in a tab with no build of its own, as under the source tree, reaches the caller", async () => {
    const reload = mock(() => undefined);
    const call = reloadingFetch(
      undefined,
      tabStorage(),
      reload,
      serverOf("b2", 500)
    );
    const answer = await settled(call("/_serverFn/x"));
    expect(answer).toBeInstanceOf(Response);
    expect(reload).toHaveBeenCalledTimes(0);
  });
});

/** A failed answer from a proxy in front of a server that is restarting: no build named. */
function proxyFailed(): Response {
  return new Response("Bad Gateway", { status: 502 });
}

/** An answer from the server running `build`, with `status`. */
function answered(build: string, status: number): Response {
  return new Response("{}", { headers: { [buildHeader]: build }, status });
}

/**
 * A server whose attempts go as listed: "down" is a connection that fails,
 * as during a restart; the last entry answers every attempt after it. It
 * counts the attempts and records each wait between them.
 */
function restarting(...attempts: (Response | "down")[]) {
  const record = { pauses: [] as number[], tries: 0 };
  const base: CustomFetch = () => {
    const attempt = attempts[Math.min(record.tries, attempts.length - 1)];
    record.tries += 1;
    return attempt === undefined || attempt === "down"
      ? Promise.reject(new TypeError("Failed to fetch"))
      : Promise.resolve(attempt.clone());
  };
  const wait = (ms: number) => {
    record.pauses.push(ms);
    return Promise.resolve();
  };
  return { base, record, wait };
}

const read = { method: "GET" } as const;
const write = { method: "POST" } as const;

describe("a read from a server function that reached no server", () => {
  test("is tried again after 1, 2, 4 and 8 seconds and reaches the caller once the server answers", async () => {
    const server = restarting(
      "down",
      "down",
      "down",
      "down",
      answered("b1", 200)
    );
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      mock(() => undefined),
      server.base,
      server.wait
    );
    const answer = await call("/_serverFn/x", read);
    expect(answer.status).toBe(200);
    expect(server.record.tries).toBe(5);
    expect(server.record.pauses).toEqual([1000, 2000, 4000, 8000]);
  });

  test("that failed naming no build is tried again, as a proxy answers for a server that is restarting", async () => {
    const server = restarting(proxyFailed(), answered("b1", 200));
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      mock(() => undefined),
      server.base,
      server.wait
    );
    expect((await call("/_serverFn/x", read)).status).toBe(200);
    expect(server.record.tries).toBe(2);
    expect(server.record.pauses).toEqual([1000]);
  });

  test("still reaching none after about 30 seconds hands the failed connection to the caller", async () => {
    const server = restarting("down");
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      mock(() => undefined),
      server.base,
      server.wait
    );
    await expect(call("/_serverFn/x", read)).rejects.toThrow("Failed to fetch");
    expect(server.record.tries).toBe(6);
    expect(server.record.pauses).toEqual([1000, 2000, 4000, 8000, 15_000]);
  });

  test("still failing naming no build after about 30 seconds hands that answer to the caller", async () => {
    const server = restarting(proxyFailed());
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      mock(() => undefined),
      server.base,
      server.wait
    );
    expect((await call("/_serverFn/x", read)).status).toBe(502);
    expect(server.record.tries).toBe(6);
  });

  test("that reaches the new build failing reloads the page, as after any other deploy", async () => {
    const reload = mock(() => undefined);
    const server = restarting("down", answered("b2", 500));
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      reload,
      server.base,
      server.wait
    );
    expect(await settled(call("/_serverFn/x", read))).toBe("held");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("answered successfully naming no build reaches the caller at once", async () => {
    const server = restarting(new Response("{}", { status: 200 }));
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      mock(() => undefined),
      server.base,
      server.wait
    );
    expect((await call("/_serverFn/x", read)).status).toBe(200);
    expect(server.record.tries).toBe(1);
  });

  test("that failed on this tab's build is not tried again: the server answered", async () => {
    const server = restarting(answered("b1", 500), answered("b1", 200));
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      mock(() => undefined),
      server.base,
      server.wait
    );
    expect((await call("/_serverFn/x", read)).status).toBe(500);
    expect(server.record.tries).toBe(1);
  });

  test("the caller abandoned is not tried again", async () => {
    const server = restarting("down", answered("b1", 200));
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      mock(() => undefined),
      server.base,
      server.wait
    );
    const left = new AbortController();
    left.abort();
    await expect(
      call("/_serverFn/x", { ...read, signal: left.signal })
    ).rejects.toThrow("Failed to fetch");
    expect(server.record.tries).toBe(1);
  });

  test("whose caller leaves during a wait is handed back at once, not after the wait", async () => {
    const server = restarting("down");
    // The tab's own wait, 1 second before the first retry.
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      mock(() => undefined),
      server.base
    );
    const left = new AbortController();
    const answer = call("/_serverFn/x", { ...read, signal: left.signal }).then(
      () => "answered",
      () => "handed back"
    );
    await Bun.sleep(10);
    left.abort();
    expect(
      await Promise.race([answer, Bun.sleep(300).then(() => "waiting")])
    ).toBe("handed back");
    expect(server.record.tries).toBe(1);
  });

  test("that failed naming no build after its caller left is not tried again", async () => {
    const server = restarting(proxyFailed(), answered("b1", 200));
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      mock(() => undefined),
      server.base,
      server.wait
    );
    const left = new AbortController();
    left.abort();
    await expect(
      call("/_serverFn/x", { ...read, signal: left.signal })
    ).rejects.toThrow();
    expect(server.record.tries).toBe(1);
    expect(server.record.pauses).toEqual([]);
  });

  test("in a tab with no build of its own, as under the source tree, is not tried again", async () => {
    const server = restarting("down", answered("b1", 200));
    const call = reloadingFetch(
      undefined,
      tabStorage(),
      mock(() => undefined),
      server.base,
      server.wait
    );
    await expect(call("/_serverFn/x", read)).rejects.toThrow("Failed to fetch");
    expect(server.record.tries).toBe(1);
  });
});

describe("a write from a server function that reached no server", () => {
  test("is never tried again, so no save applies twice", async () => {
    const server = restarting("down", answered("b1", 200));
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      mock(() => undefined),
      server.base,
      server.wait
    );
    await expect(call("/_serverFn/x", write)).rejects.toThrow(
      "Failed to fetch"
    );
    expect(server.record.tries).toBe(1);
  });

  test("that failed naming no build is never tried again", async () => {
    const server = restarting(proxyFailed(), answered("b1", 200));
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      mock(() => undefined),
      server.base,
      server.wait
    );
    expect((await call("/_serverFn/x", write)).status).toBe(502);
    expect(server.record.tries).toBe(1);
  });
});

describe("a write that fails on another build", () => {
  const written = async (reload: () => void) =>
    await settled(
      reloadingFetch(
        "b1",
        tabStorage(),
        reload,
        serverOf("b2", 404)
      )("/_serverFn/x", write)
    );

  test("with nothing unsaved on the page: the tab reloads", async () => {
    const reload = mock(() => undefined);
    expect(await written(reload)).toBe("held");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("with something unsaved: the page stays, and the call throws why", async () => {
    const release = holdPage();
    try {
      const reload = mock(() => undefined);
      expect(await stopIn(written(reload))).toBe("updated");
      expect(reload).toHaveBeenCalledTimes(0);
    } finally {
      release();
    }
  });
});

test("a read that fails on another build with something unsaved: only one made for a page reloads the tab", async () => {
  const release = holdPage();
  try {
    const reload = mock(() => undefined);
    const call = reloadingFetch(
      "b1",
      tabStorage(),
      reload,
      serverOf("b2", 404)
    );
    expect(await stopIn(settled(call("/_serverFn/x", read)))).toBe("updated");
    expect(reload).toHaveBeenCalledTimes(0);
    const { signal } = new AbortController();
    expect(await settled(call("/_serverFn/x", { ...read, signal }))).toBe(
      "held"
    );
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    release();
  }
});

test("an error that escapes the handler: the call throws, never answers with its JSON", async () => {
  const call = reloadingFetch(
    undefined,
    tabStorage(),
    () => undefined,
    () => Promise.resolve(answerTo("the handler failed"))
  );
  const thrown = await call("/_serverFn/x", write).catch(
    (failure: unknown) => failure
  );
  expect(thrown).toBeInstanceOf(Error);
  expect(thrown).not.toBeInstanceOf(Stopped);
});

describe("a read made for a page that fails on another build", () => {
  type Listener = (event: { readonly pathChanged: boolean }) => void;
  /** A router with nothing on its way, which a test moves by hand. */
  const routerAt = (
    state: { status?: string; fetching?: boolean; to?: string } = {}
  ) => {
    const listeners = new Set<Listener>();
    const invalidate = mock(() => Promise.resolve());
    const router = {
      invalidate,
      state: {
        location: { pathname: state.to ?? "/here" },
        matches: [{ isFetching: state.fetching ? "loader" : false }],
        resolvedLocation: { pathname: "/here" },
        status: state.status ?? "idle",
      },
      subscribe: (_: string, listener: Listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as NonNullable<Parameters<typeof pageWaits>[0]>;
    const go = (pathChanged: boolean) => {
      for (const listener of listeners) {
        listener({ pathChanged });
      }
    };
    return { go, invalidate, listeners, router };
  };
  const outcomeOf = async (waiting: Promise<void>) =>
    await Promise.race([
      waiting.then(
        () => "resolved",
        () => "released"
      ),
      Bun.sleep(5).then(() => "waiting"),
    ]);

  test.each([
    ["with a click on its way", routerAt({ status: "pending" }).router],
    ["with the page on screen reading", routerAt({ fetching: true }).router],
    ["before the router runs", undefined],
  ])("%s: the page waits for it", async (_, router) => {
    const { signal } = new AbortController();
    expect(await outcomeOf(pageWaits(router, signal))).toBe("resolved");
  });

  test("under the mouse: a filter keeps it waiting, and a click to another page ends the wait", async () => {
    const { go, invalidate, listeners, router } = routerAt();
    const waiting = pageWaits(router, new AbortController().signal);
    go(false);
    expect(await outcomeOf(waiting)).toBe("waiting");
    go(true);
    expect(await outcomeOf(waiting)).toBe("resolved");
    expect(invalidate).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  test("of the page on screen, with typed text: it waits for the operator to leave, then is asked again", async () => {
    const release = holdPage();
    try {
      const { go, invalidate, router } = routerAt({
        fetching: true,
        status: "pending",
      });
      const waiting = pageWaits(router, new AbortController().signal);
      go(false);
      expect(await outcomeOf(waiting)).toBe("waiting");
      expect(invalidate).not.toHaveBeenCalled();
      go(true);
      expect(await outcomeOf(waiting)).toBe("released");
      expect(invalidate).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  test("of a page on its way, from one that holds typed text: it is waited for", async () => {
    const release = holdPage();
    try {
      const { router } = routerAt({ status: "pending", to: "/there" });
      const { signal } = new AbortController();
      expect(await outcomeOf(pageWaits(router, signal))).toBe("resolved");
    } finally {
      release();
    }
  });

  test("no longer wanted: its wait is released and leaves nothing behind", async () => {
    const { listeners, router } = routerAt();
    const caller = new AbortController();
    const waiting = pageWaits(router, caller.signal);
    expect(listeners.size).toBe(1);
    caller.abort();
    expect(await outcomeOf(waiting)).toBe("released");
    expect(listeners.size).toBe(0);
  });
});

describe("a reload for a chunk that failed to load", () => {
  test("happens once per build of the tab", () => {
    const storage = tabStorage();
    expect(reloadOnce("b1", storage)).toBe(true);
    expect(reloadOnce("b1", storage)).toBe(false);
  });

  test("happens again in the next build, as after a second deploy", () => {
    const storage = tabStorage();
    expect(reloadOnce("b1", storage)).toBe(true);
    expect(reloadOnce("b2", storage)).toBe(true);
    expect(reloadOnce("b2", storage)).toBe(false);
  });

  test("happens in a tab that reloaded for the server's build and now runs it", async () => {
    const storage = tabStorage();
    const call = reloadingFetch(
      "b1",
      storage,
      mock(() => undefined),
      serverOf("b2", 500)
    );
    await settled(call("/_serverFn/x"));
    expect(reloadOnce("b2", storage)).toBe(true);
  });

  test("never happens in a tab with no build of its own", () => {
    expect(reloadOnce(undefined, tabStorage())).toBe(false);
  });
});

test("an error thrown to a function call is cut short, and one the management API reads is whole", async () => {
  const fails = () => Promise.reject(new Error("fault ".repeat(10_000)));
  const messageAt = (path: string) =>
    shortened(fails, `http://h${path}`).catch(
      (thrown: Error) => thrown.message
    );
  expect(await messageAt("/_serverFn/routes.-pages--savePageFn")).toHaveLength(
    4096
  );
  expect(await messageAt("/api/v1/status-pages/a")).toHaveLength(60_000);
});

describe("a server function call's payload", () => {
  const url = "http://h/_serverFn/routes.-admin--readSession";
  const post = (body: string, type = "application/json") =>
    new Request(url, {
      body,
      headers: { "content-type": type },
      method: "POST",
    });
  const form = "multipart/form-data; boundary=x";
  const part = (name: string) =>
    `--x\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n[]\r\n--x--\r\n`;

  test("JSON that does not parse is refused, in a body or in the query", async () => {
    expect(await refusedPayload(post("{bad"))).toBe(400);
    expect(await refusedPayload(new Request(`${url}?payload=%7Bbad`))).toBe(
      400
    );
  });

  test("JSON that parses is not, and the body stays readable for the handler", async () => {
    const request = post('{"data":1}');
    expect(await refusedPayload(request)).toBeUndefined();
    expect(await request.json()).toEqual({ data: 1 });
    expect(
      await refusedPayload(new Request(`${url}?payload=%7B%22data%22%3A1%7D`))
    ).toBeUndefined();
  });

  test("a JSON body that is empty is refused too, as Start would fail to parse it", async () => {
    expect(await refusedPayload(post(""))).toBe(400);
  });

  test("a call with no payload, or a form body, is not", async () => {
    expect(await refusedPayload(new Request(url))).toBeUndefined();
    expect(await refusedPayload(post(part("id"), form))).toBeUndefined();
  });

  test("JSON of more values than any form sends is too large, and ten thousand ids at once are not", async () => {
    // A list of texts as Start's client writes it.
    const ids = (count: number) =>
      post(
        JSON.stringify({ a: new Array(count).fill({ s: "a", t: 1 }), t: 9 })
      );
    expect(await refusedPayload(ids(10_000))).toBeUndefined();
    expect(await refusedPayload(ids(200_000))).toBe(413);
  });

  const wrapped = (value: object) =>
    post(JSON.stringify({ f: 63, m: [], t: { a: [value], i: 0, t: 9 } }));

  test.each<[string, object]>([
    ["a text as an object", { f: { s: "a", t: 1 }, i: 1, t: 21 }],
    ["bytes", { i: 1, s: "AAAA", t: 19 }],
    [
      "a view of bytes",
      {
        b: 0,
        c: "Uint8Array",
        f: { i: 2, s: "AAAA", t: 19 },
        i: 1,
        l: 3,
        t: 15,
      },
    ],
    ["a set", { a: [{ s: 1, t: 0 }], i: 1, t: 7 }],
    ["a map", { e: { k: [], v: [] }, i: 1, t: 8 }],
  ])(
    "%s, which no form sends, is refused: it may build more than its JSON holds",
    async (_, value) => {
      expect(await refusedPayload(wrapped(value))).toBe(400);
    }
  );

  test("numbers, texts, true, null, lists and objects are taken", async () => {
    const fields = {
      k: ["a", "b"],
      v: [
        { s: 1, t: 0 },
        { s: 2, t: 2 },
      ],
    };
    const objects = [10, 11].map((t) => ({ i: t, p: fields, t }));
    const taken = wrapped({ a: objects, i: 1, t: 9 });
    expect(await refusedPayload(taken)).toBeUndefined();
  });

  test("a payload in the query is read as a body is", async () => {
    const bytes = JSON.stringify({ t: { i: 0, s: "AAAA", t: 19 } });
    const query = `payload=${encodeURIComponent(bytes)}`;
    expect(await refusedPayload(new Request(`${url}?${query}`))).toBe(400);
  });

  test("a form Raaqeb never sends is refused before Start reads it: urlencoded fields, or a context", async () => {
    const fields = "application/x-www-form-urlencoded";
    expect(await refusedPayload(post("a&".repeat(100), fields))).toBe(400);
    expect(await refusedPayload(post(part("__TSS_CONTEXT"), form))).toBe(400);
    // Start reads a body of both types as the form.
    const both = `application/json, ${fields}`;
    expect(await refusedPayload(post(`"${"a&".repeat(100)}"`, both))).toBe(400);
  });
});

describe("an address that names no server function", () => {
  test("no name, or one every object has: 404, and a real id goes on to Start", () => {
    for (const path of [
      ...["/_serverFn/", "/_serverFn//x--y", "/%5FserverFn/"],
      ...["/_serverFn/x", "/_serverFn/constructor", "/_serverFn/__proto__"],
    ]) {
      expect([path, unnamedFunction(path)?.status]).toEqual([path, 404]);
    }
    for (const path of [
      ...["/_serverFn/routes.-subscriptions--subscribeFn/x", "/sign-in"],
      ...["/_serverFn", "/_serverFn/%"],
    ]) {
      expect([path, unnamedFunction(path)?.status]).toEqual([path, undefined]);
    }
  });

  test("an id this build has not, or keeps from the client: 404, kept by no cache", async () => {
    for (const message of [
      "Server function info not found for routes.gone--readFn",
      "Server function not accessible from client: routes.x--readFn",
    ]) {
      const answer = answerTo(message);
      expect(answer.status).toBe(404);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      // biome-ignore lint/performance/noAwaitInLoops: one answer after another
      expect(await answer.text()).toBe("Not Found");
    }
  });

  test("any other error that escapes: a 500 that says nothing of it", async () => {
    const answer = answerTo("/srv/raaqeb/secret.ts failed");
    expect(answer.status).toBe(500);
    expect(await answer.json()).toEqual({
      message: "HTTPError",
      status: 500,
      unhandled: true,
    });
  });
});

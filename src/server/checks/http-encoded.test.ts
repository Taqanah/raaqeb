import { describe, expect, test } from "bun:test";
import { reasons } from "@/shared/schemas/reason.ts";
import { type HttpMonitor, runHttpCheck } from "./http.ts";
import { liveIo } from "./io.ts";

// Large enough to decode in many pieces, and the word a success rule looks for comes last.
const page = `${Array.from({ length: 60_000 }, (_, index) => ((index * 7919) % 9973).toString(36)).join(" ")} last-word`;

async function packed(
  format: Bun.CompressionFormat
): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([page])
    .stream()
    // @ts-expect-error lib.dom's CompressionFormat lacks the "brotli" and "zstd" Bun takes (oven-sh/bun#25367)
    .pipeThrough(new CompressionStream(format));
  return await new Response(stream).bytes();
}

const encodings = [
  ["gzip", await packed("gzip")],
  ["br", await packed("brotli")],
  ["zstd", await packed("zstd")],
  ["deflate", await packed("deflate")],
  // Some servers send deflate without its zlib wrapper, and browsers read it.
  ["deflate", await packed("deflate-raw")],
] as const;

/** One check of a local server that answers with these bytes under the encoding, a header line each when there are several, correctly framed. */
async function checked(
  encoding: string | readonly string[],
  body: BodyInit | null,
  overrides: Partial<Pick<HttpMonitor, "timeoutMs">> & { text?: string } = {}
) {
  using server = Bun.serve({
    fetch: () =>
      new Response(body, {
        headers: [encoding].flat().map((line) => ["content-encoding", line]),
      }),
    hostname: "127.0.0.1",
    port: 0,
  });
  return await checkOf(server.url.href, overrides);
}

/** One check of an address: a good status, and the text when one is asked for. */
async function checkOf(
  url: string,
  {
    text,
    timeoutMs = 5000,
  }: Partial<Pick<HttpMonitor, "timeoutMs">> & { text?: string }
) {
  return await runHttpCheck(
    {
      config: {
        assertions: [
          { codes: ["2xx"], kind: "status" },
          ...(text === undefined
            ? []
            : [{ kind: "body_contains", text } as const]),
        ],
        captureMode: "off",
        followRedirects: true,
        ignoreTlsErrors: false,
        method: "GET",
        type: "http",
        url,
      },
      degradedMs: undefined,
      id: "m1",
      retries: 0,
      timeoutMs,
    },
    liveIo()
  );
}

describe("a compressed answer", () => {
  test("that is whole is read to its last word, in every encoding a check accepts", async () => {
    for (const [encoding, body] of encodings) {
      // biome-ignore lint/performance/noAwaitInLoops: one server at a time
      const outcome = await checked(encoding, body, { text: "last-word" });
      expect(outcome.check).toMatchObject({
        bytes: page.length,
        reason: reasons.ok,
        result: "up",
      });
    }
  });

  test("that is cut short is down, though its status and its length are right", async () => {
    for (const [encoding, body] of encodings) {
      // biome-ignore lint/performance/noAwaitInLoops: one server at a time
      const outcome = await checked(encoding, body.subarray(0, -2));
      expect(outcome.check).toMatchObject({
        reason: reasons.unknown,
        result: "down",
        statusCode: 200,
      });
    }
  });

  test("with nothing in its body is up", async () => {
    const outcome = await checked("gzip", new Uint8Array(0));
    expect(outcome.check).toMatchObject({ bytes: 0, result: "up" });
  });

  test("with text after its end is read whole, as browsers read it", async () => {
    for (const [encoding, body] of encodings) {
      // biome-ignore lint/performance/noAwaitInLoops: one server at a time
      const outcome = await checked(
        encoding,
        Buffer.concat([body, Buffer.from("\n<!-- served by cache -->")]),
        { text: "last-word" }
      );
      expect(outcome.check).toMatchObject({
        bytes: page.length,
        result: "up",
      });
    }
  });

  test("of one short piece with text after its end is read whole too", async () => {
    const small = Bun.gzipSync("a short page");
    const outcome = await checked(
      "gzip",
      Buffer.concat([small, Buffer.from("\n")]),
      { text: "short page" }
    );
    expect(outcome.check).toMatchObject({ bytes: 12, result: "up" });
  });

  test("that is no compressed body at all is down", async () => {
    const outcome = await checked("gzip", "a plain page");
    expect(outcome.check).toMatchObject({
      bytes: 0,
      reason: reasons.unknown,
      result: "down",
    });
  });

  test("that stops coming, half of it or all of it sent, is a timeout", async () => {
    const [[, gzip]] = encodings;
    for (const sent of [gzip.subarray(0, 100_000), gzip]) {
      const stalling = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(sent),
      });
      // biome-ignore lint/performance/noAwaitInLoops: one server at a time
      const outcome = await checked("gzip", stalling, { timeoutMs: 300 });
      expect(outcome.check).toMatchObject({
        reason: reasons.timeout,
        result: "down",
      });
    }
  });

  test("is decoded when its header names one encoding beside identity or empty items, on one line or two", async () => {
    const packedPage = Bun.gzipSync("a short page");
    for (const encoding of [
      "gzip, identity",
      "identity, gzip",
      "gzip,",
      ",gzip",
      "IDENTITY , X-GZIP",
      ["identity", "gzip"],
      ["gzip", "identity"],
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: one server at a time
      const outcome = await checked(encoding, packedPage, {
        text: "short page",
      });
      expect([encoding, outcome.check.result]).toEqual([encoding, "up"]);
    }
  });

  test("is read as it came when its header names a chain of encodings, or one no check asks for beside gzip", async () => {
    const packedPage = Bun.gzipSync("a short page");
    for (const encoding of [
      "gzip, br",
      "gzip, gzip",
      "aws-chunked,gzip",
      "none, gzip",
      "identity",
      ",",
      ["gzip", "br"],
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: one server at a time
      const outcome = await checked(encoding, packedPage);
      expect([encoding, outcome.check]).toMatchObject([
        encoding,
        { bytes: packedPage.byteLength, result: "up" },
      ]);
    }
  });

  test("that stalls once a check has read all it reads is closed at once, not at the timeout", async () => {
    const large = Bun.gzipSync("a line of the page\n".repeat(200_000));
    const left = Promise.withResolvers<"closed">();
    const stalling = new ReadableStream<Uint8Array>({
      cancel: () => left.resolve("closed"),
      start: (controller) => controller.enqueue(large.subarray(0, -8)),
    });
    using server = Bun.serve({
      fetch: () =>
        new Response(stalling, { headers: { "content-encoding": "gzip" } }),
      hostname: "127.0.0.1",
      port: 0,
    });
    const outcome = await checkOf(server.url.href, { timeoutMs: 5000 });
    expect(outcome.check.result).toBe("up");
    expect(
      await Promise.race([left.promise, Bun.sleep(2000).then(() => "open")])
    ).toBe("closed");
  });

  test("in an encoding a check never asked for is read as it came", async () => {
    const outcome = await checked("aws-chunked", "plain text", {
      text: "plain text",
    });
    expect(outcome.check.result).toBe("up");
  });
});

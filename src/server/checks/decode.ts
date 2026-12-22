/**
 * The decoding of a compressed answer, done here rather than by fetch: since
 * Bun 1.5 fetch takes a body that ends early for a whole one, which would
 * read a site that serves half a page as up. Everything else is fetch's own
 * rule: the encodings it asks for, the header's identity and empty items, an
 * empty body, bytes after the end.
 */

// biome-ignore lint/style/noRestrictedImports: Bun's DecompressionStream refuses bytes after the end, which fetch and browsers ignore
import { pipeline, type Transform } from "node:stream";
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createInflateRaw,
  createZstdDecompress,
  // biome-ignore lint/style/noRestrictedImports: as above
} from "node:zlib";
import { bodyReadBytes } from "./body.ts";
import { codeOf } from "./errors.ts";

/** The decoder for an encoding, or nothing for one a check never asked for. Some servers send `deflate` without its zlib header, whose first byte ends in the method, 8. */
function decoderFor(
  encoding: string,
  first: Uint8Array
): Transform | undefined {
  switch (encoding) {
    case "br":
      return createBrotliDecompress();
    case "gzip":
    case "x-gzip":
      return createGunzip();
    case "zstd":
      return createZstdDecompress();
    case "deflate":
      return (first[0] ?? 0) % 16 === 8 ? createInflate() : createInflateRaw();
    default:
  }
}

/** The one encoding the header names beside `identity` and empty items; nothing for a chain, which fetch never decodes either. */
function encodingOf(headers: Headers): string {
  const named = (headers.get("content-encoding") ?? "")
    .toLowerCase()
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "" && item !== "identity");
  return named.length === 1 ? (named[0] ?? "") : "";
}

const gzipNames = new Set(["gzip", "x-gzip"]);

/** The body of an answer fetched with `decompress: false`, decoded as it is read; one cut short throws. */
export async function* decodedBody(
  response: Response
): AsyncGenerator<Uint8Array> {
  if (!response.body) {
    return;
  }
  const source = response.body.getReader();
  try {
    yield* decodedFrom(source, encodingOf(response.headers));
  } finally {
    // Ends a read that waits on a target gone quiet, so the connection closes with the verdict; a body that failed has nothing left to end.
    source.cancel().catch(() => undefined);
  }
}

/** The pieces the reader gives, decoded by the encoding. */
async function* decodedFrom(
  source: ReadableStreamDefaultReader<Uint8Array>,
  encoding: string
): AsyncGenerator<Uint8Array> {
  const first = await source.read();
  if (first.done) {
    return;
  }
  const decoder = decoderFor(encoding, first.value);
  // What came in, kept while it is no larger than what a check reads, for the reading below.
  const kept: Uint8Array[] = [];
  let arrived = 0;
  async function* arriving(): AsyncGenerator<Uint8Array> {
    let next: Awaited<ReturnType<typeof source.read>> = first;
    while (!next.done) {
      arrived += next.value.byteLength;
      if (arrived <= bodyReadBytes) {
        kept.push(next.value);
      }
      yield next.value;
      // biome-ignore lint/performance/noAwaitInLoops: a stream's pieces come one after another
      next = await source.read();
    }
  }
  if (!decoder) {
    yield* arriving();
    return;
  }
  // A failure on either side ends the decoder with it, so the loop below throws it.
  pipeline(arriving(), decoder, () => undefined);
  let decoded = 0;
  try {
    for await (const chunk of decoder) {
      decoded += chunk.byteLength;
      yield chunk;
    }
  } catch (error) {
    // Text after a whole gzip body reads as a second body that is damaged or cut short, and the last piece of the first is lost with it. Bun's one-shot decoder stops at the end of the first and still refuses one cut short; all it can decode is what came out above and that one piece.
    const damaged = codeOf(error)?.startsWith("Z_") ?? false;
    const rest =
      damaged && gzipNames.has(encoding) && arrived <= bodyReadBytes
        ? wholeGzip(kept)?.subarray(decoded)
        : undefined;
    if (!rest) {
      throw error;
    }
    yield rest;
  }
}

/** The bytes a gzip body holds, whatever follows its end; nothing when it has none. */
function wholeGzip(pieces: readonly Uint8Array[]): Uint8Array | undefined {
  try {
    return Bun.gunzipSync(Buffer.concat(pieces));
  } catch {
    // Cut short, or no gzip at all: the caller throws the decoder's own error.
  }
}

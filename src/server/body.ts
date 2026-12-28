/** A JSON body as every address that takes one reads it: its items counted before any of them is built. No I/O. */

/** The base Start answers its server functions under, matched as spelled. */
export const serverFunctions = "/_serverFn/";

/** The most entries all the lists and objects of one body hold together: several times the largest a form or a script sends, and few enough that refusing or storing each one costs a small install nothing it lacks. */
export const bodyItemsMax = 10_000;

/** A key the engine keeps by its number, reserving room for every lower one; for a first key of four digits or more it reserves none. A digit may be written "\u0039". */
const numberedKey = /^"(?:(?:\\u003)?\d){1,3}"/;

/** The entries the key this text opens with reserves room for. */
function reservedBy(text: string): number {
  const key = numberedKey.exec(text)?.[0];
  return key === undefined ? 0 : Number(JSON.parse(key));
}

/** How many entries the lists and objects of a JSON text hold, counted without parsing it, which would build each one: a comma for each after the first, the first of each that is not empty, and the room a numbered key reserves. It stops at the first past `most`. */
export function itemsIn(text: string, most: number): number {
  let items = 0;
  let quoted = false;
  let opened = false;
  let quotedAt = 0;
  for (let at = 0; at < text.length && items <= most; at += 1) {
    const char = text.charAt(at);
    if (quoted) {
      // An escaped character, a quote among them, ends no text.
      at += char === "\\" ? 1 : 0;
      quoted = char !== '"';
    } else if (char > " ") {
      items += char === "," || (opened && char !== "]" && char !== "}") ? 1 : 0;
      opened = "[{".includes(char);
      quoted = char === '"';
      if (quoted) {
        quotedAt = at;
      } else if (char === ":") {
        items += reservedBy(text.slice(quotedAt));
      }
    }
  }
  return items;
}

/** A body's JSON, or why it is refused before it costs its memory: `too_many` past `most` items, `malformed` when it is no JSON. */
export function jsonOf(
  text: string,
  most: number
):
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly reason: "malformed" | "too_many" } {
  if (itemsIn(text, most) > most) {
    return { ok: false, reason: "too_many" };
  }
  try {
    return { body: JSON.parse(text), ok: true };
  } catch {
    return { ok: false, reason: "malformed" };
  }
}

/**
 * What a form sends, as Start's client numbers it (`t`): a number, a text, a constant, an object named
 * again, a list and two of object. None decodes to more values than are written, as a text wrapped
 * as an object or bytes in a view do, with a key for each character.
 */
const sentKinds: ReadonlySet<unknown> = new Set([0, 1, 2, 4, 9, 10, 11]);

/** Whether a server function call's JSON holds only values of the kinds a form sends. */
export function sendsFormKinds(call: unknown): boolean {
  const held: unknown[] = [call];
  for (const value of held) {
    if (typeof value === "object" && value !== null) {
      // The call itself has its first value at `t`, where a value has its kind.
      if ("t" in value && value !== call && !sentKinds.has(value.t)) {
        return false;
      }
      for (const each of Object.values(value)) {
        held.push(each);
      }
    }
  }
  return true;
}

/** A text and a key count as one more entry for each of these, so the largest body the entry takes stays within a call's limit, and reaching a long text many times does not. */
const charactersPerEntry = 200;

/** How many entries a schema reads in a decoded value: a list's items, holes among them, and an object's keys and values, each time the list or the object is reached. It stops past `most`, where one that holds itself ends too. */
export function entriesIn(value: unknown, most: number): number {
  let entries = 0;
  const held: unknown[] = [value];
  while (held.length > 0 && entries <= most) {
    const each = held.pop();
    if (typeof each === "string") {
      entries += Math.floor(each.length / charactersPerEntry);
    } else if (typeof each === "object" && each !== null) {
      const inner: readonly unknown[] = Array.isArray(each)
        ? each
        : Object.entries(each).flat();
      entries += inner.length;
      for (const item of inner) {
        held.push(item);
      }
    }
  }
  return entries;
}

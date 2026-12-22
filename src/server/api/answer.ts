/**
 * How the management API answers (CONTEXT.md "Management API"): which
 * operation a method and a path name, a refusal's status and JSON body by
 * its reason (ADR-0004), and one page of a list. No I/O.
 */

import {
  type ManagementOperationName,
  managementOperations,
} from "@/shared/api/management.ts";
import type { ApiError, PageQuery } from "@/shared/api/records.ts";
import type { Issue } from "@/shared/schemas/issue.ts";

/** The operation a request names, with its path's parameters; or why none. */
export type OperationMatch =
  | {
      readonly name: ManagementOperationName;
      readonly ok: true;
      readonly params: Readonly<Record<string, string>>;
    }
  | { readonly ok: false; readonly reason: "not_found" }
  /** The path is an operation's, the method is not: `allow` names the methods it takes. */
  | {
      readonly allow: readonly string[];
      readonly ok: false;
      readonly reason: "method_not_allowed";
    };

/** One operation's path as segments to match: a fixed word, or a parameter's name. */
interface Shape {
  /** How many of its segments are fixed words: a path both a word and a parameter fit is the word's. */
  readonly fixed: number;
  readonly method: string;
  readonly name: ManagementOperationName;
  readonly segments: readonly {
    readonly param?: string;
    readonly word?: string;
  }[];
}

const templateParameter = /^\{(\w+)\}$/;

function isOperationName(name: string): name is ManagementOperationName {
  return Object.hasOwn(managementOperations, name);
}

const shapes: readonly Shape[] = Object.entries(managementOperations).flatMap(
  ([name, operation]) => {
    if (!isOperationName(name)) {
      return [];
    }
    const segments = operation.path
      .split("/")
      .slice(1)
      .map((segment) => {
        const param = templateParameter.exec(segment)?.[1];
        return param === undefined ? { word: segment } : { param };
      });
    return [
      {
        fixed: segments.filter((segment) => segment.word !== undefined).length,
        method: operation.method.toUpperCase(),
        name,
        segments,
      },
    ];
  }
);

/** The parameters a path fits the shape with, decoded; nothing when it does not fit. */
function fit(
  shape: Shape,
  parts: readonly string[]
): Record<string, string> | undefined {
  if (parts.length !== shape.segments.length) {
    return;
  }
  const params: Record<string, string> = {};
  for (const [index, segment] of shape.segments.entries()) {
    const part = parts[index] ?? "";
    if (segment.word !== undefined) {
      if (part.toLowerCase() !== segment.word) {
        return;
      }
    } else if (segment.param !== undefined) {
      if (part === "") {
        return;
      }
      try {
        params[segment.param] = decodeURIComponent(part);
      } catch {
        return;
      }
      // No record's id or name holds one, and Postgres takes none in a query.
      if (part.includes("%00")) {
        return;
      }
    }
  }
  return params;
}

interface Fitting {
  readonly params: Record<string, string>;
  readonly shape: Shape;
}

/** The operation at the method and path, matched as the router matches a path: whatever its case, with or without a trailing slash. */
export function matchOperation(
  method: string,
  pathname: string
): OperationMatch {
  const trimmed =
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
  const parts = trimmed.split("/").slice(1);
  const fitting: Fitting[] = shapes.flatMap((shape) => {
    const params = fit(shape, parts);
    return params ? [{ params, shape }] : [];
  });
  const [best] = fitting
    .filter((each) => each.shape.method === method.toUpperCase())
    .toSorted((a, b) => b.shape.fixed - a.shape.fixed);
  if (best) {
    return { name: best.shape.name, ok: true, params: best.params };
  }
  if (fitting.length === 0) {
    return { ok: false, reason: "not_found" };
  }
  return {
    allow: [...new Set(fitting.map((each) => each.shape.method))].toSorted(),
    ok: false,
    reason: "method_not_allowed",
  };
}

/** The statuses of the refusals every operation may meet; any other reason refuses what a record's state allows, a conflict. */
const statuses: Readonly<Record<string, number>> = {
  corrupt: 500,
  forbidden: 403,
  invalid: 422,
  malformed: 400,
  method_not_allowed: 405,
  not_allowed: 403,
  not_found: 404,
  rate_limited: 429,
  second_step: 403,
  unauthenticated: 401,
  unavailable: 503,
};

/** The status a refusal answers with, by its reason. */
export function statusOf(reason: string): number {
  return statuses[reason] ?? 409;
}

/** A refusal as the API answers it: its status, the JSON body, never cached; a missing key's names the Bearer scheme, a spent limit when to try again. */
export function refusal(
  error: ApiError,
  headers: Readonly<Record<string, string>> = {}
): Response {
  return Response.json(error, {
    headers: {
      "cache-control": "no-store",
      ...(error.reason === "unauthenticated"
        ? { "www-authenticate": "Bearer" }
        : {}),
      ...headers,
    },
    status: statusOf(error.reason),
  });
}

/** The most entries all the lists and objects of one body hold together: several times the largest a form or a script sends, and few enough that refusing or storing each one costs a small install nothing it lacks. */
export const bodyItemsMax = 10_000;

/** How many entries the lists and objects of a JSON text hold, counted without parsing it, which would build each one: a comma for each after the first, and the first of each that is not empty. It stops at the first past `most`. */
export function itemsIn(text: string, most: number): number {
  let items = 0;
  let quoted = false;
  let opened = false;
  for (let at = 0; at < text.length && items <= most; at += 1) {
    const char = text.charAt(at);
    if (quoted) {
      // An escaped character, a quote among them, ends no text.
      at += char === "\\" ? 1 : 0;
      quoted = char !== '"';
    } else if (char > " ") {
      items += char === "," || (opened && char !== "]" && char !== "}") ? 1 : 0;
      opened = char === "[" || char === "{";
      quoted = char === '"';
    }
  }
  return items;
}

/** What Postgres and SQLite do not store alike: Postgres takes no NUL, and half of a character pair is written as another character. */
const unstorable = /\0|\p{Surrogate}/u;

/** A value inside a body, by its key in the one that holds it. */
interface Held {
  readonly in?: Held;
  readonly key?: number | string;
  readonly value: unknown;
}

/** The most parts a place names, and the longest key among them: more than any input has, since a caller's own keys may be as many and as long as the body. */
const placePartsMax = 10;
const placeKeyMax = 100;

/** The place of a value, or of the part around it where the rest is too long to name. */
function placeOf(held: Held): (number | string)[] {
  const path: (number | string)[] = [];
  for (let at: Held | undefined = held; at?.key !== undefined; at = at.in) {
    path.push(at.key);
  }
  const place = path.reverse().slice(0, placePartsMax);
  const long = place.findIndex((key) => String(key).length > placeKeyMax);
  return long === -1 ? place : place.slice(0, long);
}

/** The first text of a body, or of a query, that no database stores alike, at its place; a map's key at the map. One is enough to refuse it, and a place for each could outgrow the body many times over. */
export function unstorableIn(body: unknown): Issue | undefined {
  // A queue and not a recursion: a body may nest as deep as it has items.
  const held: Held[] = [{ value: body }];
  for (const each of held) {
    const { value } = each;
    const entries =
      typeof value === "object" && value !== null ? Object.entries(value) : [];
    if (
      (typeof value === "string" && unstorable.test(value)) ||
      entries.some(([key]) => unstorable.test(key))
    ) {
      return { code: "unstorable_text", path: placeOf(each) };
    }
    for (const [key, inner] of entries) {
      held.push({
        in: each,
        key: Array.isArray(value) ? Number(key) : key,
        value: inner,
      });
    }
  }
}

/** One page of a list, as the query asks for it. */
export function pageOfList<T>(
  items: readonly T[],
  query: PageQuery
): {
  readonly items: readonly T[];
  readonly limit: number;
  readonly offset: number;
  readonly total: number;
} {
  // ponytail: the list is read whole and sliced here; an install's lists are hundreds of records, a cursor in storage would page more.
  return {
    items: items.slice(query.offset, query.offset + query.limit),
    limit: query.limit,
    offset: query.offset,
    total: items.length,
  };
}

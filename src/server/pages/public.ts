/**
 * Which status page a request shows: the
 * host selects the page, the path the view and the locale. On the public
 * address's host, and on any host no page claims, the default page sits at
 * `/` and every page at `/status/<slug>`; a page's custom domain serves that
 * page alone at `/`. The page language is the plain address and the other
 * locale sits under its prefix (`/en`, `/en/status/<slug>`); a prefix in the
 * page's own language is no address. The other views
 * hang from a page's plain address: `/history`, `/history/<yyyy-mm>`,
 * `/incidents/<id>`, `/maintenance/<id>`, and so do
 * its badge and feed, `/badge.svg` and `/feed.atom`, and its summary,
 * `/api/v2/summary.json`, at the plain address alone. A view's JSON document is `/api/pages/<page id>/overview`, or the
 * view's own part after the page id, on any host. An unpublished page
 * resolves at the same addresses, marked so, for the memo to answer the
 * operator alone. Pure: the entry builds the index from the pages
 * and hands every request through here.
 */
import { type Locale, locales, pathLocale } from "@/shared/i18n/locale.ts";
import {
  type PagePaths,
  type PublicView,
  type ResourceName,
  resourceNames,
  resourceSuffixes,
} from "@/shared/schemas/overview.ts";
import {
  customDomainOf,
  type PageAccess,
  type StatusPage,
} from "@/shared/schemas/page.ts";

/** What the index keeps of one page to tell whether a request shows it. */
export interface PublicPageEntry {
  /** Who may see it; a private page frames no not-found. */
  readonly access: PageAccess;
  readonly customDomain: string | undefined;
  readonly id: string;
  readonly isDefault: boolean;
  readonly locale: Locale;
  /** An unpublished page resolves for the operator's preview alone, and frames no not-found. */
  readonly published: boolean;
  readonly slug: string;
}

/** Every page as the entry resolves requests against it, and the origin the public address names. */
export interface PublicIndex {
  readonly pages: readonly PublicPageEntry[];
  readonly publicAddress: string | undefined;
}

/** The views of a status page (CONTEXT.md "View"). */
export type ViewName = "history" | "incident" | "maintenance" | "overview";

/** A request that shows one of a page's views in one locale: the page, the locale, the view and the memo's key. */
export interface ViewTarget {
  /** The page's access, which the memo judges before it answers. */
  readonly access: PageAccess;
  /** The page id, the locale, the host the request came through and the path: the memo's key. */
  readonly key: string;
  readonly kind: "view";
  readonly locale: Locale;
  /** Whether this render is the page's access page: the page's frame and its way in, in place of the view. */
  readonly locked?: boolean;
  readonly pageId: string;
  readonly paths: PagePaths;
  /** Whether the page is published; the memo answers an unpublished one to the signed-in operator alone, outside the memo. */
  readonly published: boolean;
  /** The view's own part of the address, past the page's plain address: `/incidents/<id>`, `/history/<yyyy-mm>`, nothing for the overview. */
  readonly suffix: string;
  readonly view: ViewName;
}

/** A request for one of a page's view documents, the same in both locales. */
export interface DocumentTarget {
  readonly access: PageAccess;
  readonly key: string;
  readonly kind: "document";
  readonly pageId: string;
  /** Whether the page is published, as on a view's target. */
  readonly published: boolean;
  readonly view: ViewName;
}

/** A request for a page's badge, feed or summary: the page, the locale the badge and feed are written in, and the memo's key. */
export interface ResourceTarget {
  readonly access: PageAccess;
  readonly key: string;
  readonly kind: "resource";
  /** The locale of the address; the summary's is the page language, and it carries no words. */
  readonly locale: Locale;
  readonly pageId: string;
  readonly paths: PagePaths;
  /** Whether the page is published; an unpublished page's badge, feed and summary are found by no one. */
  readonly published: boolean;
  readonly resource: ResourceName;
}

export type PublicTarget = DocumentTarget | ResourceTarget | ViewTarget;

/** The index of the pages as they are stored now. */
export function publicIndexOf(
  pages: readonly StatusPage[],
  publicAddress: string | undefined
): PublicIndex {
  return {
    pages: pages.map((page) => ({
      access: page.access,
      customDomain: page.customDomain,
      id: page.id,
      isDefault: page.isDefault,
      locale: page.locale,
      published: page.published,
      slug: page.slug,
    })),
    publicAddress,
  };
}

const documentPath = /^\/api\/pages\/([^/]+)(\/.*)$/;
const statusPath = /^\/status\/([^/]+)(.*)$/;
const month = "\\d{4}-(?:0[1-9]|1[0-2])";

/** Each view's own part of a path, past the page's plain address. */
const suffixes: readonly (readonly [RegExp, ViewName])[] = [
  [/^$/, "overview"],
  [new RegExp(`^/history(?:/${month})?$`), "history"],
  [/^\/incidents\/[^/]+$/, "incident"],
  [/^\/maintenance\/[^/]+$/, "maintenance"],
];

/** The view a path's own part names, or nothing. */
function viewOf(suffix: string): ViewName | undefined {
  return suffixes.find(([pattern]) => pattern.test(suffix))?.[1];
}

/** A path segment unescaped, or nothing when its escapes are malformed. */
function decoded(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    // A malformed escape names no page.
    return undefined;
  }
}

/** The other of the two locales. */
function otherLocale(locale: Locale): Locale {
  return locale === "ar" ? "en" : "ar";
}

/** The page's plain address in each locale, with no trailing slash: its own language plain, the other under the prefix. */
function basesOf(page: PublicPageEntry, plain: string): Record<Locale, string> {
  const own = plain === "/" ? "" : plain;
  const prefixed = `/${otherLocale(page.locale)}${own}`;
  return page.locale === "ar"
    ? { ar: own, en: prefixed }
    : { ar: prefixed, en: own };
}

/** The document a path asks for, when it names a view of a page the index holds. */
function documentTarget(
  index: PublicIndex,
  pathname: string
): DocumentTarget | undefined {
  const [, rawId = "", rawSuffix = ""] = documentPath.exec(pathname) ?? [];
  const pageId = decoded(rawId);
  const page = index.pages.find((each) => each.id === pageId);
  if (!(pageId && page)) {
    return;
  }
  // A malformed escape empties its segment, which no view's address has.
  const suffix = rawSuffix
    .split("/")
    .map((part) => decoded(part) ?? "")
    .join("/");
  // The overview's document is `/overview`; every other view's is its own address after the page id.
  const view = suffix === "/overview" ? "overview" : viewOf(suffix);
  if (!view) {
    return;
  }
  return {
    access: page.access,
    key: `${pageId} document ${suffix}`,
    kind: "document",
    pageId,
    published: page.published,
    view,
  };
}

/** The page a path past its locale prefix shows on the host, its plain address there, and the view's own part of the path. */
function pageAt(
  index: PublicIndex,
  claimed: PublicPageEntry | undefined,
  tail: string
): { page: PublicPageEntry | undefined; plain: string; suffix: string } {
  const bare = tail === "/" ? "" : tail;
  if (claimed) {
    // A custom domain serves its own page alone.
    return { page: claimed, plain: "/", suffix: bare };
  }
  const status = statusPath.exec(tail);
  if (!status) {
    return {
      page: index.pages.find((each) => each.isDefault),
      plain: "/",
      suffix: bare,
    };
  }
  const [, slug, suffix = ""] = status;
  const page = index.pages.find((each) => each.slug === slug);
  return { page, plain: page?.isDefault ? "/" : `/status/${slug}`, suffix };
}

/** A page's addresses as its messages name them, whatever host a request came through: on its custom domain, else on the public address, at its plain address there (a subscriber's links). */
export function canonicalPaths(
  page: PublicPageEntry,
  publicAddress: string | undefined
): PagePaths {
  if (page.customDomain) {
    return {
      bases: basesOf(page, "/"),
      origin: `https://${page.customDomain}`,
    };
  }
  return {
    bases: basesOf(page, page.isDefault ? "/" : `/status/${page.slug}`),
    origin: publicAddress,
  };
}

/** The view, document, summary, badge or feed a request shows, or nothing for any other request. `host` is the host the entry resolved behind the trusted proxies. */
export function publicTarget(
  index: PublicIndex,
  host: string | undefined,
  pathname: string
): PublicTarget | undefined {
  if (pathname.startsWith("/api/pages/")) {
    return documentTarget(index, pathname);
  }
  // One address per document: a trailing slash reads as the path without it.
  const path =
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
  // A view's address is plain ASCII with no empty segment, its slug and ids alike: an escape or a second trailing slash spells it again, and each spelling would hold an entry of its own. A malformed escape is left to the router, whose 400 is kept by no one.
  const escaped = path.includes("%") && decoded(path) !== undefined;
  if (escaped || (path.length > 1 && path.endsWith("/"))) {
    return;
  }
  const [, first = "", ...rest] = path.split("/");
  const prefix = locales.find((each) => each === first);
  const tail = prefix ? `/${rest.join("/")}` : path;
  const domain = host === undefined ? undefined : customDomainOf(host);
  const claimed = index.pages.find(
    (each) => domain !== undefined && each.customDomain === domain
  );
  const { page, plain, suffix } = pageAt(index, claimed, tail);
  // A prefix names the other locale only: the page's own is its plain address.
  if (!page || prefix === page.locale) {
    return;
  }
  const locale = prefix ?? page.locale;
  const shown = {
    access: page.access,
    key: `${page.id} ${locale} ${claimed ? "domain" : "main"} ${path}`,
    locale,
    pageId: page.id,
    published: page.published,
    paths: {
      bases: basesOf(page, plain),
      origin: claimed ? `https://${claimed.customDomain}` : index.publicAddress,
    },
  };
  const view = viewOf(suffix);
  if (view) {
    return { ...shown, kind: "view", suffix, view };
  }
  const resource = resourceNames.find(
    (name) => resourceSuffixes[name] === suffix
  );
  // The summary carries no words: one address, the page's own.
  if (!resource || (resource === "summary" && prefix)) {
    return;
  }
  return { ...shown, kind: "resource", resource };
}

/** The page whose frame a not-found shows at an address that names no view: the page its `/status/<slug>` names, else the one the host shows at its bare address, in the page language; the not-found takes the document's locale. Nothing when the host shows no published page. */
export function missingView(
  index: PublicIndex,
  host: string | undefined,
  pathname: string
): PublicView | undefined {
  const parts = pathname.split("/").slice(1);
  const prefixed = pathLocale(pathname);
  const [first, slug] = prefixed ? parts.slice(1) : parts;
  // Each a page's plain address: the slug's page, then the host's own.
  const tried = [
    ...(first === "status" && slug ? [`/status/${slug}`] : []),
    "/",
  ];
  for (const path of tried) {
    const target = publicTarget(index, host, path);
    // An unpublished or private page frames nothing a stranger sees.
    if (
      target?.kind === "view" &&
      target.published &&
      target.access.mode === "public"
    ) {
      return {
        locale: prefixed ?? target.locale,
        pageId: target.pageId,
        paths: target.paths,
      };
    }
  }
}

/**
 * Who answers a path that names no page's view, document or resource: one
 * of the app's own routes (the admin, sign-in, sign-out and recovery,
 * onboarding, the health check, the metrics endpoint, server functions, a subscription's pages,
 * the API's routes, every badge, feed and summary address, and the bare host,
 * which sends to onboarding or the admin), else a not-found: the API's under
 * `/api/`, a page's anywhere else.
 */
export type Unresolved = "api" | "page" | "route";

/** The API's routes, as src/routes/api names them; Better Auth answers its own not-found under `/api/auth/`. */
const apiRoutes: readonly RegExp[] = [
  /^\/api\/auth\/./,
  /^\/api\/(custom-domain|openapi\.json|v2\/summary\.json)$/,
  /^\/api\/heartbeat\/[^/]+(\/(fail|start))?$/,
  /^\/api\/webhook\/[^/]+$/,
  /^\/api\/probe\/v1\/(assignments|results)$/,
  // The management API answers its own not-found under its prefix.
  /^\/api\/v1\/./,
  /^\/api\/pages\/[^/]+\/[^/]+$/,
  /^\/api\/pages\/[^/]+\/(history|incidents|maintenance)\/[^/]+$/,
];

/** The app's routes outside the API and the views, as src/routes names them, in lower case. */
const appRoutes: readonly RegExp[] = [
  /^\/$/,
  /^\/admin(\/.*)?$/,
  /^\/(forgot-password|health|invitation|metrics|reset-password|sign-in|sign-out)$/,
  /^\/onboarding(\/(account|database))?$/,
  /^\/subscriptions\/[^/]+(\/(confirm|unsubscribe))?$/,
  new RegExp(
    `^(/(${locales.join("|")}))?(/status/[^/]+)?/(badge\\.svg|feed\\.atom)$`
  ),
  /^\/status\/[^/]+\/api\/v2\/summary\.json$/,
];

/** Start answers its server functions under this base, matched as spelled. */
const serverFunctions = "/_serverFn/";

/** Who answers `pathname` when no page resolves it. The router matches a path whatever its case and a trailing slash, so this reads it the same way. */
export function unresolvedAt(pathname: string): Unresolved {
  if (pathname.startsWith(serverFunctions)) {
    return "route";
  }
  const path = (
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname
  ).toLowerCase();
  if (path === "/api" || path.startsWith("/api/")) {
    return apiRoutes.some((route) => route.test(path)) ? "route" : "api";
  }
  return appRoutes.some((route) => route.test(path)) ? "route" : "page";
}

/** Whether a GET at `pathname` is a document the app renders: any route's but the API's, server functions, the health check, the metrics endpoint, a badge, feed or summary, and a subscription's confirm and unsubscribe links. */
export function rendersDocument(pathname: string): boolean {
  if (pathname.startsWith(serverFunctions)) {
    return false;
  }
  const path = pathname.toLowerCase();
  return !(
    path === "/api" ||
    path.startsWith("/api/") ||
    path === "/health" ||
    path === "/metrics" ||
    notDocuments.some((route) => route.test(path))
  );
}

/** The app's routes outside the API that answer with something else than a document. */
const notDocuments: readonly RegExp[] = [
  new RegExp(
    `^(/(${locales.join("|")}))?(/status/[^/]+)?/(badge\\.svg|feed\\.atom)$`
  ),
  /^\/status\/[^/]+\/api\/v2\/summary\.json$/,
  /^\/subscriptions\/[^/]+\/(confirm|unsubscribe)\/?$/,
];

/** The pages everyone gets the same, signed in or not and on any host; a reset or invitation page is one only with no link in its search. Onboarding's account screen is not: it fills in the address the request came through. */
const anonymousPages = new Set([
  "/sign-in",
  "/forgot-password",
  "/sign-out",
  "/reset-password",
  "/invitation",
  "/onboarding",
  "/onboarding/database",
]);

/** The memo key of a page the app renders the same for everyone (sign-in, forgot-password, sign-out, a reset page with no link, onboarding's language and database screens), by its address and `?locale=`; nothing for any other address, or a search that holds anything else. */
export function anonymousPageKey(
  pathname: string,
  search: string
): string | undefined {
  if (!anonymousPages.has(pathname)) {
    return;
  }
  const params = new URLSearchParams(search);
  const locale = params.get("locale");
  const keys = [...params.keys()];
  if (keys.length === 0) {
    return pathname;
  }
  // Anything else in the search is the page's own to read: rendered, never from memory.
  return keys.length === 1 && locales.some((each) => each === locale)
    ? `${pathname} ${locale}`
    : undefined;
}

/** The address a page's not-found is rendered at for the page that frames it, or for none: a month no history has, under the page's plain address, so the not-found every address of that frame shows is one document. Under a locale's prefix (`locale`) it is that locale's address, so the document is that locale's own. */
export function missingAddress(
  frame: PublicView | undefined,
  locale?: Locale
): string {
  const base = frame ? frame.paths.bases[frame.locale] : "";
  // The page's own language has no prefix in its base: keep the one asked for, which the document's language is read from.
  const prefix = locale && pathLocale(base) !== locale ? `/${locale}` : "";
  return `${prefix}${base}/history/0000-00`;
}

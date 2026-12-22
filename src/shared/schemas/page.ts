/**
 * A status page's shapes (CONTEXT.md "Status page", "Component group",
 * "Page language"): its slug, title, page language, custom
 * domain, whether it is the default for the bare host, its customization,
 * the ordered component list with its groups, and its logo, favicon and
 * cover image. The customization is one JSON value parsed here, each key
 * with its default, so a key a later version adds reads as its default
 *. The page list and editor's views and results are
 * here too, so the admin never imports the server.
 */

import { z } from "zod";
import { type Locale, localeSchema } from "@/shared/i18n/locale.ts";
import { themeSchema } from "./appearance.ts";
import {
  type Content,
  contentSchema,
  optionalContentSchema,
  writtenIn,
} from "./content.ts";
import type { Invalid } from "./issue.ts";
import { refuse, refuseSize, rule } from "./rule.ts";
import { type StatusLevel, statusLevelSchema } from "./status.ts";
import { strict } from "./strict.ts";

export const pageTitleMaxLength = 100;
export const pageDescriptionMaxLength = 500;
export const groupNameMaxLength = 100;
export const statusLabelMaxLength = 40;
export const footerLinksMax = 10;
export const footerLabelMaxLength = 40;
/** Custom CSS in UTF-8 bytes. */
export const customCssMaxBytes = 65_536;

/** The day bar's lengths a page may choose. */
export const barLengths = [30, 60, 90] as const;
export type BarLength = (typeof barLengths)[number];

/** The subscription channels a page may offer. */
export const subscriptionChannels = ["email", "webhook"] as const;
export type SubscriptionChannel = (typeof subscriptionChannels)[number];

/** A slug: lower-case letters, digits and dashes, 1 to 63, no dash at either end. */
export const pageSlugPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const pageSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(pageSlugPattern, rule("slug"));

const trailingDot = /\.$/;
/** A scheme, a path, a port, a query, a user or an IPv6 address each need one of these. */
const notInDomain = /[\s/:?#@[\]\\]/;
const digitsOnly = /^\d+$/;
/** A DNS label a host can hold: letters, digits and inner dashes, up to 63; an internationalized one is its ASCII form by then. */
const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A custom domain as a page stores it and a request's host is matched
 * against it: lower case, no port, no trailing dot, an
 * internationalized name as its ASCII form through the URL parser. A
 * scheme, a path, a port, an address or a name without a dot is not one.
 */
export function customDomainOf(text: string): string | undefined {
  const typed = text.trim().toLowerCase().replace(trailingDot, "");
  if (typed === "" || notInDomain.test(typed)) {
    return;
  }
  let host: string;
  try {
    host = new URL(`http://${typed}`).hostname;
  } catch {
    return;
  }
  const labels = host.split(".");
  const last = labels.at(-1) ?? "";
  // A last label of digits is an address, which the URL parser has already normalized.
  if (
    labels.length < 2 ||
    host.length > 253 ||
    labels.some((label) => !hostLabel.test(label)) ||
    digitsOnly.test(last)
  ) {
    return;
  }
  return host;
}

export const customDomainSchema = z.string().transform((text, context) => {
  const domain = customDomainOf(text);
  if (domain === undefined) {
    refuse(context, "custom_domain");
    return z.NEVER;
  }
  return domain;
});

/** A colour as `#rrggbb`, lower case. */
export const colourSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^#[0-9a-f]{6}$/, rule("colour"));

/** Where a visitor's link goes: an http or https URL, or a mailto address. */
export function isVisitorLink(text: string): boolean {
  if (!URL.canParse(text)) {
    return false;
  }
  const url = new URL(text);
  if (url.protocol === "mailto:") {
    return url.pathname !== "";
  }
  // The URL parser refuses an http or https URL with no host.
  return url.protocol === "https:" || url.protocol === "http:";
}

export const visitorLinkSchema = z
  .string()
  .trim()
  .refine((text) => isVisitorLink(text), rule("link"));

export const footerLinkSchema = z.object({
  label: contentSchema(footerLabelMaxLength),
  url: visitorLinkSchema,
});
export type FooterLink = z.infer<typeof footerLinkSchema>;

/** The header a render sets when it drew a status page, whose custom CSS may load fonts, images and stylesheets over https; the entry reads it to choose the page's policy and never sends it on. */
export const statusPageHeader = "x-raaqeb-status-page";

/** Custom CSS that fits its cap and cannot end the style element it is written into. */
const customCssSchema = z
  .string()
  .superRefine((text, context) => {
    if (new TextEncoder().encode(text).length > customCssMaxBytes) {
      refuseSize(context, customCssMaxBytes);
    }
  })
  .refine((text) => !text.includes("</"), rule("custom_css"));

export function isCustomCss(text: string): boolean {
  return customCssSchema.safeParse(text).success;
}

/** Everything a page customizes beyond its slug, title, language and domain. */
export const pageCustomizationSchema = z.object({
  /** The day bar on the public page, and how many days it spans. */
  barDays: z.union(barLengths.map((days) => z.literal(days))).default(90),
  bars: z.boolean().default(true),
  brandColour: colourSchema.optional(),
  contactUrl: visitorLinkSchema.optional(),
  customCss: customCssSchema.optional(),
  description: optionalContentSchema(pageDescriptionMaxLength),
  footerLinks: z.array(footerLinkSchema).max(footerLinksMax).default([]),
  /** A display label per status level in each locale; the machine value never changes. */
  labels: z
    .partialRecord(statusLevelSchema, contentSchema(statusLabelMaxLength))
    .default({}),
  noindex: z.boolean().default(false),
  percentages: z.boolean().default(true),
  poweredBy: z.boolean().default(true),
  statusColours: z.partialRecord(statusLevelSchema, colourSchema).default({}),
  subscriptions: z
    .array(z.enum(subscriptionChannels))
    .transform((channels) => [...new Set(channels)])
    .default([...subscriptionChannels]),
  /** The theme a visitor's browser falls back to with no choice of its own (ADR-0006). */
  theme: themeSchema.default("system"),
});
export type PageCustomization = z.infer<typeof pageCustomizationSchema>;

/** The colours a level shows until the page picks its own: the design language's light ones. */
export const defaultStatusColours: Readonly<Record<StatusLevel, string>> = {
  degraded_performance: "#d97706",
  major_outage: "#dc2626",
  operational: "#16a34a",
  partial_outage: "#ea580c",
  under_maintenance: "#2563eb",
};

/** A new page's customization: every key at its default. */
export const defaultCustomization: PageCustomization =
  pageCustomizationSchema.parse({});

/** One entry of a page's ordered component list: a component, or a group of them one level deep. */
export type PageItem =
  | { readonly kind: "component"; readonly componentId: string }
  | {
      readonly kind: "group";
      readonly componentIds: readonly string[];
      readonly name: Content;
    };

/** A page's components in order, groups and ungrouped components sharing one top-level order. */
export type PageLayout = readonly PageItem[];

/** The components a layout shows, in its order. */
export function componentsOf(layout: PageLayout): string[] {
  return layout.flatMap((item) =>
    item.kind === "component" ? [item.componentId] : [...item.componentIds]
  );
}

export const pageLayoutSchema = z
  .array(
    z.discriminatedUnion("kind", [
      z.object({
        componentId: z.string().min(1),
        kind: z.literal("component"),
      }),
      z.object({
        componentIds: z.array(z.string().min(1)),
        kind: z.literal("group"),
        name: contentSchema(groupNameMaxLength),
      }),
    ])
  )
  .refine((layout) => {
    const shown = componentsOf(layout);
    return new Set(shown).size === shown.length;
  }, rule("duplicate"));

/** Who may see a published page (CONTEXT.md "Page access"): everyone, visitors who enter its password, the signed-in users of this install, or visitors from its allowed addresses. */
export const pageAccessModes = [
  "public",
  "password",
  "signed_in",
  "addresses",
] as const;
export const pageAccessModeSchema = z.enum(pageAccessModes);
export type PageAccessMode = z.infer<typeof pageAccessModeSchema>;

export const pagePasswordMinLength = 8;
export const pagePasswordMaxLength = 200;
export const allowedAddressesMax = 100;

/** A page's access as the operator sets it: the mode and the allowed addresses, which in password mode need no password and in addresses mode are the only way in; other modes keep none. */
export interface PageAccessRule {
  readonly addresses: readonly string[];
  readonly mode: PageAccessMode;
}

/** A page's access as it is stored: the rule, and a digest of its page password's hash, which every page pass names, so a new password ends them all. No password, no digest. */
export interface PageAccess extends PageAccessRule {
  readonly passwordDigest: string | undefined;
}

/** A public page's access: no rule at all. */
export const publicAccess: PageAccess = {
  addresses: [],
  mode: "public",
  passwordDigest: undefined,
};

/** The entries of an allowed addresses list as the field writes them: separated by commas, spaces or lines, blanks dropped. */
export function addressEntries(text: string): string[] {
  return text.split(addressSeparator).filter((entry) => entry !== "");
}

const addressSeparator = /[\s,]+/;

/** The access the editor saves: the mode, the allowed addresses where the mode reads them, and a new page password, left out to keep the one stored. Whether each address is an address or a range is the server's to judge. */
export const pageAccessInputSchema = z
  .object({
    addresses: z
      .array(z.string().trim().min(1).max(64))
      .max(allowedAddressesMax)
      .default([]),
    mode: pageAccessModeSchema,
    password: z
      .string()
      .min(pagePasswordMinLength)
      .max(pagePasswordMaxLength)
      .optional(),
  })
  .superRefine((access, context) => {
    if (access.mode === "addresses" && access.addresses.length === 0) {
      refuse(context, "no_allowed_address", ["addresses"]);
    }
  });
export type PageAccessInput = z.infer<typeof pageAccessInputSchema>;

export interface StatusPageFields {
  /** Public when absent. */
  readonly access?: PageAccessRule;
  readonly customDomain: string | undefined;
  readonly customization: PageCustomization;
  /** Served at the bare host; at most one page is. */
  readonly isDefault: boolean;
  readonly locale: Locale;
  /** Public only once published: an unpublished page is a visitor's not-found everywhere. */
  readonly published: boolean;
  readonly slug: string;
  readonly title: Content;
}

/** A page as an operator or an API key reads it: its access as it was set, and nothing of its password. */
export interface PageRecord extends StatusPageFields {
  readonly access: PageAccessRule;
  readonly createdAt: number;
  readonly id: string;
  readonly updatedAt: number;
}

/** A page as the install reads it, with the digest a page pass names, which never leaves it. */
export interface StatusPage extends PageRecord {
  readonly access: PageAccess;
}

/** A new page: its title in the page language; the rest, the other locale's title too, starts at its defaults and is edited on the page's editor. */
export const pageCreateSchema = z.object({
  locale: localeSchema,
  slug: pageSlugSchema,
  title: z.string().trim().min(1).max(pageTitleMaxLength),
});
export type PageCreateInput = z.infer<typeof pageCreateSchema>;

/** A page as the editor saves it; its title, description, footer link labels and group names hold the page language's text. A status name may be written in any locale alone: one without a name shows the catalog's word. */
const pageInput = z
  .object({
    access: pageAccessInputSchema
      .optional()
      .describe(
        "Who may see the page. Left out, it stays as it is. In `password` mode a body with no `password` keeps the one stored, and any other mode clears it."
      ),
    customDomain: customDomainSchema.optional(),
    customization: pageCustomizationSchema,
    isDefault: z.boolean(),
    layout: pageLayoutSchema,
    locale: localeSchema,
    published: z.boolean(),
    slug: pageSlugSchema,
    title: contentSchema(pageTitleMaxLength),
  })
  .superRefine((input, context) => {
    const required = (
      path: (string | number)[],
      content: Content | undefined
    ) => {
      if (!writtenIn(input.locale, content)) {
        refuse(context, "page_language_text", path);
      }
    };
    const { customization } = input;
    required(["title"], input.title);
    required(["customization", "description"], customization.description);
    for (const [row, link] of customization.footerLinks.entries()) {
      required(["customization", "footerLinks", row, "label"], link.label);
    }
    for (const [index, item] of input.layout.entries()) {
      if (item.kind === "group") {
        required(["layout", index, "name"], item.name);
      }
    }
  });
/** Dropped, a misspelled `access` or `password` would keep the old one, and the save answer done. */
export const pageInputSchema = strict(pageInput);
export type PageInput = z.infer<typeof pageInputSchema>;

export const pageEditSchema = z.object({
  id: z.string().min(1),
  input: pageInputSchema,
});

export const pageIdSchema = z.object({ id: z.string().min(1) });

/** A page's images. */
export const pageImageKinds = ["logo", "favicon", "cover"] as const;
export const pageImageKindSchema = z.enum(pageImageKinds);
export type PageImageKind = z.infer<typeof pageImageKindSchema>;

/** The largest file each image may be. */
export const pageImageMaxBytes: Readonly<Record<PageImageKind, number>> = {
  cover: 1_048_576,
  favicon: 262_144,
  logo: 262_144,
};

/** A stored image as the editor and the public page know it, without its bytes. */
export interface PageImage {
  readonly contentType: string;
  /** The SHA-256 of its bytes in hex; the URL carries it, so a new image is a new URL. */
  readonly hash: string;
  readonly kind: PageImageKind;
}

/** Where a visitor's browser fetches the image, on any host that serves the page. */
export function pageImageUrl(pageId: string, image: PageImage): string {
  return `/api/pages/${encodeURIComponent(pageId)}/${image.kind}?v=${image.hash}`;
}

/** An image upload's form: the page's id, the image's kind and the file. */
export interface PageImageUpload {
  readonly file: Blob;
  readonly id: string;
  readonly kind: PageImageKind;
}

/** Reads an upload's form data at the parse boundary; throws on a malformed one, as a Zod validator does. */
export function pageImageUploadOf(data: unknown): PageImageUpload {
  if (!(data instanceof FormData)) {
    throw new TypeError("an image upload is form data");
  }
  const id = data.get("id");
  const file = data.get("file");
  if (typeof id !== "string" || id === "" || !(file instanceof Blob)) {
    throw new TypeError("an image upload names its page and carries a file");
  }
  return { file, id, kind: pageImageKindSchema.parse(data.get("kind")) };
}

export const pageImageRemoveSchema = z.object({
  id: z.string().min(1),
  kind: pageImageKindSchema,
});

/** One page as the list shows it. */
export interface PageListItem {
  readonly components: number;
  /** Its status level now: the worst of the components it shows. */
  readonly level: StatusLevel;
  readonly page: PageRecord;
}

/** A component the editor can place, with its status now. */
export interface PlaceableComponent {
  readonly id: string;
  readonly name: Content;
  readonly status: StatusLevel;
}

/** What the page editor reads. */
export interface PageEditor {
  /** Every component of the install, in creation order. */
  readonly components: readonly PlaceableComponent[];
  readonly images: readonly PageImage[];
  readonly layout: PageLayout;
  readonly page: PageRecord;
  /** Each status level's own name in every locale: what a page shows where it names a level nothing of its own. */
  readonly statusNames: Readonly<
    Record<Locale, Readonly<Record<StatusLevel, string>>>
  >;
}

export type PageRefusal =
  | "invalid"
  | "not_found"
  | "unavailable"
  /** Another page has the slug. */
  | "slug_taken"
  /** Another page has the custom domain. */
  | "domain_taken"
  /** The custom domain is the public address's host, which serves the admin and the default page. */
  | "domain_public_address"
  /** Password mode with no page password stored and none given. */
  | "access_password_missing"
  /** An allowed address that is neither an IP address nor a CIDR range. */
  | "access_address_invalid";

export type PageListResult =
  | { readonly ok: true; readonly pages: readonly PageListItem[] }
  | { readonly ok: false; readonly reason: "unavailable" }
  /** A stored record this version cannot read; `id` names it. */
  | { readonly ok: false; readonly reason: "corrupt"; readonly id: string };

export type PageEditorResult =
  | { readonly ok: true; readonly editor: PageEditor }
  | { readonly ok: false; readonly reason: "not_found" | "unavailable" }
  | { readonly ok: false; readonly reason: "corrupt"; readonly id: string };

export type PageSaveResult =
  | { readonly ok: true; readonly page: PageRecord }
  | Invalid
  | { readonly ok: false; readonly reason: PageRefusal };

export type PageDeleteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "not_found" | "unavailable" };

export type PageImageRefusal =
  /** Not a PNG, JPEG, WebP or SVG (or an ICO, for a favicon). */
  "invalid" | "not_found" | "too_large" | "unavailable";

export type PageImageResult =
  | { readonly ok: true; readonly image: PageImage | undefined }
  | { readonly ok: false; readonly reason: PageImageRefusal };

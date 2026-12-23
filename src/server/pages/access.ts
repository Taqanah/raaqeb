/**
 * Page access: who may see a published status page. A private one lets in a signed-in user, a
 * visitor from an allowed address, and a visitor holding its page pass: a cookie naming a digest of
 * the password's hash, so a new password ends every pass. Wrong tries are counted per client.
 */
import { decrypt, encrypt, type InstallKey } from "@/server/boot/installkey.ts";
import { inRanges, isProxyEntry } from "@/server/boot/proxies.ts";
import { passwordDigest as storedDigest } from "@/server/storage/pages.ts";
import type { PageAccess } from "@/shared/schemas/page.ts";

/** How long a page pass lasts. */
export const passLifetimeMs = 30 * 24 * 60 * 60 * 1000;

/** What a request shows of the visitor: the client address the entry resolved behind the trusted proxies, the Cookie header, and whether it carries a live session of this install, read only when asked. */
export interface Visitor {
  readonly client: string | undefined;
  readonly cookie: string | null;
  readonly signedIn: () => Promise<boolean>;
}

/** The page whose access is judged: its id and its access. */
export interface GuardedPage {
  readonly access: PageAccess;
  readonly id: string;
}

/** The digest of a page password's stored hash that a page pass names, made where the page's row is read. */
export const passwordDigest: (hash: string) => string = storedDigest;

/** The name of the cookie that holds a page's pass. */
export function passCookieName(pageId: string): string {
  return `raaqeb.pass.${pageId}`;
}

/** A new page pass for the page as it is now, ending `passLifetimeMs` after `now`: the cookie's value. */
export function issuePass(
  key: InstallKey,
  page: GuardedPage,
  now: number
): Promise<string> {
  return encrypt(
    key,
    `${page.id} ${page.access.passwordDigest ?? ""} ${now + passLifetimeMs}`
  );
}

/** The Set-Cookie header that hands a visitor a page pass: HttpOnly, SameSite=Lax, for the whole host, Secure over https. */
export function passCookie(
  pageId: string,
  value: string,
  secure: boolean
): string {
  return `${passCookieName(pageId)}=${value}; Path=/; Max-Age=${passLifetimeMs / 1000}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** The value of one cookie in a Cookie header, or nothing. */
function cookieValue(header: string | null, name: string): string | undefined {
  for (const pair of (header ?? "").split(";")) {
    const [key = "", ...value] = pair.trim().split("=");
    if (key === name) {
      return value.join("=");
    }
  }
}

/** Whether the visitor's cookie holds a pass to the page as it is now: sealed with this key, naming the page and its password's digest, not yet ended. */
async function holdsPass(
  page: GuardedPage,
  cookie: string | null,
  key: InstallKey,
  now: number
): Promise<boolean> {
  const value = cookieValue(cookie, passCookieName(page.id));
  if (!(value && page.access.passwordDigest)) {
    return false;
  }
  const opened = await decrypt(key, value);
  const [id, digest, ends] = opened?.split(" ") ?? [];
  return (
    id === page.id &&
    digest === page.access.passwordDigest &&
    Number(ends) > now
  );
}

/** Whether the visitor may see the page: always for a public page; for a private one, by its allowed addresses, its page pass or a live session. */
export async function admits(
  page: GuardedPage,
  visitor: Visitor,
  key: InstallKey | undefined,
  now: number
): Promise<boolean> {
  const { access } = page;
  if (access.mode === "public") {
    return true;
  }
  const byAddress = access.mode === "password" || access.mode === "addresses";
  if (
    byAddress &&
    visitor.client !== undefined &&
    inRanges(access.addresses)(visitor.client)
  ) {
    return true;
  }
  if (
    access.mode === "password" &&
    key &&
    (await holdsPass(page, visitor.cookie, key, now))
  ) {
    return true;
  }
  return await visitor.signedIn();
}

/** The first allowed address that is neither an IP address nor a CIDR range, or nothing when all are. */
export function refusedAddress(
  addresses: readonly string[]
): string | undefined {
  return addresses.find((entry) => !isProxyEntry(entry));
}

/** A private page's password: ten wrong tries per client in ten minutes. */
export const attemptsPerClient = 10;
export const attemptPeriodMs = 10 * 60 * 1000;

import {
  createFileRoute,
  Outlet,
  useLocation,
  useRouter,
} from "@tanstack/react-router";
import {
  createIsomorphicFn,
  createServerFn,
  useServerFn,
} from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import {
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useState,
} from "react";
import { OperatorCalendarProvider } from "@/admin/shell/calendar.tsx";
import { InstallLanguageProvider } from "@/admin/shell/content.tsx";
import { HealthBanners } from "@/admin/shell/health-banners.tsx";
import { HoldBanner } from "@/admin/shell/hold-banner.tsx";
import { IdentitiesBanner } from "@/admin/shell/identities-banner.tsx";
import { FormGate, RoleProvider, useCan } from "@/admin/shell/role.tsx";
import { AdminShell } from "@/admin/shell/shell.tsx";
import { ssoIssuerOf } from "@/server/auth/auth.ts";
import type { Operator } from "@/server/auth/session.ts";
import { readNewerRelease, refreshRelease } from "@/server/release/release.ts";
import { checksVerdict } from "@/server/scheduler/health.ts";
import { readNotificationHold } from "@/server/settings/hold.ts";
import { readInstallLanguage } from "@/server/settings/language.ts";
import { readOperatorClock } from "@/server/settings/operator.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { countMarkedIdentities } from "@/server/team/team.ts";
import type { Locale } from "@/shared/i18n/locale.ts";
import type { Calendar } from "@/shared/schemas/clock.ts";
import type { ChecksVerdict } from "@/shared/schemas/health.ts";
import type { Release } from "@/shared/schemas/release.ts";
import { sidebarOpenFromCookie } from "@/shared/ui/sidebar.tsx";
import { permitted, readSession, refusalNow } from "./-admin.ts";
import { endHoldFn } from "./-hold.ts";
import { readMonitorChoicesFn } from "./-monitors.ts";
import { requireOnboardingDone } from "./-onboarding.ts";

// The admin route guard: every route under /admin needs a
// signed-in operator, read on the server from the session cookie by the
// operator middleware, which sends a request without one to the sign-in page
// and forwards a refreshed cookie. During onboarding the request goes to
// onboarding first. The shell renders around every admin page
// from here.
//
// The guard on the server render: onboarding first, then the session. On a
// client navigation a click between admin pages skips it: every
// admin page reads through a server function behind the operator
// middleware, which sends a caller whose session ended to sign-in. Entering
// the admin from outside it still checks the session before anything
// renders, since a cached admin page would otherwise show before its
// reload's redirect; a session means onboarding is over.
const guard = createIsomorphicFn()
  .server(async (_cause: string): Promise<void> => {
    await requireOnboardingDone();
    await readSession();
  })
  .client(async (cause: string): Promise<void> => {
    if (cause === "enter") {
      await readSession();
    }
  });

interface ShellData {
  /** The calendar the operator reads dates in, for the pages that load no clock. */
  readonly calendar: Calendar;
  /** Whether the checks are recorded and judged. */
  readonly checks: ChecksVerdict;
  /** The channels that are not delivering; none until the operator's second step. */
  readonly failingChannels: readonly {
    readonly id: string;
    readonly name: string;
  }[];
  /** Whether an import's notification hold lasts. */
  readonly held: boolean;
  /** Whose text install-wide content requires. */
  readonly installLanguage: Locale;
  /** How many linked identities an owner should look at; none while the list is closed to the operator. */
  readonly markedIdentities: number;
  readonly operator: Operator;
  /** An owner requires a second step the operator has not switched on: they reach their own account alone. */
  readonly pending: boolean;
  readonly release: Release | undefined;
  readonly sidebarOpen: boolean;
}

async function namesOf(
  storage: Pick<Storage, "channels">,
  ids: readonly string[]
): Promise<ShellData["failingChannels"]> {
  return ids.length === 0
    ? []
    : (await storage.channels.list())
        .filter(({ id }) => ids.includes(id))
        .map(({ id, name }) => ({ id, name }));
}

// What the shell needs for its first paint: the operator, the release, the
// sidebar and the operator's calendar. The daily release check runs in the
// background from here when its stored answer is older than a day; the
// banner shows the answer of an earlier visit, never waits for this one. The
// router reads it again only when the operator enters /admin or a page
// invalidates the matches, never on a click between admin pages
// (load-client.js, the "stay" rule).
const readShell = createServerFn({ method: "GET" })
  .middleware([permitted("profile")])
  .handler(async ({ context }): Promise<ShellData> => {
    const headers = new Headers(getRequestHeaders());
    refreshRelease(context.storage, { fetch, now: Date.now }).catch(
      () => undefined
    );
    const pending =
      (await refusalNow(context.storage, context.operator, "read")) ===
      "second_step";
    return {
      checks: context.scheduler
        ? checksVerdict(context.scheduler.recording())
        : "ok",
      calendar: (
        await readOperatorClock(context.storage, context.operator.preferences)
      ).calendar,
      failingChannels: pending
        ? []
        : await namesOf(
            context.storage,
            context.scheduler?.failingChannels() ?? []
          ),
      held: (await readNotificationHold(context.storage)) !== undefined,
      installLanguage: await readInstallLanguage(context.storage),
      markedIdentities: pending
        ? 0
        : await countMarkedIdentities(
            context.storage,
            context.operator,
            await ssoIssuerOf(context.auth)
          ),
      operator: context.operator,
      pending,
      release: await readNewerRelease(context.storage),
      sidebarOpen: sidebarOpenFromCookie(headers.get("cookie")),
    };
  });

export const Route = createFileRoute("/admin")({
  beforeLoad: ({ cause }) => guard(cause),
  component: AdminLayout,
  loader: ({ abortController: { signal } }) => readShell({ signal }),
  // Without the endless staleTime a page's refresh reads the shell too. Never `false`: that drops the read a save started when the operator leaves the page before its answer.
  shouldReload: ({ cause }) => cause === "enter" || undefined,
  staleTime: Number.POSITIVE_INFINITY,
});

/** The hold's banner, with its button for a role that may end it; the shell reads again once it ended. */
function Hold(): ReactNode {
  const allowed = useCan("channels");
  const end = useServerFn(endHoldFn);
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const onEnd = useCallback(() => {
    setPending(true);
    setFailed(false);
    end()
      .then((result) => {
        setFailed(!result.ok);
        return result.ok ? router.invalidate() : undefined;
      })
      .catch(() => setFailed(true))
      .finally(() => setPending(false));
  }, [end, router]);
  return (
    <HoldBanner
      failed={failed}
      onEnd={allowed ? onEnd : undefined}
      pending={pending}
    />
  );
}

function AdminLayout() {
  const {
    calendar,
    checks,
    failingChannels,
    held,
    installLanguage,
    markedIdentities,
    operator,
    pending,
    release,
    sidebarOpen,
  } = Route.useLoaderData();
  // Through useServerFn, a redirect the session check throws navigates (an expired session goes to sign-in).
  const readMonitors = useServerFn(readMonitorChoicesFn);
  const router = useRouter();
  const onChannels = useCallback(() => {
    // The shell alone, since this comes every minute while a channel fails.
    router
      .invalidate({ filter: ({ routeId }) => routeId === "/admin" })
      .catch(() => undefined);
  }, [router]);
  const pathname = useLocation({ select: (location) => location.pathname });
  // Each page's skeleton is a chunk of its own (vite.config.ts); loaded once the shell is up, it is there when a click asks for it.
  useEffect(() => {
    for (const route of Object.values(router.routesById)) {
      route.options.pendingComponent?.preload?.();
    }
  }, [router]);
  return (
    <RoleProvider pending={pending} role={operator.role}>
      <AdminShell
        banners={
          <>
            <HealthBanners
              channels={failingChannels}
              checks={checks}
              onChannels={onChannels}
            />
            {held ? <Hold /> : null}
            {markedIdentities > 0 ? (
              <IdentitiesBanner count={markedIdentities} />
            ) : null}
          </>
        }
        operatorEmail={operator.email}
        readMonitors={readMonitors}
        release={release}
        sidebarOpen={sidebarOpen}
      >
        <InstallLanguageProvider value={installLanguage}>
          <OperatorCalendarProvider value={calendar}>
            {/* A page whose skeleton has not loaded yet suspends here, inside the shell, not at the document's root. */}
            <Suspense>
              <FormGate pathname={pathname}>
                <Outlet />
              </FormGate>
            </Suspense>
          </OperatorCalendarProvider>
        </InstallLanguageProvider>
      </AdminShell>
    </RoleProvider>
  );
}

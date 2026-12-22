/**
 * The settings area's frame. Its pages are in two groups: what belongs to the
 * signed-in operator, and what changes Raaqeb for everyone. The stylesheet alone
 * shows either a row of tabs or one list of both groups (`settings-frame`).
 */
import { createLink, Link, useLocation } from "@tanstack/react-router";
import {
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useRef,
} from "react";
import { Page } from "@/admin/shell/page.tsx";
import { useAllows } from "@/admin/shell/role.tsx";
import type { Permission } from "@/shared/domain/roles.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import { cn } from "@/shared/ui/cn.ts";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronEndIcon,
} from "@/shared/ui/icons.tsx";

const trailingSlash = /\/$/;

interface SettingsPage {
  readonly label: MessageId;
  readonly permission: Permission;
  readonly to: string;
}

interface SettingsGroup {
  readonly label: MessageId;
  readonly pages: readonly SettingsPage[];
}

const groups: readonly SettingsGroup[] = [
  {
    label: "setting_my_account",
    pages: [
      {
        label: "setting_account",
        permission: "profile",
        to: "/admin/settings/account",
      },
      {
        label: "setting_sign_in",
        permission: "profile",
        to: "/admin/settings/sign-in",
      },
      {
        label: "setting_api_keys",
        permission: "profile",
        to: "/admin/settings/api-keys",
      },
    ],
  },
  {
    label: "app_nav_install",
    pages: [
      {
        label: "setting_general",
        permission: "settings",
        to: "/admin/settings",
      },
      {
        label: "setting_appearance",
        permission: "settings",
        to: "/admin/settings/appearance",
      },
      {
        label: "setting_sso",
        permission: "security",
        to: "/admin/settings/single-sign-on",
      },
      {
        label: "setting_storage",
        permission: "settings",
        to: "/admin/settings/storage",
      },
      {
        label: "setting_metrics",
        permission: "settings",
        to: "/admin/settings/metrics",
      },
      {
        label: "setting_locations",
        permission: "settings",
        to: "/admin/settings/locations",
      },
      {
        label: "setting_export_import",
        permission: "transfer",
        to: "/admin/settings/export",
      },
      {
        label: "setting_setup_check",
        permission: "settings",
        to: "/admin/settings/setup-check",
      },
    ],
  },
];

// The track's padding hangs outside its height, so the row, the switch and the list's button each take a control's.
const track =
  "-my-0.5 tabs:flex hidden w-fit max-w-full flex-wrap gap-0.5 rounded-lg bg-subtle p-0.5";

/** A tab's look, raised while it is the open one. */
function tab(active: boolean): string {
  return cn(
    "flex h-control shrink-0 items-center whitespace-nowrap rounded-md px-2.5 text-sm transition-colors",
    active
      ? "bg-segment font-medium text-foreground shadow-xs"
      : "text-muted-foreground hover:text-foreground"
  );
}

/** A link to a group, marked as the open one in its own words: the router would announce it as a second current page. */
const GroupLink = createLink(
  ({ open, ...props }: ComponentProps<"a"> & { readonly open: boolean }) => (
    <a {...props} aria-current={open ? "true" : undefined} />
  )
);

/** Both groups' pages under one button: the browser's own disclosure, so it opens before the page's scripts run. */
function PageList({
  offered,
  open,
  page,
}: {
  readonly offered: readonly SettingsGroup[];
  readonly open: SettingsGroup | undefined;
  readonly page: SettingsPage | undefined;
}): ReactNode {
  const { t } = useMessages();
  const list = useRef<HTMLDetailsElement>(null);
  // The area's frame stays from page to page, so a chosen page closes the list itself and gives the button the focus its link held.
  const close = useCallback((event: MouseEvent) => {
    if (list.current && !(event.metaKey || event.ctrlKey || event.shiftKey)) {
      list.current.open = false;
      list.current.querySelector("summary")?.focus();
    }
  }, []);
  return (
    <nav aria-label={t("setting_title")} className="-my-px tabs:hidden">
      <details
        className="group/list w-full rounded-lg border border-border bg-background sm:w-72"
        data-slot="settings-menu"
        ref={list}
      >
        <summary className="flex h-control cursor-pointer select-none list-none items-center gap-1.5 rounded-lg px-3 font-medium text-sm hover:bg-muted [&::-webkit-details-marker]:hidden">
          {page && open ? (
            <>
              <span className="text-muted-foreground">{t(open.label)}</span>
              <ChevronEndIcon className="size-icon shrink-0 text-muted-foreground" />
            </>
          ) : null}
          <span className="min-w-0 truncate">
            {t(page?.label ?? "setting_title")}
          </span>
          <ChevronDownIcon className="ms-auto size-icon shrink-0 text-muted-foreground group-open/list:rotate-180" />
        </summary>
        <div className="border-border border-t p-1">
          {offered.map((group) => (
            <div data-slot="settings-menu-group" key={group.label}>
              <p className="px-2 py-1.5 font-medium text-muted-foreground text-xs">
                {t(group.label)}
              </p>
              <ul aria-label={t(group.label)}>
                {group.pages.map((one) => (
                  <li key={one.to}>
                    <Link
                      activeOptions={{ exact: true }}
                      aria-current={one === page ? "page" : undefined}
                      className="flex min-h-control items-center rounded-md px-2 text-sm hover:bg-accent"
                      onClick={close}
                      to={one.to}
                    >
                      {t(one.label)}
                      {one === page ? (
                        <CheckIcon className="ms-auto size-icon shrink-0" />
                      ) : null}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </details>
    </nav>
  );
}

/** The area's title, the way between its pages and the open page. */
export function SettingsFrame({
  children,
}: {
  readonly children: ReactNode;
}): ReactNode {
  const { t } = useMessages();
  const allowed = useAllows();
  const pathname = useLocation({
    select: (location) => location.pathname.replace(trailingSlash, ""),
  });
  const offered = groups
    .map((group) => ({
      ...group,
      pages: group.pages.filter((one) => allowed(one.permission)),
    }))
    .filter((group) => group.pages.length > 0);
  const page = offered
    .flatMap((group) => group.pages)
    .find((one) => one.to === pathname);
  // An address no page has shows the last group.
  const open =
    offered.find((group) => group.pages.some((one) => one === page)) ??
    offered.at(-1);
  return (
    <div
      className="settings-frame"
      data-tabs={Math.max(...offered.map((group) => group.pages.length))}
    >
      <Page
        action={
          offered.length > 1 ? (
            <nav
              aria-label={t("setting_title")}
              className={track}
              data-slot="settings-groups"
            >
              {offered.map((group) => (
                <GroupLink
                  className={tab(group === open)}
                  key={group.label}
                  open={group === open}
                  to={group.pages[0]?.to}
                >
                  {t(group.label)}
                </GroupLink>
              ))}
            </nav>
          ) : null
        }
        title={t("setting_title")}
      >
        {open ? (
          <nav
            aria-label={t(open.label)}
            className={track}
            data-slot="settings-pages"
          >
            {open.pages.map((one) => (
              <Link
                // The general page's address starts every other's: only an exact match is current.
                activeOptions={{ exact: true }}
                aria-current={one === page ? "page" : undefined}
                className={tab(one === page)}
                key={one.to}
                to={one.to}
              >
                {t(one.label)}
              </Link>
            ))}
          </nav>
        ) : null}
        <PageList offered={offered} open={open} page={page} />
        {children}
      </Page>
    </div>
  );
}

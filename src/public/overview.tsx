/**
 * Each view renders from its JSON document and nothing else, on the server and in the browser
 * (ADR-0006, ADR-0009). The page's own colours and custom CSS come last, so they win.
 */
import { useRouter } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { barSpans, lastDaysUptime } from "@/shared/domain/bar.ts";
import {
  type StatusNames,
  statusNamesIn,
  worstStatus,
} from "@/shared/domain/status.ts";
import { formatUptime } from "@/shared/i18n/format.ts";
import { directionOf, type Locale } from "@/shared/i18n/locale.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import type { Calendar } from "@/shared/schemas/clock.ts";
import type { Content } from "@/shared/schemas/content.ts";
import {
  feedUrl,
  type OverviewComponent,
  type OverviewDocument,
  type OverviewPage,
  overviewUrl,
  type PublicView,
  viewPath,
} from "@/shared/schemas/overview.ts";
import { type StatusLevel, statusLevels } from "@/shared/schemas/status.ts";
import { PageStatusColours } from "@/shared/ui/badge.tsx";
import { buttonVariants } from "@/shared/ui/button.tsx";
import { Card } from "@/shared/ui/card.tsx";
import { cn } from "@/shared/ui/cn.ts";
import { Empty, EmptyDescription } from "@/shared/ui/empty.tsx";
import {
  CalendarIcon,
  ChevronDownIcon,
  ChevronEndIcon,
} from "@/shared/ui/icons.tsx";
import { localeNames } from "@/shared/ui/locale-switcher.tsx";
import {
  pageColourVariants,
  StatusLevelBadge,
  StatusLevelIcon,
} from "@/shared/ui/status-level.tsx";
import { spanShown } from "@/shared/ui/uptime-bar.tsx";
import { websiteHome } from "@/shared/ui/website.ts";
import { UptimeBar } from "./bar.tsx";
import { Affected, IncidentRow, MaintenanceCard } from "./cards.tsx";
import { quietLink, ViewLink } from "./link.tsx";
import { useLiveRefresh } from "./live.ts";
import { PageProse, Prose, useContent } from "./prose.tsx";
import {
  type Subscribe,
  SubscribeButton,
  SubscribeForm,
} from "./subscribe.tsx";
import { ThemeSwitch } from "./theme.tsx";
import { type TimeContext, useVisitorClock, When } from "./when.tsx";

const bannerWords: Readonly<Record<StatusLevel, MessageId>> = {
  degraded_performance: "public_banner_degraded_performance",
  major_outage: "public_banner_major_outage",
  operational: "public_banner_operational",
  partial_outage: "public_banner_partial_outage",
  under_maintenance: "public_banner_under_maintenance",
};

const bannerWordsOfAll: Readonly<Record<StatusLevel, MessageId>> = {
  degraded_performance: "public_banner_all_degraded_performance",
  major_outage: "public_banner_all_major_outage",
  operational: "public_banner_operational",
  partial_outage: "public_banner_all_partial_outage",
  under_maintenance: "public_banner_all_under_maintenance",
};

/** The status family's variable each level takes its colour from. */
const levelTokens: Readonly<Record<StatusLevel, string>> = {
  degraded_performance: "degraded",
  major_outage: "down",
  operational: "up",
  partial_outage: "partial",
  under_maintenance: "maintenance",
};

/** A status mark or word nothing confirms any longer. */
const unconfirmed = "text-muted-foreground";

const bannerText: Readonly<Record<StatusLevel, string>> = {
  degraded_performance: "text-status-degraded-text",
  major_outage: "text-status-down-text",
  operational: "text-foreground",
  partial_outage: "text-status-partial-text",
  under_maintenance: "text-status-maintenance-text",
};

/**
 * The page's own colours and CSS as one style element: each status colour
 * a page picked replaces its level's colour and soft tint, the brand colour
 * tints its links and fills its buttons, and the custom CSS comes last. Colours are hex by their
 * schema and the CSS never holds `</`, so neither can end the element.
 */
/** White or black, whichever has the higher contrast on the `#rrggbb` colour, by WCAG's relative luminance. */
function textOn(hex: string): "#000000" | "#ffffff" {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.040_45
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
  return 1.05 / (luminance + 0.05) >= (luminance + 0.05) / 0.05
    ? "#ffffff"
    : "#000000";
}

export function pageStyle(page: OverviewPage): string {
  const rules: string[] = [];
  for (const level of statusLevels) {
    const colour = page.statusColours[level];
    if (!colour) {
      continue;
    }
    const token = levelTokens[level];
    rules.push(
      `--status-${token}:${colour}`,
      `--status-${token}-soft:color-mix(in oklab,${colour} 14%,var(--background))`
    );
  }
  if (page.brandColour) {
    rules.push(
      `--brand:${page.brandColour}`,
      `--action:${page.brandColour}`,
      `--action-foreground:${textOn(page.brandColour)}`
    );
  }
  const root = rules.length > 0 ? `:root{${rules.join(";")}}` : "";
  return `${root}${page.customCss ?? ""}`;
}

function Header({
  action,
  page,
  still,
  suffix,
  view,
}: {
  /** What the view adds beside the language switch: the overview's subscribe button. */
  readonly action: ReactNode;
  readonly page: OverviewPage;
  readonly still: boolean;
  /** The view's own part of its address, for the language switch; nothing hides the switch. */
  readonly suffix: string | undefined;
  readonly view: PublicView;
}): ReactNode {
  const { t } = useMessages();
  const other: Locale = view.locale === "ar" ? "en" : "ar";
  return (
    <header className="flex flex-wrap items-center justify-between gap-4 border-border border-b pb-6">
      <div className="flex min-w-0 items-center gap-3">
        {page.images.logo ? (
          <img
            alt=""
            className="size-10 shrink-0 rounded-lg object-contain"
            height={40}
            src={page.images.logo}
            width={40}
          />
        ) : null}
        <div className="flex min-w-0 flex-col gap-0.5">
          {/* The page's own text, inline in its language's direction, still lines up with the page's start. */}
          <h1 className="font-semibold text-lg" data-slot="page-title">
            <ViewLink
              className={quietLink}
              reload={still}
              suffix=""
              view={view}
            >
              <Prose content={page.title} />
            </ViewLink>
          </h1>
          {page.description ? (
            <p className="text-muted-foreground text-sm">
              <Prose content={page.description} />
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex items-center gap-2">
        {suffix === undefined ? null : (
          <a
            aria-label={t("app_language")}
            className={buttonVariants({ size: "sm", variant: "outline" })}
            data-slot="page-locale"
            dir={directionOf(other)}
            href={viewPath(view.paths, other, suffix)}
            lang={other}
          >
            {localeNames[other]}
          </a>
        )}
        {action}
      </div>
    </header>
  );
}

/** Without JavaScript nothing ever refreshes, so the line always shows there. */
export function LastConfirmed({
  at,
  stale,
  time,
}: {
  readonly at: string;
  readonly stale: boolean;
  readonly time: TimeContext;
}): ReactNode {
  const { t } = useMessages();
  const line = (
    <p className="text-muted-foreground text-sm" data-slot="last-confirmed">
      {t("public_last_confirmed")} <When at={at} clockOnly time={time} />
    </p>
  );
  return stale ? line : <noscript>{line}</noscript>;
}

/** Never says which monitor or why: the visitor may be anyone. */
function DetectedRow({
  at,
  components,
  stale,
  time,
}: {
  readonly at: string;
  readonly components: readonly OverviewComponent[];
  readonly stale: boolean;
  readonly time: TimeContext;
}): ReactNode {
  const { t } = useMessages();
  return (
    <div
      className="flex gap-3 border-inherit border-t bg-card px-4 py-4"
      data-slot="detected-outage"
    >
      <StatusLevelIcon
        className={cn(stale && unconfirmed)}
        level={worstStatus(components.map((each) => each.status))}
      />
      <div className="flex min-w-0 flex-col gap-1.5">
        <p className="text-sm">
          {t("public_detected")} <When at={at} clockOnly time={time} />
          {". "}
          <span className="text-muted-foreground">
            {t("public_detected_next")}
          </span>
        </p>
        <Affected
          ids={components.map((each) => each.id)}
          names={new Map(components.map((each) => [each.id, each.name]))}
        />
      </div>
    </div>
  );
}

/** The page's level as its sentence on no box, which loses its colour once nothing confirms it; then its open incidents and an outage no one has written about as rows of one card. */
function StatusCard({
  confirmedAt,
  detected,
  everyComponent,
  incidents,
  label,
  level,
  names,
  stale,
  time,
  view,
}: {
  readonly confirmedAt: string;
  readonly detected:
    | { readonly at: string; readonly components: readonly OverviewComponent[] }
    | undefined;
  /** Whether every component the page shows is at its level. */
  readonly everyComponent: boolean;
  readonly incidents: OverviewDocument["incidents"];
  readonly label: string | undefined;
  readonly level: StatusLevel;
  readonly names: ReadonlyMap<string, Content>;
  readonly stale: boolean;
  readonly time: TimeContext;
  readonly view: PublicView;
}): ReactNode {
  const { t } = useMessages();
  return (
    <section className="flex flex-col gap-4" data-slot="page-status">
      {/* A live region, so a screen reader hears the level change. */}
      <div
        className="flex flex-col gap-0.5"
        data-level={level}
        data-slot="page-banner"
        role="status"
      >
        <p
          className={cn(
            "font-semibold text-lg",
            stale ? unconfirmed : bannerText[level]
          )}
        >
          {label ?? t((everyComponent ? bannerWordsOfAll : bannerWords)[level])}
        </p>
        <LastConfirmed at={confirmedAt} stale={stale} time={time} />
      </div>
      {incidents.length > 0 || detected ? (
        <div className="overflow-hidden rounded-xl bg-card ring-line [&>*:first-child]:border-t-0">
          {incidents.map((incident) => (
            <IncidentRow
              incident={incident}
              key={incident.id}
              level={level}
              names={names}
              stale={stale}
              time={time}
              view={view}
            />
          ))}
          {detected ? (
            <DetectedRow {...detected} stale={stale} time={time} />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** A component's uptime beside its name: over the days its bar shows at each width, or over the whole bar's length when the page hides the bar. */
function UptimeFigures({
  component,
}: {
  readonly component: OverviewComponent;
}): ReactNode {
  const { locale, t } = useMessages();
  const { days, uptime } = component;
  if (!uptime) {
    return null;
  }
  const figure = (value: NonNullable<OverviewComponent["uptime"]>) =>
    t("public_uptime", { uptime: formatUptime(locale, value) });
  if (!days) {
    return (
      <span
        className="text-muted-foreground text-xs tabular-nums"
        data-slot="uptime-figure"
      >
        {figure(uptime)}
      </span>
    );
  }
  const spans = barSpans(days.length);
  return spans.map((count, place) => {
    const shown = lastDaysUptime(days, count);
    return shown ? (
      <span
        className={cn(
          "text-muted-foreground text-xs tabular-nums",
          spanShown(place, spans.length)
        )}
        data-days={count}
        data-slot="uptime-figure"
        key={count}
      >
        {figure(shown)}
      </span>
    ) : null;
  });
}

/** A status word on a phone: on a line of its own, where a page's own name for a state can still be wider than the row, it breaks. */
const wordOnPhone =
  "max-sm:wrap-break-word max-sm:block max-sm:min-w-0 max-sm:shrink max-sm:whitespace-normal max-sm:text-end";

function ComponentRow({
  calendar,
  component,
  labels,
  nested,
  stale,
  view,
}: {
  readonly calendar: Calendar;
  readonly component: OverviewComponent;
  readonly labels: StatusNames;
  readonly nested: boolean;
  /** Whether nothing confirms its status any longer. */
  readonly stale: boolean;
  readonly view: PublicView;
}): ReactNode {
  return (
    <li
      className={cn(
        "flex flex-col gap-3 px-(--card-spacing) py-4",
        nested && "ps-9"
      )}
      data-component={component.id}
      data-slot="page-component"
    >
      {/* What the row holds beside the word is one item, so on a phone a word with no room beside it takes a line of its own and moves nothing. */}
      <div
        className={cn(
          "flex items-start gap-y-0.5 max-sm:flex-wrap",
          // With no figure, the gap before its empty place is the one before the word.
          component.uptime && "gap-x-2"
        )}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5 max-sm:basis-auto">
          <StatusLevelIcon
            className={cn("mt-px", stale && unconfirmed)}
            level={component.status}
          />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="font-medium text-sm">
              <Prose content={component.name} />
            </span>
            {component.description ? (
              <span className="text-muted-foreground text-xs">
                <Prose content={component.description} />
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <UptimeFigures component={component} />
          </div>
        </div>
        <StatusLevelBadge
          // The icon carries the operational level; its word stays for a screen reader.
          className={
            component.status === "operational"
              ? "sr-only"
              : cn("ms-auto", wordOnPhone, stale && unconfirmed)
          }
          label={labels[component.status]}
          level={component.status}
          mark={false}
          slot="component-status"
        />
      </div>
      {component.days ? (
        <UptimeBar
          calendar={calendar}
          days={component.days}
          labels={labels}
          percentages={component.uptime !== undefined}
          view={view}
        />
      ) : null}
    </li>
  );
}

function Components({
  document,
  stale,
  view,
}: {
  readonly document: OverviewDocument;
  readonly stale: boolean;
  readonly view: PublicView;
}): ReactNode {
  const { locale, t } = useMessages();
  const labels = statusNamesIn(document.page.labels, locale);
  return (
    <section className="flex flex-col gap-3" data-slot="page-components">
      <h2 className="font-medium text-base">{t("public_components")}</h2>
      {document.items.length === 0 ? (
        <Empty>
          <EmptyDescription>{t("public_no_components")}</EmptyDescription>
        </Empty>
      ) : (
        // Nothing clips the list, so a day's card can float out of it.
        <Card className="overflow-visible py-0">
          <ul className="divide-y divide-border">
            {document.items.map((item) =>
              item.kind === "component" ? (
                <ComponentRow
                  calendar={document.calendar}
                  component={item.component}
                  key={item.component.id}
                  labels={labels}
                  nested={false}
                  stale={stale}
                  view={view}
                />
              ) : (
                // A group's first component names it: a component shows once on a page, a group's name may repeat.
                <li data-slot="page-group" key={item.components[0]?.id}>
                  {/* Folded while all is well, open while any component is not; a native details, so it folds without JavaScript. */}
                  <details
                    className="group/fold"
                    open={item.status !== "operational"}
                  >
                    {/* The name's part is one item, so on a phone only the word drops to a line of its own. */}
                    <summary className="flex cursor-pointer list-none items-center gap-x-2.5 gap-y-0.5 px-(--card-spacing) py-3 max-sm:flex-wrap [&::-webkit-details-marker]:hidden">
                      <span className="flex min-w-0 items-center gap-2.5 sm:contents">
                        <StatusLevelIcon
                          className={cn(stale && unconfirmed)}
                          level={item.status}
                        />
                        <Prose
                          className="font-semibold text-sm"
                          content={item.name}
                        />
                        <span className="whitespace-nowrap text-muted-foreground text-xs">
                          {t("public_group_size", {
                            count: item.components.length,
                          })}
                        </span>
                        <ChevronEndIcon className="size-4 text-muted-foreground group-open/fold:hidden" />
                        <ChevronDownIcon className="hidden size-4 text-muted-foreground group-open/fold:block" />
                      </span>
                      <StatusLevelBadge
                        className={
                          item.status === "operational"
                            ? "sr-only"
                            : cn("ms-auto", wordOnPhone, stale && unconfirmed)
                        }
                        label={labels[item.status]}
                        level={item.status}
                        mark={false}
                        slot="group-status"
                      />
                    </summary>
                    <ul className="divide-y divide-border border-border border-t">
                      {item.components.map((component) => (
                        <ComponentRow
                          calendar={document.calendar}
                          component={component}
                          key={component.id}
                          labels={labels}
                          nested
                          stale={stale}
                          view={view}
                        />
                      ))}
                    </ul>
                  </details>
                </li>
              )
            )}
          </ul>
        </Card>
      )}
    </section>
  );
}

/** The page's links, the powered-by line and the theme switch; a not-found, served still with no script to run it, has no theme switch. */
function Footer({
  page,
  still,
}: {
  readonly page: OverviewPage;
  readonly still: boolean;
}): ReactNode {
  const { locale, t } = useMessages();
  const shown = useContent();
  const link = quietLink;
  return (
    <footer className="flex flex-col gap-4 border-border border-t pt-6 text-muted-foreground text-sm">
      {page.footerLinks.length > 0 || page.contactUrl ? (
        <nav
          aria-label={t("public_footer_links")}
          className="flex flex-wrap gap-x-5 gap-y-2"
          data-slot="page-links"
        >
          {page.footerLinks.map((each, place) => {
            const label = shown(each.label);
            return (
              <a
                className={link}
                dir={label.dir}
                href={each.url}
                // biome-ignore lint/suspicious/noArrayIndexKey: the page's links in its order; two may share a URL or a label
                key={place}
                lang={label.lang}
              >
                {label.text}
              </a>
            );
          })}
          {page.contactUrl ? (
            <a className={link} data-slot="page-contact" href={page.contactUrl}>
              {t("public_contact")}
            </a>
          ) : null}
        </nav>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {page.poweredBy ? (
          <a
            className={`${link} text-xs`}
            data-slot="powered-by"
            // The website in the language the visitor reads, which a page shown under /en makes English.
            href={websiteHome(locale)}
            rel="noopener"
          >
            {t("public_powered_by")}
          </a>
        ) : (
          <span />
        )}
        {still ? null : <ThemeSwitch fallback={page.theme} />}
      </div>
    </footer>
  );
}

/** Every component the page shows, a group's among them, in its order. */
function componentsShown(document: OverviewDocument): OverviewComponent[] {
  return document.items.flatMap((item) =>
    item.kind === "component" ? [item.component] : item.components
  );
}

/** Every view's frame: the page's header, the view, the footer and the page's own style. `suffix` is the view's own part of its address, for the language switch; a subscription's page, which has one language, passes none. */
export function PageFrame({
  action,
  children,
  page,
  still = false,
  suffix,
  view,
}: {
  /** What the view adds to the header beside the language switch. */
  readonly action?: ReactNode;
  readonly children: ReactNode;
  readonly page: OverviewPage;
  /** A not-found: nothing to refresh, and its links load a new document, since the browser cannot read its frame again. */
  readonly still?: boolean;
  readonly suffix: string | undefined;
  readonly view: PublicView;
}): ReactNode {
  const { locale, t } = useMessages();
  const style = pageStyle(page);
  // The render's nonce, which the answer's policy names; the browser hides it once parsed, so it differs in hydration alone.
  const nonce = useRouter().options.ssr?.nonce;
  return (
    <div
      className="min-h-dvh bg-background text-foreground"
      data-page={page.id}
      data-slot="status-page"
    >
      {view.preview ? (
        <p
          className="border-b bg-muted px-5 py-2 text-center text-muted-foreground text-sm"
          data-slot="preview-banner"
          role="status"
        >
          {t("public_preview_banner")}
        </p>
      ) : null}
      <main className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-5 py-10 sm:px-6 sm:py-14">
        <PageProse locale={page.locale} view={locale}>
          <PageStatusColours value={pageColourVariants(page.statusColours)}>
            <Header
              action={action}
              page={page}
              still={still}
              suffix={suffix}
              view={view}
            />
            {children}
            <Footer page={page} still={still} />
          </PageStatusColours>
        </PageProse>
      </main>
      {style === "" ? null : (
        <style
          // biome-ignore lint/security/noDangerouslySetInnerHtml: the page's own CSS, refused on save when it holds `</`
          dangerouslySetInnerHTML={{ __html: style }}
          nonce={nonce}
          suppressHydrationWarning
        />
      )}
    </div>
  );
}

/** How a view writes its times, from its document's calendar and clock and the visitor's once mounted. */
export function useViewTime(document: {
  readonly calendar: OverviewDocument["calendar"];
  readonly clock: OverviewDocument["clock"];
  readonly timeZone: string;
}): TimeContext {
  const visitor = useVisitorClock();
  return {
    calendar: document.calendar,
    clock: document.clock,
    timeZone: document.timeZone,
    visitor,
  };
}

export function Overview({
  document,
  subscribe,
  view,
}: {
  readonly document: OverviewDocument;
  /** The subscribe form's post, the route's server function. */
  readonly subscribe: Subscribe;
  readonly view: PublicView;
}): ReactNode {
  const { locale, t } = useMessages();
  const time = useViewTime(document);
  const stale = useLiveRefresh({
    confirmedAt: document.confirmedAt,
    url: overviewUrl(document.page.id),
  });
  // For the cards' chips.
  const components = componentsShown(document);
  const names = new Map(components.map((each) => [each.id, each.name]));
  const { detected } = document;
  return (
    <PageFrame
      action={<SubscribeButton />}
      page={document.page}
      suffix=""
      view={view}
    >
      <StatusCard
        confirmedAt={document.confirmedAt}
        detected={
          detected && {
            at: detected.at,
            components: components.filter((each) =>
              detected.components.includes(each.id)
            ),
          }
        }
        everyComponent={components.every(
          (component) => component.status === document.level
        )}
        incidents={document.incidents}
        label={statusNamesIn(document.page.labels, locale)[document.level]}
        level={document.level}
        names={names}
        stale={stale}
        time={time}
        view={view}
      />
      {document.maintenance.map((window) => (
        <MaintenanceCard
          key={window.id}
          names={names}
          time={time}
          view={view}
          window={window}
        />
      ))}
      <Components document={document} stale={stale} view={view} />
      {/* Under the bars it reads from, a centred button after status.flyio.net. */}
      <p className="flex justify-center">
        <ViewLink
          className={buttonVariants({ size: "sm", variant: "outline" })}
          slot="page-history-link"
          suffix="/history"
          view={view}
        >
          <CalendarIcon />
          {t("public_history_link")}
        </ViewLink>
      </p>
      <SubscribeForm
        channels={document.subscribe}
        feed={feedUrl(view.paths, view.locale)}
        locale={view.locale}
        pageId={document.page.id}
        subscribe={subscribe}
      />
    </PageFrame>
  );
}

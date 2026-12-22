/**
 * A Docker monitor's container in the form, typed or chosen from the
 * daemon's list, and under Advanced the daemon's endpoint. The list is read
 * on request; when it cannot be read, the reason says why.
 */
import {
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { RefusalWords } from "@/admin/shell/save-footer.tsx";
import { openAround } from "@/admin/shell/use-focus-refused.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import {
  type ContainerChoice,
  type ContainerListResult,
  containerListSchema,
  dockerSocketPath,
} from "@/shared/schemas/monitor.ts";
import { reasonMessageId } from "@/shared/schemas/reason.ts";
import { Button } from "@/shared/ui/button.tsx";
import { type Stopped, stopOr } from "@/shared/ui/held-page.ts";
import { Token } from "@/shared/ui/token.tsx";
import { FailureDetail } from "./check-parts.tsx";
import { type SectionProps, TextField } from "./form-parts.tsx";

const endpointField = "dockerEndpoint";

/** Lists the containers of the daemon at the endpoint; nothing when the session check redirected. */
export type ListContainers = (
  endpoint: string
) => Promise<ContainerListResult | undefined>;

type ListState =
  | { readonly kind: "idle" | "running" }
  /** The server function itself failed, before any daemon was asked. */
  | { readonly kind: "unanswered"; readonly words: MessageId | Stopped }
  | {
      readonly kind: "done";
      /** The endpoint the list was read from; another one in the field hides it. */
      readonly endpoint: string;
      readonly result: ContainerListResult;
    };

export function DockerTarget({
  draft,
  errors,
  listContainers,
  onBadEndpoint,
  onChoice,
  onField,
}: Pick<SectionProps, "draft" | "errors" | "onChoice" | "onField"> & {
  readonly listContainers: ListContainers;
  /** Marks the endpoint as no address, on its own field under Advanced. */
  readonly onBadEndpoint: () => void;
}): ReactNode {
  const { t } = useMessages();
  const badEndpoint = errors["config.endpoint"];
  const [listing, setListing] = useState<ListState>({ kind: "idle" });
  const { dockerEndpoint } = draft;
  const button = useRef<HTMLButtonElement>(null);
  /** How many presses found an endpoint that is no address. */
  const [refusals, setRefusals] = useState(0);
  // After the messages are drawn, which would push the field out of view.
  useEffect(() => {
    const field = button.current?.form?.elements.namedItem(endpointField);
    if (refusals > 0 && field instanceof HTMLElement) {
      openAround(field);
      field.focus();
    }
  }, [refusals]);
  const list = useCallback(() => {
    const parsed = containerListSchema.safeParse({ endpoint: dockerEndpoint });
    if (!parsed.success) {
      setListing({ kind: "idle" });
      setRefusals((count) => count + 1);
      onBadEndpoint();
      return;
    }
    setListing({ kind: "running" });
    const { endpoint } = parsed.data;
    listContainers(endpoint).then(
      (result) =>
        setListing(
          result ? { endpoint, kind: "done", result } : { kind: "idle" }
        ),
      (thrown: unknown) =>
        setListing({
          kind: "unanswered",
          words: stopOr(thrown, "monitor_containers_failed"),
        })
    );
  }, [dockerEndpoint, listContainers, onBadEndpoint]);
  const choose = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      onChoice("container", event.currentTarget.dataset.container ?? "");
    },
    [onChoice]
  );
  return (
    <>
      <TextField
        dir="ltr"
        errors={errors}
        hint={t("monitor_field_container_hint")}
        label={t("monitor_field_container")}
        name="container"
        onField={onField}
        path="config.container"
        placeholder="web"
        value={draft.container}
        variant="token"
      />
      <div className="flex flex-col gap-3" data-slot="container-list">
        <Button
          className="self-start"
          data-slot="list-containers"
          disabled={listing.kind === "running"}
          onClick={list}
          ref={button}
          type="button"
          variant="outline"
        >
          {listing.kind === "running"
            ? t("monitor_containers_listing")
            : t("monitor_containers_list")}
        </Button>
        {badEndpoint ? (
          <p className="text-destructive text-sm" role="alert">
            {t("monitor_field_docker_endpoint")}:{" "}
            {t(badEndpoint.id, badEndpoint.values)}
          </p>
        ) : null}
        <Listed
          chosen={draft.container}
          // A list read from another daemon would name a container this one may not have.
          listing={
            listing.kind === "done" &&
            listing.endpoint !== dockerEndpoint.trim()
              ? { kind: "idle" }
              : listing
          }
          onChoose={choose}
        />
      </div>
    </>
  );
}

/** The daemon the container runs on, the install's own unless told otherwise. */
export function DockerOptions({
  draft,
  errors,
  onField,
}: Pick<SectionProps, "draft" | "errors" | "onField">): ReactNode {
  const { t } = useMessages();
  return (
    <TextField
      dir="ltr"
      errors={errors}
      hint={t("monitor_field_docker_endpoint_hint")}
      label={t("monitor_field_docker_endpoint")}
      name={endpointField}
      onField={onField}
      path="config.endpoint"
      placeholder={dockerSocketPath}
      value={draft.dockerEndpoint}
      variant="token"
    />
  );
}

function Listed({
  chosen,
  listing,
  onChoose,
}: {
  readonly chosen: string;
  readonly listing: ListState;
  readonly onChoose: (event: MouseEvent<HTMLButtonElement>) => void;
}): ReactNode {
  const { t } = useMessages();
  if (listing.kind === "unanswered") {
    return (
      <p
        className="text-destructive text-sm"
        data-slot="containers-failed"
        role="alert"
      >
        <RefusalWords id={listing.words} />
      </p>
    );
  }
  if (listing.kind !== "done") {
    return null;
  }
  const { result } = listing;
  if (!result.ok) {
    return (
      <div
        className="flex flex-col gap-2 text-sm"
        data-reason={result.reason}
        data-slot="containers-failed"
        role="alert"
      >
        <p className="text-destructive">{t("monitor_containers_failed")}</p>
        {/* The field waits under Advanced, so the daemon asked is said here. */}
        <p>
          {t("monitor_field_docker_endpoint")}:{" "}
          <Token>{listing.endpoint}</Token>
        </p>
        <p>{t(reasonMessageId(result.reason))}</p>
        <FailureDetail failure={result} />
      </div>
    );
  }
  if (result.containers.length === 0) {
    return (
      <p className="text-muted-foreground text-sm">
        {t("monitor_containers_empty")}
      </p>
    );
  }
  return (
    <ul
      aria-label={t("monitor_containers_choose")}
      className="flex max-h-72 flex-col divide-y divide-border overflow-auto rounded-lg border border-border"
      data-slot="container-choices"
    >
      {result.containers.map((container) => (
        <li key={container.name}>
          <ContainerRow
            chosen={container.name === chosen}
            container={container}
            onChoose={onChoose}
          />
        </li>
      ))}
    </ul>
  );
}

/** One container: its name first, then Docker's word for its state, then its image. */
function ContainerRow({
  chosen,
  container,
  onChoose,
}: {
  readonly chosen: boolean;
  readonly container: ContainerChoice;
  readonly onChoose: (event: MouseEvent<HTMLButtonElement>) => void;
}): ReactNode {
  return (
    <button
      aria-pressed={chosen}
      className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-start text-sm outline-none hover:bg-muted focus-visible:bg-muted aria-pressed:bg-muted"
      data-container={container.name}
      onClick={onChoose}
      type="button"
    >
      <bdi className="font-medium font-mono" dir="ltr">
        {container.name}
      </bdi>
      <Token
        className={
          container.state === "running"
            ? "bg-status-up-soft text-status-up-text"
            : undefined
        }
      >
        {container.state}
      </Token>
      <bdi
        className="min-w-0 truncate font-mono text-muted-foreground text-xs"
        dir="ltr"
      >
        {container.image}
      </bdi>
    </button>
  );
}

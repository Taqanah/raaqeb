/**
 * What an agent's key may not do beside its role. A page an agent reads can hold text that takes the
 * agent over, so each rule is judged by the worst the key's holder could do.
 */
import type { InstallKey } from "@/server/boot/installkey.ts";
import { movesKeptSecret } from "@/server/monitors/monitors.ts";
import { readPublicAddress } from "@/server/settings/address.ts";
import type { Storage } from "@/server/storage/storage.ts";
import {
  agentNewMonitorsMax,
  agentPauseMaxMs,
  type ManagementOperationName,
  managementOperations,
} from "@/shared/api/management.ts";
import {
  incidentCreateSchema,
  incidentUpdateSchema,
} from "@/shared/schemas/incident.ts";
import { draftFragment } from "@/shared/schemas/incident-link.ts";
import { type Invalid, invalidAt } from "@/shared/schemas/issue.ts";
import {
  type Monitor,
  monitorInputSchema,
  type StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import { monitorsFileSchema } from "@/shared/schemas/monitors-file.ts";
import { codedIssues } from "./issues.ts";
import { sentMonitor } from "./sent.ts";

const dayMs = 86_400_000;

/** Why the call is refused: a person does this, by the link when there is a form to fill, or a part of the input goes past a cap. */
export type AgentRefusal =
  | {
      readonly link?: string;
      readonly reason:
        | "person_required"
        | "too_many_new_monitors"
        | "unavailable";
    }
  | Invalid;

const personRequired = { reason: "person_required" } as const;
const tooManyNewMonitors = { reason: "too_many_new_monitors" } as const;

export interface AgentCall {
  readonly body: unknown;
  readonly installKey: InstallKey;
  readonly name: ManagementOperationName;
  /** The address the client used, for the link when no public address is stored. */
  readonly origin: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly storage: Storage;
}

/** The refusal of a call that comes with an agent's key, or nothing when it may go on. A database that cannot say lets nothing through. */
export async function agentRefusal(
  call: AgentCall
): Promise<AgentRefusal | undefined> {
  try {
    return await judged(call);
  } catch {
    return { reason: "unavailable" };
  }
}

async function judged(call: AgentCall): Promise<AgentRefusal | undefined> {
  const { body, name, storage } = call;
  if (managementOperations[name].agent === "person") {
    return await personsCall(call);
  }
  switch (name) {
    case "createMonitor":
      return hasRoomFor(await storage.monitors.list(), 1)
        ? undefined
        : tooManyNewMonitors;
    case "applyMonitors":
      return await fileRefusal(call);
    case "editMonitor":
    case "testStoredMonitor": {
      const input = monitorInputSchema.safeParse(sentMonitor(body));
      if (!input.success) {
        return;
      }
      const id = param(call, "monitorId");
      const monitor = await storage.monitors.find(id);
      const refused =
        (name === "editMonitor" && monitor && silences(monitor, input.data)) ||
        (await movesKeptSecret(storage, call.installKey, id, input.data));
      return refused ? personRequired : undefined;
    }
    case "pauseMonitor": {
      const refused = pauseRefusal(body);
      if (refused) {
        return refused;
      }
      // Paused again and again, a monitor would never be back within the hour.
      const monitor = await storage.monitors.find(param(call, "monitorId"));
      return monitor?.paused ? personRequired : undefined;
    }
    default:
      return;
  }
}

/** Whether the install may gain this many more monitors from an agent. */
function hasRoomFor(monitors: readonly StoredMonitor[], more: number): boolean {
  const since = Date.now() - dayMs;
  const added = monitors.filter(({ createdAt }) => createdAt > since).length;
  return added + more <= agentNewMonitorsMax;
}

/** A file of monitors an agent applies: it may add and change, within the same cap, and never delete or silence a monitor. */
async function fileRefusal({
  body,
  query,
  storage,
}: AgentCall): Promise<AgentRefusal | undefined> {
  if (query.has("delete")) {
    return personRequired;
  }
  const file = monitorsFileSchema.safeParse(body).data;
  if (!file) {
    // The operation refuses it with each part named, by this same schema.
    return;
  }
  const [monitors, channels] = await Promise.all([
    storage.monitors.list(),
    storage.channels.list(),
  ]);
  const names = new Map(channels.map(({ id, name }) => [id, name]));
  let more = 0;
  for (const entry of file.monitors) {
    const now = monitors.find(
      ({ id, managed }) =>
        id === entry.id ||
        (managed?.source === file.source && managed.key === entry.key)
    );
    if (!now) {
      more += 1;
    } else if (
      silences(now, {
        channels: now.channels.filter((id) =>
          entry.channels.includes(names.get(id) ?? "")
        ),
        events: entry.events,
      })
    ) {
      return personRequired;
    }
  }
  return hasRoomFor(monitors, more) ? undefined : tooManyNewMonitors;
}

const param = ({ params }: AgentCall, name: string) => params[name] ?? "";

/** Whether a change takes a channel or an event off the monitor, either of which would silence an alert. */
const silences = (
  monitor: StoredMonitor,
  { channels, events }: Pick<Monitor, "channels" | "events">
): boolean =>
  monitor.channels.some((each) => !channels.includes(each)) ||
  monitor.events.some((each) => !events.includes(each));

/** A pause that would not end by itself soon: an agent that was taken over could leave production unwatched. */
function pauseRefusal(body: unknown): Invalid | undefined {
  const asked =
    typeof body === "object" && body !== null && "durationMs" in body
      ? body.durationMs
      : undefined;
  if (asked === undefined) {
    return invalidAt({ code: "required", path: ["durationMs"] });
  }
  return typeof asked === "number" && asked > agentPauseMaxMs
    ? invalidAt({
        code: "too_large",
        path: ["durationMs"],
        values: { max: agentPauseMaxMs },
      })
    : undefined;
}

/** A person's call, which never goes on, whatever its body: an incident or an update that fits its form gets the link that opens it filled in, one that does not is told what to correct. */
async function personsCall(call: AgentCall): Promise<AgentRefusal> {
  const { body, name, origin, storage } = call;
  if (name !== "createIncident" && name !== "postUpdate") {
    return personRequired;
  }
  const [path, schema] =
    name === "createIncident"
      ? (["new", incidentCreateSchema] as const)
      : ([param(call, "incidentId"), incidentUpdateSchema] as const);
  const input = schema.safeParse(body);
  if (!input.success) {
    return invalidAt(...codedIssues(input.error.issues, body));
  }
  const address = (await readPublicAddress(storage)) ?? origin;
  return {
    link: `${address}/admin/incidents/${encodeURIComponent(path)}${draftFragment(input.data)}`,
    reason: "person_required",
  };
}

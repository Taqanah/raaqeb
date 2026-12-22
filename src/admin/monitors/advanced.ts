/**
 * Where each field of the monitor form stands: on the first screen, or in a group under Advanced
 * whose title shows on the closed section while the field is away from its default. The record
 * names every field of the draft, so a new one cannot be hidden without saying where it is.
 */
import { sameDraft } from "@/admin/shell/save-flow.ts";
import { noCredentials } from "@/shared/schemas/credentials.ts";
import {
  type CheckType,
  checkableByProbe,
  checkTypes,
  isCalled,
} from "@/shared/schemas/monitor.ts";
import { draftOf, type MonitorDraft } from "./draft.ts";

/** The groups under Advanced, in the order the form shows them. */
export const advancedGroups = [
  "successRules",
  "request",
  "certificates",
  "capture",
  "check",
  "schedule",
  "locations",
  "notifications",
  "dependsOn",
  "organization",
] as const;
export type AdvancedGroupName = (typeof advancedGroups)[number];

/** The groups a field stands in, each with the check types that show it there. */
type Places = Partial<Record<AdvancedGroupName, readonly CheckType[]>>;

const http = ["http"] as const;
const polled = checkTypes.filter((type) => !isCalled(type));
const probed = checkTypes.filter(checkableByProbe);

export const places: Readonly<
  Record<
    keyof MonitorDraft,
    /** `follows` counts through the field that brings it: a password through its kind of sign-in. */
    Places | "first" | "follows"
  >
> = {
  answerExpected: { check: ["postgres", "mysql", "redis", "mongodb"] },
  assertions: { successRules: http },
  auth: { request: http },
  body: "follows",
  caCertificates: { certificates: http },
  captureMode: { capture: http },
  channels: "first",
  clientCertificate: { certificates: http },
  clientKey: "follows",
  clientPassphrase: "follows",
  confirmations: "follows",
  connectionUrl: "first",
  container: "first",
  cron: "first",
  degradedMs: { schedule: polled },
  dependsOn: { dependsOn: checkTypes },
  description: { organization: checkTypes },
  dnsName: "first",
  dockerEndpoint: { check: ["docker"] },
  domainExpiry: { capture: http, check: ["tcp", "dns"] },
  downValues: "first",
  events: { notifications: checkTypes },
  failureThreshold: { notifications: polled },
  every: "first",
  everyUnit: "first",
  expected: { check: ["dns"] },
  followRedirects: { request: http },
  grace: { check: ["heartbeat"] },
  graceUnit: "follows",
  group: { organization: checkTypes },
  grpcService: { check: ["grpc"] },
  grpcTls: "first",
  headers: { check: ["webhook"], request: http },
  host: "first",
  ignoreTlsErrors: { request: http },
  intervalMs: "first",
  ipVersion: { check: ["tcp"], request: http },
  keyPath: "first",
  locations: { locations: probed },
  maxRun: { check: ["heartbeat"] },
  maxRunUnit: "follows",
  messagePaths: "first",
  method: { request: http },
  name: "first",
  oauthAudience: "follows",
  oauthClientId: "follows",
  oauthClientSecret: "follows",
  oauthMethod: "follows",
  oauthScope: "follows",
  oauthTokenUrl: "follows",
  ownRetention: { organization: checkTypes },
  password: "follows",
  port: "first",
  proxy: { request: http },
  proxyPassword: "follows",
  proxyUser: "follows",
  query: { check: ["postgres", "mysql", "redis", "mongodb"] },
  recordType: "first",
  reminder: { notifications: checkTypes },
  reminderMs: "follows",
  renewHeartbeatUrl: "follows",
  replyContains: { check: ["tcp"] },
  resolver: { check: ["dns"] },
  responseCode: { check: ["dns"] },
  retentionDays: "follows",
  retries: { schedule: polled },
  scheduleKind: "first",
  send: { check: ["tcp"] },
  shareCredentials: "follows",
  startTls: { check: ["tls"] },
  statePath: "first",
  storedAddresses: "follows",
  storedAuth: "follows",
  storedClientKey: "follows",
  storedProxyAuth: "follows",
  storedUrlType: "follows",
  successThreshold: { notifications: polled },
  tags: { organization: checkTypes },
  timeoutSeconds: { schedule: polled },
  tls: { check: ["tcp"] },
  tlsExpiry: { capture: http },
  tlsExpiryDays: { check: ["tls"] },
  token: "follows",
  trustAnyIssuer: { check: ["tls"] },
  type: "first",
  udpEncoding: { check: ["udp"] },
  udpExpected: { check: ["udp"] },
  udpPayload: "first",
  upValues: "first",
  url: "first",
  user: "follows",
  webhookTool: "first",
  wsExpected: { check: ["websocket"] },
  wsMessage: { check: ["websocket"] },
  wsUrl: "first",
};

const defaults = draftOf(undefined, noCredentials);

/** The groups that hold a value away from its default for the draft's check type, in the form's order. */
export function changedGroups(draft: MonitorDraft): AdvancedGroupName[] {
  return advancedGroups.filter((group) =>
    Object.entries(places).some(
      ([field, place]) =>
        typeof place === "object" &&
        place[group]?.includes(draft.type) === true &&
        !sameDraft(Reflect.get(draft, field), Reflect.get(defaults, field))
    )
  );
}

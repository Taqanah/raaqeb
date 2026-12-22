import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  type ManagementOperation,
  managementOperations,
} from "@/shared/api/management.ts";
import { pageQuerySchema } from "@/shared/api/records.ts";
import { brokenRule, isRuleCode, ruleCodes } from "./broken-rule.ts";
import { monitorInputSchema } from "./monitor.ts";
import { refuse, rule } from "./rule.ts";

/** Every code. A script matches on them, so none is renamed or removed once released. */
const released = [
  "required",
  "wrong_type",
  "whole_number",
  "number",
  "too_small",
  "too_large",
  "too_short",
  "too_long",
  "too_few",
  "too_many",
  "duplicate",
  "unknown_option",
  "unknown_key",
  "other_rule",
  "unstorable_text",
  "install_language_text",
  "page_language_text",
  "time_zone",
  "time_of_day",
  "date",
  "date_not_reached",
  "date_range",
  "start_past",
  "end_past",
  "end_order",
  "end_without_start",
  "began_late",
  "end_future",
  "no_channel",
  "no_location",
  "no_monitor",
  "no_component",
  "component_left_out",
  "http_url",
  "websocket_url",
  "url_credentials",
  "connection_url",
  "host",
  "dns_name",
  "resolver_address",
  "expected_with_response_code",
  "grpc_service",
  "docker_endpoint",
  "container_name",
  "mongodb_command",
  "status_codes",
  "regular_expression",
  "pattern_unsupported",
  "pattern_too_large",
  "json_path",
  "ip_range",
  "cron_expression",
  "schedule_never_fires",
  "header_name",
  "header_value",
  "header_duplicate",
  "header_reserved",
  "user_name_colon",
  "bearer_token",
  "headers_in_place_of_auth",
  "state_in_both_lists",
  "pem_certificate",
  "pem_key",
  "starttls_needs_tls",
  "certificate_needs_https",
  "key_needs_certificate",
  "tls_through_https_proxy",
  "sign_in_needs_proxy",
  "secret_not_stored",
  "check_type_on_probe",
  "check_type_without_test",
  "check_type_without_thresholds",
  "credentials_not_shared",
  "confirmations_over_locations",
  "slug",
  "custom_domain",
  "link",
  "colour",
  "custom_css",
  "no_allowed_address",
  "channel_value",
  "channel_type_change",
  "unknown_name",
  "already_managed",
];

/** The code and the values of every rule the input breaks. */
const brokenBy = (schema: z.ZodType, input: unknown) =>
  (schema.safeParse(input).error?.issues ?? []).map((issue) => {
    const { code, values } = brokenRule(issue, input);
    return values ? [code, values] : [code];
  });

const text = z.object({ a: z.string().min(1).max(3) });
const pattern = /^a$/;
const whole = z.object({ a: z.int().min(2).max(9) });

describe("a broken rule", () => {
  test("the codes are the ones listed here, none renamed or removed", () => {
    expect(
      released.filter((code) => !isRuleCode(code)),
      "scripts match on these codes: put them back, and give a new rule a new code"
    ).toEqual([]);
    expect(
      ruleCodes.filter((code) => !released.includes(code)),
      "new codes: add each to `released` here, to both docs pages and to `breaches` in src/routes/-api.test.ts"
    ).toEqual([]);
  });

  test.each([
    [["a".repeat(40), "b", "c", "d", "e"], `${"a".repeat(40)}, b, c, d, e`],
    [["a".repeat(41), "b", "c", "d", "e"], `${"a".repeat(40)}…, b, c, d, e`],
    [["a", "b", "c", "d", "e", "f", "g"], "a, b, c, d, e, +2"],
  ])(
    "unknown keys %j: at most five by their start, and how many more",
    (names, keys) => {
      const input = Object.fromEntries(names.map((name) => [name, 1]));
      expect(brokenBy(z.strictObject({}), input)).toEqual([
        ["unknown_key", { keys }],
      ]);
    }
  );

  test.each<[string, z.ZodType, unknown, ReturnType<typeof brokenBy>[number]]>([
    ["a part left out", text, {}, ["required"]],
    ["an option left out", z.object({ a: z.enum(["x"]) }), {}, ["required"]],
    ["empty text", text, { a: "" }, ["required"]],
    ["another type", text, { a: 1 }, ["wrong_type"]],
    ["long text", text, { a: "four" }, ["too_long", { max: 3 }]],
    ["short text", z.string().min(8), "short", ["too_short", { min: 8 }]],
    ["a fraction", whole, { a: 2.5 }, ["whole_number"]],
    ["a small number", whole, { a: 1 }, ["too_small", { min: 2 }]],
    ["a large number", whole, { a: 10 }, ["too_large", { max: 9 }]],
    ["zero", z.int().positive(), 0, ["too_small", { min: 1 }]],
    ["a short list", z.array(z.int()).min(1), [], ["too_few", { min: 1 }]],
    ["a long list", z.array(z.int()).max(1), [1, 2], ["too_many", { max: 1 }]],
    [
      "a choice not offered",
      z.enum(["x", "y"]),
      "z",
      ["unknown_option", { options: "x, y" }],
    ],
    [
      "a number not offered",
      z.union([z.literal(30), z.literal(60)]),
      31,
      ["unknown_option", { options: "30, 60" }],
    ],
    [
      "a kind not offered",
      z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("x") }),
        z.object({ kind: z.literal("y") }),
      ]),
      { kind: "z" },
      ["unknown_option", { options: "x, y" }],
    ],
    [
      "a key not known",
      z.partialRecord(z.enum(["ar", "en"]), z.string()),
      { fr: "" },
      ["unknown_key", { keys: "fr" }],
    ],
    [
      "neither a choice offered nor an object that fits",
      z.union([z.literal("x"), z.object({ a: z.string() })]),
      "z",
      ["other_rule"],
    ],
    [
      "a type no option of a union takes",
      z.union([z.hostname(), z.ipv6()], rule("host")),
      7,
      ["wrong_type"],
    ],
    [
      "a list with a rule of its own for none",
      z.array(z.string()).min(1, rule("no_component")),
      [],
      ["no_component", { min: 1 }],
    ],
    [
      "a key with a rule of its own",
      z.record(z.string().regex(pattern, rule("slug")), z.string()),
      { b: "" },
      ["slug"],
    ],
    [
      "a step with a rule of its own",
      z.int().multipleOf(1000, rule("date")),
      1,
      ["date"],
    ],
    ["a pattern", z.string().regex(pattern, rule("slug")), "b", ["slug"]],
    ["a rule of its own", z.string().refine(() => false), "b", ["other_rule"]],
    [
      "a rule over two fields",
      z.string().superRefine((_, context) => refuse(context, "date")),
      "b",
      ["date"],
    ],
  ])("%s is named by its code", (_, schema, input, expected) => {
    expect(brokenBy(schema, input)).toEqual([expected]);
  });

  test("a part of an input that is no object is left out", () => {
    const [issue] = text.safeParse({}).error?.issues ?? [];
    if (!issue) {
      throw new Error("nothing was refused");
    }
    expect(brokenRule(issue, "text").code).toBe("required");
  });

  test("a header an external alert monitor asks for needs a value", () => {
    const [issue] =
      monitorInputSchema.safeParse({
        config: {
          downValues: ["firing"],
          statePath: "status",
          type: "webhook",
          upValues: ["resolved"],
        },
        credentials: { headers: [{ name: "a", value: "" }] },
        intervalMs: 60_000,
        name: "a",
        retries: 0,
        timeoutMs: 1000,
      }).error?.issues ?? [];
    expect(issue).toMatchObject({
      message: "required",
      path: ["credentials", "headers", 0, "value"],
    });
  });

  test("a URL past its length is too long, whatever its format's own code", () => {
    const url = `https://example.com/${"a".repeat(2048)}`;
    const config = { proxy: url, type: "http", url: "https://example.com/" };
    const monitor = {
      intervalMs: 60_000,
      name: "a",
      retries: 0,
      timeoutMs: 1000,
    };
    expect(brokenBy(monitorInputSchema, { ...monitor, config })).toEqual([
      ["too_long", { max: 2048 }],
    ]);
  });
});

/** The message a check's definition gives its issues, empty for Zod's own. */
function wordsOf(def: object): string {
  const error: unknown = Reflect.get(def, "error");
  return typeof error === "function" ? String(error({})) : "";
}

/** The checks `brokenRule` names from what they measure, and those that only change the text. */
const measured = [
  "greater_than",
  "less_than",
  "max_length",
  "min_length",
  "number_format",
  "overwrite",
];

/** What a rule states of its code: the code, nothing where it needs none, or that one is missing or goes unread. */
function codeOf(def: object, ofList: boolean): string | undefined {
  const words = wordsOf(def);
  const check: unknown = Reflect.get(def, "check");
  if (isRuleCode(words)) {
    const size = typeof check === "string" && measured.includes(check);
    return size && !ofList ? unread : words;
  }
  // A rule over several fields is a check with no type; it refuses through `refuse`.
  const opaque = check === "custom" && Reflect.get(def, "type") !== "custom";
  return typeof check !== "string" || opaque || measured.includes(check)
    ? undefined
    : missing;
}
const missing = "NO CODE";
/** `brokenRule` names a size by what it measured, and reads a code of its own on a list alone. */
const unread = "CODE NOT READ";

/** Every rule inside a schema that states its code, or should, as `place: code`. */
function rulesIn(schema: unknown, place: string): string[] {
  if (!(schema instanceof z.core.$ZodType)) {
    return [];
  }
  const { def } = schema._zod;
  const own = [def, ...(def.checks ?? []).map((check) => check._zod.def)]
    .map((each) => codeOf(each, schema instanceof z.ZodArray))
    .filter((code) => code !== undefined)
    .map((code) => `${place}: ${code}`);
  const inside = (name: string, at = place): string[] => {
    const child: unknown = Reflect.get(def, name);
    return rulesIn(child, at);
  };
  if (schema instanceof z.ZodObject) {
    const fields = Object.entries(schema.shape);
    return [
      ...own,
      ...fields.flatMap(([key, field]) => rulesIn(field, `${place}.${key}`)),
    ];
  }
  if (schema instanceof z.ZodDiscriminatedUnion) {
    return [...own, ...schema.options.flatMap((each) => rulesIn(each, place))];
  }
  if (schema instanceof z.ZodUnion) {
    const literal = schema.options.every(
      (each) => each instanceof z.ZodLiteral
    );
    return own.length > 0 || literal ? own : [`${place}: ${missing}`];
  }
  return [
    ...own,
    ...inside("element", `${place}.*`),
    ...inside("keyType", `${place} (key)`),
    ...inside("valueType", `${place}.*`),
    ...["innerType", "in", "out"].flatMap((name) => inside(name)),
  ];
}

const inputs = new Map<string, z.ZodType>([["query", pageQuerySchema]]);
for (const [name, { body, query }] of Object.entries<ManagementOperation>(
  managementOperations
)) {
  const schema = body ?? query;
  if (schema && ![...inputs.values()].includes(schema)) {
    inputs.set(name, schema);
  }
}
const stated = [...inputs].flatMap(([name, schema]) => [
  ...new Set(rulesIn(schema, name)),
]);

describe("the inputs of the management API", () => {
  test("every rule that needs a code states one", () => {
    expect(
      stated.filter((each) => each.endsWith(missing)),
      'give the rule its code where the schema writes it, as in `.refine(fits, rule("slug"))`; a plain union states one or becomes a discriminated union'
    ).toEqual([]);
  });

  test("no text or number states a code on a size, where it would go unread", () => {
    expect(
      stated.filter((each) => each.endsWith(unread)),
      "leave the code out, and the size answers `too_long` or its like; for another code, write the rule with `.refine`"
    ).toEqual([]);
  });

  test("every rule keeps the code it states", () => {
    expect(
      stated,
      "a rule's code is what scripts match on: put back one that changed, and add the line of a new rule"
    ).toEqual([
      "createMonitor.config.assertions.*.codes.*: status_codes",
      "createMonitor.config.assertions.*.pattern: regular_expression",
      "createMonitor.config.assertions.*.ranges.*: ip_range",
      "createMonitor.config.caCertificates: pem_certificate",
      "createMonitor.config.clientCertificate: pem_certificate",
      "createMonitor.config.proxy: http_url",
      "createMonitor.config.proxy: url_credentials",
      "createMonitor.config.url: http_url",
      "createMonitor.config.url: url_credentials",
      "createMonitor.config.url: websocket_url",
      "createMonitor.config: starttls_needs_tls",
      "createMonitor.config.host: host",
      "createMonitor.config.service: grpc_service",
      "createMonitor.config.name: dns_name",
      "createMonitor.config.resolver: resolver_address",
      "createMonitor.config.query: mongodb_command",
      "createMonitor.config.container: container_name",
      "createMonitor.config.endpoint: docker_endpoint",
      "createMonitor.config.schedule.expression: cron_expression",
      "createMonitor.config.schedule.expression: schedule_never_fires",
      "createMonitor.config: state_in_both_lists",
      "createMonitor.config.keyPath: json_path",
      "createMonitor.config.messagePaths.*: json_path",
      "createMonitor.config.statePath: json_path",
      "createMonitor.dependsOn: duplicate",
      "createMonitor.locations: duplicate",
      "createMonitor.credentials.auth.user: required",
      "createMonitor.credentials.auth.user: user_name_colon",
      "createMonitor.credentials.auth.token: bearer_token",
      "createMonitor.credentials.auth.tokenUrl: http_url",
      "createMonitor.credentials.auth.tokenUrl: url_credentials",
      "createMonitor.credentials.clientKey: pem_key",
      "createMonitor.credentials.headers.*.name: header_name",
      "createMonitor.credentials.headers.*.value: header_value",
      "createMonitor.credentials.proxyAuth.user: required",
      "createMonitor.credentials.proxyAuth.user: user_name_colon",
      "createMonitor.credentials.proxyUser: required",
      "createMonitor.credentials.proxyUser: user_name_colon",
      "createMonitor.credentials.url: connection_url",
      "applyMonitors.monitors.*.config.assertions.*.codes.*: status_codes",
      "applyMonitors.monitors.*.config.assertions.*.pattern: regular_expression",
      "applyMonitors.monitors.*.config.assertions.*.ranges.*: ip_range",
      "applyMonitors.monitors.*.config.caCertificates: pem_certificate",
      "applyMonitors.monitors.*.config.clientCertificate: pem_certificate",
      "applyMonitors.monitors.*.config.proxy: http_url",
      "applyMonitors.monitors.*.config.proxy: url_credentials",
      "applyMonitors.monitors.*.config.url: http_url",
      "applyMonitors.monitors.*.config.url: url_credentials",
      "applyMonitors.monitors.*.config.url: websocket_url",
      "applyMonitors.monitors.*.config: starttls_needs_tls",
      "applyMonitors.monitors.*.config.host: host",
      "applyMonitors.monitors.*.config.service: grpc_service",
      "applyMonitors.monitors.*.config.name: dns_name",
      "applyMonitors.monitors.*.config.resolver: resolver_address",
      "applyMonitors.monitors.*.config.query: mongodb_command",
      "applyMonitors.monitors.*.config.container: container_name",
      "applyMonitors.monitors.*.config.endpoint: docker_endpoint",
      "applyMonitors.monitors.*.config.schedule.expression: cron_expression",
      "applyMonitors.monitors.*.config.schedule.expression: schedule_never_fires",
      "applyMonitors.monitors.*.config: state_in_both_lists",
      "applyMonitors.monitors.*.config.keyPath: json_path",
      "applyMonitors.monitors.*.config.messagePaths.*: json_path",
      "applyMonitors.monitors.*.config.statePath: json_path",
      "applyMonitors.monitors.*.dependsOn: duplicate",
      "applyMonitors.monitors.*.locations: duplicate",
      "applyMonitors.monitors.*.credentials.auth.user: required",
      "applyMonitors.monitors.*.credentials.auth.user: user_name_colon",
      "applyMonitors.monitors.*.credentials.auth.token: bearer_token",
      "applyMonitors.monitors.*.credentials.auth.tokenUrl: http_url",
      "applyMonitors.monitors.*.credentials.auth.tokenUrl: url_credentials",
      "applyMonitors.monitors.*.credentials.clientKey: pem_key",
      "applyMonitors.monitors.*.credentials.headers.*.name: header_name",
      "applyMonitors.monitors.*.credentials.headers.*.value: header_value",
      "applyMonitors.monitors.*.credentials.proxyAuth.user: required",
      "applyMonitors.monitors.*.credentials.proxyAuth.user: user_name_colon",
      "applyMonitors.monitors.*.credentials.proxyUser: required",
      "applyMonitors.monitors.*.credentials.proxyUser: user_name_colon",
      "applyMonitors.monitors.*.credentials.url: connection_url",
      "readUptime.from: date",
      "readUptime.to: date",
      "createPage.slug: slug",
      "editPage.customization.brandColour: colour",
      "editPage.customization.contactUrl: link",
      "editPage.customization.customCss: custom_css",
      "editPage.customization.footerLinks.*.label: required",
      "editPage.customization.footerLinks.*.url: link",
      "editPage.customization.labels.*: required",
      "editPage.customization.statusColours.*: colour",
      "editPage.layout: duplicate",
      "editPage.layout.*.name: required",
      "editPage.slug: slug",
      "editPage.title: required",
      "createComponent.name: required",
      "createIncident.title: required",
      "createIncident.statuses: no_component",
      "createIncident.message: required",
      "editIncident.title: required",
      "postUpdate.message: required",
      "postUpdate.statuses: no_component",
      "fixUpdate.message: required",
      "createMaintenance.componentIds: no_component",
      "createMaintenance.title: required",
      "editMaintenance.componentIds: no_component",
      "editMaintenance.title: required",
      "createSeries.componentIds: no_component",
      "createSeries.recurrence.time: time_of_day",
      "createSeries.recurrence.timeZone: time_zone",
      "createSeries.title: required",
      "createChannel: required",
      "createChannel.headers.*.name: header_name",
      "createChannel.headers.*.value: header_value",
    ]);
  });

  test("a rule over several fields refuses through `refuse`, which takes a code", async () => {
    const raising: string[] = [];
    for await (const file of new Bun.Glob("!(*.test).ts").scan(
      import.meta.dir
    )) {
      const source = await Bun.file(`${import.meta.dir}/${file}`).text();
      if (source.includes(".addIssue(")) {
        raising.push(file);
      }
    }
    expect(
      raising,
      "call `refuse(context, code, path)` from rule.ts in place of `context.addIssue`"
    ).toEqual(["rule.ts"]);
  });
});

import { describe, expect, test } from "bun:test";
import type {
  Incident,
  IncidentCreateInput,
  NewIncident,
} from "@/shared/schemas/incident.ts";
import {
  atStage,
  fieldsDraftOf,
  fieldsInputOf,
  fixInputOf,
  type IncidentFieldErrors,
  impactFor,
  type NewIncidentDraft,
  newIncidentDraftFrom,
  newIncidentDraftOf,
  newIncidentInputOf,
  updateDraftFrom,
  updateDraftOf,
  updateInputOf,
  withoutComponent,
  withStatus,
  withStatuses,
} from "./incident-draft.ts";

const t0 = 1_700_000_000_000;

/** Three hours ahead of UTC, so a time read in the wrong zone shows. */
const zone = "Asia/Riyadh";

const blank: NewIncident = { components: [], prefill: undefined };

/** Nothing typed in any locale. */
const none = { ar: "", en: "" };

/** The rules a refused field names, each with its message. */
const inInstallLanguage = {
  code: "install_language_text",
  id: "rule_install_language_text",
} as const;
const empty = { code: "required", id: "monitor_error_required" } as const;
const noComponent = {
  code: "no_component",
  id: "rule_no_component",
} as const;
const longerThan = (max: number) =>
  ({
    code: "too_long",
    id: "monitor_error_too_long",
    values: { max },
  }) as const;

/** Text typed in Arabic alone. */
const arabic = (text: string) => ({ ar: text, en: "" });

const stored: Incident = {
  createdAt: t0,
  id: "i",
  impact: "major",
  resolvedAt: undefined,
  title: { ar: "بطء في الدفع", en: "Slow checkout" },
  updatedAt: t0,
  updates: [
    {
      author: "owner@example.com",
      createdAt: t0,
      id: "u1",
      message: { ar: "نحقق." },
      stage: "investigating",
      statuses: [{ componentId: "web", status: "major_outage" }],
    },
    {
      author: "owner@example.com",
      createdAt: t0 + 60_000,
      id: "u2",
      message: { ar: "عرفنا السبب." },
      stage: "identified",
      statuses: [
        { componentId: "web", status: "partial_outage" },
        { componentId: "api", status: "degraded_performance" },
      ],
    },
  ],
};

describe("a new incident's impact", () => {
  const web = (status: "degraded_performance" | "major_outage") => ({
    componentId: "web",
    status,
  });
  const api = { componentId: "api", status: "partial_outage" } as const;

  test("follows the worst affected component as components are added, changed and taken out", () => {
    const opened = newIncidentDraftOf(blank, "ar", zone);
    const one = withStatuses(opened, [web("degraded_performance")]);
    expect(one.impact).toBe("minor");
    const two = withStatuses(one, [web("degraded_performance"), api]);
    expect(two.impact).toBe("major");
    const worse = withStatuses(two, [web("major_outage"), api]);
    expect(worse.impact).toBe("critical");
    expect(withStatuses(worse, []).impact).toBe("none");
  });

  test("stays as the operator chose it, whatever the components do", () => {
    const chosen = {
      ...newIncidentDraftOf(blank, "ar", zone),
      impact: "minor",
    } as const;
    const after = withStatuses(chosen, [web("major_outage")], true);
    expect(after.impact).toBe("minor");
    expect(after.statuses).toEqual([web("major_outage")]);
  });
});

describe("the impact level a status suggests", () => {
  test("it reads the summary's mapping backwards", () => {
    expect(impactFor("operational")).toBe("none");
    expect(impactFor("under_maintenance")).toBe("none");
    expect(impactFor("degraded_performance")).toBe("minor");
    expect(impactFor("partial_outage")).toBe("major");
    expect(impactFor("major_outage")).toBe("critical");
  });
});

describe("the new incident's draft", () => {
  test("a blank one is investigating, affects nothing, has no impact and no text in any locale", () => {
    expect(newIncidentDraftOf(blank, "ar", zone)).toEqual({
      began: undefined,
      ended: undefined,
      impact: "none",
      message: none,
      notify: true,
      stage: "investigating",
      statuses: [],
      title: none,
    });
  });

  test("one from a monitor's link carries its title in the install language and its components, and the impact their worst status suggests", () => {
    expect(
      newIncidentDraftOf(
        {
          components: [],
          prefill: {
            statuses: [
              { componentId: "web", status: "partial_outage" },
              { componentId: "api", status: "major_outage" },
            ],
            title: "Payment gateway",
          },
        },
        "en",
        zone
      )
    ).toEqual({
      began: undefined,
      ended: undefined,
      impact: "critical",
      message: none,
      notify: true,
      stage: "investigating",
      statuses: [
        { componentId: "web", status: "partial_outage" },
        { componentId: "api", status: "major_outage" },
      ],
      title: { ar: "", en: "Payment gateway" },
    });
  });

  test("it posts each locale's text when each fits, an empty one left out", () => {
    expect(
      newIncidentInputOf(
        {
          began: undefined,
          ended: undefined,
          impact: "minor",
          message: { ar: " نحقق. ", en: " " },
          notify: false,
          stage: "identified",
          statuses: [{ componentId: "web", status: "degraded_performance" }],
          title: { ar: " بطء ", en: "Slow" },
        },
        "ar",
        zone,
        t0
      )
    ).toEqual({
      input: {
        impact: "minor",
        message: { ar: "نحقق." },
        notify: false,
        stage: "identified",
        statuses: [{ componentId: "web", status: "degraded_performance" }],
        title: { ar: "بطء", en: "Slow" },
      },
      ok: true,
    });
  });

  test("an empty title, an empty text and no affected component are each refused by name", () => {
    expect(
      newIncidentInputOf(newIncidentDraftOf(blank, "ar", zone), "ar", zone, t0)
    ).toEqual({
      errors: {
        components: noComponent,
        message: empty,
        title: empty,
      },
      ok: false,
    });
  });

  test("a title or a text without the install language's is refused by name, whatever the other locale holds", () => {
    expect(
      newIncidentInputOf(
        {
          began: undefined,
          ended: undefined,
          impact: "minor",
          message: { ar: "", en: "Looking into it." },
          notify: true,
          stage: "investigating",
          statuses: [{ componentId: "web", status: "degraded_performance" }],
          title: { ar: "", en: "Slow" },
        },
        "ar",
        zone,
        t0
      )
    ).toEqual({
      errors: {
        message: inInstallLanguage,
        title: inInstallLanguage,
      },
      ok: false,
    });
  });

  test("a title past 200 characters and a text past 5000 in any locale are refused", () => {
    const parsed = newIncidentInputOf(
      {
        ...newIncidentDraftOf(blank, "ar", zone),
        message: { ar: "نص", en: "n".repeat(5001) },
        statuses: [{ componentId: "web", status: "major_outage" }],
        title: { ar: "ب".repeat(201), en: "" },
      },
      "ar",
      zone,
      t0
    );
    expect(parsed).toEqual({
      errors: {
        message: longerThan(5000),
        title: longerThan(200),
      },
      ok: false,
    });
  });
});

describe("an update's draft", () => {
  test("it starts at the incident's stage with its latest statuses, keeping nothing and saying nothing in any locale", () => {
    expect(updateDraftOf(stored)).toEqual({
      keep: false,
      message: none,
      notify: true,
      stage: "identified",
      statuses: [
        { componentId: "web", status: "partial_outage" },
        { componentId: "api", status: "degraded_performance" },
      ],
    });
  });

  test("at an open stage it posts the statuses, not the keep choice", () => {
    expect(
      updateInputOf(
        {
          ...updateDraftOf(stored),
          keep: true,
          message: { ar: "نتابع.", en: "Watching." },
          notify: false,
          stage: "monitoring",
        },
        "ar"
      )
    ).toEqual({
      input: {
        message: { ar: "نتابع.", en: "Watching." },
        notify: false,
        stage: "monitoring",
        statuses: [
          { componentId: "web", status: "partial_outage" },
          { componentId: "api", status: "degraded_performance" },
        ],
      },
      ok: true,
    });
  });

  test("resolving posts the keep choice, not the statuses", () => {
    expect(
      updateInputOf(
        {
          ...updateDraftOf(stored),
          keep: true,
          message: arabic("حُلّت."),
          notify: false,
          stage: "resolved",
        },
        "ar"
      )
    ).toEqual({
      input: {
        keep: true,
        message: { ar: "حُلّت." },
        notify: false,
        stage: "resolved",
      },
      ok: true,
    });
  });

  test("an update with no text, or none in the install language, is refused by name", () => {
    expect(updateInputOf(updateDraftOf(stored), "ar")).toEqual({
      errors: { message: empty },
      ok: false,
    });
    expect(
      updateInputOf(
        { ...updateDraftOf(stored), message: { ar: "نتابع.", en: "" } },
        "en"
      )
    ).toEqual({
      errors: { message: inInstallLanguage },
      ok: false,
    });
  });

  test("an open update with no affected component is refused by name", () => {
    expect(
      updateInputOf(
        {
          keep: false,
          message: arabic("نتابع."),
          notify: true,
          stage: "monitoring",
          statuses: [],
        },
        "ar"
      )
    ).toEqual({
      errors: { components: noComponent },
      ok: false,
    });
  });
});

describe("the title and impact edit", () => {
  test("its draft carries the stored title in each locale", () => {
    expect(fieldsDraftOf(stored, zone)).toEqual({
      began: undefined,
      impact: "major",
      title: { ar: "بطء في الدفع", en: "Slow checkout" },
    });
  });

  test("it posts a title that fits and refuses an empty one or one without the install language's", () => {
    expect(
      fieldsInputOf(
        { began: undefined, impact: "critical", title: arabic(" توقف ") },
        stored,
        "ar",
        zone
      )
    ).toEqual({
      input: { impact: "critical", title: { ar: "توقف" } },
      ok: true,
    });
    expect(
      fieldsInputOf(
        { began: undefined, impact: "critical", title: none },
        stored,
        "ar",
        zone
      )
    ).toEqual({
      errors: { title: empty },
      ok: false,
    });
    expect(
      fieldsInputOf(
        { began: undefined, impact: "critical", title: arabic("توقف") },
        stored,
        "en",
        zone
      )
    ).toEqual({
      errors: { title: inInstallLanguage },
      ok: false,
    });
  });
});

describe("when the problem began, in the forms", () => {
  const late = { code: "began_late", id: "incident_refused_began" } as const;
  const future = { code: "end_future", id: "incident_refused_ended" } as const;
  const order = {
    code: "end_order",
    id: "maintenance_refused_end_order",
  } as const;
  const missing = { code: "required", id: "monitor_error_required" } as const;
  // 2023-11-14T22:13:20Z, a quarter past one the next day in Riyadh.
  const over = {
    ...newIncidentDraftOf(blank, "ar", zone),
    ended: "2023-11-15T01:13",
    stage: "resolved" as const,
    statuses: [{ componentId: "web", status: "major_outage" as const }],
    title: arabic("توقف"),
  };

  test("a new one starts with the monitor's outage in the operator's zone, and posts it", () => {
    const draft = newIncidentDraftOf(
      {
        components: [],
        prefill: { beganAt: t0, statuses: [], title: "Gateway" },
      },
      "ar",
      zone
    );
    expect(draft.began).toBe("2023-11-15T01:13");
    const posted = newIncidentInputOf(
      {
        ...draft,
        message: arabic("نحقق."),
        statuses: over.statuses,
      },
      "ar",
      zone,
      t0
    );
    // The field holds whole minutes.
    expect(posted.ok && posted.input.beganAt).toBe(t0 - 20_000);
  });

  test("a problem already over: its start and end are needed, and a message is not", () => {
    const post = (change: Partial<NewIncidentDraft>, now = t0) =>
      newIncidentInputOf(
        { ...over, began: "2023-11-15T00:33", ...change },
        "ar",
        zone,
        now
      );
    const refused = (errors: IncidentFieldErrors) => ({
      errors,
      ok: false as const,
    });
    const minute = 60_000;
    expect(post({})).toMatchObject({
      input: {
        beganAt: t0 - 20_000 - 40 * minute,
        message: {},
        resolvedAt: t0 - 20_000,
        stage: "resolved",
      },
      ok: true,
    });
    expect(post({ began: undefined })).toEqual(refused({ began: missing }));
    expect(post({ began: "2023-11-15T01:14" })).toEqual(
      refused({ began: late })
    );
    expect(post({ ended: "2023-11-15T01:14" })).toEqual(
      refused({ ended: future })
    );
    expect(post({ ended: "" })).toEqual(refused({ ended: future }));
    expect(post({ ended: "2023-11-15T00:33" })).toEqual(
      refused({ ended: order })
    );
    expect(post({ ended: "2023-11-15T00:34" }).ok).toBe(true);
    // A date cleared in the field is no time, not a start left out.
    expect(
      post({ began: "T00:33", message: arabic("نحقق."), stage: "monitoring" })
    ).toEqual(refused({ began: late }));
    // The very minute it is published in has come.
    expect(post({}, t0 - 20_000).ok).toBe(true);
    // A message written in the other locale alone is still refused.
    expect(post({ message: { ar: "", en: "Over." } })).toEqual(
      refused({ message: inInstallLanguage })
    );
  });

  test("the resolved stage: it asks for both times, and leaving it drops those nobody moved", () => {
    const open = newIncidentDraftOf(blank, "ar", zone);
    const now = "2023-11-15T01:13";
    const resolved = atStage(open, "resolved", now);
    expect(resolved).toEqual({
      ...open,
      began: now,
      ended: now,
      stage: "resolved",
    });
    expect(atStage(resolved, "monitoring", now)).toEqual({
      ...open,
      stage: "monitoring",
    });
    const moved = { ...resolved, began: "2023-11-15T00:33" };
    expect(atStage(moved, "resolved", "2023-11-15T01:20")).toEqual(moved);
    expect(atStage(moved, "identified", now)).toEqual({
      ...open,
      began: moved.began,
      stage: "identified",
    });
  });

  test("an edit: the start is posted once changed, and cleared unless published resolved", () => {
    const began = { ...stored, beganAt: t0 - 40_000 };
    const draft = fieldsDraftOf(began, zone);
    const edit = (change: { began: string | undefined }, of = began) => {
      const result = fieldsInputOf({ ...draft, ...change }, of, "ar", zone);
      return result.ok ? result.input : result.errors;
    };
    expect(edit({ began: draft.began })).not.toHaveProperty("beganAt");
    expect(edit({ began: "2023-11-15T01:00" })).toHaveProperty(
      "beganAt",
      t0 - 13 * 60_000 - 20_000
    );
    expect(edit({ began: undefined })).toHaveProperty("beganAt", null);
    expect(edit({ began: "2023-11-15T01:14" })).toEqual({
      began: late,
    });
    const [first] = stored.updates;
    const resolved = first ? [{ ...first, stage: "resolved" as const }] : [];
    const past = { ...began, resolvedAt: t0 - 20_000, updates: resolved };
    expect(edit({ began: undefined }, past)).toEqual({ began: missing });
    expect(edit({ began: "2023-11-15T01:13" }, past)).toEqual({
      began: order,
    });
    expect(edit({ began: "2023-11-15T01:11" }, past)).toHaveProperty("beganAt");
  });
});

describe("the fix of an update's text", () => {
  test("it posts each locale's text, an empty one left out", () => {
    expect(fixInputOf({ ar: " نص مصحح ", en: "" }, "ar")).toEqual({
      input: { ar: "نص مصحح" },
      ok: true,
    });
  });

  test("a text without the install language's, or past 5000 characters, is refused by name", () => {
    expect(fixInputOf({ ar: "", en: "Fixed text" }, "ar")).toEqual({
      errors: { message: inInstallLanguage },
      ok: false,
    });
    expect(fixInputOf({ ar: "ن".repeat(5001), en: "" }, "ar")).toEqual({
      errors: { message: longerThan(5000) },
      ok: false,
    });
  });
});

describe("choosing the affected components", () => {
  const statuses = [
    { componentId: "web", status: "major_outage" as const },
    { componentId: "api", status: "degraded_performance" as const },
  ];

  test("setting a named component's status keeps its place; a new one goes at the end", () => {
    expect(withStatus(statuses, "web", "operational")).toEqual([
      { componentId: "web", status: "operational" },
      { componentId: "api", status: "degraded_performance" },
    ]);
    expect(withStatus(statuses, "db", "partial_outage")).toEqual([
      ...statuses,
      { componentId: "db", status: "partial_outage" },
    ]);
  });

  test("a component added in the draft may be taken out; one the incident affects stays", () => {
    expect(withoutComponent(statuses, "api", ["web"])).toEqual([
      { componentId: "web", status: "major_outage" },
    ]);
    expect(withoutComponent(statuses, "web", ["web"])).toEqual(statuses);
  });
});

test("a link that names a component twice: its first status is drafted, the one a save keeps", () => {
  const { statuses } = updateDraftFrom(
    {
      message: { en: "Slow again." },
      stage: "identified",
      statuses: [
        { componentId: "web", status: "degraded_performance" },
        { componentId: "web", status: "partial_outage" },
      ],
    },
    stored
  );
  expect(statuses).toContainEqual({
    componentId: "web",
    status: "degraded_performance",
  });
});

test("a link to an incident already over: its times are shown and saved, and it can be made open again", () => {
  const over = {
    beganAt: t0 - 20_000 - 40 * 60_000,
    impact: "major",
    message: { en: "Card payments failed." },
    notify: false,
    resolvedAt: t0 - 20_000,
    stage: "resolved",
    statuses: [{ componentId: "web", status: "major_outage" }],
    title: { en: "Checkout failing" },
  } as const;
  const draft = newIncidentDraftFrom(
    { ...over, statuses: [...over.statuses] },
    zone
  );
  expect(draft).toMatchObject({
    began: "2023-11-15T00:33",
    ended: "2023-11-15T01:13",
  });
  const post = (of: typeof draft) => newIncidentInputOf(of, "en", zone, t0);
  expect(post(draft)).toMatchObject({ input: over, ok: true });
  expect(
    post(atStage(draft, "investigating", "2023-11-15T01:13"))
  ).toMatchObject({ input: { beganAt: over.beganAt }, ok: true });
});

test("a new incident's link that names a component twice: its first status is drafted too", () => {
  const { statuses } = newIncidentDraftFrom(
    {
      impact: "minor",
      message: { en: "Slow." },
      stage: "investigating",
      statuses: [
        { componentId: "web", status: "degraded_performance" },
        { componentId: "web", status: "major_outage" },
      ],
      title: { en: "Slow checkout" },
    },
    zone
  );
  expect(statuses).toEqual([
    { componentId: "web", status: "degraded_performance" },
  ]);
});

describe("an incident in the hour a clock change repeats", () => {
  const newYork = "America/New_York";
  // 01:30 comes twice in New York on 1 November 2026: 05:30 UTC, then 06:30.
  const [first, second] = [5, 6].map((hour) =>
    Date.UTC(2026, 10, 1, hour, 30)
  ) as [number, number];
  const now = Date.UTC(2026, 10, 1, 12);
  const link = {
    beganAt: first,
    impact: "major",
    message: {},
    resolvedAt: second,
    stage: "resolved",
    statuses: [{ componentId: "web", status: "major_outage" }],
    title: { en: "Checkout failing" },
  } satisfies IncidentCreateInput;
  const post = (draft: NewIncidentDraft) =>
    newIncidentInputOf(draft, "en", newYork, now);

  test("a link across the change: both instants are kept, an hour apart", () => {
    const draft = newIncidentDraftFrom(link, newYork);
    expect(draft).toMatchObject({
      began: "2026-11-01T01:30-04:00",
      ended: "2026-11-01T01:30-05:00",
    });
    expect(post(draft)).toMatchObject({ input: link, ok: true });
  });

  test("a time typed there: refused until one of the two is chosen", () => {
    const draft = newIncidentDraftFrom(link, newYork);
    const typed = "2026-11-01T01:30";
    const repeated = {
      code: "required",
      id: "maintenance_refused_repeated",
    } as const;
    expect(post({ ...draft, began: typed, ended: typed })).toEqual({
      errors: { began: repeated, ended: repeated },
      ok: false,
    });
    // The clocks go forward over 02:30 on 8 March 2026.
    expect(post({ ...draft, began: "2026-03-08T02:30" })).toEqual({
      errors: {
        began: { code: "required", id: "maintenance_refused_skipped" },
      },
      ok: false,
    });
  });

  test("a stored start in the second pass: the edit shows that pass and posts it only once changed", () => {
    const kept = { ...stored, beganAt: second, createdAt: now };
    const draft = fieldsDraftOf(kept, newYork);
    expect(draft.began).toBe("2026-11-01T01:30-05:00");
    const edit = (began: string | undefined) => {
      const parsed = fieldsInputOf({ ...draft, began }, kept, "ar", newYork);
      return parsed.ok ? parsed.input : parsed.errors;
    };
    expect(edit(draft.began)).not.toHaveProperty("beganAt");
    expect(edit("2026-11-01T01:30-04:00")).toHaveProperty("beganAt", first);
    expect(edit("2026-11-01T01:30")).toMatchObject({
      began: { id: "maintenance_refused_repeated" },
    });
  });
});

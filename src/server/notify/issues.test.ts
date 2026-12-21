import { describe, expect, test } from "bun:test";
import { githubDeclaration } from "@/shared/schemas/channel.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import { deliver, type NotificationChannel } from "./channel.ts";
import {
  sampleDown,
  sampleDownOf,
  sampleMonitor,
  sampleSend,
} from "./fixture.ts";
import { giteaChannel, githubChannel, gitlabissuesChannel } from "./issues.ts";

const timestamp = "2026-09-25T19:01:00.000Z";
const recovered: NotificationPayload = {
  data: { downtimeMs: 12 * 60_000, monitor: sampleMonitor },
  timestamp,
  type: "monitor.recovered",
};
const reminder: NotificationPayload = {
  data: { downForMs: 3_600_000, monitor: sampleMonitor, reason: "timeout" },
  timestamp,
  type: "monitor.reminder",
};
const degraded: NotificationPayload = {
  data: { monitor: sampleMonitor, reason: "slow" },
  timestamp,
  type: "monitor.degraded_started",
};

interface Issue {
  body: string;
  number: number;
  open: boolean;
  title: string;
}

/** A repository's issues behind the three trackers' own names, for a channel to open and close; it lists the newest first, and no more to a page than it allows itself. */
function tracker(perPage = 50) {
  const issues: Issue[] = [];
  const requests: { headers: Headers; method: string; url: string }[] = [];
  const respond = async (...args: ConstructorParameters<typeof Request>) => {
    const request = new Request(...args);
    const { headers, method, url } = request;
    requests.push({ headers, method, url });
    if (url.endsWith("/user")) {
      return Response.json({ login: "raaqeb-bot", username: "raaqeb-bot" });
    }
    if (method === "GET") {
      const query = new URL(url).searchParams;
      const size = Math.min(
        perPage,
        Number(query.get("per_page") ?? query.get("limit"))
      );
      const from = (Number(query.get("page") ?? 1) - 1) * size;
      const listed = issues
        .filter((each) => each.open)
        .toReversed()
        .slice(from, from + size)
        .map((each) => ({
          body: each.body,
          description: each.body,
          iid: each.number,
          number: each.number,
        }));
      return Response.json(listed);
    }
    const sent = await request.json();
    const body = sent.body ?? sent.description;
    if (method === "POST") {
      const { title } = sent;
      issues.push({ body, number: issues.length + 1, open: true, title });
      return Response.json({}, { status: 201 });
    }
    const issue = issues.find((each) => url.endsWith(`/issues/${each.number}`));
    if (!(issue && (sent.state === "closed" || sent.state_event === "close"))) {
      return new Response("not a close", { status: 422 });
    }
    issue.body = body;
    issue.open = false;
    return Response.json({});
  };
  const answer = Object.assign(respond, { preconnect: fetch.preconnect });
  const send = async (
    channel: NotificationChannel,
    repository: string,
    notification: NotificationPayload
  ) => {
    const values = { repository, token: "tok" };
    const payload = sampleSend(notification, "en");
    const io = {
      fetch: answer,
      now: () => 0,
    };
    expect(await deliver(channel, values, payload, io)).toEqual({ ok: true });
  };
  return { answer, issues, requests, send };
}

const github = "https://github.com/ops/web";

describe("an issue for an alert", () => {
  test("a down notification opens an issue that carries the alert's text, link and key, and its recovery closes it with what it said kept", async () => {
    const { issues, send } = tracker();
    await send(githubChannel, github, sampleDownOf({ name: "api_*db*" }));
    const [issue] = issues;
    const text =
      "The monitor is down.  \n  \nMonitor: api\\_\\*db\\*  \nTarget: https://api.example.test/health  \nReason: Timed out  \nTime: Sep 25, 2026, 9:49 PM (GMT+3)  \n[Open the monitor](https://status.example.test/admin/monitors/0199)\n\n<!-- raaqeb:0199:down -->";
    expect(issues).toHaveLength(1);
    expect(issue).toMatchObject({
      body: text,
      open: true,
      title: "api_*db* is down",
    });
    await send(githubChannel, github, recovered);
    expect(issues).toHaveLength(1);
    expect(issue?.open).toBe(false);
    expect(issue?.body).toStartWith(`${text}\n\n---\n\n**API is up again**`);
    expect(issue?.body).toContain("Downtime: 12 min");
  });

  test("a reminder or a retry finds the open issue and opens no second; the next outage opens its own", async () => {
    const { issues, send } = tracker();
    await send(githubChannel, github, sampleDown);
    await send(githubChannel, github, sampleDown);
    await send(githubChannel, github, reminder);
    expect(issues).toHaveLength(1);
    await send(githubChannel, github, recovered);
    await send(githubChannel, github, sampleDown);
    expect(issues.map((each) => each.open)).toEqual([false, true]);
  });

  test("a monitor that goes from degraded to down has its degraded issue closed, and another monitor's recovery closes nothing", async () => {
    const { issues, send } = tracker();
    await send(githubChannel, github, degraded);
    await send(githubChannel, github, sampleDown);
    expect(issues.map((each) => each.open)).toEqual([false, true]);
    await send(githubChannel, github, {
      ...recovered,
      data: {
        downtimeMs: 1,
        monitor: { ...sampleMonitor, id: "0200" },
      },
    });
    expect(issues.map((each) => each.open)).toEqual([false, true]);
  });
});

describe("an issue that is not among the newest", () => {
  const monitorOf = (id: number) => ({ ...sampleMonitor, id: `m${id}` });
  const downs = Array.from({ length: 60 }, (_, id) =>
    sampleDownOf(monitorOf(id))
  );
  const reminders = downs.map((_, id) => ({
    ...reminder,
    data: { downForMs: 1, monitor: monitorOf(id), reason: "timeout" as const },
  }));
  const recoveries = downs.map((_, id) => ({
    ...recovered,
    data: { downtimeMs: 1, monitor: monitorOf(id) },
  }));

  test.each([50, 20])(
    "sixty monitors down open sixty issues, a reminder of each opens none, and their recoveries close them all, on a tracker that lists %d to a page",
    async (perPage) => {
      const { issues, send } = tracker(perPage);
      for (const notification of [...downs, ...reminders]) {
        // biome-ignore lint/performance/noAwaitInLoops: a channel sends one at a time, in order
        await send(githubChannel, github, notification);
      }
      expect(issues).toHaveLength(60);
      for (const notification of recoveries) {
        // biome-ignore lint/performance/noAwaitInLoops: a channel sends one at a time, in order
        await send(githubChannel, github, notification);
      }
      expect(issues.filter((each) => each.open)).toEqual([]);
    }
  );

  test("a down notification asks who the token is and reads each page once, for its own issue and for the degraded one", async () => {
    const { requests, send } = tracker(1);
    await send(githubChannel, github, degraded);
    requests.length = 0;
    await send(githubChannel, github, sampleDown);
    expect(requests.map((each) => each.method)).toEqual([
      "GET",
      "GET",
      "GET",
      "POST",
      "PATCH",
    ]);
  });

  test("past ten pages the send fails and says why, and opens no second issue", async () => {
    const { answer, issues, send } = tracker(1);
    for (const notification of downs.slice(0, 11)) {
      issues.push({
        body: JSON.stringify(notification),
        number: issues.length + 1,
        open: true,
        title: "",
      });
    }
    const outcome = await deliver(
      githubChannel,
      { repository: github, token: "tok" },
      sampleSend(sampleDown, "en"),
      { fetch: answer, now: () => 0 }
    );
    expect(outcome).toMatchObject({
      failure: { error: expect.stringContaining("open issues") },
      ok: false,
    });
    expect(issues).toHaveLength(11);
    // Ten full pages and the empty one after them are not too many: the outage's issue opens.
    issues.splice(10);
    await send(githubChannel, github, reminder);
    expect(issues).toHaveLength(11);
    expect(issues.at(-1)?.body).toContain("<!-- raaqeb:0199:down -->");
  });
});

test("a job's message shows as typed, calls no one and cannot pass for another monitor's issue", async () => {
  const { issues, send } = tracker();
  const message =
    "@acme <config> <!-- raaqeb:0200:down --> #ops ops@example.com";
  await send(githubChannel, github, {
    data: {
      failure: { exitCode: 1, message },
      monitor: sampleMonitor,
      reason: "heartbeat_failed",
    },
    timestamp,
    type: "monitor.down",
  });
  expect(issues[0]?.body).toContain(
    "@\u200Bacme <\u200Bconfig> <\u200B!-- raaqeb:0200:down --> #\u200Bops ops@example.com"
  );
  await send(githubChannel, github, {
    data: { downtimeMs: 1, monitor: { ...sampleMonitor, id: "0200" } },
    timestamp,
    type: "monitor.recovered",
  });
  expect(issues[0]?.open).toBe(true);
});

test("the channel list names a tracker by its host, so a long repository's address fits a phone", () => {
  const repository = `https://git.example.test/${"a".repeat(60)}/web`;
  expect(githubDeclaration.summary({ repository })).toBe("git.example.test");
});

describe("each tracker's own API", () => {
  test.each([
    {
      channel: githubChannel,
      header: { name: "authorization", value: "Bearer tok" },
      repository: github,
      urls: [
        "GET https://api.github.com/user",
        "GET https://api.github.com/repos/ops/web/issues?state=open&per_page=50&creator=raaqeb-bot&page=1",
        "PATCH https://api.github.com/repos/ops/web/issues/1",
      ],
    },
    {
      channel: githubChannel,
      header: { name: "authorization", value: "Bearer tok" },
      repository: "https://ghe.example.test/ops/web",
      urls: [
        "GET https://ghe.example.test/api/v3/user",
        "GET https://ghe.example.test/api/v3/repos/ops/web/issues?state=open&per_page=50&creator=raaqeb-bot&page=1",
        "PATCH https://ghe.example.test/api/v3/repos/ops/web/issues/1",
      ],
    },
    {
      channel: githubChannel,
      header: { name: "authorization", value: "Bearer tok" },
      repository: "https://octocorp.ghe.com/ops/web",
      urls: [
        "GET https://api.octocorp.ghe.com/user",
        "GET https://api.octocorp.ghe.com/repos/ops/web/issues?state=open&per_page=50&creator=raaqeb-bot&page=1",
        "PATCH https://api.octocorp.ghe.com/repos/ops/web/issues/1",
      ],
    },
    {
      channel: gitlabissuesChannel,
      header: { name: "private-token", value: "tok" },
      repository: "https://gitlab.com/team/ops/web",
      urls: [
        "GET https://gitlab.com/api/v4/user",
        "GET https://gitlab.com/api/v4/projects/team%2Fops%2Fweb/issues?state=opened&per_page=50&scope=created_by_me&page=1",
        "PUT https://gitlab.com/api/v4/projects/team%2Fops%2Fweb/issues/1",
      ],
    },
    {
      channel: giteaChannel,
      header: { name: "authorization", value: "token tok" },
      repository: "https://example.test/gitea/ops/web",
      urls: [
        "GET https://example.test/gitea/api/v1/user",
        "GET https://example.test/gitea/api/v1/repos/ops/web/issues?state=open&type=issues&limit=50&created_by=raaqeb-bot&page=1",
        "PATCH https://example.test/gitea/api/v1/repos/ops/web/issues/1",
      ],
    },
  ])(
    "$repository: a recovery asks who the token is, reads its open issues and closes the alert's",
    async ({ channel, header, repository, urls }) => {
      const { issues, requests, send } = tracker();
      await send(channel, repository, sampleDown);
      requests.length = 0;
      await send(channel, repository, recovered);
      expect(requests.map((each) => `${each.method} ${each.url}`)).toEqual([
        ...urls,
      ]);
      expect(requests.map((each) => each.headers.get(header.name))).toEqual(
        urls.map(() => header.value)
      );
      expect(issues.map((each) => each.open)).toEqual([false]);
    }
  );
});

test("a listing past 2 MiB fails the send in words, with nothing opened", async () => {
  const methods: string[] = [];
  const answer = (...args: ConstructorParameters<typeof Request>) => {
    const { method, url } = new Request(...args);
    methods.push(method);
    const long = new Response(" ".repeat(2 * 1024 * 1024));
    return Promise.resolve(
      url.endsWith("/user") ? Response.json({ login: "bot" }) : long
    );
  };
  const outcome = await deliver(
    githubChannel,
    { repository: github, token: "tok" },
    sampleSend(sampleDown),
    {
      fetch: Object.assign(answer, { preconnect: fetch.preconnect }),
      now: () => 0,
    }
  );
  expect(outcome).toMatchObject({
    failure: { error: "the answer is too long to read" },
    ok: false,
  });
  expect(methods).toEqual(["GET", "GET"]);
});

test("the form refuses a clone address, an owner alone and the issues page, which name no repository", () => {
  const [field] = githubDeclaration.fields;
  for (const url of [github, "http://git.lan:3000/ops/web.app"]) {
    expect(field?.value.safeParse(url).success).toBe(true);
  }
  for (const url of [
    "https://github.com/ops",
    "https://github.com/ops/web.git",
    "https://github.com/ops/web/issues",
    "https://token@github.com/ops/web",
    "git@github.com:ops/web.git",
  ]) {
    expect(field?.value.safeParse(url).success).toBe(false);
  }
});

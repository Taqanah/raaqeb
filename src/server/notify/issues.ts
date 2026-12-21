/**
 * GitHub, GitLab and Gitea: an alert (alert.ts) as an issue of a repository,
 * opened by a trigger and closed by a resolve. Nothing is kept between the
 * two: the issue's body ends in a comment that carries the alert's key, and
 * the open issues the token's own account opened are read before anything is
 * written. So a reminder or a retry finds the open issue and opens no second.
 */
import { z } from "zod";
import {
  type ChannelDeclaration,
  giteaDeclaration,
  githubDeclaration,
  gitlabissuesDeclaration,
} from "@/shared/schemas/channel.ts";
import { type AlertEvent, alertSender } from "./alert.ts";
import {
  jsonHeaders,
  type NotificationChannel,
  type Transport,
} from "./channel.ts";
import { escapedMarkdown } from "./text.ts";

/** What a tracker answers of an open issue, its address and its text named as Raaqeb reads them. */
interface OpenIssue {
  readonly body: string;
  readonly number: number;
}

interface Tracker {
  /** The query that keeps the listing to the account's own open issues, fifty to a page, which is the most a Gitea gives unless told otherwise. */
  readonly mine: (login: string) => string;
  /** The names this tracker gives an issue's text, its number and the write that closes it. */
  readonly names: {
    readonly body: "body" | "description";
    readonly close: Readonly<Record<string, string>>;
    readonly method: "PATCH" | "PUT";
    readonly number: "iid" | "number";
  };
  /** The API's address, and the repository's in it, for the repository's page. */
  readonly of: (repository: URL) => {
    readonly api: string;
    readonly path: string;
  };
  readonly signIn: (token: string) => Readonly<Record<string, string>>;
}

const userSchema = z.object({
  login: z.string().optional(),
  username: z.string().optional(),
});
const issuesSchema = z.array(z.record(z.string(), z.unknown()));

/** An alert's text as an issue's: markdown with its line breaks kept, and the comment that carries its key. */
function bodyOf(alert: AlertEvent): string {
  const lines = [
    escapedMarkdown(alert.details),
    ...alert.links.map(({ url, words }) => `[${words}](${url})`),
  ];
  return lines.join("\n").replaceAll("\n", "  \n");
}

/** The most pages of open issues one search reads. */
const pagesMax = 10;

const markerOf = (key: string) => `<!-- ${key} -->`;

function issueChannel(
  declaration: ChannelDeclaration,
  tracker: Tracker
): NotificationChannel {
  const { mine, names, of, signIn } = tracker;
  // A down notification looks for two issues in one attempt, its own and the degraded one, so each read is made once per attempt.
  const readsOf = new WeakMap<Transport, Map<string, Promise<unknown>>>();
  return alertSender(declaration, async (values, alert, transport) => {
    const { api, path } = of(new URL(values.repository ?? ""));
    const headers = { ...jsonHeaders, ...signIn(values.token ?? "") };
    const ask = (
      method: "GET" | "PATCH" | "POST" | "PUT",
      to: string,
      body?: Readonly<Record<string, string>>
    ) => {
      const request = () =>
        transport.json(`${api}${to}`, {
          headers,
          method,
          ...(body && { body: JSON.stringify(body) }),
        });
      if (method !== "GET") {
        return request();
      }
      const reads = readsOf.get(transport) ?? new Map();
      readsOf.set(transport, reads);
      const read = reads.get(to) ?? request();
      reads.set(to, read);
      return read;
    };
    const user = userSchema.parse(await ask("GET", "/user"));
    const mineOnly = mine(user.login ?? user.username ?? "");
    const marker = markerOf(alert.key);
    /** The account's open issue for the alert; none once a page is empty, since a tracker may give fewer than asked. */
    const find = async (): Promise<OpenIssue | undefined> => {
      // One page past the last, which must be empty.
      for (let page = 1; page <= pagesMax + 1; page += 1) {
        const listed = issuesSchema.parse(
          // biome-ignore lint/performance/noAwaitInLoops: the next page is read only when this one lacks the issue
          await ask("GET", `${path}/issues?${mineOnly}&page=${page}`)
        );
        if (listed.length === 0) {
          return;
        }
        if (page > pagesMax) {
          break;
        }
        const found = listed
          .map((issue) => ({
            body: String(issue[names.body] ?? ""),
            number: Number(issue[names.number]),
          }))
          .find((issue) => issue.body.includes(marker));
        if (found) {
          return found;
        }
      }
      // Opening one without knowing would open another at every reminder.
      throw new Error(
        `the account has too many open issues here to find its own: ${pagesMax} pages were read; close some`
      );
    };
    const open = await find();
    if (alert.action === "trigger" && !open) {
      await ask("POST", `${path}/issues`, {
        [names.body]: `${bodyOf(alert)}\n\n${marker}`,
        title: alert.summary,
      });
    }
    if (alert.action === "resolve" && open) {
      await ask(names.method, `${path}/issues/${open.number}`, {
        ...names.close,
        // The recovery joins what the issue already says, and what the team added to it.
        [names.body]: `${open.body}\n\n---\n\n**${escapedMarkdown(alert.summary)}**\n\n${bodyOf(alert)}`,
      });
    }
  });
}

/** The repository's owner and name, and what comes before them on its server. */
function ownerAndName(repository: URL): {
  readonly path: string;
  readonly server: string;
} {
  const parts = repository.pathname.split("/");
  return {
    path: `/repos/${parts.slice(-2).join("/")}`,
    server: `${repository.origin}${parts.slice(0, -2).join("/")}`,
  };
}

const bodyAndNumber = {
  body: "body",
  close: { state: "closed" },
  method: "PATCH",
  number: "number",
} as const;

export const githubChannel = issueChannel(githubDeclaration, {
  mine: (login) =>
    `state=open&per_page=50&creator=${encodeURIComponent(login)}`,
  names: bodyAndNumber,
  of: (repository) => {
    const { path, server } = ownerAndName(repository);
    const { host } = repository;
    // GitHub's own hosts have an API host beside them; an Enterprise Server has it under its address.
    return host === "github.com" || host.endsWith(".ghe.com")
      ? { api: `https://api.${host}`, path }
      : { api: `${server}/api/v3`, path };
  },
  signIn: (token) => ({
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
  }),
});

export const giteaChannel = issueChannel(giteaDeclaration, {
  mine: (login) =>
    `state=open&type=issues&limit=50&created_by=${encodeURIComponent(login)}`,
  names: bodyAndNumber,
  of: (repository) => {
    const { path, server } = ownerAndName(repository);
    return { api: `${server}/api/v1`, path };
  },
  signIn: (token) => ({ authorization: `token ${token}` }),
});

export const gitlabissuesChannel = issueChannel(gitlabissuesDeclaration, {
  mine: () => "state=opened&per_page=50&scope=created_by_me",
  names: {
    body: "description",
    close: { state_event: "close" },
    method: "PUT",
    number: "iid",
  },
  of: (repository) => ({
    api: `${repository.origin}/api/v4`,
    path: `/projects/${encodeURIComponent(repository.pathname.slice(1))}`,
  }),
  signIn: (token) => ({ "private-token": token }),
});

import { describe, expect, test } from "bun:test";
import { matrixDeclaration } from "@/shared/schemas/channel.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import { deliver, type NotificationChannel } from "./channel.ts";
import {
  matrixChannel,
  mattermostChannel,
  rocketchatChannel,
  webexChannel,
  zulipChannel,
} from "./chats.ts";
import {
  sampleDown,
  sampleDownOf,
  sampleDownText,
  sampleMonitor,
  sampleSend,
} from "./fixture.ts";

const recovered: NotificationPayload = {
  data: { downtimeMs: 12 * 60_000, monitor: sampleMonitor },
  timestamp: "2026-09-25T19:01:00.000Z",
  type: "monitor.recovered",
};
const url = "https://chat.example.test/hooks/abc";
const link = "https://status.example.test/admin/monitors/0199";

/** The one request a channel makes for a notification in Arabic, as its receiver gets it. */
async function requested(
  channel: NotificationChannel,
  values: Record<string, string>,
  notification: NotificationPayload
) {
  const requests: Request[] = [];
  const answer = (...args: ConstructorParameters<typeof Request>) => {
    requests.push(new Request(...args));
    return Promise.resolve(new Response());
  };
  const outcome = await deliver(channel, values, sampleSend(notification), {
    fetch: Object.assign(answer, { preconnect: fetch.preconnect }),
    now: () => 0,
  });
  expect(outcome).toEqual({ ok: true });
  expect(requests).toHaveLength(1);
  const [request] = requests;
  return {
    authorization: request?.headers.get("authorization"),
    body: await request?.json(),
    method: request?.method,
    url: request?.url,
  };
}

describe("a chat's message", () => {
  test("Mattermost, Rocket.Chat and Zulip get the text with the monitor's link in markdown at their webhook", async () => {
    for (const channel of [
      mattermostChannel,
      rocketchatChannel,
      zulipChannel,
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: three channels, one after the other
      expect(await requested(channel, { url }, sampleDown)).toEqual({
        authorization: null,
        body: { text: `${sampleDownText}\n[فتح المراقبة](${link})` },
        method: "POST",
        url,
      });
      const { body } = await requested(channel, { url }, recovered);
      expect(body.text).toStartWith("تعافٍ: API\n\n");
      expect(body.text).toContain("12");
    }
  });

  /** What a down heartbeat monitor sends when its job's message is this. */
  const jobSaid = (message: string): NotificationPayload => ({
    data: {
      failure: { exitCode: 1, message },
      monitor: { ...sampleMonitor, name: "api_*db*" },
      reason: "heartbeat_failed",
    },
    timestamp: "2026-09-25T18:49:00.000Z",
    type: "monitor.down",
  });
  const typed =
    "@channel <@all> <!here> #ops [here](https://evil.example/a_b) db_admin@example.com www.site.example/a_b _x_ a < b";
  // The zero-width space parts what would call someone, open a tag or make a link.
  const shown =
    "@\u200Bchannel <\u200B@\u200Ball> <\u200B!here> #\u200Bops [here]\u200B(https://evil.example/a_b) db_admin@example.com www.site.example/a_b \\_x\\_ a < b";

  test("a job's message and a name show as typed in markdown: no mention, tag, link or formatting is read from them, and an address stays whole", async () => {
    const webex = { roomId: "r", token: "t" };
    for (const [channel, values] of [
      [mattermostChannel, { url }],
      [rocketchatChannel, { url }],
      [webexChannel, webex],
    ] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: three channels, one after the other
      const { body } = await requested(channel, values, jobSaid(typed));
      const text: string = body.text ?? body.markdown;
      expect(text).toStartWith("تعطّل: api\\_\\*db\\*، ");
      expect(text).toContain(shown);
    }
  });

  test("Zulip, which reads no backslash, gets a name's marks as typed, and no mention from a job", async () => {
    const { body } = await requested(
      zulipChannel,
      { url },
      jobSaid("@**all** failed")
    );
    expect(body.text).toStartWith("تعطّل: api_*db*، ");
    expect(body.text).toContain("@\u200B**all** failed");
  });

  test("Matrix gets a PUT under the notification's id, with the text plain and as escaped HTML", async () => {
    const values = {
      roomId: "!ops:example.test",
      server: "https://matrix.example.test/",
      token: "syt_x",
    };
    const { body, ...request } = await requested(
      matrixChannel,
      values,
      sampleDownOf({ name: "<b>API</b>" })
    );
    expect(request).toEqual({
      authorization: "Bearer syt_x",
      method: "PUT",
      url: "https://matrix.example.test/_matrix/client/v3/rooms/!ops%3Aexample.test/send/m.room.message/01999a3c-0000-7000-8000-000000000001",
    });
    expect(body.msgtype).toBe("m.text");
    expect(body.format).toBe("org.matrix.custom.html");
    expect(body.body).toStartWith("تعطّل: <b>API</b>، انتهت مهلة الانتظار\n\n");
    expect(body.body).toEndWith(`: ${link}`);
    expect(body.formatted_body).toStartWith(
      "تعطّل: &lt;b&gt;API&lt;/b&gt;، انتهت مهلة الانتظار<br><br>"
    );
    expect(body.formatted_body).toEndWith(
      `<br><a href="${link}">فتح المراقبة</a>`
    );
    const again = await requested(matrixChannel, values, recovered);
    expect(again.body.body).toStartWith("تعافٍ: API\n\n");
  });

  test("Webex gets the text in markdown that keeps its line breaks, for the space, as the bot", async () => {
    const values = { roomId: "Y2lzY29z", token: "bot" };
    expect(await requested(webexChannel, values, sampleDown)).toEqual({
      authorization: "Bearer bot",
      body: {
        markdown: `${sampleDownText}\n[فتح المراقبة](${link})`.replaceAll(
          "\n",
          "  \n"
        ),
        roomId: "Y2lzY29z",
      },
      method: "POST",
      url: "https://webexapis.com/v1/messages",
    });
    const { body } = await requested(webexChannel, values, recovered);
    expect(body.markdown).toStartWith("تعافٍ: API");
  });
});

test("the form refuses a Matrix room's alias, which names a room and is not its ID", () => {
  const room = matrixDeclaration.fields.find((each) => each.name === "roomId");
  for (const id of ["!ops:example.test", "!31hneApxJ_1o-63DmFrpeqnkFfWppnzW"]) {
    expect(room?.value.safeParse(id).success).toBe(true);
  }
  for (const id of ["#ops:example.test", "ops", "! ops"]) {
    expect(room?.value.safeParse(id).success).toBe(false);
  }
});

test("the channel list names a Matrix channel by its server, never by a room's long ID", () => {
  const values = {
    roomId: "!31hneApxJ_1o-63DmFrpeqnkFfWppnzWso1JvH3ogLM",
    server: "https://matrix.example.test",
  };
  expect(matrixDeclaration.summary(values)).toBe("matrix.example.test");
});

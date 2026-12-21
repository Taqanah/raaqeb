/**
 * Every channel type Raaqeb ships, by its type. Channels are
 * compiled in: adding one is a declaration in
 * shared/schemas/channel.ts, a send in a file here, and one entry below.
 */
import type { ChannelType } from "@/shared/schemas/channel.ts";
import type { NotificationChannel } from "./channel.ts";
import {
  matrixChannel,
  mattermostChannel,
  rocketchatChannel,
  webexChannel,
  zulipChannel,
} from "./chats.ts";
import { discordChannel } from "./discord.ts";
import { emailChannel } from "./email.ts";
import { googlechatChannel } from "./googlechat.ts";
import { giteaChannel, githubChannel, gitlabissuesChannel } from "./issues.ts";
import { ntfyChannel } from "./ntfy.ts";
import {
  datadogChannel,
  gitlabChannel,
  ilertChannel,
  incidentioChannel,
  jsmChannel,
  newrelicChannel,
  signl4Channel,
  splunkChannel,
  squadcastChannel,
} from "./oncall.ts";
import { pagerdutyChannel } from "./pagerduty.ts";
import { gotifyChannel, pushoverChannel, twilioChannel } from "./push.ts";
import { slackChannel } from "./slack.ts";
import { teamsChannel } from "./teams.ts";
import { telegramChannel } from "./telegram.ts";
import { webhookChannel } from "./webhook.ts";

export const notificationChannels: Readonly<
  Record<ChannelType, NotificationChannel>
> = {
  datadog: datadogChannel,
  discord: discordChannel,
  email: emailChannel,
  gitea: giteaChannel,
  github: githubChannel,
  gitlab: gitlabChannel,
  gitlabissues: gitlabissuesChannel,
  googlechat: googlechatChannel,
  gotify: gotifyChannel,
  ilert: ilertChannel,
  incidentio: incidentioChannel,
  jsm: jsmChannel,
  matrix: matrixChannel,
  mattermost: mattermostChannel,
  newrelic: newrelicChannel,
  ntfy: ntfyChannel,
  pagerduty: pagerdutyChannel,
  pushover: pushoverChannel,
  rocketchat: rocketchatChannel,
  signl4: signl4Channel,
  slack: slackChannel,
  splunk: splunkChannel,
  squadcast: squadcastChannel,
  teams: teamsChannel,
  telegram: telegramChannel,
  twilio: twilioChannel,
  webex: webexChannel,
  webhook: webhookChannel,
  zulip: zulipChannel,
};

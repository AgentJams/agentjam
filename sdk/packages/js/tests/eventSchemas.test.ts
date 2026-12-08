import { describe, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import type {
  DatadogAlertData,
  datadogAlertSchema,
} from "../src/platforms/datadog.js";
import type {
  DiscordCommandData,
  DiscordComponentData,
  DiscordEventData,
  DiscordMessageData,
} from "../src/platforms/discord.js";
import type { discordEventSchema } from "../src/platforms/discordEvents.js";
import type { discordMessageSchema } from "../src/platforms/discordGateway.js";
import type {
  discordCommandSchema,
  discordComponentSchema,
} from "../src/platforms/discordInteractions.js";
import type {
  GitHubEventData,
  GitHubIssueAssignedData,
  githubIssueAssignedSchema,
  GitHubMergedPullRequestData,
  githubMergedPullRequestSchema,
  GitHubPullRequestData,
  githubPullRequestSchema,
} from "../src/platforms/github.js";
import type { githubEventSchema } from "../src/platforms/githubEvents.js";
import type {
  GrafanaAlertData,
  grafanaAlertSchema,
} from "../src/platforms/grafana.js";
import type {
  MicrosoftCalendarEventData,
  microsoftCalendarEventSchema,
  MicrosoftEmailData,
  microsoftEmailSchema,
  MicrosoftFileData,
  microsoftFileSchema,
} from "../src/platforms/microsoft.js";
import type {
  PagerDutyIncidentData,
  pagerdutyIncidentSchema,
} from "../src/platforms/pagerduty.js";
import type {
  SentryErrorData,
  sentryErrorSchema,
  SentryEventData,
} from "../src/platforms/sentry.js";
import type { sentryEventSchema } from "../src/platforms/sentryEvents.js";
import type {
  SlackEventData,
  SlackInteractionData,
} from "../src/platforms/slack.js";
import type { slackEventSchema } from "../src/platforms/slackEvents.js";
import type { slackInteractionSchema } from "../src/platforms/slackInteractions.js";

describe("preset event schemas", () => {
  it("parse event data into exactly the type each preset declares", () => {
    expectTypeOf<
      z.output<typeof datadogAlertSchema>
    >().branded.toEqualTypeOf<DatadogAlertData>();
    expectTypeOf<
      z.output<typeof discordCommandSchema>
    >().branded.toEqualTypeOf<DiscordCommandData>();
    expectTypeOf<
      z.output<typeof discordComponentSchema>
    >().branded.toEqualTypeOf<DiscordComponentData>();
    expectTypeOf<
      z.output<typeof discordEventSchema>
    >().branded.toEqualTypeOf<DiscordEventData>();
    expectTypeOf<
      z.output<typeof discordMessageSchema>
    >().branded.toEqualTypeOf<DiscordMessageData>();
    expectTypeOf<
      z.output<typeof githubEventSchema>
    >().branded.toEqualTypeOf<GitHubEventData>();
    expectTypeOf<
      z.output<typeof githubIssueAssignedSchema>
    >().branded.toEqualTypeOf<GitHubIssueAssignedData>();
    expectTypeOf<
      z.output<typeof githubMergedPullRequestSchema>
    >().branded.toEqualTypeOf<GitHubMergedPullRequestData>();
    expectTypeOf<
      z.output<typeof githubPullRequestSchema>
    >().branded.toEqualTypeOf<GitHubPullRequestData>();
    expectTypeOf<
      z.output<typeof grafanaAlertSchema>
    >().branded.toEqualTypeOf<GrafanaAlertData>();
    expectTypeOf<
      z.output<typeof microsoftCalendarEventSchema>
    >().branded.toEqualTypeOf<MicrosoftCalendarEventData>();
    expectTypeOf<
      z.output<typeof microsoftEmailSchema>
    >().branded.toEqualTypeOf<MicrosoftEmailData>();
    expectTypeOf<
      z.output<typeof microsoftFileSchema>
    >().branded.toEqualTypeOf<MicrosoftFileData>();
    expectTypeOf<
      z.output<typeof pagerdutyIncidentSchema>
    >().branded.toEqualTypeOf<PagerDutyIncidentData>();
    expectTypeOf<
      z.output<typeof sentryErrorSchema>
    >().branded.toEqualTypeOf<SentryErrorData>();
    expectTypeOf<
      z.output<typeof sentryEventSchema>
    >().branded.toEqualTypeOf<SentryEventData>();
    expectTypeOf<
      z.output<typeof slackEventSchema>
    >().branded.toEqualTypeOf<SlackEventData>();
    expectTypeOf<
      z.output<typeof slackInteractionSchema>
    >().branded.toEqualTypeOf<SlackInteractionData>();
  });
});

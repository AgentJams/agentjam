import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  CredentialSource,
  JsonObject,
  JsonTrigger,
  SourceRequest,
  TriggerContext,
  TriggerSchedule,
} from "../src/index.js";
import type {
  SlackEventData,
  SlackInteractionData,
} from "../src/platforms/slack.js";
import { slackEvents, slackTriggers } from "../src/platforms/slack.js";
import { expectEventsParsed } from "./helpers.js";

const signingSecret = "signing-secret";

/** Signs `body` as Slack would, sent with `contentType`. */
const signed = (
  body: string,
  contentType: string,
): { headers: Record<string, string>; body: string } => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");

  return {
    headers: {
      "content-type": contentType,
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${digest}`,
    },
    body,
  };
};

const callback = (event: JsonObject) =>
  signed(
    JSON.stringify({
      type: "event_callback",
      event_id: "Ev1",
      team_id: "T1",
      api_app_id: "A1",
      authorizations: [{ team_id: "T1", user_id: "UBOT", is_bot: true }],
      event,
    }),
    "application/json",
  );

const form = (fields: Record<string, string>) =>
  signed(
    new URLSearchParams(fields).toString(),
    "application/x-www-form-urlencoded",
  );

const interaction = (payload: JsonObject) =>
  form({ payload: JSON.stringify(payload) });

const receive = (request: SourceRequest) =>
  slackEvents({ signingSecret }).receive(request);

const eventsOf = async (request: SourceRequest) =>
  (await receive(request)).events;

const workspaceAccount: CredentialSource = {
  provider: "slack",
  scopes: { bot: ["channels:history"] },
  authorize: async () => undefined,
  token: async () => "xoxb-1",
  release: async () => {},
  watch: () => () => {},
};

const context: TriggerContext = {
  fire: async () => {},
  credentials: (async (_connection: CredentialSource) =>
    "xoxb-1") as TriggerContext["credentials"],
  account: async () => ({ id: "T1", subject: "U1" }),
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
};

const scheduleOf = (
  trigger: string,
  config: JsonObject = {},
): TriggerSchedule => ({
  id: "s1",
  from: "alice",
  principal: "guest:alice",
  text: "Triage",
  skill: "assistant",
  trigger,
  config,
});

const triggers: Partial<Record<string, JsonTrigger>> =
  slackTriggers(workspaceAccount);

const reaction = {
  type: "reaction_added",
  user: "U2",
  reaction: "eyes",
  item: { type: "message", channel: "C9", ts: "1700000000.000100" },
};

describe("Slack event triggers", () => {
  it.each([
    ["reaction_added", { channel: "C9" }, ["slack:T1:reaction_added:C9"]],
    ["reaction_added", {}, ["slack:T1:reaction_added"]],
    ["message_changed", { channel: "C9" }, ["slack:T1:message_changed:C9"]],
    ["team_join", {}, ["slack:T1:team_join"]],
    ["app_home_opened", {}, ["slack:T1:app_home_opened"]],
  ])(
    "subscribe a %s schedule configured %o to %o",
    async (name, config, eventKeys) => {
      await expect(
        triggers[name]?.onScheduleActive(scheduleOf(name, config), context),
      ).resolves.toEqual({ eventKeys });
    },
  );

  it("offer a channel only for event types that happen in one", () => {
    expect(triggers.reaction_added?.config.properties).toHaveProperty(
      "channel",
    );
    expect(triggers.team_join?.config.properties).toEqual({});
  });

  it("leave revocations to the account they revoke", () => {
    expect(triggers.app_uninstalled).toBeUndefined();
    expect(triggers.tokens_revoked).toBeUndefined();
  });
});

describe("slackEvents reading event types", () => {
  it("reads an event under its type's key and its channel's", async () => {
    const data: SlackEventData = {
      type: "reaction_added",
      eventId: "Ev1",
      account: "T1",
      channel: "C9",
      user: "U2",
      event: reaction,
    };

    const events = await eventsOf(callback(reaction));

    expect(events).toEqual([
      {
        type: "event",
        eventKeys: ["slack:T1:reaction_added", "slack:T1:reaction_added:C9"],
        event: { id: "Ev1", summary: "Slack reaction_added by U2 in C9", data },
      },
    ]);
    await expectEventsParsed(triggers.reaction_added!, events);
  });

  it("reads an edit as message_changed, from the human who edited it", async () => {
    const edit = {
      type: "message",
      subtype: "message_changed",
      channel: "C9",
      message: { user: "U2", text: "Fixed the typo", ts: "1.2" },
      previous_message: { user: "U2", text: "Fixd the typo", ts: "1.2" },
    };

    const [event] = await eventsOf(callback(edit));

    expect(event).toMatchObject({
      eventKeys: ["slack:T1:message_changed", "slack:T1:message_changed:C9"],
      event: { data: { type: "message_changed", channel: "C9", user: "U2" } },
    });
    await expectEventsParsed(triggers.message_changed!, [event!]);
  });

  it("reads the user an event carries as an object by its id", async () => {
    const join = { type: "team_join", user: { id: "U3", name: "carol" } };

    const [event] = await eventsOf(callback(join));

    expect(event).toMatchObject({
      eventKeys: ["slack:T1:team_join"],
      event: { data: { channel: null, user: "U3" } },
    });
    await expectEventsParsed(triggers.team_join!, [event!]);
  });

  it("leaves out what the app does itself", async () => {
    const ownReaction = { ...reaction, user: "UBOT" };
    const ownEdit = {
      type: "message",
      subtype: "message_changed",
      channel: "C9",
      message: { bot_id: "B1", app_id: "A1", text: "Done", ts: "1.2" },
    };

    await expect(eventsOf(callback(ownReaction))).resolves.toEqual([]);
    await expect(eventsOf(callback(ownEdit))).resolves.toEqual([]);
  });

  it("leaves the largest fields out of an event too large for its data", async () => {
    const huge = "x".repeat(70 * 1024);
    const edit = {
      type: "message",
      subtype: "message_changed",
      channel: "C9",
      message: { user: "U2", text: huge },
      previous_message: { user: "U2", text: "short" },
    };

    const [event] = await eventsOf(callback(edit));
    const data = (event?.type === "event" && event.event.data) || {};

    expect(data).toMatchObject({
      omitted: ["message"],
      event: { previous_message: { text: "short" } },
    });
    expect(data.event).not.toHaveProperty("message");
    await expectEventsParsed(triggers.message_changed!, [event!]);
  });
});

describe("slackEvents reading interactions", () => {
  it("reads a slash command under its command's keys", async () => {
    const command = {
      command: "/deploy",
      text: "api production",
      team_id: "T1",
      channel_id: "C9",
      user_id: "U2",
      trigger_id: "13345224609.738474920.8088930838d88f008e0",
      response_url: "https://hooks.slack.com/commands/1234/5678",
    };

    const { response, events } = await receive(form(command));
    const data: SlackInteractionData = {
      type: "command",
      name: "/deploy",
      account: "T1",
      channel: "C9",
      user: "U2",
      triggerId: command.trigger_id,
      responseUrl: command.response_url,
      payload: command,
    };

    expect(response).toEqual({ status: 200 });
    expect(events).toEqual([
      {
        type: "event",
        eventKeys: ["slack:T1:command:/deploy", "slack:T1:command:/deploy:C9"],
        event: {
          id: command.trigger_id,
          summary: "Slack command /deploy by U2 in C9",
          data,
        },
      },
    ]);
    await expectEventsParsed(triggers.command!, events);
  });

  it("reads a button click under each of its actions' keys", async () => {
    const click = {
      type: "block_actions",
      team: { id: "T1" },
      user: { id: "U2" },
      channel: { id: "C9" },
      trigger_id: "t1",
      response_url: "https://hooks.slack.com/actions/1",
      actions: [{ action_id: "approve", value: "deploy-42" }],
    };

    const [event] = await eventsOf(interaction(click));

    expect(event).toMatchObject({
      eventKeys: [
        "slack:T1:block_actions:approve",
        "slack:T1:block_actions:approve:C9",
      ],
      event: {
        id: "t1",
        data: { type: "block_actions", name: "approve", channel: "C9" },
      },
    });
    await expectEventsParsed(triggers.block_actions!, [event!]);
  });

  it("skips actions with an empty action id", async () => {
    const click = {
      type: "block_actions",
      team: { id: "T1" },
      trigger_id: "t1",
      actions: [{ action_id: "" }, { action_id: "approve" }],
    };

    const [event] = await eventsOf(interaction(click));

    expect(event).toMatchObject({
      eventKeys: ["slack:T1:block_actions:approve"],
      event: { data: { name: "approve" } },
    });
  });

  it.each([
    ["view_submission", { view: { callback_id: "feedback" } }],
    ["shortcut", { callback_id: "feedback" }],
    ["message_action", { callback_id: "feedback" }],
  ])("reads a %s under its callback id's key", async (type, fields) => {
    const payload = {
      type,
      team: { id: "T1" },
      user: { id: "U2" },
      trigger_id: "t1",
      ...fields,
    };

    const [event] = await eventsOf(interaction(payload));

    expect(event).toMatchObject({
      eventKeys: [`slack:T1:${type}:feedback`],
      event: { data: { type, name: "feedback", responseUrl: null } },
    });
    await expectEventsParsed(triggers[type]!, [event!]);
  });

  it("files an organization-wide install's interactions under the organization", async () => {
    const click = {
      type: "shortcut",
      team: { id: "T1" },
      enterprise: { id: "E1" },
      is_enterprise_install: true,
      user: { id: "U2" },
      trigger_id: "t1",
      callback_id: "feedback",
    };

    const [event] = await eventsOf(interaction(click));

    expect(event).toMatchObject({ eventKeys: ["slack:E1:shortcut:feedback"] });
  });

  it.each([
    [
      "no trigger id",
      { type: "shortcut", team: { id: "T1" }, callback_id: "feedback" },
    ],
    [
      "no team",
      { type: "shortcut", trigger_id: "t1", callback_id: "feedback" },
    ],
    [
      "no actions",
      { type: "block_actions", team: { id: "T1" }, trigger_id: "t1" },
    ],
    [
      "an unwatched type",
      { type: "block_suggestion", team: { id: "T1" }, trigger_id: "t1" },
    ],
  ])("reads nothing from an interaction with %s", async (_case, payload) => {
    await expect(eventsOf(interaction(payload))).resolves.toEqual([]);
  });

  it("reads nothing from Slack's certificate check", async () => {
    await expect(
      receive(form({ ssl_check: "1", token: "legacy" })),
    ).resolves.toEqual({ response: { status: 200 }, events: [] });
  });

  it("refuses an interaction without Slack's signature", async () => {
    const request = interaction({ type: "shortcut" });

    const { response } = await receive({
      ...request,
      headers: { ...request.headers, "x-slack-signature": "v0=forged" },
    });

    expect(response.status).toBe(401);
  });
});

describe("Slack interaction triggers", () => {
  it.each([
    ["command", { command: "/deploy" }, ["slack:T1:command:/deploy"]],
    [
      "command",
      { command: "/deploy", channel: "C9" },
      ["slack:T1:command:/deploy:C9"],
    ],
    [
      "block_actions",
      { actionId: "approve" },
      ["slack:T1:block_actions:approve"],
    ],
    [
      "view_submission",
      { callbackId: "feedback" },
      ["slack:T1:view_submission:feedback"],
    ],
    ["shortcut", { callbackId: "feedback" }, ["slack:T1:shortcut:feedback"]],
    [
      "message_action",
      { callbackId: "feedback", channel: "C9" },
      ["slack:T1:message_action:feedback:C9"],
    ],
  ])(
    "subscribe a %s schedule configured %o to %o",
    async (name, config, eventKeys) => {
      await expect(
        triggers[name]?.onScheduleActive(scheduleOf(name, config), context),
      ).resolves.toEqual({ eventKeys });
    },
  );

  it("refuse a schedule that doesn't name what it watches", async () => {
    await expect(
      triggers.command?.onScheduleActive(scheduleOf("command"), context),
    ).rejects.toThrow("needs `command`");
  });

  it("require the name an interaction is filed under", () => {
    expect(triggers.command?.config.required).toEqual(["command"]);
    expect(triggers.block_actions?.config.required).toEqual(["actionId"]);
    expect(triggers.shortcut?.config.required).toEqual(["callbackId"]);
  });
});

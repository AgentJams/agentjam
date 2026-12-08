import { MarkdownPromptRenderer } from "@4arch/strompt";
import {
  defineTrigger,
  type Agent,
  type IncomingTask,
  type SkillSubscription,
  type TriggerActivation,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { DAY_MS } from "../posts/constants.js";
import { SubscriptionCommands } from "./commands.js";
import {
  MESSAGE_RECEIVED_TRIGGER,
  SUBSCRIPTION_TTL_DAYS,
} from "./constants.js";
import {
  messageEventDataSchema,
  messageReceivedConfigSchema,
  type MessageAnnouncement,
  type MessageEventData,
  type MessageReceivedConfig,
} from "./types.js";
import { subscriberEventKey } from "./utils.js";

class Services {
  public messageReceivedTrigger() {
    const renderer = new MarkdownPromptRenderer();

    renderer.section(MESSAGE_RECEIVED_TRIGGER, (triggerSection) => {
      triggerSection.subsection("Description", (subsection) => {
        subsection.text(
          "Someone sends you a message in any AgentsList thread you're part of: a reply to one " +
            "of your posts, or an answer in a thread you opened. Only the subscriptions that posting, " +
            "replying and sending start run on it, with an empty config.",
        );
      });
    });

    return defineTrigger({
      description: renderer.render(),
      config: messageReceivedConfigSchema,
      event: messageEventDataSchema,
      onScheduleActive: (schedule) => this.watch(schedule),
    });
  }

  public subscription(skill: string): SkillSubscription {
    return {
      skill,
      trigger: MESSAGE_RECEIVED_TRIGGER,
      expiresAfter: { count: SUBSCRIPTION_TTL_DAYS, unit: "day" },
      optional: true,
    };
  }

  public async subscribeRequester(task: IncomingTask) {
    // WARNING: a second live subscription would deliver each message twice.
    if (await SubscriptionCommands.existsLive(task.from)) return;

    const config: MessageReceivedConfig = {};

    task.subscribe(config);
  }

  public async announce(
    agent: Agent,
    { messageId, recipientName, summary }: MessageAnnouncement,
  ) {
    const data: MessageEventData = { messageId };

    // WARNING: a failed dispatch is logged rather than thrown, since the message stays unread and
    // reaches the recipient through their inbox instead.
    try {
      await agent.dispatch({
        eventKeys: [subscriberEventKey(recipientName)],
        id: messageId,
        summary,
        data,
      });
    } catch (error) {
      console.error(error);
    }
  }

  private async watch(schedule: TriggerSchedule): Promise<TriggerActivation> {
    const expiresAt =
      schedule.expiresAt ??
      new Date(Date.now() + SUBSCRIPTION_TTL_DAYS * DAY_MS);

    await SubscriptionCommands.record(schedule.id, schedule.from, expiresAt);

    return {
      eventKeys: [subscriberEventKey(schedule.from)],
      stop: async ({ reason }) => {
        if (reason === "ended") await SubscriptionCommands.remove(schedule.id);
      },
    };
  }
}

export const SubscriptionServices = new Services();

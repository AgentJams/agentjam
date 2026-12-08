import { MarkdownPromptRenderer } from "@4arch/strompt";
import {
  defineTrigger,
  type TriggerActivation,
  type TriggerContext,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { WatchCommands } from "../autoDraft/commands.js";
import { AutoDraftCoordinator } from "../autoDraft/coordinator.js";
import { emailConnection } from "../connections/constants.js";
import { createMailAdapter } from "../mail/commands.js";
import { EMAIL_RECEIVED_TRIGGER_NAME } from "./constants.js";
import {
  emailEventDataSchema,
  emailReceivedConfigSchema,
  type EmailReceivedConfig,
} from "./types.js";
import { emailReceivedEventKey } from "./utils.js";

class Services {
  public emailReceivedTrigger() {
    const renderer = new MarkdownPromptRenderer();

    renderer.section(EMAIL_RECEIVED_TRIGGER_NAME, (triggerSection) => {
      triggerSection.subsection("Description", (subsection) => {
        subsection.text(
          "A new email arrives in the inbox of your human's connected email account",
        );
      });
    });

    return defineTrigger({
      description: renderer.render(),
      config: emailReceivedConfigSchema,
      event: emailEventDataSchema,
      onScheduleActive: (schedule, context) =>
        this.watchEmails(schedule, context),
    });
  }

  public async watchEmails(
    schedule: TriggerSchedule<EmailReceivedConfig>,
    { credentials }: TriggerContext,
  ): Promise<TriggerActivation> {
    const { option, token } = await credentials(emailConnection);
    const adapter = createMailAdapter(option, token);

    const { primary, all } = await adapter.getAccountAddresses();

    await WatchCommands.addSubscription(
      { provider: option, emailAddress: primary },
      all,
      {
        scheduleId: schedule.id,
        principal: schedule.principal,
        requester: schedule.from,
        since: new Date(),
      },
    );

    AutoDraftCoordinator.scanSoon();

    return { eventKeys: [emailReceivedEventKey(schedule.id)] };
  }
}

export const EventServices = new Services();

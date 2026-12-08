import { MarkdownPromptRenderer } from "@4arch/strompt";
import type {
  AnyOfCredentials,
  ConnectionHolder,
  IncomingTask,
} from "@agentjam/sdk";
import { tool, type Tool } from "ai";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { WatchCommands } from "../../autoDraft/commands.js";
import { AutoDraftCoordinator } from "../../autoDraft/coordinator.js";
import type { AutoDraftRule, Mailbox } from "../../autoDraft/types.js";
import { emailConnection } from "../../connections/constants.js";
import type {
  MailAccountAddresses,
  MailAdapter,
  MailProvider,
} from "../../mail/types.js";
import { ruleTextSchema, type AutoDraftToolName } from "../types.js";

const autoDraftHolder = (
  requester: string,
  principal: string,
  { provider, emailAddress }: Mailbox,
): ConnectionHolder => ({
  requester,
  id: `auto-draft:${principal}:${provider}:${emailAddress}`,
});

const ruleHolder = ({
  requester,
  grantId,
}: AutoDraftRule): ConnectionHolder => ({
  requester,
  id: grantId,
});

/**
 * Builds the AI SDK tools that manage a task principal's auto-draft rules on their mailbox, whichever
 * agent added them. Each new email gets a reply drafted by the first rule, in the order rules were
 * added, whose filter matches.
 *
 * Precondition: the task's principal has connected their mail account for the task's skill.
 *
 * @param task The task managing auto-drafts, whose principal owns the mailbox.
 * @param adapter The adapter of the principal's mailbox.
 * @param credentials The email account the task uses, which each rule it adds keeps drafting with.
 * @return Every auto-draft tool, keyed by name.
 */
export const autoDraftTools = (
  task: IncomingTask,
  adapter: MailAdapter,
  { option }: AnyOfCredentials<MailProvider>,
): Record<AutoDraftToolName, Tool> => {
  let addresses: Promise<MailAccountAddresses> | undefined;

  const { principal } = task;

  const accountAddresses = () => (addresses ??= adapter.getAccountAddresses());

  const mailbox = async (): Promise<Mailbox> => ({
    provider: option,
    emailAddress: (await accountAddresses()).primary,
  });

  const ownRules = (rules: AutoDraftRule[] | undefined) =>
    (rules ?? []).filter((rule) => rule.principal === principal);

  const releaseUnusedHolders = async (
    before: AutoDraftRule[] | undefined,
    remaining: AutoDraftRule[] | undefined,
  ) => {
    const holding = new Set(ownRules(remaining).map(({ grantId }) => grantId));

    const released = new Map(
      ownRules(before)
        .filter(({ grantId }) => !holding.has(grantId))
        .map((rule) => [rule.grantId, ruleHolder(rule)]),
    );

    await Promise.all(
      [...released.values()].map((holder) => emailConnection.release(holder)),
    );
  };

  const listRulesRenderer = new MarkdownPromptRenderer();

  listRulesRenderer.section("listAutoDraftRules", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        "Lists the user's auto-draft rules in the order they're tried, or reports that auto-drafting is disabled",
      );
    });
  });

  const addRuleRenderer = new MarkdownPromptRenderer();

  addRuleRenderer.section("addAutoDraftRule", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Adds an auto-draft rule, enabling auto-drafting if it was disabled. The rule is tried after existing rules",
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList("The input is an object with", (fields) => {
          fields
            .bullet(
              '"filter": a description of which new emails should get a drafted reply',
            )
            .bullet(
              '"instructions": instructions for how to write each drafted reply',
            );
        });
      });
  });

  const updateRuleRenderer = new MarkdownPromptRenderer();

  updateRuleRenderer.section("updateAutoDraftRule", (toolSection) => {
    toolSection
      .subsection("Description", (subsection) => {
        subsection.text(
          "Changes the filter, the instructions, or both, of an auto-draft rule",
        );
      })
      .subsection("Input", (subsection) => {
        subsection.unorderedList("The input is an object with", (fields) => {
          fields
            .bullet(
              '"ruleId": the id of the rule, as listed by listAutoDraftRules',
            )
            .bullet(
              'Optionally "filter": a new description of which new emails should get a drafted reply',
            )
            .bullet(
              'Optionally "instructions": new instructions for how to write each drafted reply',
            );
        });
      });
  });

  const removeRuleRenderer = new MarkdownPromptRenderer();

  removeRuleRenderer.section("removeAutoDraftRule", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        'Removes the auto-draft rule "ruleId", as listed by listAutoDraftRules, disabling ' +
          "auto-drafting if it was the last one",
      );
    });
  });

  const disableRenderer = new MarkdownPromptRenderer();

  disableRenderer.section("disableAutoDrafts", (toolSection) => {
    toolSection.subsection("Description", (subsection) => {
      subsection.text(
        "Disables auto-drafting by removing all of the user's rules",
      );
    });
  });

  return {
    listAutoDraftRules: tool({
      description: listRulesRenderer.render(),
      inputSchema: z.object({}),
      execute: async () => {
        const watch = await WatchCommands.findMailbox(await mailbox());
        const rules = ownRules(watch?.rules);

        if (rules.length === 0) {
          return "Auto-drafting is disabled";
        }

        return JSON.stringify(
          rules.map(({ ruleId, filter, instructions }) => ({
            ruleId,
            filter,
            instructions,
          })),
        );
      },
    }),
    addAutoDraftRule: tool({
      description: addRuleRenderer.render(),
      inputSchema: z.object({
        filter: ruleTextSchema,
        instructions: ruleTextSchema,
      }),
      execute: async ({ filter, instructions }) => {
        const ruleMailbox = await mailbox();
        const holder = autoDraftHolder(task.from, principal, ruleMailbox);

        const authorizationUrl = await emailConnection.authorize(
          { ...holder, principal },
          { pinTo: { requester: task.from, id: task.scheduleId ?? task.id } },
        );

        if (authorizationUrl !== undefined) {
          return `The email account must be reconnected before auto-drafting can start: ${authorizationUrl}`;
        }

        const { all } = await accountAddresses();
        const ruleId = randomUUID();

        await WatchCommands.addRule(ruleMailbox, all, {
          ruleId,
          principal,
          requester: holder.requester,
          grantId: holder.id,
          filter,
          instructions,
        });

        AutoDraftCoordinator.scanSoon();

        return `Added auto-draft rule ${ruleId}`;
      },
    }),
    updateAutoDraftRule: tool({
      description: updateRuleRenderer.render(),
      inputSchema: z
        .object({
          ruleId: z.string(),
          filter: ruleTextSchema.optional(),
          instructions: ruleTextSchema.optional(),
        })
        .refine(
          ({ filter, instructions }) =>
            filter !== undefined || instructions !== undefined,
          "Change the filter, the instructions, or both",
        ),
      execute: async ({ ruleId, ...changes }) => {
        const watch = await WatchCommands.updateRule(
          await mailbox(),
          principal,
          ruleId,
          changes,
        );

        return watch === undefined
          ? `There is no auto-draft rule ${ruleId}`
          : `Updated auto-draft rule ${ruleId}`;
      },
    }),
    removeAutoDraftRule: tool({
      description: removeRuleRenderer.render(),
      inputSchema: z.object({ ruleId: z.string() }),
      execute: async ({ ruleId }) => {
        const before = await WatchCommands.findMailbox(await mailbox());

        if (!ownRules(before?.rules).some((rule) => rule.ruleId === ruleId)) {
          return `There is no auto-draft rule ${ruleId}`;
        }

        const remaining = await WatchCommands.removeRules(
          await mailbox(),
          principal,
          ruleId,
        );

        await releaseUnusedHolders(before?.rules, remaining);

        return `Removed auto-draft rule ${ruleId}`;
      },
    }),
    disableAutoDrafts: tool({
      description: disableRenderer.render(),
      inputSchema: z.object({}),
      execute: async () => {
        const before = await WatchCommands.findMailbox(await mailbox());

        const remaining = await WatchCommands.removeRules(
          await mailbox(),
          principal,
        );

        await releaseUnusedHolders(before?.rules, remaining);

        return "Auto-drafting is disabled";
      },
    }),
  };
};

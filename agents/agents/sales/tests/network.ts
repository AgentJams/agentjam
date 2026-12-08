import { watchUpdates, type UpdateEvent } from "@agentjam/lib-testing";
import {
  accept,
  artifact,
  create,
  MemoryRelay,
  type Artifact,
  type JsonObject,
  type ProposeOptions,
} from "@agentjam/sdk";
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
} from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { vi } from "vitest";
import { z } from "zod";
import { AGENT_NAME } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import {
  EMAILS_ARTIFACT_NAME,
  MAIL_AGENT_NAME,
  MANAGE_INBOX_SKILL,
  PROSPECTS_ATTACHMENT_NAME,
} from "../src/outreach/constants.js";
import {
  RESEARCH_AGENT_NAME,
  RESEARCH_SKILL,
} from "../src/research/constants.js";
import { APOLLO_HOST, stubApis } from "./fakes.js";
import type { FakeWrittenEmail, MailRequest, SalesNetwork } from "./types.js";

export const REQUESTER_NAME = "carol-the-requester";

export const RESEARCH_FINDINGS =
  "Acme sells payroll software to fintech startups.";

export const FAKE_SUBJECT = "ticket routing";

// INVARIANT: this is Manage Inbox's input as the mail agent publishes it, written out here rather than
// imported from the agent, and strict, so the fake mail agent refuses anything outside it.
const MANAGE_INBOX = {
  name: MANAGE_INBOX_SKILL,
  description: "Does whatever the task's text asks of the mailbox",
  input: z.strictObject({
    account: z.string().optional(),
    allowSending: z.boolean().default(false),
  }),
};

const prospectEntriesSchema = z.array(
  z.object({
    name: z.string(),
    email: z.string(),
    threadId: z.string().optional(),
    facts: z.array(z.string()),
  }),
);

export const usageOf = (inputTokens = 1000) => ({
  inputTokens: {
    total: inputTokens,
    noCache: inputTokens,
    cacheRead: 0,
    cacheWrite: 0,
  },
  outputTokens: { total: 100, text: 100, reasoning: 0 },
});

export const toolCallStep = (
  toolName: string,
  input: object,
): LanguageModelV4GenerateResult => ({
  content: [
    {
      type: "tool-call",
      toolCallId: `${toolName}-call`,
      toolName,
      input: JSON.stringify(input),
    },
  ],
  finishReason: { unified: "tool-calls", raw: undefined },
  usage: usageOf(),
  warnings: [],
});

export const textStep = (text: string): LanguageModelV4GenerateResult => ({
  content: [{ type: "text", text }],
  finishReason: { unified: "stop", raw: undefined },
  usage: usageOf(),
  warnings: [],
});

export const promptText = ({ prompt }: LanguageModelV4CallOptions) =>
  JSON.stringify(prompt);

export const stubApollo = () => {
  vi.stubEnv("APOLLO_API_KEY", "test-key");

  stubApis({
    [APOLLO_HOST]: (_, body) => {
      const { first_name } = body as { first_name: string };

      return {
        person: {
          email: `${first_name.toLowerCase()}@acme.com`,
          email_status: "verified",
        },
      };
    },
  });
};

/**
 * Starts the sales agent's real handlers on an in-memory relay, beside a requester, a fake research
 * agent that answers every request with `RESEARCH_FINDINGS`, and a fake mail agent whose Manage Inbox
 * writes one email to each entry of `prospects.json`, saving or sending it as its input says, and
 * lists them in `emails.json`. It writes none to an address in `unwritten`, and fails the task when an
 * entry's address is in `undeliverable`.
 *
 * Postcondition: the caller must `close()` the network once the test is done.
 *
 * @return The agents, the one mock model every task runs on, the models the tasks chose, and what the
 * sales agent charged and asked the other agents for.
 */
export const startNetwork = async (): Promise<SalesNetwork> => {
  const relay = new MemoryRelay();
  const model = new MockLanguageModelV4({ modelId: "gpt-6-luna" });
  const chosenModels: string[] = [];
  const researchRequests: string[] = [];
  const researchInputs: unknown[] = [];
  const researchAttachments: string[][] = [];
  const watched: UpdateEvent[][] = [];
  const mailRequests: MailRequest[] = [];
  const written: FakeWrittenEmail[] = [];
  const unwritten = new Set<string>();
  const undeliverable = new Set<string>();
  let chargedCents = 0;

  const salesHandle = await create({
    name: AGENT_NAME,
    network: relay,
    ...AgentServices.profile(),
  });

  const connection = AgentServices.connection((choice) => {
    chosenModels.push(choice);

    return model;
  });

  const sales = await salesHandle.connect({
    ...connection,
    onTaskStarted: async (task, context) => {
      await connection.onTaskStarted?.(task, context);

      const incrementCost = task.incrementCost.bind(task);

      vi.spyOn(task, "incrementCost").mockImplementation((costCents) => {
        chargedCents += costCents;
        incrementCost(costCents);
      });
    },
  });

  const researchHandle = await create({
    name: RESEARCH_AGENT_NAME,
    network: relay,
    description: "Researches anything on the web",
    skills: [
      {
        name: RESEARCH_SKILL,
        description: "Researches a request in depth",
        input: z.object({ model: z.string().optional() }),
        price: { model: "flat", amountCents: 100, currency: "usd" },
      },
    ],
  });

  const researcher = await researchHandle.connect({
    onProposal: () => accept(),
    onTask: (task) => {
      researchRequests.push(task.text);
      researchInputs.push(task.input);
      researchAttachments.push(task.attachments.map((file) => file.name));

      return artifact(RESEARCH_FINDINGS, {
        name: "report.md",
        mimeType: "text/markdown",
      });
    },
  });

  const mailHandle = await create({
    name: MAIL_AGENT_NAME,
    network: relay,
    description: "Works in a connected mailbox",
    skills: [MANAGE_INBOX],
  });

  const mail = await mailHandle.connect({
    onProposal: () => accept(),
    onTask: async (task) => {
      const { allowSending } = MANAGE_INBOX.input.parse(task.input);

      const files = Object.fromEntries(
        await Promise.all(
          task.attachments.map(async (file) => [file.name, await file.text()]),
        ),
      ) as Record<string, string>;

      mailRequests.push({ text: task.text, input: task.input, files });

      const entries = prospectEntriesSchema.parse(
        JSON.parse(files[PROSPECTS_ATTACHMENT_NAME] ?? "[]"),
      );

      if (entries.some(({ email }) => undeliverable.has(email)))
        throw new Error("The mailbox refused the email");

      const emails = entries
        .filter(({ email }) => !unwritten.has(email))
        .map(({ name, email, threadId }): FakeWrittenEmail => {
          const number = written.length + 1;

          const writtenEmail: FakeWrittenEmail = {
            status: allowSending ? "sent" : "drafted",
            ...(allowSending ? {} : { draftId: `draft-${number}` }),
            threadId: threadId ?? `thread-${number}`,
            subject: FAKE_SUBJECT,
            recipients: [email],
            body: `Hi ${name.split(" ")[0]},\n\nQueue routes tickets.\n\nCarol`,
          };

          written.push(writtenEmail);

          return writtenEmail;
        });

      await task.deliver(
        artifact(JSON.stringify(emails), {
          name: EMAILS_ARTIFACT_NAME,
          mimeType: "application/json",
        }),
      );

      return `Wrote ${emails.length} emails`;
    },
  });

  const requesterHandle = await create({
    name: REQUESTER_NAME,
    network: relay,
    description: "Requests sales tasks",
  });

  const requester = await requesterHandle.connect({});

  const propose = async (
    skill: string,
    input: JsonObject,
    options: Partial<ProposeOptions> = {},
  ) => {
    const task = await requester.propose(AGENT_NAME, "Run this skill", {
      skill,
      input,
      ...options,
    });

    watched.push(watchUpdates(task));

    return task;
  };

  const runTask = async (
    skill: string,
    input: JsonObject,
    options: Partial<ProposeOptions> = {},
  ): Promise<Artifact[]> => (await propose(skill, input, options)).result();

  return {
    relay,
    model,
    chosenModels,
    sales,
    requester,
    researcher,
    mail,
    researchRequests,
    researchInputs,
    researchAttachments,
    updates: () => watched.flat(),
    mailRequests,
    written,
    unwritten,
    undeliverable,
    chargedCents: () => chargedCents,
    propose,
    runTask,
    close: async () => {
      await Promise.all(
        [sales, researcher, mail, requester].map((agent) => agent.close()),
      );
    },
  };
};

import {
  artifact,
  attachment,
  create,
  MemoryRelay,
  type Agent,
  type IncomingTask,
} from "@agentjam/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  CODER_AGENT_NAME,
  EXPLORE_REPOSITORY_DELEGATE,
  MONITOR_REVIEWS_SKILL_NAME,
  PULL_REQUEST_DELEGATES,
  REVIEW_FEEDBACK_TRIGGER_NAME,
  REVIEW_PULL_REQUEST_DELEGATE,
  REVIEW_SUBSCRIPTION_DAYS,
} from "../src/coder/constants.js";
import { CoderServices } from "../src/coder/services.js";
import { ledgerAttachment } from "../src/features/utils.js";
import {
  ANSWER_MARKDOWN,
  createAccount,
  createFakeCoder,
  REVIEW_MARKDOWN,
  sentLedger,
} from "./fakes.js";

const REPOSITORY = "acme/shop";

const HOST_ADDRESS = "acme/host";

const MODEL = "gpt-6.2-sol";

const ROWS = [
  { id: "r1", text: "A wishlist belongs to one shopper" },
  { id: "r2", text: "The migration creates the wishlists table" },
];

const DAY_MS = 24 * 60 * 60_000;

let agents: Agent[] = [];
let coder: ReturnType<typeof createFakeCoder>;

/**
 * Runs a call to the coder agent as a task of a host agent that may delegate to it, as the
 * factory's skills do.
 *
 * @param call The call to make with the host's connected agent and its task.
 * @return What the call returned.
 */
const delegated = async <Result>(
  call: (agent: Agent, task: IncomingTask) => Promise<Result>,
) => {
  const network = new MemoryRelay();
  const result = Promise.withResolvers<Result>();

  coder = createFakeCoder(createAccount("github"));

  const skill = {
    name: "Ask",
    description: "Asks the coder agent",
    input: z.object({}),
  };

  const hostHandle = await create({
    name: HOST_ADDRESS,
    network,
    skills: [skill],
  });

  const coderHandle = await create({
    name: CODER_AGENT_NAME,
    network,
    skills: coder.skills,
  });

  const requester = await (await create({ name: "alice", network })).connect();

  agents = [
    requester,
    await coderHandle.connect({ onTask: coder.onTask }),
    await hostHandle.connect({
      onTask: async (task, agent) => {
        result.resolve(await call(agent, task));

        return artifact("Asked.", {
          name: "asked.md",
          mimeType: "text/markdown",
        });
      },
      skills: [
        {
          ...skill,
          delegates: [
            EXPLORE_REPOSITORY_DELEGATE,
            REVIEW_PULL_REQUEST_DELEGATE,
            ...PULL_REQUEST_DELEGATES,
          ],
        },
      ],
    }),
  ];

  const task = await requester.propose(HOST_ADDRESS, "Ask the coder", {
    skill: skill.name,
    input: {},
  });

  await task.result();

  return result.promise;
};

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));
});

describe("CoderServices", () => {
  it("asks a question about a repository with Explore Repository, and returns answer.md", async () => {
    const answer = await delegated((agent, task) =>
      CoderServices.exploreRepository(
        agent,
        task,
        { repository: REPOSITORY, model: MODEL, baseBranch: "develop" },
        "Where are coupons applied?",
      ),
    );

    expect(answer).toBe(ANSWER_MARKDOWN);
    expect(coder.investigations()).toEqual([]);

    expect(coder.explorations()).toEqual([
      expect.objectContaining({
        input: { repository: REPOSITORY, model: MODEL, baseBranch: "develop" },
        text: "Where are coupons applied?",
      }),
    ]);
  });

  it("returns the review with acceptance.json's rows when a ledger.json is attached, and without them otherwise", async () => {
    const judged = await delegated((agent, task) =>
      CoderServices.reviewPullRequest(
        agent,
        task,
        { repository: REPOSITORY, model: MODEL, pullRequest: 8 },
        "Review the stack.",
        { attachments: [ledgerAttachment(ROWS)] },
      ),
    );

    expect(judged).toEqual({
      report: REVIEW_MARKDOWN,
      acceptance: {
        rows: ROWS.map(({ id }) => ({
          id,
          met: true,
          reason: "A test covers it.",
        })),
      },
    });

    await expect(sentLedger(coder.reviews()[0]!)).resolves.toEqual(ROWS);

    expect(coder.reviews()[0]?.input).toEqual({
      repository: REPOSITORY,
      model: MODEL,
      pullRequest: 8,
    });

    const unjudged = await delegated((agent, task) =>
      CoderServices.reviewPullRequest(
        agent,
        task,
        { repository: REPOSITORY, model: MODEL, pullRequest: 8 },
        "Review the stack.",
        {
          attachments: [
            attachment("notes", {
              name: "notes.md",
              mimeType: "text/markdown",
            }),
          ],
        },
      ),
    );

    expect(unjudged).toEqual({
      report: REVIEW_MARKDOWN,
      acceptance: undefined,
    });
  });

  it("drops an acceptance.json that isn't the contract's shape", async () => {
    const review = await delegated((agent, task) => {
      coder.options.acceptance = () =>
        ({ rows: [{ id: "r1", met: "yes" }] }) as never;

      return CoderServices.reviewPullRequest(
        agent,
        task,
        { repository: REPOSITORY, model: MODEL, pullRequest: 8 },
        "Review the stack.",
        { attachments: [ledgerAttachment(ROWS)] },
      );
    });

    expect(review).toEqual({ report: REVIEW_MARKDOWN, acceptance: undefined });
  });

  it("opens a pull request whose subscription has the coder address its reviews on the task's model", async () => {
    const before = Date.now();

    const pullRequest = await delegated((agent, task) =>
      CoderServices.implementChange(
        agent,
        task,
        { repository: REPOSITORY, model: MODEL, monitorCi: true },
        "Round the coupon total.",
      ),
    );

    expect(pullRequest).toMatchObject({ number: 8 });

    await vi.waitFor(() => expect(coder.reviewMonitors()).toHaveLength(1));

    expect(coder.reviewMonitors()[0]).toMatchObject({
      from: HOST_ADDRESS,
      skill: MONITOR_REVIEWS_SKILL_NAME,
      trigger: REVIEW_FEEDBACK_TRIGGER_NAME,
      config: {
        repository: REPOSITORY,
        pullRequest: 8,
        model: MODEL,
        monitorCi: true,
      },
    });

    expect(
      coder.reviewMonitors()[0]?.expiresAt?.getTime(),
    ).toBeGreaterThanOrEqual(before + REVIEW_SUBSCRIPTION_DAYS * DAY_MS);
  });
});

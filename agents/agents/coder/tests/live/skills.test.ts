import { MODEL_COSTS } from "@agentjam/lib-costs";
import { WorkspaceCommands } from "@agentjam/lib-harness";
import {
  artifactText,
  useMemoryMongo,
  watchUpdates,
  type UpdateEvent,
} from "@agentjam/lib-testing";
import {
  attachment,
  create,
  MemoryRelay,
  type Agent,
  type Artifact,
  type LabeledContent,
} from "@agentjam/sdk";
import { Octokit } from "@octokit/rest";
import { Sandbox } from "e2b";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  EXPLORE_REPOSITORY_SKILL_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
} from "../../src/agent/constants.js";
import { AgentServices } from "../../src/agent/services.js";
import type { PullRequestInfoFile } from "../../src/agent/types.js";
import { database } from "../../src/database/models.js";
import { SUPPORTED_MODELS } from "../../src/pi/constants.js";
import { RepoSnapshotModel } from "../../src/snapshots/models.js";
import { PREVIOUS_DIRECTORY } from "../../src/task/constants.js";

vi.mock("../../src/connections/constants.js", () => ({
  githubOAuth: {
    provider: "github-app",
    scopes: [],
    authorize: async () => undefined,
    token: async () => process.env.LIVE_GITHUB_TOKEN,
    release: async () => {},
    watch: () => () => {},
  },
}));

const REPOSITORY = process.env.LIVE_GITHUB_REPOSITORY ?? "";
const TOKEN = process.env.LIVE_GITHUB_TOKEN ?? "";

const MARKER = "PURPLE-HERON";

const cheapestModel = () =>
  SUPPORTED_MODELS.toSorted(
    (one, other) =>
      (MODEL_COSTS.get(one)?.inputPerMillionTokensCost ?? Infinity) -
      (MODEL_COSTS.get(other)?.inputPerMillionTokensCost ?? Infinity),
  )[0]!;

const INPUT = {
  repository: REPOSITORY,
  model: process.env.LIVE_MODEL ?? cheapestModel(),
};

const CHANGE_INPUT = { ...INPUT, monitorCi: false };

const PICKED_UP = `Picked up the earlier task's sandbox for ${REPOSITORY}, with everything it left`;

let network: MemoryRelay;
let requester: Agent;
let sessions: Agent[];

const opened: PullRequestInfoFile[] = [];

const connectCoder = async () => {
  const handle = await create({
    name: AGENT_NAME,
    network,
    upsert: true,
    ...AgentServices.profile(),
  });

  const session = await handle.connect({ skills: AgentServices.skills });

  sessions.push(session);

  return session;
};

const implementChange = (
  text: string,
  options: { follows?: string; attachments?: LabeledContent[] } = {},
) =>
  requester.propose(AGENT_NAME, text, {
    skill: IMPLEMENT_CHANGE_SKILL_NAME,
    subscribe: false,
    input: CHANGE_INPUT,
    ...options,
  });

const exploreRepository = (text: string, follows?: string) =>
  requester.propose(AGENT_NAME, text, {
    skill: EXPLORE_REPOSITORY_SKILL_NAME,
    input: INPUT,
    follows,
  });

const recordPullRequest = (artifacts: Artifact[]) => {
  const info: PullRequestInfoFile = JSON.parse(
    artifactText(artifacts, "pull-request.json"),
  );

  opened.push(info);

  return info;
};

const untilUpdate = (updates: UpdateEvent[], prefix: string) =>
  vi.waitFor(
    () =>
      expect(updates.some(({ text }) => text.startsWith(prefix))).toBe(true),
    { timeout: 20 * 60_000, interval: 1000 },
  );

const untilKept = (chain: string) =>
  vi.waitFor(
    async () =>
      expect(await WorkspaceCommands.listPaused({ chain })).toHaveLength(1),
    { timeout: 5 * 60_000, interval: 2000 },
  );

const countSteps = (updates: UpdateEvent[], prefix: string) =>
  new Set(
    updates.filter(({ text }) => text.startsWith(prefix)).map(({ key }) => key),
  ).size;

const getTexts = (updates: UpdateEvent[]) => updates.map(({ text }) => text);

const findKeptSandbox = async (chain: string) => {
  const [kept] = await WorkspaceCommands.list({ chain });

  return kept && Sandbox.connect(kept.sandboxId, { timeoutMs: 5 * 60_000 });
};

describe.skipIf(!REPOSITORY || !TOKEN)(
  "Coder's skills on a live repository",
  () => {
    useMemoryMongo(database);

    beforeAll(async () => {
      network = new MemoryRelay();
      sessions = [];

      requester = await (
        await create({ name: "live-requester", network })
      ).connect();

      await connectCoder();
    });

    afterAll(async () => {
      const octokit = new Octokit({ auth: TOKEN });
      const [owner = "", repo = ""] = REPOSITORY.split("/");

      for (const { number, branch } of opened) {
        await octokit.rest.pulls
          .update({ owner, repo, pull_number: number, state: "closed" })
          .catch(console.error);

        await octokit.rest.git
          .deleteRef({ owner, repo, ref: `heads/${branch}` })
          .catch(console.error);
      }

      const snapshots = await RepoSnapshotModel.find({}).lean();

      await Promise.all(
        snapshots.map(({ snapshotId }) =>
          Sandbox.deleteSnapshot(snapshotId).catch(() => false),
        ),
      );

      await Promise.all(
        [requester, ...sessions].map((agent) => agent.close().catch(() => {})),
      );
    });

    it("opens a pull request, and a follow-up that attaches nothing takes over its kept sandbox with the first task's files", async () => {
      const first = await implementChange(
        "Add a line 'Checked by the AgentJam live test' to the end of README.md.",
        {
          attachments: [
            attachment(`The marker is ${MARKER}.`, {
              name: "notes.md",
              mimeType: "text/markdown",
            }),
          ],
        },
      );

      recordPullRequest(await first.result());
      await untilKept(first.id);

      const followUp = await implementChange(
        "Also add a line 'Followed up by the AgentJam live test' to the end of README.md.",
        { follows: first.id },
      );

      const updates = watchUpdates(followUp);

      recordPullRequest(await followUp.result());

      expect(getTexts(updates)).toContain(PICKED_UP);

      const kept = await findKeptSandbox(first.id);

      const notes = await kept?.files.read(
        `${PREVIOUS_DIRECTORY}/attachments/notes.md`,
      );

      expect(notes).toContain(MARKER);
    });

    it("finishes a task in the same sandbox after the agent's session leaves while the coding agent runs, pushing once", async () => {
      const task = await implementChange(
        "Add a line 'Resumed by the AgentJam live test' to the end of README.md.",
      );

      const updates = watchUpdates(task);

      await untilUpdate(updates, "Coding on ");
      await sessions.at(-1)!.close();
      await connectCoder();

      recordPullRequest(await task.result());

      expect(countSteps(updates, "Starting a sandbox for ")).toBe(1);
      expect(countSteps(updates, "Pushing ")).toBe(1);
    });

    it("continues a canceled task's uncommitted work in a follow-up", async () => {
      const canceled = await implementChange(
        "Add a line 'Canceled by the AgentJam live test' to the end of README.md.",
      );

      await untilUpdate(watchUpdates(canceled), "Coding on ");
      await canceled.cancel("The live test cancels it");
      await untilKept(canceled.id);

      const followUp = await implementChange(
        "Finish the change the earlier task started.",
        { follows: canceled.id },
      );

      const updates = watchUpdates(followUp);

      recordPullRequest(await followUp.result());

      expect(getTexts(updates)).toContain(PICKED_UP);
    });

    it("explores the repository, and a follow-up question takes over the sandbox it was kept in", async () => {
      const first = await exploreRepository(
        "What does README.md say this repository is for?",
      );

      await first.result();
      await untilKept(first.id);

      const followUp = await exploreRepository(
        "How many lines does README.md have now?",
        first.id,
      );

      const updates = watchUpdates(followUp);
      const artifacts = await followUp.result();

      expect(getTexts(updates)).toContain(PICKED_UP);
      expect(artifacts.map(({ name }) => name)).toContain("answer.md");
    });
  },
);

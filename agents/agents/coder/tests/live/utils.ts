import { WorkspaceCommands } from "@agentjam/lib-harness";
import type { IncomingTask } from "@agentjam/sdk";
import { Sandbox } from "e2b";
import {
  REPO_DIRECTORY,
  TRANSFER_DIRECTORY,
} from "../../src/sandbox/constants.js";
import { CodingSandbox } from "../../src/sandbox/services.js";
import type { BootOptions } from "../../src/sandbox/types.js";
import { TASK_DIRECTORY } from "../../src/task/constants.js";

export const LIVE_RUN = `live-${Date.now().toString(36)}`;

const COMMIT =
  "git -c user.name=live -c user.email=live@example.com commit --quiet";

const RUN_TIMEOUT_MS = 10 * 60_000;

const chains = new Set<string>();
const snapshots = new Set<string>();

export const requiredEnv = (name: string) => {
  const value = process.env[name];

  if (!value)
    throw new Error(
      `Set ${name} in agents/coder/.env or the environment to run the live tests`,
    );

  return value;
};

export const constructLiveOptions = (
  label: string,
  overrides: Partial<BootOptions> = {},
): BootOptions => {
  const options: BootOptions = {
    taskId: `${LIVE_RUN}-${label}-1`,
    chain: `${LIVE_RUN}-${label}`,
    snapshotId: undefined,
    repository: "agentjam-live/sandbox",
    baseBranch: "main",
    branch: `agentjam/${label}`,
    target: { kind: "new", stackedOn: undefined },
    rewritable: true,
    user: { id: 1, login: "agentjam-live", name: "AgentJam Live" },
    model: "claude-haiku-5-5",
    thinkingLevel: "medium",
    job: "pullRequest",
    session: undefined,
    keepsLedger: false,
    maxPullRequests: 1,
    branchPushed: false,
    secrets: [],
    ...overrides,
  };

  chains.add(options.chain);

  return options;
};

export const constructFollowUpOptions = (
  earlier: BootOptions,
  step: number,
  overrides: Partial<BootOptions> = {},
): BootOptions => ({
  ...earlier,
  taskId: `${earlier.chain}-${step}`,
  branch: `${earlier.branch}-follow-up-${step}`,
  ...overrides,
});

export const constructLiveTask = (
  { taskId, chain }: BootOptions,
  scheduleId?: string,
) =>
  ({
    id: taskId,
    chain: { root: chain },
    previous: undefined,
    resumed: false,
    scheduleId,
    handedOver: false,
    incrementCost: () => {},
  }) as unknown as IncomingTask;

export const runIn = async (sandbox: CodingSandbox, command: string) => {
  const remote = await Sandbox.connect(sandbox.checkpoint.sandboxId, {
    timeoutMs: RUN_TIMEOUT_MS,
  });

  const { stdout } = await remote.commands.run(command, {
    timeoutMs: RUN_TIMEOUT_MS,
  });

  return stdout.trim();
};

export const isPresent = async (sandbox: CodingSandbox, path: string) =>
  (await runIn(sandbox, `test -e ${path} && echo yes || echo no`)) === "yes";

export const getCheckedOutBranch = (sandbox: CodingSandbox) =>
  runIn(sandbox, `git -C ${REPO_DIRECTORY} rev-parse --abbrev-ref HEAD`);

const constructSeedScript = (branch: string) =>
  [
    `rm -rf ${REPO_DIRECTORY} ${TRANSFER_DIRECTORY}`,
    `mkdir -p ${TASK_DIRECTORY} $(dirname ${TRANSFER_DIRECTORY})`,
    `git init --quiet --initial-branch=main ${REPO_DIRECTORY}`,
    `cd ${REPO_DIRECTORY}`,
    `${COMMIT} --allow-empty --message base`,
    `git checkout --quiet -b ${branch}`,
    `echo committed > committed.txt && git add committed.txt && ${COMMIT} --message work`,
    "echo staged > staged.txt && git add staged.txt",
    "echo untracked > untracked.txt",
    `echo request > ${TASK_DIRECTORY}/request.md`,
    `git init --quiet --bare ${TRANSFER_DIRECTORY}`,
  ].join(" && ");

export const bootCheckedOut = async (options: BootOptions) => {
  const booted = await CodingSandbox.boot(options);

  await runIn(booted, constructSeedScript(options.branch));

  const [baseSha = "", checkoutSha = ""] = (
    await runIn(booted, `git -C ${REPO_DIRECTORY} rev-parse main HEAD`)
  ).split("\n");

  // WARNING: the reconnect stands in for `checkout`, which only fetches from GitHub, so the sandbox
  // knows the base and checked out commits of the repository built in its place.
  const sandbox = await CodingSandbox.reconnect(
    { ...booted.checkpoint, baseSha, checkoutSha },
    options,
  );

  if (sandbox === undefined)
    throw new Error(`Couldn't reconnect to ${booted.checkpoint.sandboxId}`);

  return sandbox;
};

export const recordSnapshot = (snapshotId: string) => {
  snapshots.add(snapshotId);

  return snapshotId;
};

export const cleanUpLiveRun = async () => {
  for (const chain of chains) {
    const sandboxes = await WorkspaceCommands.list({ chain });

    await Promise.all(
      sandboxes.map(({ sandboxId }) => WorkspaceCommands.killById(sandboxId)),
    );
  }

  await Promise.all(
    [...snapshots].map((snapshotId) =>
      Sandbox.deleteSnapshot(snapshotId).catch(() => false),
    ),
  );
};

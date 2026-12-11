import { errorMessage } from "@agentjam/lib-errors";
import {
  acceptanceSchema,
  KEPT_FOR_MS,
  LARGE_UPLOAD_LIMITS,
  Workbench,
  WorkspaceCommands,
  type BilledTask,
  type Workspace,
} from "@agentjam/lib-harness";
import type { IncomingTask, RemoteFile } from "@agentjam/sdk";
import {
  CommandExitError,
  Secret,
  type CommandStartOpts,
  type Sandbox,
} from "e2b";
import type { z } from "zod";
import type {
  ResumableSandbox,
  SandboxCheckpoint,
} from "../checkpoints/types.js";
import { noreplyEmail } from "../github/utils.js";
import {
  MAX_KEPT_SESSIONS,
  MODEL_PROVIDERS,
  OUTPUT_FILE_PATHS,
  PI_TIMEOUT_MS,
  QUESTION_FILE_PATH,
  REVIEW_FILE_PATH,
  REVIEWER_SYSTEM_PROMPT_PATH,
  SESSION_RETENTION_DAYS,
  SESSIONS_DIRECTORY,
  SKILLS_DIRECTORY,
  SYSTEM_PROMPT_PATH,
} from "../pi/constants.js";
import { ProgressFeed } from "../pi/feed.js";
import { PiRun, PiServices } from "../pi/services.js";
import {
  gateFileSchema,
  questionFileSchema,
  reviewFileSchema,
  type PiCommand,
  type PiJob,
  type PiRunCallbacks,
  type PiRunResult,
  type PiSessionStart,
  type SupportedModel,
} from "../pi/types.js";
import { constructManifestRules, reduceGateBudget } from "../pi/utils.js";
import { MAX_SESSION_BACKUP_BYTES } from "../sessionBackups/constants.js";
import type { SessionBackup } from "../sessionBackups/types.js";
import { MAX_STEERING_ROUNDS } from "../steering/constants.js";
import type { Steering } from "../steering/services.js";
import type { Change } from "../steering/types.js";
import {
  constructChangeFileName,
  parseChangeIndex,
} from "../steering/utils.js";
import {
  ACCEPTANCE_FILE_PATH,
  ATTACHMENTS_DIRECTORY,
  CHANGES_FILE_PATH,
  DELIVERED_CHANGES_DIRECTORY,
  GATE_FILE_PATH,
  INCOMING_CHANGES_DIRECTORY,
  MAX_RECORDING_BYTES,
  PENDING_CHANGES_DIRECTORY,
  TASK_DIRECTORY,
  TASK_INFO_FILE_PATH,
} from "../task/constants.js";
import type { TaskInfo } from "../task/types.js";
import {
  GIT_TIMEOUT_MS,
  ISOLATED_GIT,
  KEPT_DIRECTORY,
  MERGE_HISTORY_DEPTH,
  OUTPUTS_DIRECTORY,
  PI_CGROUP_SETUP,
  PI_MEMORY_KILL_COUNT,
  PROVIDER_CREDENTIALS,
  REPO_DIRECTORY,
  REPO_SETUP_SCRIPT,
  REPO_SETUP_TIMEOUT_MS,
  SANDBOX_ENVS,
  SANDBOX_HOME,
  SANDBOX_TIMEOUT_MS,
  SETUP_HASH_PATH,
  SETUP_LOG_PATH,
  TRANSFER_DIRECTORY,
} from "./constants.js";
import { CODER_TEMPLATE, templateTag } from "./template.js";
import {
  keptCheckoutSchema,
  type BlindReviewResult,
  type BootOptions,
  type CodingRunOptions,
  type CodingRunResult,
  type CommandOutput,
  type KeptCheckout,
  type ListedFile,
  type SandboxFile,
  type SetAsideCheckout,
  type SnapshotOptions,
} from "./types.js";
import {
  authenticatedGit,
  constructPutBackScript,
  constructSandboxTags,
  constructSetAsideScript,
  keptFilePath,
  memoryCapped,
  parseBranchRefs,
  parseStatusPaths,
  sandboxNetwork,
  shellQuote,
} from "./utils.js";

/**
 * An E2B sandbox holding one checkout of the requester's repository, where pi makes its changes.
 *
 * INVARIANT: the GitHub token only appears in git commands run in the transfer repository, which
 * the sandbox's other git config and hooks can't reach, and never while pi is running.
 */
const SET_ASIDE_PATHS = [TASK_DIRECTORY, TRANSFER_DIRECTORY];

export const SandboxServices = new Workbench({
  template: CODER_TEMPLATE,
  layout: {
    root: SANDBOX_HOME,
    project: REPO_DIRECTORY,
    skills: SKILLS_DIRECTORY,
    uploads: ATTACHMENTS_DIRECTORY,
    outputs: OUTPUTS_DIRECTORY,
  },
  envs: SANDBOX_ENVS,
  timeoutMs: SANDBOX_TIMEOUT_MS,
  keptForMs: KEPT_FOR_MS,
  maxDeliveryBytes: MAX_RECORDING_BYTES,
});

/**
 * An E2B sandbox holding one checkout of the requester's repository, where pi makes its changes.
 *
 * INVARIANT: the GitHub token only appears in git commands run in the transfer repository, which
 * the sandbox's other git config and hooks can't reach, and never while pi is running.
 */
export class CodingSandbox {
  private baseSha = "";
  private checkoutSha = "";
  private remoteSha: string | undefined;
  private switched: { branch: string; baseBranch: string } | undefined;

  private constructor(
    private readonly workspace: Workspace,
    private readonly options: BootOptions,
    public readonly template: string,
  ) {}

  public static supportsModel(model: SupportedModel) {
    const { secretName } = PROVIDER_CREDENTIALS[MODEL_PROVIDERS[model]];

    return Secret.exists(secretName);
  }

  public static async boot(options: BootOptions): Promise<CodingSandbox> {
    const template = await templateTag();

    // INVARIANT: the sandbox can only send the selected model provider's API key, and only to that
    // provider's host, and it pauses rather than shuts down at its timeout, for a follow-up to adopt.
    const workspace = await SandboxServices.open(
      options.taskId,
      sandboxNetwork(MODEL_PROVIDERS[options.model], options.secrets),
      {
        chain: options.chain,
        tags: constructSandboxTags(options, template),
        snapshotId: options.snapshotId,
      },
    );

    return new CodingSandbox(workspace, options, template);
  }

  /**
   * Connects to the sandbox an earlier attempt at the task checked its repository out in, stopping
   * whatever that attempt left running in it.
   *
   * INVARIANT: a sandbox booted on another build of the template is killed rather than reused,
   * since it lacks the tools this code expects.
   *
   * Postcondition: the sandbox's timeout is extended to `SANDBOX_TIMEOUT_MS`, closing it bills
   * from when the earlier attempt booted it, and its next push leases against the last commit the
   * earlier attempt pushed or fetched.
   *
   * @param checkpoint The sandbox and commits the earlier attempt recorded.
   * @param options The repository, branches, credentials and model for the task.
   * @return The checked out sandbox, or undefined when it no longer runs or was killed.
   */
  public static async reconnect(
    checkpoint: ResumableSandbox,
    options: BootOptions,
  ): Promise<CodingSandbox | undefined> {
    const template = await templateTag();

    if (checkpoint.template !== template) {
      await WorkspaceCommands.killById(checkpoint.sandboxId).catch(
        () => undefined,
      );

      return undefined;
    }

    const sandbox = await WorkspaceCommands.connect(
      checkpoint.sandboxId,
      SANDBOX_TIMEOUT_MS,
    );

    if (sandbox === undefined) return undefined;

    await WorkspaceCommands.killLeftovers(sandbox);

    const workspace = {
      sandbox,
      runningSince: checkpoint.sandboxStartedAt.getTime(),
      billedSeconds: 0,
      keepable: true,
    };

    const reconnected = new CodingSandbox(workspace, options, template);

    reconnected.baseSha = checkpoint.baseSha;
    reconnected.checkoutSha = checkpoint.checkoutSha;

    reconnected.remoteSha =
      checkpoint.pushedSha ??
      (options.target.kind === "existing" ? checkpoint.checkoutSha : undefined);

    return reconnected;
  }

  /**
   * Takes over the sandbox the task this one follows up on kept with `keep()`, with the checkout as
   * that task left it, committed or not, moved onto this task's branch.
   *
   * INVARIANT: only a follow-up on the same chain, template build, repository, network and base
   * branch adopts a kept sandbox, and only one whose branch is the kept checkout's or a new one,
   * when the kept branch is the agent's own, so no branch a person owns moves onto another.
   *
   * Postcondition: the sandbox runs for `SANDBOX_TIMEOUT_MS`, closing it bills from now, and its
   * task directory holds only `task.json`.
   *
   * @param previousId The task this one follows up on.
   * @param options The repository, branches, credentials and model for the task.
   * @return The adopted sandbox, or undefined when the earlier task kept none this task can use.
   * @throws If the adopted sandbox's checkout can't be moved onto this task's branch, after
   * shutting the sandbox down.
   */
  public static async adopt(
    previousId: string,
    options: BootOptions,
  ): Promise<CodingSandbox | undefined> {
    const template = await templateTag();

    // INVARIANT: the sandbox adopted is the last one `accepts` read a movable checkout from.
    let kept: KeptCheckout | undefined;

    const workspace = await SandboxServices.adopt(
      options.chain,
      previousId,
      options.taskId,
      {
        tags: constructSandboxTags(options, template),
        accepts: async (sandbox) => {
          kept = await CodingSandbox.readMovableCheckout(
            sandbox,
            previousId,
            options,
          );

          return kept !== undefined;
        },
      },
    );

    if (workspace === undefined || kept === undefined) return undefined;

    const adopted = new CodingSandbox(workspace, options, template);

    await adopted.takeOver(kept).catch(async (error: unknown) => {
      await WorkspaceCommands.kill(workspace.sandbox).catch(() => undefined);
      throw error;
    });

    return adopted;
  }

  private static async readMovableCheckout(
    sandbox: Sandbox,
    previousId: string,
    { baseBranch, branch, target }: BootOptions,
  ): Promise<KeptCheckout | undefined> {
    try {
      const kept = keptCheckoutSchema.parse(
        JSON.parse(await sandbox.files.read(keptFilePath(previousId))),
      );

      // WARNING: a split checkout's head is just whichever of its branches was checked out last,
      // so it is never moved onto another task's branch.
      const isMovable =
        kept.branch === branch ||
        (target.kind === "new" &&
          kept.rewritable &&
          kept.branches.length === 0);

      return kept.baseBranch === baseBranch && isMovable ? kept : undefined;
    } catch {
      return undefined;
    }
  }

  private get sandbox() {
    return this.workspace.sandbox;
  }

  public get fromSnapshot() {
    return this.workspace.fromSnapshot === true;
  }

  private async takeOver({
    branch,
    baseSha,
    checkoutSha,
    remoteSha,
  }: KeptCheckout) {
    await WorkspaceCommands.killLeftovers(this.sandbox);

    if (branch !== this.options.branch) {
      await this.git(`checkout --quiet -B ${shellQuote(this.options.branch)}`);
      await this.git(`branch --quiet -D ${shellQuote(branch)}`);
    }

    this.baseSha = baseSha;
    this.checkoutSha = checkoutSha;
    this.remoteSha = branch === this.options.branch ? remoteSha : undefined;

    await this.configureCommitter();
    await this.writeTaskFiles();
  }

  /**
   * Checks out the task's branch, reusing the snapshot's clone and installed dependencies when the
   * sandbox booted from one. A new pull request's branch is created from the tip of the base
   * branch; an existing pull request's branch, or one an earlier attempt already pushed, is
   * fetched with enough history to merge its base.
   *
   * Postcondition: the repository is on `options.branch`, pi's system prompt and skills are
   * written, the task directory holds only `task.json`, and the base branch is reachable as
   * `origin/<baseBranch>`. The repository's setup script has run, if it has one that changed
   * since it last ran to completion in the sandbox or its snapshot.
   *
   * @param token The requester's GitHub App user access token.
   */
  public async checkout(token: string) {
    const { baseBranch, branch, target, branchPushed } = this.options;

    const continuesBranch = target.kind === "existing" || branchPushed;
    const branches = continuesBranch ? [baseBranch, branch] : [baseBranch];

    await this.fetchIntoTransfer(token, branches, continuesBranch);

    if (!this.fromSnapshot) {
      await this.run(`git init --quiet ${REPO_DIRECTORY}`);
    }

    const refspecs = branches
      .map((name) =>
        shellQuote(`+refs/heads/${name}:refs/remotes/origin/${name}`),
      )
      .join(" ");

    await this.git(
      `fetch --quiet ${continuesBranch ? "--update-shallow" : "--depth=1"} file://${TRANSFER_DIRECTORY} ${refspecs}`,
    );

    await this.git(
      `checkout --quiet --force -B ${shellQuote(branch)} ${shellQuote(`origin/${continuesBranch ? branch : baseBranch}`)}`,
    );

    await this.configureCommitter();

    this.baseSha = (
      await this.git(`rev-parse ${shellQuote(`origin/${baseBranch}`)}`)
    ).stdout.trim();

    this.checkoutSha = await this.headSha();
    this.remoteSha = continuesBranch ? this.checkoutSha : undefined;

    await this.writeTaskFiles();
    await this.runRepoSetup();
  }

  private async runRepoSetup() {
    const script = `${REPO_DIRECTORY}/${REPO_SETUP_SCRIPT}`;

    const hash = (
      await this.run(
        `test -f ${script} && sha256sum ${script} | cut -c1-64 || true`,
      )
    ).stdout.trim();

    if (!hash || (await this.readTextFile(SETUP_HASH_PATH)) === hash) return;

    try {
      const { exitCode } = await this.run(
        `bash ${REPO_SETUP_SCRIPT} > ${SETUP_LOG_PATH} 2>&1`,
        {
          cwd: REPO_DIRECTORY,
          timeoutMs: REPO_SETUP_TIMEOUT_MS,
          retainOutput: false,
        },
      );

      if (exitCode === 0) await this.sandbox.files.write(SETUP_HASH_PATH, hash);
    } catch (error) {
      console.warn(
        `The setup script of ${this.options.repository} didn't finish in sandbox ${this.sandbox.sandboxId}:`,
        errorMessage(error),
      );
    }
  }

  public keep(task: IncomingTask) {
    return SandboxServices.release(this.workspace, task, {
      beforeKeep: () => this.recordCheckout(task.id),
    });
  }

  private async recordCheckout(taskId: string) {
    const { branch, baseBranch, rewritable } = this.options;

    const kept: KeptCheckout = {
      branch,
      branches: await this.listSplitBranches(),
      baseBranch,
      rewritable,
      baseSha: this.baseSha,
      checkoutSha: this.checkoutSha,
      ...(this.remoteSha !== undefined && { remoteSha: this.remoteSha }),
    };

    await this.sandbox.files.write(keptFilePath(taskId), JSON.stringify(kept));
  }

  public get keepsSession() {
    return this.options.session !== undefined;
  }

  public async continuesEarlierSession() {
    const { session } = this.options;

    if (session?.forkFrom === undefined) {
      return false;
    }

    const file = await this.sessionFile(session.id);

    if (file === undefined) {
      return (await this.sessionFile(session.forkFrom)) !== undefined;
    }

    const { stdout } = await this.run(
      `head -n 1 ${shellQuote(file)} | grep -c '"parentSession"' || true`,
    );

    return stdout.trim() === "1";
  }

  public async forksSession() {
    return (await this.sessionStart()).kind === "fork";
  }

  public async holdsSession(id: string) {
    return (await this.sessionFile(id)) !== undefined;
  }

  public async sessionBackup(): Promise<SessionBackup | undefined> {
    const { session } = this.options;
    const file = session && (await this.sessionFile(session.id));

    if (file === undefined) return undefined;

    const { stdout } = await this.run(`stat -c %s ${shellQuote(file)}`);

    // WARNING: a session too long for one MongoDB document isn't backed up, so a follow-up whose
    // snapshot lost it starts afresh.
    if (Number(stdout.trim()) > MAX_SESSION_BACKUP_BYTES) return undefined;

    return {
      name: file.slice(file.lastIndexOf("/") + 1),
      text: await this.sandbox.files.read(file),
    };
  }

  public async restoreSession({ name, text }: SessionBackup) {
    await this.writeFiles([
      { path: `${SESSIONS_DIRECTORY}/${name}`, data: text },
    ]);
  }

  /**
   * Runs pi on the task until it finishes, streaming its progress and cost, then commits anything
   * it left uncommitted, unless it stopped to ask a question and will continue the work.
   *
   * A task with a session continues its conversation from run to run, so an answered question, a
   * CI fix and a round of review feedback each pick up where the last run stopped. Each change the
   * task is steered with while pi runs reaches it at its next turn's end.
   *
   * Postcondition: no question file is left in the sandbox.
   *
   * @param options The task prompt, the callbacks for progress and cost, the task's signal and its
   * steering.
   * @return pi's summary, why it failed if it did, how many commits this run added, and the
   * question it stopped to ask, if any.
   */
  public async code({
    prompt,
    signal,
    steering,
    ...callbacks
  }: CodingRunOptions): Promise<CodingRunResult> {
    const { model, thinkingLevel, job, keepsLedger, branch, maxPullRequests } =
      this.options;

    const startSha = await this.headSha();

    await this.run(`rm -f ${GATE_FILE_PATH}`);

    if (steering) await this.prepareChanges(steering.changes);

    const result = await this.runPi(
      {
        model,
        thinkingLevel,
        prompt,
        job,
        session: await this.sessionStart(),
        systemPromptPath: SYSTEM_PROMPT_PATH,
        gate: PiServices.gate(
          job,
          keepsLedger,
          model,
          constructManifestRules(branch, maxPullRequests),
        ),
      },
      signal,
      callbacks,
      steering,
    );

    const question = await this.readJsonFile(
      QUESTION_FILE_PATH,
      questionFileSchema,
    );

    await this.run(`rm -f ${QUESTION_FILE_PATH}`);

    if (question === undefined) {
      await this.git("add --all");

      await this.git(
        `diff --cached --quiet || git commit --quiet --no-verify -m ${shellQuote("Apply remaining changes")}`,
      );
    }

    const commitCount = Number(
      (await this.git(`rev-list --count ${startSha}..HEAD`)).stdout.trim(),
    );

    return {
      ...result,
      commitCount,
      question,
      gate: await this.readJsonFile(GATE_FILE_PATH, gateFileSchema),
    };
  }

  /**
   * Has a second pi review the committed change blind: on the task's model, without
   * the first pi's conversation or its notes, it judges the change against the acceptance rows in
   * the task directory's ledger and writes its verdicts and its review.
   *
   * Precondition: the change is committed, and the ledger holds the rows without verdicts.
   *
   * Postcondition: the checkout is at the commit it was at, with nothing the reviewer changed or
   * left untracked, and the reviewer's files are removed.
   *
   * @param options The reviewer's prompt, the callbacks for progress and cost, and the task's signal.
   * @return The reviewer's verdict on each row and its review, each undefined when it left no
   * valid file, with its summary and why its run failed if it did.
   */
  public async review({
    prompt,
    signal,
    ...callbacks
  }: CodingRunOptions): Promise<BlindReviewResult> {
    const headSha = await this.headSha();
    const outputs = `${ACCEPTANCE_FILE_PATH} ${REVIEW_FILE_PATH}`;

    await this.run(`rm -f ${outputs}`);

    await this.sandbox.files.write([
      { path: REVIEWER_SYSTEM_PROMPT_PATH, data: this.systemPrompt("review") },
      ...(await PiServices.skillFiles("review")),
    ]);

    const result = await this.runPi(
      {
        model: this.options.model,
        thinkingLevel: this.options.thinkingLevel,
        prompt,
        job: "review",
        session: { kind: "none" },
        systemPromptPath: REVIEWER_SYSTEM_PROMPT_PATH,
        gate: PiServices.reviewerGate(this.options.model),
      },
      signal,
      callbacks,
    );

    const acceptance = await this.readJsonFile(
      ACCEPTANCE_FILE_PATH,
      acceptanceSchema,
    );

    const review = await this.readJsonFile(REVIEW_FILE_PATH, reviewFileSchema);

    await this.git(`reset --quiet --hard ${headSha}`);
    await this.git("clean --quiet -fd");
    await this.run(`rm -f ${outputs}`);

    return { ...result, acceptance, review };
  }

  public get checkpoint(): SandboxCheckpoint {
    return {
      sandboxId: this.sandbox.sandboxId,
      sandboxStartedAt: new Date(this.workspace.runningSince ?? Date.now()),
      template: this.template,
      baseSha: this.baseSha,
      checkoutSha: this.checkoutSha,
    };
  }

  public async commitCountSinceCheckout() {
    const { stdout } = await this.git(
      `rev-list --count ${this.checkoutSha}..HEAD`,
    );

    return Number(stdout.trim());
  }

  public async readJsonFile<Schema extends z.ZodType>(
    path: string,
    schema: Schema,
  ): Promise<z.infer<Schema> | undefined> {
    try {
      const raw = await this.sandbox.files.read(path);
      const parsed = schema.safeParse(JSON.parse(raw));

      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  public async readTextFile(path: string): Promise<string | undefined> {
    try {
      return (await this.sandbox.files.read(path)).trim() || undefined;
    } catch {
      return undefined;
    }
  }

  public async listFiles(directory: string): Promise<ListedFile[]> {
    const { stdout } = await this.run(
      `find ${shellQuote(directory)} -maxdepth 1 -type f -printf '%s\\t%f\\n' 2>/dev/null || true`,
    );

    return stdout
      .split("\n")
      .map((line) => /^(\d+)\t(.+)$/.exec(line))
      .flatMap((match) =>
        match ? [{ name: match[2]!, bytes: Number(match[1]) }] : [],
      );
  }

  public async readBytes(
    path: string,
    maxBytes: number,
  ): Promise<Uint8Array<ArrayBuffer> | undefined> {
    try {
      const stream = await this.sandbox.files.read(path, { format: "stream" });
      const chunks: Uint8Array[] = [];
      let size = 0;

      for await (const chunk of stream) {
        size += chunk.length;

        if (size > maxBytes) {
          return undefined;
        }

        chunks.push(chunk);
      }

      return Buffer.concat(chunks);
    } catch {
      return undefined;
    }
  }

  public async *readStream(
    path: string,
    maxBytes: number,
  ): AsyncGenerator<Uint8Array> {
    const stream = await this.sandbox.files.read(path, { format: "stream" });
    let left = maxBytes;

    for await (const chunk of stream) {
      yield chunk.subarray(0, left);
      left -= chunk.length;

      if (left <= 0) return;
    }
  }

  public upload(files: RemoteFile[], directory: string, signal: AbortSignal) {
    return SandboxServices.upload(this.workspace, files, {
      directory,
      limits: LARGE_UPLOAD_LIMITS,
      signal,
    });
  }

  public async writeFiles(files: SandboxFile[]) {
    await this.sandbox.files.write(files);
  }

  public async replaceDirectory(directory: string, files: SandboxFile[]) {
    const quoted = shellQuote(directory);

    await this.run(`rm -rf ${quoted} && mkdir -p ${quoted}`);
    await this.writeFiles(files);
  }

  public async unpack(archive: string, directory: string) {
    const { exitCode } = await this.run(
      `mkdir -p ${shellQuote(directory)} && python3 -m zipfile -e ${shellQuote(archive)} ${shellQuote(directory)}`,
      { retainOutput: false },
    );

    return exitCode === 0;
  }

  public async push(token: string): Promise<string> {
    const { branch, rewritable } = this.options;

    this.remoteSha = await this.pushRef(
      token,
      "HEAD",
      branch,
      rewritable ? (this.remoteSha ?? "") : undefined,
    );

    return this.remoteSha;
  }

  public async pushBranch(
    token: string,
    branch: string,
    pushedSha: string | undefined,
  ) {
    return this.pushRef(token, `refs/heads/${branch}`, branch, pushedSha ?? "");
  }

  public async branchHead(branch: string) {
    return (
      await this.git(`rev-parse ${shellQuote(`refs/heads/${branch}`)}`)
    ).stdout.trim();
  }

  public async switchBranch(branch: string, baseBranch: string) {
    // WARNING: a split branch's base may exist only locally, so it is mirrored as origin/<base>
    // for the diff the reviewer and pi read, as GitHub shows it.
    if (baseBranch !== this.options.baseBranch) {
      await this.git(
        `update-ref ${shellQuote(`refs/remotes/origin/${baseBranch}`)} ${shellQuote(`refs/heads/${baseBranch}`)}`,
      );
    }

    await this.git(`checkout --quiet ${shellQuote(branch)}`);

    this.switched = { branch, baseBranch };

    await this.sandbox.files.write(
      TASK_INFO_FILE_PATH,
      JSON.stringify(await this.taskInfo(), null, 2),
    );
  }

  private async pushRef(
    token: string,
    source: string,
    branch: string,
    lease: string | undefined,
  ) {
    const { repository } = this.options;
    const ref = `refs/heads/${branch}`;
    const quotedRef = shellQuote(ref);

    const leaseFlag =
      lease === undefined
        ? ""
        : ` ${shellQuote(`--force-with-lease=${ref}:${lease}`)}`;

    await this.git(
      `push --quiet --no-verify file://${TRANSFER_DIRECTORY} ${lease === undefined ? "" : "+"}${source}:${quotedRef}`,
    );

    await this.run(
      authenticatedGit(
        token,
        `push --quiet${leaseFlag} https://github.com/${repository}.git ${quotedRef}:${quotedRef}`,
      ),
      { cwd: TRANSFER_DIRECTORY, timeoutMs: GIT_TIMEOUT_MS },
    );

    return (await this.git(`rev-parse ${source}`)).stdout.trim();
  }

  private async listSplitBranches() {
    const { stdout } = await this.git(
      `for-each-ref --format='%(refname:short)' ${shellQuote(`refs/heads/${this.options.branch}-*`)}`,
    );

    return stdout.split("\n").filter(Boolean);
  }

  public async keepAlive(timeoutMs: number) {
    await this.sandbox.setTimeout(timeoutMs);
  }

  public async snapshot({ keepsCheckout }: SnapshotOptions): Promise<string> {
    const aside = keepsCheckout ? await this.setAside() : undefined;

    try {
      return await this.takeCleanSnapshot();
    } finally {
      if (aside) await this.putBack(aside);
    }
  }

  private async takeCleanSnapshot() {
    const branches = [this.options.branch, ...(await this.listSplitBranches())];

    await this.git(`checkout --quiet --force --detach ${this.baseSha}`);
    await this.git(`branch --quiet -D ${branches.map(shellQuote).join(" ")}`);
    await this.git("clean -fdq");

    await this.run(
      `rm -rf ${[TRANSFER_DIRECTORY, TASK_DIRECTORY, KEPT_DIRECTORY, OUTPUTS_DIRECTORY, ...OUTPUT_FILE_PATHS].join(" ")}`,
    );

    await this.run(
      `mkdir -p ${SESSIONS_DIRECTORY} && cd ${SESSIONS_DIRECTORY} && ` +
        `find . -name '*.jsonl' -mtime +${SESSION_RETENTION_DAYS} -delete && ` +
        `ls -t | tail -n +${MAX_KEPT_SESSIONS + 1} | xargs -r rm -f --`,
    );

    const { snapshotId } = await this.sandbox.createSnapshot({
      mode: "filesystem",
    });

    return snapshotId;
  }

  private async setAside(): Promise<SetAsideCheckout | undefined> {
    const { branch } = this.options;

    try {
      const { stdout } = await this.git(
        `for-each-ref --format='%(refname) %(objectname)' ${shellQuote(`refs/heads/${branch}`)} ${shellQuote(`refs/heads/${branch}-*`)}`,
      );

      await this.git("add --all");

      const changes = (await this.git("stash create")).stdout.trim();

      await this.run(constructSetAsideScript(SET_ASIDE_PATHS), {
        user: "root",
      });

      return {
        head: this.switched?.branch ?? branch,
        branches: parseBranchRefs(stdout),
        changes: changes || undefined,
      };
    } catch (error) {
      this.loseCheckout("set aside", error);

      return undefined;
    }
  }

  private async putBack({ head, branches, changes }: SetAsideCheckout) {
    try {
      for (const { ref, sha } of branches) {
        await this.git(`update-ref ${shellQuote(ref)} ${shellQuote(sha)}`);
      }

      await this.git(`checkout --quiet --force ${shellQuote(head)}`);

      if (changes) {
        await this.git(`stash apply --quiet --index ${changes}`);
        await this.git("reset --quiet");
      }

      await this.run(constructPutBackScript(SET_ASIDE_PATHS), {
        user: "root",
      });
    } catch (error) {
      this.loseCheckout("put back", error);
    }
  }

  private loseCheckout(step: string, error: unknown) {
    console.warn(
      `Couldn't ${step} the checkout in sandbox ${this.sandbox.sandboxId} around its snapshot, so it isn't kept:`,
      errorMessage(error),
    );

    this.workspace.keepable = false;
  }

  public deliverOutputs(task: IncomingTask) {
    return SandboxServices.deliverOutputs(this.workspace, task);
  }

  public async close(task: BilledTask) {
    await SandboxServices.close(this.workspace, task);
  }

  private async configureCommitter() {
    const { user } = this.options;

    await this.git(`config user.name ${shellQuote(user.name)}`);
    await this.git(`config user.email ${shellQuote(noreplyEmail(user))}`);
  }

  private async taskInfo(): Promise<TaskInfo> {
    const { job, repository } = this.options;
    const { branch, baseBranch } = this.switched ?? this.options;

    const baseSha =
      this.switched === undefined
        ? this.baseSha
        : (
            await this.git(`rev-parse ${shellQuote(`origin/${baseBranch}`)}`)
          ).stdout.trim();

    return { job, repository, branch, baseBranch, baseSha };
  }

  private async writeTaskFiles() {
    const info = await this.taskInfo();

    await this.run(
      `rm -rf ${TASK_DIRECTORY} ${SKILLS_DIRECTORY} && mkdir -p ${TASK_DIRECTORY}`,
    );

    await this.sandbox.files.write([
      { path: TASK_INFO_FILE_PATH, data: JSON.stringify(info, null, 2) },
      {
        path: SYSTEM_PROMPT_PATH,
        data: this.systemPrompt(info.job),
      },
      ...(await PiServices.skillFiles(info.job)),
    ]);
  }

  private async fetchIntoTransfer(
    token: string,
    branches: string[],
    withMergeHistory: boolean,
  ) {
    const remote = `https://github.com/${this.options.repository}.git`;

    const refspecs = branches
      .map((name) => shellQuote(`+refs/heads/${name}:refs/heads/${name}`))
      .join(" ");

    const transferOptions = {
      cwd: TRANSFER_DIRECTORY,
      timeoutMs: GIT_TIMEOUT_MS,
    };

    await this.run(
      `rm -rf ${TRANSFER_DIRECTORY} && ${ISOLATED_GIT} init --quiet --bare --template= ${TRANSFER_DIRECTORY}`,
    );

    await this.run(`${ISOLATED_GIT} config receive.shallowUpdate true`, {
      cwd: TRANSFER_DIRECTORY,
    });

    await this.run(
      authenticatedGit(
        token,
        `fetch --quiet --depth=${withMergeHistory ? MERGE_HISTORY_DEPTH : 1} ${remote} ${refspecs}`,
      ),
      transferOptions,
    );

    if (!withMergeHistory) {
      return;
    }

    const { exitCode } = await this.run(
      `${ISOLATED_GIT} merge-base ${branches.map(shellQuote).join(" ")}`,
      { ...transferOptions, retainOutput: false },
    );

    if (exitCode !== 0) {
      await this.run(
        authenticatedGit(
          token,
          `fetch --quiet --unshallow ${remote} ${refspecs}`,
        ),
        transferOptions,
      );
    }
  }

  public async headSha() {
    return (await this.git("rev-parse HEAD")).stdout.trim();
  }

  private async sessionStart(): Promise<PiSessionStart> {
    const { session } = this.options;

    if (session === undefined) {
      return { kind: "none" };
    }

    // WARNING: pi refuses to fork into a session id that exists and to fork a file that doesn't,
    // so both are looked up before every run rather than passing both flags and hoping.
    if (
      session.forkFrom === undefined ||
      (await this.sessionFile(session.id))
    ) {
      return { kind: "named", id: session.id };
    }

    const from = await this.sessionFile(session.forkFrom);

    return from === undefined
      ? { kind: "named", id: session.id }
      : { kind: "fork", id: session.id, from };
  }

  private systemPrompt(job: PiJob) {
    const {
      repository,
      target,
      rewritable,
      keepsLedger,
      maxPullRequests,
      secrets,
    } = this.options;

    const { branch, baseBranch } = this.switched ?? this.options;

    return PiServices.systemPrompt({
      repository,
      branch,
      baseBranch,
      target,
      rewritable,
      job,
      keepsSession: job === this.options.job && this.keepsSession,
      keepsLedger,
      maxPullRequests,
      authenticatedHosts: secrets.map(({ host, header }) => ({ host, header })),
      deliversOutputs: job === this.options.job,
    });
  }

  /**
   * Runs pi until it ends, then runs it again in the same session, with what is left of its time
   * and money, once when what it ran used up its memory, and up to `MAX_STEERING_ROUNDS` times when
   * it ended without asking a question while changes it never read were pending.
   *
   * @param command The run's model, prompt, session and gate.
   * @param signal The task's signal.
   * @param callbacks Report the runs' progress and cost.
   * @param steering The task's steering, which no blind review takes.
   * @return How the last run ended.
   */
  private async runPi(
    command: PiCommand,
    signal: AbortSignal,
    callbacks: PiRunCallbacks,
    steering?: Steering,
  ): Promise<PiRunResult> {
    const startedAt = Date.now();
    let spentCents = 0;

    const counted = {
      ...callbacks,
      onCostCents: (costCents: number) => {
        spentCents += costCents;
        callbacks.onCostCents(costCents);
      },
    };

    const restart = async (prompt: string) =>
      this.runPiOnce(
        {
          ...command,
          prompt,
          session: await this.continuedSession(command.session),
          gate: reduceGateBudget(
            command.gate,
            Date.now() - startedAt,
            spentCents,
          ),
        },
        signal,
        counted,
        steering,
      );

    let run = await this.runPiOnce(command, signal, counted, steering);
    let memoryRestarted = false;
    let steeringRestarts = 0;

    for (;;) {
      if (run.killedForMemory && !memoryRestarted) {
        console.warn(
          `pi ran out of memory in sandbox ${this.sandbox.sandboxId}, so it runs once more`,
        );

        memoryRestarted = true;
        run = await restart(PiServices.restartedPrompt(command.prompt));
        continue;
      }

      const changes =
        steeringRestarts < MAX_STEERING_ROUNDS
          ? await this.takeUnreadChanges(run.result, steering)
          : [];

      if (steering === undefined || changes.length === 0) {
        return run.result;
      }

      const inSession = command.session.kind !== "none";

      steeringRestarts++;

      run = await restart(
        PiServices.steeredPrompt({
          prompt: command.prompt,
          changes: inSession ? changes : steering.changes,
          inSession,
        }),
      );

      await steering.markApplied(changes);
    }
  }

  private async runPiOnce(
    command: PiCommand,
    signal: AbortSignal,
    callbacks: PiRunCallbacks,
    steering: Steering | undefined,
  ) {
    const feed = new ProgressFeed(callbacks.onUpdate, () =>
      this.listEditedPaths(),
    );

    const piRun = new PiRun(command.model, callbacks, feed);
    let stderr = "";

    await this.keepAlive(SANDBOX_TIMEOUT_MS);
    await this.setUpPiCgroup();

    const killsBefore = await this.countMemoryKills();

    await steering?.listen((changes) => this.queueChanges(steering, changes));

    let exitCode: number;

    try {
      ({ exitCode } = await this.run(
        memoryCapped(PiServices.command(command)),
        {
          user: "root",
          cwd: REPO_DIRECTORY,
          timeoutMs: PI_TIMEOUT_MS,
          retainOutput: false,
          signal,
          onStdout: (chunk) => piRun.push(chunk),
          onStderr: (chunk) => {
            stderr = (stderr + chunk).slice(-2000);
          },
        },
      ));
    } finally {
      feed.stop();
      await steering?.listen(undefined);
    }

    if (steering) await this.settleChanges(steering);

    const { summary, failure } = piRun.result();

    const killsAfter =
      exitCode === 0 ? undefined : await this.countMemoryKills();

    return {
      killedForMemory:
        killsBefore !== undefined &&
        killsAfter !== undefined &&
        killsAfter > killsBefore,
      result: {
        summary,
        failure:
          failure ??
          (exitCode === 0
            ? undefined
            : stderr.trim() || `pi exited with code ${exitCode}`),
      },
    };
  }

  private async prepareChanges(changes: Change[]) {
    const directories = [
      INCOMING_CHANGES_DIRECTORY,
      PENDING_CHANGES_DIRECTORY,
      DELIVERED_CHANGES_DIRECTORY,
    ];

    await this.run(`mkdir -p ${directories.map(shellQuote).join(" ")}`);

    if (changes.length > 0) {
      await this.writeFiles([
        { path: CHANGES_FILE_PATH, data: PiServices.changesFile(changes) },
      ]);
    }
  }

  private async queueChanges(steering: Steering, changes: Change[]) {
    const received = steering.changes;

    const names = changes.map((change) =>
      constructChangeFileName(received.indexOf(change)),
    );

    await this.writeFiles([
      { path: CHANGES_FILE_PATH, data: PiServices.changesFile(received) },
      ...changes.map(({ text }, index) => ({
        path: `${INCOMING_CHANGES_DIRECTORY}/${names[index]}`,
        data: JSON.stringify({ text }),
      })),
    ]);

    const incoming = names.map((name) =>
      shellQuote(`${INCOMING_CHANGES_DIRECTORY}/${name}`),
    );

    await this.run(
      `mv ${incoming.join(" ")} ${shellQuote(PENDING_CHANGES_DIRECTORY)}/`,
    );
  }

  private async settleChanges(steering: Steering) {
    const delivered = await this.listFiles(DELIVERED_CHANGES_DIRECTORY);
    const pending = await this.listFiles(PENDING_CHANGES_DIRECTORY);

    const directories = [
      INCOMING_CHANGES_DIRECTORY,
      PENDING_CHANGES_DIRECTORY,
      DELIVERED_CHANGES_DIRECTORY,
    ];

    await this.run(
      `find ${directories.map(shellQuote).join(" ")} -mindepth 1 -delete 2>/dev/null || true`,
    );

    const received = steering.changes;

    const changesIn = (files: ListedFile[]) =>
      files.flatMap(({ name }) => {
        const change = received[parseChangeIndex(name) ?? -1];

        return change ? [change] : [];
      });

    steering.release(changesIn(pending));
    await steering.markApplied(changesIn(delivered));
  }

  private async takeUnreadChanges(
    { failure }: PiRunResult,
    steering: Steering | undefined,
  ) {
    if (steering === undefined || failure !== undefined) return [];

    const asked = await this.readTextFile(QUESTION_FILE_PATH);

    return asked === undefined ? steering.takePending() : [];
  }

  private async countMemoryKills() {
    const { stdout } = await this.run(PI_MEMORY_KILL_COUNT);
    const count = Number.parseInt(stdout, 10);

    return Number.isNaN(count) ? undefined : count;
  }

  private async continuedSession(
    session: PiSessionStart,
  ): Promise<PiSessionStart> {
    return session.kind === "fork" && (await this.sessionFile(session.id))
      ? { kind: "named", id: session.id }
      : session;
  }

  private async setUpPiCgroup() {
    try {
      await this.run(PI_CGROUP_SETUP, { user: "root" });
    } catch (error) {
      if (!(
        error instanceof Error && error.cause instanceof CommandExitError
      )) {
        throw error;
      }

      console.warn(
        `Couldn't cap pi's memory in sandbox ${this.sandbox.sandboxId}, so it runs uncapped:`,
        errorMessage(error),
      );
    }
  }

  private async sessionFile(id: string) {
    const { stdout } = await this.run(
      `ls -t ${SESSIONS_DIRECTORY}/*_${id}.jsonl 2>/dev/null | head -n 1`,
    );

    return stdout.trim() || undefined;
  }

  private async listEditedPaths() {
    const { stdout } = await this.git(
      "status --porcelain --untracked-files=all",
    );

    return parseStatusPaths(stdout);
  }

  private git(args: string) {
    return this.run(`git ${args}`, {
      cwd: REPO_DIRECTORY,
      timeoutMs: GIT_TIMEOUT_MS,
    });
  }

  private async run(
    command: string,
    options: CommandStartOpts = {},
  ): Promise<CommandOutput> {
    try {
      const { exitCode, stdout, stderr } = await this.sandbox.commands.run(
        command,
        { ...options, background: false },
      );

      return { exitCode, stdout: stdout ?? "", stderr: stderr ?? "" };
    } catch (error) {
      if (error instanceof CommandExitError && options.retainOutput === false) {
        return { exitCode: error.exitCode, stdout: "", stderr: "" };
      }

      if (error instanceof CommandExitError) {
        throw new Error(
          `A sandbox command failed: ${error.stderr.trim() || `exit code ${error.exitCode}`}`,
          { cause: error },
        );
      }

      throw error;
    }
  }
}

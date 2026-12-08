import type { Workspace } from "@agentjam/lib-harness";
import {
  AgentDeclinedError,
  artifact,
  findRecappedFile,
  type IncomingTask,
} from "@agentjam/sdk";
import { attachmentText } from "../attachments/utils.js";
import type { Login } from "../blackbox/types.js";
import { SandboxServices, workbench } from "../sandbox/services.js";
import type { Enclosure } from "../sandbox/types.js";
import { redacted, redactedValue, secretsOf } from "../sandbox/utils.js";
import { ScopeServices } from "../scope/services.js";
import { scopeOf } from "../scope/utils.js";
import { RetestCommands } from "./commands.js";
import {
  BUNDLE_COMMAND,
  BUNDLE_FILE_NAME,
  BUNDLE_TIMEOUT_MS,
  MAX_BUNDLE_BYTES,
  RETEST_BUDGET,
  RETEST_COMMAND,
  RETEST_FILE_NAME,
  RETEST_REPORT_NAME,
} from "./constants.js";
import {
  gatheredBundleSchema,
  retestBundleSchema,
  retestOutcomeSchema,
  type AuthorizedRetest,
  type KeptTestRecord,
  type RetestBundle,
  type RetestOutcome,
  type RetestRequest,
} from "./types.js";
import { bundleHash, retestReport } from "./utils.js";

class Services {
  /**
   * Keeps what a later retest of a finished test needs, since its sandbox is gone by then: the
   * reported findings with their scripts, the origin tested and the map, delivered to the task as
   * `retest-bundle.json`, and a record of who the test was run for.
   *
   * Precondition: the test's report has been rendered, so its findings are final.
   *
   * Postcondition: the record is stored before the bundle is delivered, so every bundle a
   * requester holds is one a retest can check.
   *
   * @param task The finished test's task.
   * @param workspace The test's workspace.
   * @param test The origin the test was authorized for, and how many test accounts it was given.
   * @param secrets What must never be delivered, such as the test account's password.
   * @throws {Error} If the bundle couldn't be gathered or is too large to deliver.
   */
  public async keep(
    task: IncomingTask,
    workspace: Workspace,
    test: Pick<KeptTestRecord, "origin" | "accounts">,
    secrets: string[],
  ) {
    const { exitCode, output } = await workbench.run(
      workspace,
      BUNDLE_COMMAND,
      BUNDLE_TIMEOUT_MS,
      task.signal,
    );

    const gathered = await workbench.readFile(workspace, BUNDLE_FILE_NAME);

    if (exitCode !== 0 || gathered === undefined) {
      throw new Error(
        `The findings couldn't be gathered: ${redacted(output, secrets)}`,
      );
    }

    // WARNING: the bundle is redacted as a parsed value, never as text, so taking a password out
    // of it can't break the JSON a retest has to read back.
    const bundle: RetestBundle = {
      ...gatheredBundleSchema.parse(
        redactedValue(JSON.parse(gathered), secrets),
      ),
      test: { requester: task.from, taskId: task.id },
    };

    const text = JSON.stringify(bundle);

    if (Buffer.byteLength(text) > MAX_BUNDLE_BYTES) {
      throw new Error(`The bundle is over the ${MAX_BUNDLE_BYTES} byte limit`);
    }

    await RetestCommands.record({
      ...test,
      bundleHash: bundleHash(text),
      requester: task.from,
      taskId: task.id,
      principal: task.principal,
    });

    // WARNING: the bundle is delivered as a file and not as text, since a follow-up task is shown
    // an earlier task's text artifacts cut short, and a file in full.
    await task.deliver(
      artifact(
        new File([text], BUNDLE_FILE_NAME, { type: "application/json" }),
        { key: BUNDLE_FILE_NAME },
      ),
    );
  }

  public async authorize(request: RetestRequest): Promise<AuthorizedRetest> {
    // INVARIANT: a bundle is accepted only when its hash is one this agent recorded when it delivered
    // the bundle, so a bundle that was written or changed by anyone else is never run, and only when
    // the requester's principal is the original test's.
    const text = await attachmentText(
      this.bundleFile(request),
      MAX_BUNDLE_BYTES,
    );

    const test =
      text === undefined ? null : await RetestCommands.find(bundleHash(text));

    if (text === undefined || test === null) {
      throw new AgentDeclinedError(
        `The ${BUNDLE_FILE_NAME} isn't one this agent delivered, or it was changed since, so nothing was retested.`,
      );
    }

    if (test.principal !== request.principal) {
      throw new AgentDeclinedError(
        "Only whoever the original test was run for can have it retested, so nothing was retested.",
      );
    }

    return { test, text, bundle: retestBundleSchema.parse(JSON.parse(text)) };
  }

  public async retest(
    task: IncomingTask,
    logins: Login[],
  ): Promise<RetestOutcome> {
    const authorized = await this.authorize(task);
    const { test } = authorized;

    this.requireAccounts(test, logins);

    const scope = await ScopeServices.pin(
      scopeOf(test.origin, logins[0]?.loginUrl, logins[1]?.loginUrl),
    );

    const secrets = secretsOf(logins);

    return SandboxServices.within(task, { scope, logins }, (enclosure) =>
      SandboxServices.audited(enclosure.workspace, task, secrets, () =>
        this.rerun(task, enclosure, authorized, secrets),
      ),
    );
  }

  public requireAccounts({ accounts }: KeptTestRecord, logins: Login[]) {
    if (logins.length >= accounts) {
      return;
    }

    throw new AgentDeclinedError(
      accounts === 1
        ? "The original test signed in with a test account, which is never kept, so its scripts need one " +
            'again. Propose the retest with input.login set to the test account\'s {"username","password"}.'
        : "The original test compared two test accounts, which are never kept, so its scripts need both " +
            "again. Propose the retest with input.login and input.secondLogin set to the same two accounts.",
    );
  }

  private async rerun(
    task: IncomingTask,
    { workspace }: Enclosure,
    { test, bundle, text }: AuthorizedRetest,
    secrets: string[],
  ): Promise<RetestOutcome> {
    await workbench.writeFile(workspace, BUNDLE_FILE_NAME, text);

    const { exitCode, output } = await task.step(
      `Running the scripts of ${bundle.findings.length} findings again, for at most ` +
        `${RETEST_BUDGET.ceilingMs / 60_000} minutes`,
      () =>
        workbench.run(
          workspace,
          RETEST_COMMAND,
          RETEST_BUDGET.ceilingMs,
          task.signal,
        ),
      { done: `Ran the scripts of ${bundle.findings.length} findings again` },
    );

    const written = await workbench.readFile(workspace, RETEST_FILE_NAME);

    if (exitCode !== 0 || written === undefined) {
      throw new Error(
        `The scripts couldn't be run again: ${redacted(output, secrets)}`,
      );
    }

    const outcome = retestOutcomeSchema.parse(
      redactedValue(JSON.parse(written), secrets),
    );

    await task.deliver(
      artifact(retestReport(outcome, test.taskId), {
        name: RETEST_REPORT_NAME,
        mimeType: "text/markdown",
      }),
    );

    await task.deliver(
      artifact(JSON.stringify(outcome, null, 2), {
        name: RETEST_FILE_NAME,
        mimeType: "application/json",
        key: RETEST_FILE_NAME,
      }),
    );

    return outcome;
  }

  private bundleFile({ attachments, previous }: RetestRequest) {
    const file =
      attachments.find(({ name }) => name === BUNDLE_FILE_NAME) ??
      findRecappedFile(previous, BUNDLE_FILE_NAME);

    if (file !== undefined) {
      return file;
    }

    throw new AgentDeclinedError(
      previous?.omitted.some(({ name }) => name === BUNDLE_FILE_NAME)
        ? `The earlier test's ${BUNDLE_FILE_NAME} didn't carry over to this follow-up, so attach it.`
        : `A retest needs the ${BUNDLE_FILE_NAME} the original test delivered. Propose it as a ` +
            "follow-up of that test, or attach the file.",
    );
  }
}

export const RetestServices = new Services();

import {
  KEPT_FOR_MS,
  Workbench,
  WorkspaceCommands,
  type CommandOutcome,
  type TaskWorkspace,
  type Workspace,
} from "@agentjam/lib-harness";
import { artifact, type IncomingTask } from "@agentjam/sdk";
import type { ProxyPolicy } from "../scope/types.js";
import { proxyPolicy, sandboxNetwork } from "../scope/utils.js";
import { SandboxCommands } from "./commands.js";
import {
  ACCOUNT_FILE,
  AUDIT_ARTIFACT_NAME,
  AUDIT_FILE,
  AUDIT_RESET_SCRIPT,
  AUDIT_RESET_TIMEOUT_MS,
  LOCKDOWN_SCRIPT,
  LOCKDOWN_STEPS,
  LOCKDOWN_TIMEOUT_MS,
  MAX_AUDIT_BYTES,
  MAX_DELIVERY_BYTES,
  OUTPUTS_DIR,
  POLICY_FILE,
  PREFLIGHT_CHECKS,
  PREFLIGHT_SCRIPT,
  PREFLIGHT_TIMEOUT_MS,
  PROJECT_DIR,
  SANDBOX_ENVS,
  SANDBOX_MEMORY_MIB,
  SANDBOX_TIMEOUT_MS,
  SANDBOX_VCPUS,
  SKILLS_DIR,
  TEMPLATE_DIRECTORY,
  TEMPLATE_NAME,
  UPLOADS_DIR,
  WORKSPACE_DIR,
} from "./constants.js";
import { SANDBOX_TEMPLATE } from "./template.js";
import type { Enclosure, EnforcementStep, Engagement } from "./types.js";
import {
  accountFile,
  enforcementSteps,
  policyHash,
  redacted,
} from "./utils.js";

export const workbench = new Workbench({
  template: {
    name: TEMPLATE_NAME,
    definition: SANDBOX_TEMPLATE,
    cpuCount: SANDBOX_VCPUS,
    memoryMB: SANDBOX_MEMORY_MIB,
    directory: TEMPLATE_DIRECTORY,
  },
  layout: {
    root: WORKSPACE_DIR,
    project: PROJECT_DIR,
    skills: SKILLS_DIR,
    uploads: UPLOADS_DIR,
    outputs: OUTPUTS_DIR,
  },
  envs: SANDBOX_ENVS,
  timeoutMs: SANDBOX_TIMEOUT_MS,
  keptForMs: KEPT_FOR_MS,
  maxDeliveryBytes: MAX_DELIVERY_BYTES,
});

class Services {
  public buildTemplate() {
    return workbench.buildTemplate();
  }

  public async within<T>(
    task: IncomingTask,
    { scope, logins, readOnly = false, keepable = false, adopts }: Engagement,
    work: (enclosure: Enclosure) => Promise<T>,
  ): Promise<T> {
    const policy = proxyPolicy(scope, logins.length > 0, readOnly);

    const { workspace, origin } = await this.workspaceFor(task, policy, {
      keepable,
      adopts,
    });

    const filesKept = origin !== "opened";

    try {
      // INVARIANT: `work` runs only in a sandbox whose lockdown held in full when it opened, and whose
      // preflight held in full now. When either didn't, this throws before `work` is called.
      const enforcement = await this.hold(task, workspace, policy, filesKept);

      if (logins.length > 0) {
        await WorkspaceCommands.write(workspace.sandbox, [
          { path: ACCOUNT_FILE, data: JSON.stringify(accountFile(logins)) },
        ]);
      }

      return await work({ workspace, policy, enforcement, filesKept });
    } finally {
      await workbench.release(workspace, task, {
        ...(logins.length > 0 && {
          beforeKeep: ({ sandbox }: Workspace) =>
            WorkspaceCommands.remove(sandbox, ACCOUNT_FILE),
        }),
      });
    }
  }

  public async audited<T>(
    workspace: Workspace,
    task: IncomingTask,
    secrets: string[],
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await work();

      await this.deliverAudit(workspace, task, secrets);

      return result;
    } catch (error) {
      // WARNING: the owner gets the record of every request failed work made as well, and a
      // failure to deliver it here must not hide the error that ended the work.
      await this.deliverAudit(workspace, task, secrets).catch(() => undefined);

      throw error;
    }
  }

  public async deliverAudit(
    { sandbox }: Workspace,
    task: IncomingTask,
    secrets: string[],
  ) {
    const size = await WorkspaceCommands.size(sandbox, AUDIT_FILE);

    if (size > MAX_AUDIT_BYTES) {
      throw new Error(
        `The audit trail is ${size} bytes, over the ${MAX_AUDIT_BYTES} byte limit`,
      );
    }

    const trail = redacted(
      await WorkspaceCommands.readText(sandbox, AUDIT_FILE),
      secrets,
    );

    await task.deliver(
      artifact(trail, {
        name: AUDIT_ARTIFACT_NAME,
        mimeType: "application/x-ndjson",
        key: AUDIT_ARTIFACT_NAME,
      }),
    );

    return trail.split("\n").filter((line) => line.trim() !== "").length;
  }

  public deliverOutputs(
    workspace: Workspace,
    task: IncomingTask,
    secrets: string[],
  ) {
    return workbench.deliverOutputs(workspace, task, this.redaction(secrets));
  }

  public outputsGuide(secrets: string[]) {
    return workbench.outputsGuide(this.redaction(secrets));
  }

  private redaction(secrets: string[]) {
    return { redact: (text: string) => redacted(text, secrets) };
  }

  private hold(
    task: IncomingTask,
    workspace: Workspace,
    policy: ProxyPolicy,
    filesKept: boolean,
  ) {
    const reach = `reaches only ${policy.origin}, at ${policy.address}`;

    return task.step(
      filesKept
        ? `Taking over the earlier task's sandbox, which ${reach}`
        : `Opening a sandbox that ${reach}`,
      () =>
        filesKept
          ? this.reenforce(workspace, task.signal)
          : this.enforce(workspace, policy, task.signal),
      {
        done: filesKept
          ? `Took over the earlier task's sandbox, which ${reach}`
          : `Opened a sandbox that ${reach}`,
      },
    );
  }

  private async workspaceFor(
    task: IncomingTask,
    policy: ProxyPolicy,
    { keepable, adopts }: Required<Pick<Engagement, "keepable" | "adopts">>,
  ): Promise<TaskWorkspace> {
    const network = sandboxNetwork(policy);

    if (!keepable) {
      return {
        workspace: await workbench.open(task.id, network),
        origin: "opened",
      };
    }

    // INVARIANT: a sandbox is taken over only when its proxy was started with this task's very policy,
    // since the lockdown that started the proxy isn't run again.
    return workbench.forTask(task, network, {
      adopts: adopts ?? false,
      tags: { origin: policy.origin, policy: policyHash(policy) },
    });
  }

  private async reenforce(
    workspace: Workspace,
    signal: AbortSignal,
  ): Promise<EnforcementStep[]> {
    const reset = await SandboxCommands.asRoot(
      workspace.sandbox,
      AUDIT_RESET_SCRIPT,
      AUDIT_RESET_TIMEOUT_MS,
      signal,
    );

    if (reset.exitCode !== 0) {
      throw new Error(
        `The earlier task's audit trail couldn't be cleared, so nothing was tested: ${reset.output}`,
      );
    }

    const preflight = await workbench.run(
      workspace,
      PREFLIGHT_SCRIPT,
      PREFLIGHT_TIMEOUT_MS,
      signal,
    );

    return this.held("preflight", preflight, PREFLIGHT_CHECKS);
  }

  private async enforce(
    workspace: Workspace,
    policy: ProxyPolicy,
    signal: AbortSignal,
  ): Promise<EnforcementStep[]> {
    const { sandbox } = workspace;

    await SandboxCommands.writeAsRoot(
      sandbox,
      POLICY_FILE,
      JSON.stringify(policy),
    );

    const lockdown = await SandboxCommands.asRoot(
      sandbox,
      LOCKDOWN_SCRIPT,
      LOCKDOWN_TIMEOUT_MS,
      signal,
    );

    const locked = this.held("lockdown", lockdown, LOCKDOWN_STEPS);

    const preflight = await workbench.run(
      workspace,
      PREFLIGHT_SCRIPT,
      PREFLIGHT_TIMEOUT_MS,
      signal,
    );

    return [...locked, ...this.held("preflight", preflight, PREFLIGHT_CHECKS)];
  }

  private held(
    stage: string,
    { exitCode, output }: CommandOutcome,
    expected: string[],
  ) {
    const steps = enforcementSteps(output);
    const failed = steps.find(({ ok }) => !ok);

    const missing = expected.find(
      (name) => !steps.some((step) => step.name === name && step.ok),
    );

    if (exitCode === 0 && failed === undefined && missing === undefined) {
      return steps;
    }

    const reason =
      failed === undefined
        ? `its ${missing ?? "last"} step never reported`
        : `${failed.name}: ${failed.detail}`;

    throw new Error(
      `The test's sandbox couldn't be held to its scope, so nothing was tested. The ${stage} failed (${reason}).`,
    );
  }
}

export const SandboxServices = new Services();

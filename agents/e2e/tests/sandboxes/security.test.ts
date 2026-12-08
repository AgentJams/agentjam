import { UploadServices, WorkspaceCommands } from "@agentjam/lib-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCOUNT_FILE } from "../../../agents/security/src/sandbox/constants.js";
import {
  SandboxServices,
  workbench,
} from "../../../agents/security/src/sandbox/services.js";
import { ScopeServices } from "../../../agents/security/src/scope/services.js";
import type { PinnedScope } from "../../../agents/security/src/scope/types.js";
import { scopeOf } from "../../../agents/security/src/scope/utils.js";
import { ToolboxServices } from "../../../agents/security/src/toolbox/services.js";
import type { Probe, UploadAccess, Visit, Visitor } from "./types.js";
import {
  checkUploadAccess,
  closeProbe,
  connectKept,
  connectProbe,
  constructToolContext,
  constructVisit,
  DATA,
  DATA_NAME,
  expectReadOnly,
  NOTES,
  NOTES_NAME,
  proposeVisit,
  recordVisitor,
  untilKept,
} from "./utils.js";

const PASSWORD = "correct-horse";

interface SecurityVisit extends Visit {
  account: string | undefined;
  access: UploadAccess | undefined;
}

const visitSandbox =
  (scope: PinnedScope): Visitor<SecurityVisit> =>
  (task, agent) =>
    SandboxServices.within(
      task,
      {
        scope,
        logins: [{ username: task.text, password: PASSWORD }],
        keepable: true,
        adopts: task.previous?.id,
      },
      async ({ workspace, filesKept }) => {
        const left = await recordVisitor(
          workspace.sandbox,
          workbench.layout.project,
          task.id,
        );

        const { taken } = await workbench.upload(
          workspace,
          await UploadServices.chainFiles(task, agent),
          { signal: task.signal },
        );

        const notes = taken.find(({ name }) => name === NOTES_NAME);

        const tools = ToolboxServices.tools(
          constructToolContext(workspace, task.signal),
          [PASSWORD],
        );

        return {
          ...constructVisit(task, workspace, filesKept ? "adopted" : "opened", {
            left,
            files: taken.map(({ name }) => name),
          }),
          account: await WorkspaceCommands.readText(
            workspace.sandbox,
            ACCOUNT_FILE,
          ),
          access:
            notes && (await checkUploadAccess(tools, workbench.layout, notes)),
        };
      },
    );

describe("The security agent's workbench", () => {
  let probe: Probe<SecurityVisit>;

  beforeAll(async () => {
    const scope = await ScopeServices.pin(scopeOf("https://example.com"));

    probe = await connectProbe(visitSandbox(scope));
  });

  afterAll(() => closeProbe(probe));

  it("deletes the test account before keeping a sandbox, and writes the follow-up's when it adopts it", async () => {
    const first = await proposeVisit(probe, "first@example.com", {
      attachments: [NOTES],
    });

    await untilKept(first.chain);

    const kept = (await connectKept(first.chain))!;

    const accountKept = await WorkspaceCommands.readText(
      kept,
      ACCOUNT_FILE,
    ).catch(() => undefined);

    await WorkspaceCommands.pause(kept);

    const followUp = await proposeVisit(probe, "second@example.com", {
      attachments: [DATA],
      follows: first.taskId,
    });

    expect(first).toMatchObject({
      origin: "opened",
      left: undefined,
      files: [NOTES_NAME],
    });

    expect(first.account).toContain("first@example.com");
    expect(accountKept).toBeUndefined();

    expect(followUp).toMatchObject({
      origin: "adopted",
      sandboxId: first.sandboxId,
      left: first.taskId,
      files: [DATA_NAME, NOTES_NAME],
    });

    expect(followUp.account).toContain("second@example.com");
    expect(followUp.account).not.toContain("first@example.com");

    expectReadOnly(first.access!);
    expectReadOnly(followUp.access!);
  });
});

import {
  UploadServices,
  type TaskSandboxOptions,
  type Toolbox,
  type Workbench,
} from "@agentjam/lib-harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EVIDENCE_SANDBOX_TAGS } from "../../../agents/factory/src/sandbox/constants.js";
import { SandboxServices as FactorySandbox } from "../../../agents/factory/src/sandbox/services.js";
import { ToolboxServices as FactoryToolbox } from "../../../agents/factory/src/toolbox/services.js";
import { SandboxServices as ResearchSandbox } from "../../../agents/research/src/sandbox/services.js";
import { ToolboxServices as ResearchToolbox } from "../../../agents/research/src/toolbox/services.js";
import { SandboxServices as SalesSandbox } from "../../../agents/sales/src/sandbox/services.js";
import { ToolboxServices as SalesToolbox } from "../../../agents/sales/src/toolbox/services.js";
import type { Probe, UploadAccess, Visit, Visitor } from "./types.js";
import {
  checkUploadAccess,
  closeProbe,
  connectProbe,
  constructToolContext,
  constructVisit,
  DATA,
  DATA_NAME,
  expectReadOnly,
  killKept,
  NOTES,
  NOTES_NAME,
  proposeVisit,
  recordVisitor,
  untilKept,
} from "./utils.js";

interface WorkbenchVisit extends Visit {
  access: UploadAccess | undefined;
}

const visitWorkbench =
  (
    workbench: Workbench,
    toolbox: Toolbox,
    options: TaskSandboxOptions,
  ): Visitor<WorkbenchVisit> =>
  async (task, agent) => {
    const { workspace, origin } = await workbench.forTask(
      task,
      undefined,
      options,
    );

    try {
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
      const tools = toolbox.tools(constructToolContext(workspace, task.signal));

      return {
        ...constructVisit(task, workspace, origin, {
          left,
          files: taken.map(({ name }) => name),
        }),
        access:
          notes && (await checkUploadAccess(tools, workbench.layout, notes)),
      };
    } finally {
      await workbench.release(workspace, task);
    }
  };

describe.each([
  { agent: "research", workbench: ResearchSandbox, toolbox: ResearchToolbox },
  { agent: "sales", workbench: SalesSandbox, toolbox: SalesToolbox },
  {
    agent: "factory",
    workbench: FactorySandbox,
    toolbox: FactoryToolbox,
    options: { tags: { ...EVIDENCE_SANDBOX_TAGS, incident: "probe" } },
  },
])("The $agent agent's workbench", ({ workbench, toolbox, options = {} }) => {
  let probe: Probe<WorkbenchVisit>;

  beforeAll(async () => {
    probe = await connectProbe(visitWorkbench(workbench, toolbox, options));
  });

  afterAll(() => closeProbe(probe));

  it("keeps a one-off task's sandbox paused, and a follow-up adopts it with the earlier files and its own", async () => {
    const first = await proposeVisit(probe, "Visit", { attachments: [NOTES] });

    await untilKept(first.chain);

    const followUp = await proposeVisit(probe, "Visit again", {
      attachments: [DATA],
      follows: first.taskId,
    });

    expect(first).toMatchObject({
      origin: "opened",
      left: undefined,
      files: [NOTES_NAME],
    });

    expect(followUp).toMatchObject({
      origin: "adopted",
      sandboxId: first.sandboxId,
      left: first.taskId,
      files: [DATA_NAME, NOTES_NAME],
    });

    expectReadOnly(first.access!);
    expectReadOnly(followUp.access!);
  });

  it("opens a fresh sandbox for a follow-up whose earlier sandbox is gone, with every file of the chain", async () => {
    const first = await proposeVisit(probe, "Visit", { attachments: [NOTES] });

    const second = await proposeVisit(probe, "Visit again", {
      attachments: [DATA],
      follows: first.taskId,
    });

    await killKept(first.chain);

    const third = await proposeVisit(probe, "Visit once more", {
      follows: second.taskId,
    });

    expect(third).toMatchObject({
      origin: "opened",
      left: undefined,
      files: [DATA_NAME, NOTES_NAME],
    });

    expect(third.sandboxId).not.toBe(second.sandboxId);
  });
});

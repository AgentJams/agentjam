import { UploadServices, WorkspaceCommands } from "@agentjam/lib-harness";
import { posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SandboxServices } from "../../../agents/video/src/sandbox/services.js";
import { StudioCommands } from "../../../agents/video/src/studio/commands.js";
import { REFERENCE_DIR } from "../../../agents/video/src/studio/constants.js";
import { PROJECT_DIR } from "../../../agents/video/src/toolbox/constants.js";
import type { Probe, Visit, Visitor } from "./types.js";
import {
  closeProbe,
  connectProbe,
  constructVisit,
  DATA,
  DATA_NAME,
  killKept,
  MARKER,
  NOTES,
  NOTES_NAME,
  proposeVisit,
  recordVisitor,
  untilKept,
} from "./utils.js";

interface VideoVisit extends Visit {
  notes: string | undefined;
}

const visitStudio: Visitor<VideoVisit> = async (task, agent) => {
  const { workspace, origin } = await SandboxServices.forTask(
    task,
    task.previous?.id ?? false,
  );

  try {
    const left = await recordVisitor(workspace.sandbox, PROJECT_DIR, task.id);

    const { references } = await StudioCommands.saveReferences(
      workspace,
      await UploadServices.chainFiles(task, agent),
      task.signal,
    );

    const notes = await WorkspaceCommands.readText(
      workspace.sandbox,
      posix.join(PROJECT_DIR, REFERENCE_DIR, NOTES_NAME),
    ).catch(() => undefined);

    return {
      ...constructVisit(task, workspace, origin, { left, files: references }),
      notes,
    };
  } finally {
    await SandboxServices.release(workspace, task, (kept) =>
      StudioCommands.forgetSession(kept),
    );
  }
};

const referenced = (name: string) => posix.join(REFERENCE_DIR, name);

describe("The video agent's workbench", () => {
  let probe: Probe<VideoVisit>;

  beforeAll(async () => {
    probe = await connectProbe(visitStudio);
  });

  afterAll(() => closeProbe(probe));

  it("keeps a one-off task's sandbox, and a follow-up adopts it with the references inside the project", async () => {
    const first = await proposeVisit(probe, "Visit", { attachments: [NOTES] });

    await untilKept(first.chain);

    const followUp = await proposeVisit(probe, "Visit again", {
      attachments: [DATA],
      follows: first.taskId,
    });

    expect(first).toMatchObject({
      origin: "opened",
      left: undefined,
      files: [referenced(NOTES_NAME)],
    });

    expect(first.notes).toContain(MARKER);

    expect(followUp).toMatchObject({
      origin: "adopted",
      sandboxId: first.sandboxId,
      left: first.taskId,
      files: [referenced(DATA_NAME), referenced(NOTES_NAME)],
    });
  });

  it("opens a fresh sandbox for a follow-up whose earlier sandbox is gone, with every reference of the chain", async () => {
    const first = await proposeVisit(probe, "Visit", { attachments: [NOTES] });

    await killKept(first.chain);

    const followUp = await proposeVisit(probe, "Visit again", {
      attachments: [DATA],
      follows: first.taskId,
    });

    expect(followUp).toMatchObject({
      origin: "opened",
      left: undefined,
      files: [referenced(DATA_NAME), referenced(NOTES_NAME)],
    });

    expect(followUp.sandboxId).not.toBe(first.sandboxId);
    expect(followUp.notes).toContain(MARKER);
  });
});

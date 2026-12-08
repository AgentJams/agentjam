import { useMemoryMongo } from "@agentjam/lib-testing";
import type { IncomingTask } from "@agentjam/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { database } from "../src/database/models.js";
import type { CodingSandbox } from "../src/sandbox/services.js";
import { SESSION_CONVERSATION } from "../src/sessionBackups/constants.js";
import { SessionBackupServices } from "../src/sessionBackups/services.js";
import { TraceCommands } from "../src/traces/commands.js";
import { TraceModel } from "../src/traces/models.js";
import { fakeSandbox } from "./fakes.js";

const PRINCIPAL = "principal-1";

const BACKUP = {
  name: "2026-11-26T10-00-00-000Z_task-1.jsonl",
  text: '{"type":"session"}\n',
};

const SOURCE = {
  session: { id: "task-2", forkFrom: "task-1" },
  continues: "task-1",
  repository: "Acme/Widgets",
};

const taskOf = (id: string, principal = PRINCIPAL) =>
  ({ id, principal }) as unknown as IncomingTask;

const traceOf = async (principal: string, input: object) => {
  await TraceCommands.open({
    taskId: "task-1",
    agent: "coder",
    skill: "Implement Change",
    principal,
    requester: principal,
    text: "Fix the bug",
    chainRoot: "task-1",
    previousId: undefined,
    input,
    attempt: 1,
  });
};

const restoreInto = async (task = taskOf("task-2")) => {
  const sandbox = fakeSandbox();

  sandbox.holdsSession.mockResolvedValue(false);

  await SessionBackupServices.restore(
    task,
    sandbox as unknown as CodingSandbox,
    SOURCE,
  );

  return sandbox;
};

useMemoryMongo(database, { clearAfterEach: true });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("SessionBackupServices", () => {
  it("stores a task's session under the pi version that wrote it", async () => {
    const sandbox = fakeSandbox();

    sandbox.sessionBackup.mockResolvedValue(BACKUP);

    await SessionBackupServices.save(
      taskOf("task-1"),
      sandbox as unknown as CodingSandbox,
    );

    const [stored] = await TraceCommands.conversations("task-1");

    expect(stored?.functionId).toBe(SESSION_CONVERSATION);
    expect(stored?.messages).toEqual([BACKUP]);
  });

  it("writes the earlier task's session back when the snapshot lost it", async () => {
    await traceOf(PRINCIPAL, { repository: "acme/widgets" });

    await TraceCommands.saveConversation("task-1", SESSION_CONVERSATION, {
      messages: [BACKUP],
      steps: 1,
    });

    const sandbox = await restoreInto();

    expect(sandbox.holdsSession).toHaveBeenCalledWith("task-1");
    expect(sandbox.restoreSession).toHaveBeenCalledWith(BACKUP);
  });

  it("leaves a session the snapshot still holds alone", async () => {
    await traceOf(PRINCIPAL, { repository: "acme/widgets" });

    await TraceCommands.saveConversation("task-1", SESSION_CONVERSATION, {
      messages: [BACKUP],
      steps: 1,
    });

    const sandbox = fakeSandbox();

    await SessionBackupServices.restore(
      taskOf("task-2"),
      sandbox as unknown as CodingSandbox,
      SOURCE,
    );

    expect(sandbox.restoreSession).not.toHaveBeenCalled();
  });

  it("restores nothing another pi version wrote", async () => {
    await traceOf(PRINCIPAL, { repository: "acme/widgets" });

    await TraceCommands.saveConversation(
      "task-1",
      "pi @earendil-works/pi-coding-agent@1.5.0",
      { messages: [BACKUP], steps: 1 },
    );

    const sandbox = await restoreInto();

    expect(sandbox.restoreSession).not.toHaveBeenCalled();
  });

  it("restores nothing to another requester or for another repository", async () => {
    await traceOf("principal-2", { repository: "acme/widgets" });

    await TraceCommands.saveConversation("task-1", SESSION_CONVERSATION, {
      messages: [BACKUP],
      steps: 1,
    });

    const otherRequester = await restoreInto();

    await TraceModel.updateOne(
      { _id: "task-1" },
      { principal: PRINCIPAL, input: { repository: "acme/gadgets" } },
    );

    const otherRepository = await restoreInto();

    expect(otherRequester.restoreSession).not.toHaveBeenCalled();
    expect(otherRepository.restoreSession).not.toHaveBeenCalled();
  });

  it("restores nothing when the session doesn't fork the earlier task's", async () => {
    await traceOf(PRINCIPAL, { repository: "acme/widgets" });

    await TraceCommands.saveConversation("task-1", SESSION_CONVERSATION, {
      messages: [{ ...BACKUP, name: "2026-11-26T10-00-00-000Z_task-9.jsonl" }],
      steps: 1,
    });

    const sandbox = await restoreInto();

    expect(sandbox.restoreSession).not.toHaveBeenCalled();
  });
});

import { sandboxCostCents } from "@agentjam/lib-costs";
import {
  KEPT_FOR_MS,
  TEMPLATE_TAG_LENGTH,
  TemplateCommands,
  WorkspaceCommands,
  type SandboxTask,
} from "@agentjam/lib-harness";
import { constructFakeStep, testBuiltTag } from "@agentjam/lib-testing";
import type { IncomingTask } from "@agentjam/sdk";
import { Sandbox, Template, type SandboxInfo } from "e2b";
import { access, readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SandboxCommands } from "../src/sandbox/commands.js";
import {
  COMMAND_ENVS,
  FFMPEG_SKILL_DIR,
  HELPER_FILES,
  HYPERFRAMES_ENV,
  HYPERFRAMES_ROOT,
  MAX_VIDEO_BYTES,
  OUTPUTS_DIR,
  SANDBOX_MEMORY_MIB,
  SANDBOX_TIMEOUT_MS,
  SANDBOX_VCPUS,
  STUDIO_DIR,
  STUDIO_FONTS,
  TARGET_LOUDNESS_LUFS,
  TEMPLATE_DIR,
  TRUE_PEAK_DBTP,
  UNTAGGED_KEPT_METADATA,
  WORKSPACE_DIR,
} from "../src/sandbox/constants.js";
import { SandboxServices } from "../src/sandbox/services.js";
import {
  SANDBOX_TEMPLATE,
  sandboxTemplate,
  templateName,
  templateTag,
} from "../src/sandbox/template.js";
import { fakeSandbox } from "./fakes.js";

const stubWorkspaceCommands = () => {
  vi.spyOn(WorkspaceCommands, "makeDir").mockResolvedValue(undefined);
  vi.spyOn(WorkspaceCommands, "write").mockResolvedValue(undefined);
  vi.spyOn(WorkspaceCommands, "kill").mockResolvedValue(undefined);
};

const billedTask = () => {
  const incrementCost = vi.fn<(costCents: number) => void>();

  return { task: { incrementCost }, incrementCost };
};

const chainedTask = (id: string, previous?: string) =>
  ({
    id,
    chain: { root: "chain" },
    previous: previous === undefined ? undefined : { id: previous },
    resumed: false,
    scheduleId: undefined,
    handedOver: false,
    incrementCost: vi.fn(),
  }) as unknown as SandboxTask;

const pausedSandboxes = (sandboxes: SandboxInfo[]) =>
  vi
    .spyOn(WorkspaceCommands, "listPaused")
    .mockImplementation(async (wanted) =>
      sandboxes.filter(({ metadata }) =>
        Object.entries(wanted).every(([key, value]) => metadata[key] === value),
      ),
    );

afterEach(() => {
  vi.useRealTimers();
});

describe("the video workbench", () => {
  it("opens a chain's sandbox offline from the tagged template, to pause at its timeout", async () => {
    stubWorkspaceCommands();

    const create = vi.spyOn(Sandbox, "create").mockResolvedValue(fakeSandbox());

    await SandboxServices.forTask(chainedTask("task"), false);

    expect(create).toHaveBeenCalledWith(
      await templateName(),
      expect.objectContaining({
        timeoutMs: SANDBOX_TIMEOUT_MS,
        envs: COMMAND_ENVS,
        allowInternetAccess: false,
        metadata: expect.objectContaining({ taskId: "task", chain: "chain" }),
        lifecycle: { onTimeout: "pause", autoResume: false },
      }),
    );
  });

  it("bills the time a sandbox ran at the video template's size", async () => {
    vi.useFakeTimers({ now: 0 });
    stubWorkspaceCommands();
    vi.spyOn(Sandbox, "create").mockResolvedValue(fakeSandbox());

    const { task, incrementCost } = billedTask();
    const workspace = await SandboxServices.open("task");

    vi.advanceTimersByTime(90_000);
    await SandboxServices.close(workspace, task);

    expect(incrementCost).toHaveBeenCalledWith(
      sandboxCostCents(90, SANDBOX_VCPUS, SANDBOX_MEMORY_MIB / 1024),
    );
  });

  it("lets a follow-up take over a sandbox kept for days, within the week video keeps them", async () => {
    stubWorkspaceCommands();

    vi.spyOn(WorkspaceCommands, "list").mockResolvedValue([
      {
        sandboxId: "first",
        metadata: {},
        startedAt: new Date(Date.now() - 3 * 24 * 60 * 60_000),
      },
    ] as unknown as SandboxInfo[]);

    vi.spyOn(WorkspaceCommands, "connect").mockImplementation(async (id) =>
      fakeSandbox(id),
    );

    vi.spyOn(WorkspaceCommands, "rename").mockResolvedValue(undefined);
    vi.spyOn(WorkspaceCommands, "setTimeout").mockResolvedValue(undefined);

    const emptyDir = vi
      .spyOn(WorkspaceCommands, "emptyDir")
      .mockResolvedValue(undefined);

    const { workspace, origin } = await SandboxServices.forTask(
      chainedTask("second", "first"),
      "first",
    );

    expect(origin).toBe("adopted");
    expect(workspace.sandbox.sandboxId).toBe("first");
    expect(emptyDir).toHaveBeenCalledWith(workspace.sandbox, OUTPUTS_DIR);
  });

  it("shuts down the kept sandboxes past their week, including those kept before they carried a workbench tag", async () => {
    const stale = new Date(Date.now() - KEPT_FOR_MS - 1000);
    const fresh = new Date(Date.now() - KEPT_FOR_MS + 60_000);

    const tagged = {
      ...UNTAGGED_KEPT_METADATA,
      workbench: sandboxTemplate().name,
    };

    pausedSandboxes([
      { sandboxId: "tagged", metadata: tagged, startedAt: stale },
      {
        sandboxId: "untagged",
        metadata: UNTAGGED_KEPT_METADATA,
        startedAt: stale,
      },
      {
        sandboxId: "fresh",
        metadata: UNTAGGED_KEPT_METADATA,
        startedAt: fresh,
      },
    ] as unknown as SandboxInfo[]);

    const kill = vi
      .spyOn(WorkspaceCommands, "killById")
      .mockResolvedValue(undefined);

    expect(await SandboxServices.sweepKept()).toBe(2);

    expect(kill.mock.calls.map(([id]) => id).toSorted()).toEqual([
      "tagged",
      "untagged",
    ]);
  });
});

describe("sandbox commands", () => {
  it("rounds a fractional timeout up to whole milliseconds, which E2B's deadline header requires", async () => {
    const run = vi
      .fn()
      .mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });

    const sandbox = { commands: { run } } as unknown as Sandbox;

    await SandboxCommands.run(
      sandbox,
      "true",
      120_999.00000000001,
      new AbortController().signal,
    );

    expect(run).toHaveBeenCalledWith(
      "true",
      expect.objectContaining({ timeoutMs: 121_000 }),
    );
  });
});

describe("sandbox template", () => {
  it("tags the template with a hash of its build, under the configured name", async () => {
    const tag = await templateTag();

    vi.stubEnv("E2B_TEMPLATE", "staging-video");

    expect(tag).toMatch(new RegExp(`^[0-9a-f]{${TEMPLATE_TAG_LENGTH}}$`));
    expect(await templateName()).toBe(`staging-video:${tag}`);
  });

  it("builds the template only when E2B doesn't have that build yet, recording its tag either way", async () => {
    const name = await templateName();
    const tag = await templateTag();

    const build = vi
      .spyOn(TemplateCommands, "build")
      .mockResolvedValue(undefined);

    const record = vi
      .spyOn(TemplateCommands, "recordBuiltTag")
      .mockResolvedValue(undefined);

    const getTags = vi.spyOn(Template, "getTags");

    getTags.mockResolvedValueOnce([
      { tag, buildId: "b1", createdAt: new Date() },
    ]);

    expect(await SandboxServices.buildTemplate()).toEqual({
      name,
      built: false,
    });

    expect(build).not.toHaveBeenCalled();

    getTags.mockResolvedValueOnce([
      { tag: "older", buildId: "b0", createdAt: new Date() },
    ]);

    expect(await SandboxServices.buildTemplate()).toEqual({
      name,
      built: true,
    });

    expect(build).toHaveBeenCalledWith(sandboxTemplate(), name);

    expect(record.mock.calls).toEqual([
      [TEMPLATE_DIR, tag],
      [TEMPLATE_DIR, tag],
    ]);
  });

  testBuiltTag("video", TEMPLATE_DIR, templateTag);
});

const studioScript = (name: string) =>
  readFile(`${TEMPLATE_DIR}studio/${name}`, "utf8");

describe("studio toolbox", () => {
  it("uploads only helper files that exist", async () => {
    await expect(
      Promise.all(HELPER_FILES.map((path) => access(`${TEMPLATE_DIR}${path}`))),
    ).resolves.toHaveLength(HELPER_FILES.length);
  });

  it("uploads every studio script", async () => {
    const imports = (await studioScript("vid.py")).matchAll(
      /^(?:import|from) (\w+)/gm,
    );

    const modules = [...imports]
      .map(([, module]) => `studio/${module}.py`)
      .filter((path) => path !== "studio/sys.py");

    const local = modules.filter(
      (path) =>
        !["argparse", "pathlib"].some(
          (standard) => path === `studio/${standard}.py`,
        ),
    );

    expect(HELPER_FILES).toEqual(
      expect.arrayContaining([...local, "studio/vid.py", "studio/probe.mjs"]),
    );
  });

  it("installs the studio where its scripts look for it", async () => {
    const common = await studioScript("common.py");
    const dockerfile = Template.toDockerfile(SANDBOX_TEMPLATE);

    expect(common).toContain(`"VID_HOME", "${WORKSPACE_DIR}"`);
    expect(common).toContain(`"VID_STUDIO", "${STUDIO_DIR}"`);
    expect(common).toContain(`"HYPERFRAMES_ROOT", "${HYPERFRAMES_ROOT}"`);
    expect(common).toContain(`"VID_FFMPEG_SKILL", "${FFMPEG_SKILL_DIR}"`);
    expect(dockerfile).toContain(`exec python ${WORKSPACE_DIR}/studio/vid.py`);
  });

  it("runs HyperFrames in the sandbox with the switches the template build ran it with", async () => {
    const common = await studioScript("common.py");

    for (const [name, value] of Object.entries(HYPERFRAMES_ENV))
      expect(common).toContain(`"${name}": "${value}"`);
  });

  it("masters the assembled edit to the loudness the agent reports against", async () => {
    const assemble = await studioScript("assemble.py");

    expect(assemble).toContain(`TARGET_LUFS = ${TARGET_LOUDNESS_LUFS}`);
    expect(assemble).toContain(`TRUE_PEAK_DBTP = ${TRUE_PEAK_DBTP}`);
  });

  it("names each studio font once, from a package pinned to a version", () => {
    const families = STUDIO_FONTS.map(({ family }) => family);

    expect(new Set(families).size).toBe(families.length);

    for (const font of STUDIO_FONTS)
      expect(font.package).toMatch(
        /^@fontsource(-variable)?\/[a-z0-9-]+@\d+\.\d+\.\d+$/,
      );
  });
});

const deliveringTask = () => {
  const deliver = vi.fn<IncomingTask["deliver"]>().mockResolvedValue(undefined);
  const step = constructFakeStep([]);

  return { task: { deliver, step } as unknown as IncomingTask, deliver };
};

describe("video delivery", () => {
  const workspace = {
    sandbox: fakeSandbox(),
    runningSince: 0,
    billedSeconds: 0,
  };

  it("streams the video from the sandbox to the requester, keyed by its name", async () => {
    const video = new ReadableStream<Uint8Array>();
    const { task, deliver } = deliveringTask();

    vi.spyOn(SandboxCommands, "size").mockResolvedValue(MAX_VIDEO_BYTES);
    vi.spyOn(SandboxCommands, "readStream").mockResolvedValue(video);
    const readBlob = vi.spyOn(SandboxCommands, "readBlob");

    await SandboxServices.deliverVideo(
      workspace,
      "edited.mp4",
      "edited.mp4",
      task,
    );

    const [delivered] = deliver.mock.calls[0]!;

    expect(delivered).toMatchObject({
      content: video,
      options: { name: "edited.mp4", mimeType: "video/mp4", key: "edited.mp4" },
    });

    expect(readBlob).not.toHaveBeenCalled();
  });

  it("refuses a video over the artifact limit before streaming any of it", async () => {
    const { task, deliver } = deliveringTask();

    vi.spyOn(SandboxCommands, "size").mockResolvedValue(MAX_VIDEO_BYTES + 1);
    const readStream = vi.spyOn(SandboxCommands, "readStream");

    await expect(
      SandboxServices.deliverVideo(workspace, "edited.mp4", "edited.mp4", task),
    ).rejects.toThrow("over the 5368709120 byte artifact limit");

    expect(readStream).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });
});

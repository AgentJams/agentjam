import {
  startClock,
  TEMPLATE_TAG_LENGTH,
  TemplateServices,
  WorkspaceCommands,
  type ToolboxContext,
} from "@agentjam/lib-harness";
import { stubSandbox, testBuiltTag } from "@agentjam/lib-testing";
import { Sandbox, Template } from "e2b";
import { appendFile, cp, mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  JQ_SHA256,
  OBS_DIR,
  OBS_FILES,
  PYTHON_PACKAGES,
  SANDBOX_MEMORY_MIB,
  SANDBOX_VCPUS,
  TEMPLATE_DIR,
  WORKSPACE_LAYOUT,
} from "../src/sandbox/constants.js";
import { SandboxServices } from "../src/sandbox/services.js";
import { SANDBOX_TEMPLATE } from "../src/sandbox/template.js";
import { ToolboxServices } from "../src/toolbox/services.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

const toolContext = (
  workspace: ToolboxContext["workspace"],
): ToolboxContext => ({
  workspace,
  signal: new AbortController().signal,
  clock: startClock(
    {
      targetMs: 60_000,
      ceilingMs: 120_000,
      maxCents: 100,
      pricedAt: "gpt-6-luna",
    },
    "gpt-6-luna",
  ),
  steps: { used: 1, max: 10 },
  skills: [],
  read: [],
  scope: undefined,
  closingTool: "finish",
});

const callOptions = { toolCallId: "call-1", messages: [], context: undefined };

describe("the evidence sandbox's template", () => {
  it("pins every tool it installs and copies every obs file", async () => {
    const definition = await Template.toJSON(SANDBOX_TEMPLATE, false);

    PYTHON_PACKAGES.forEach((pinned) => {
      expect(pinned).toMatch(/^[a-z0-9-]+==\d+\.\d+\.\d+$/);
      expect(definition).toContain(pinned);
    });

    expect(definition).toContain(JQ_SHA256);

    OBS_FILES.forEach((file) => expect(definition).toContain(`obs/${file}`));

    expect(definition).toContain(`${OBS_DIR}/`);
  });

  it("lists exactly the obs files the template directory holds", async () => {
    const files = await readdir(`${TEMPLATE_DIR}obs`);

    expect(files.filter((file) => file.endsWith(".py")).toSorted()).toEqual(
      OBS_FILES.toSorted(),
    );
  });

  it("tags a build with the obs files' contents, so changing one asks for a new build", async () => {
    const copy = await mkdtemp(join(tmpdir(), "factory-template-"));
    const tag = await SandboxServices.templateTag();

    const template = {
      name: "agentjam-factory",
      definition: SANDBOX_TEMPLATE,
      cpuCount: SANDBOX_VCPUS,
      memoryMB: SANDBOX_MEMORY_MIB,
      directory: copy,
    };

    await cp(TEMPLATE_DIR, copy, { recursive: true });

    expect(tag).toHaveLength(TEMPLATE_TAG_LENGTH);

    expect(await SandboxServices.templateName()).toMatch(
      /^agentjam-factory:[0-9a-f]{12}$/,
    );

    expect(await TemplateServices.tag(template)).toBe(tag);

    await appendFile(join(copy, "obs", "chart.py"), "# changed\n");

    expect(await TemplateServices.tag(template)).not.toBe(tag);
  });

  testBuiltTag("factory", TEMPLATE_DIR, () => SandboxServices.templateTag());

  it("ships the template with the agent", async () => {
    const manifest = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    );

    expect(manifest.files).toEqual(expect.arrayContaining(["template"]));
    expect(manifest.scripts["template:build"]).toBe("tsx template/build.ts");
  });
});

describe("the evidence sandbox", () => {
  it("opens offline", async () => {
    const create = vi
      .spyOn(WorkspaceCommands, "create")
      .mockResolvedValue(
        new Sandbox({ sandboxId: "fake", envdVersion: "0.0.0" }),
      );

    vi.spyOn(WorkspaceCommands, "makeDir").mockResolvedValue(undefined);

    await SandboxServices.open("task-1");

    expect(create).toHaveBeenCalledWith(
      await SandboxServices.templateName(),
      { taskId: "task-1" },
      expect.any(Object),
      expect.any(Number),
      undefined,
      false,
      undefined,
    );
  });

  it("runs the model's commands in the case directory, and shows it the charts obs prints", async () => {
    const sandbox = stubSandbox();
    const chart = `${WORKSPACE_LAYOUT.project}/evidence/charts/latency.png`;

    sandbox.files.set(chart, PNG);

    sandbox.on(/^obs chart/, () => ({
      output: "view: evidence/charts/latency.png",
    }));

    const shell = vi.mocked(WorkspaceCommands.shell);
    const tools = ToolboxServices.tools(toolContext(sandbox.workspace));

    const output = await tools.bash.execute!(
      {
        command: "obs chart --metric evidence/metrics/latency.csv",
        timeoutSeconds: null,
      },
      callOptions,
    );

    expect(shell.mock.calls[0]?.[2]).toBe(WORKSPACE_LAYOUT.project);

    expect(output).toMatchObject({
      images: [{ data: PNG, mediaType: "image/png" }],
    });

    expect(tools.bash.description).toContain("The sandbox is offline");
  });

  it("keeps the model's writes inside the case directory", async () => {
    const sandbox = stubSandbox();
    const tools = ToolboxServices.tools(toolContext(sandbox.workspace));

    await tools.write.execute!(
      { path: "evidence/hypotheses.json", content: "{}" },
      callOptions,
    );

    const refused = await tools.write.execute!(
      { path: "/opt/obs/obs.py", content: "print('hi')" },
      callOptions,
    );

    expect([...sandbox.files.keys()]).toEqual([
      `${WORKSPACE_LAYOUT.project}/evidence/hypotheses.json`,
    ]);

    expect(refused).toMatchObject({
      message: expect.stringContaining("is outside the project"),
    });
  });
});

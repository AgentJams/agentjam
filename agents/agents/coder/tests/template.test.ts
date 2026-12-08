import { TEMPLATE_TAG_LENGTH, TemplateServices } from "@agentjam/lib-harness";
import { testBuiltTag } from "@agentjam/lib-testing";
import type * as E2b from "e2b";
import { Sandbox, SandboxError, Template } from "e2b";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AST_GREP_PACKAGE,
  DEV_DIRECTORY,
  EXTENSION_DIRECTORY,
  FFMPEG_BUILD,
  FFMPEG_RELEASE,
  FFMPEG_SHA256,
  GATE_EXTENSION_PATH,
  GITLEAKS_SHA256,
  GITLEAKS_VERSION,
  MISE_SHA256,
  MISE_VERSION,
  PI_PACKAGE,
  PLAYWRIGHT_VERSION,
  SEMGREP_VERSION,
  TEMPLATE_DIRECTORY,
  TEMPLATE_NAME,
  UV_VERSION,
} from "../src/sandbox/constants.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import {
  CODER_TEMPLATE,
  isTemplateBuilt,
  requireBuiltTemplate,
  SANDBOX_TEMPLATE,
  TEMPLATE_RESOURCES,
  templateName,
  templateTag,
} from "../src/sandbox/template.js";
import { BOOT_OPTIONS, fakeRemote } from "./fakes.js";

vi.mock("e2b", async (importOriginal) => {
  const actual = await importOriginal<typeof E2b>();

  return { ...actual, Sandbox: { create: vi.fn() } };
});

let copy: string;

const tagFor = (directory: string) =>
  TemplateServices.tag({ ...CODER_TEMPLATE, directory });

const builtAt = (tag: string) => ({
  tag,
  buildId: "build-1",
  createdAt: new Date(0),
});

beforeEach(() => {
  vi.resetAllMocks();

  copy = mkdtempSync(path.join(tmpdir(), "coder-template-"));
  cpSync(TEMPLATE_DIRECTORY, copy, { recursive: true });
});

afterEach(() => {
  rmSync(copy, { recursive: true, force: true });
});

describe("the sandbox template", () => {
  it("installs each tool at a pinned version and bakes in dev", async () => {
    const definition = await Template.toJSON(SANDBOX_TEMPLATE, false);

    for (const pinned of [
      PI_PACKAGE,
      AST_GREP_PACKAGE,
      `uv/${UV_VERSION}/install.sh`,
      `semgrep==${SEMGREP_VERSION}`,
      `playwright==${PLAYWRIGHT_VERSION}`,
      `gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz`,
      GITLEAKS_SHA256,
      `mise-v${MISE_VERSION}-linux-x64`,
      MISE_SHA256,
      `download/${FFMPEG_BUILD}/${FFMPEG_RELEASE}.tar.xz`,
      FFMPEG_SHA256,
      `${FFMPEG_RELEASE}/bin/ffmpeg ${FFMPEG_RELEASE}/bin/ffprobe`,
      "playwright install --with-deps chromium ffmpeg",
      "jq",
      "fd-find",
      `${DEV_DIRECTORY}/`,
      `${EXTENSION_DIRECTORY}/`,
      `test -f ${GATE_EXTENSION_PATH}`,
    ]) {
      expect(definition).toContain(pinned);
    }

    expect(TEMPLATE_RESOURCES).toEqual({ cpuCount: 4, memoryMB: 8192 });
  });

  it("is tagged by what it installs and the files it bakes in", async () => {
    const tag = await templateTag();

    expect(tag).toMatch(new RegExp(`^[0-9a-f]{${TEMPLATE_TAG_LENGTH}}$`));
    expect(await templateName()).toBe(`${TEMPLATE_NAME}:${tag}`);
    expect(await tagFor(copy)).toBe(tag);

    mkdirSync(path.join(copy, "dev", "devlib", "__pycache__"), {
      recursive: true,
    });

    writeFileSync(
      path.join(copy, "dev", "devlib", "__pycache__", "check.pyc"),
      "bytecode",
    );

    expect(await tagFor(copy)).toBe(tag);

    writeFileSync(
      path.join(copy, "dev", "devlib", "check.py"),
      "CHECK_KINDS = ()\n",
    );

    const changed = await tagFor(copy);

    expect(changed).not.toBe(tag);

    writeFileSync(path.join(copy, "dev", "extra.py"), "EXTRA = 1\n");

    expect(await tagFor(copy)).not.toBe(changed);
  });

  testBuiltTag("coder", TEMPLATE_DIRECTORY, templateTag);
});

describe("CodingSandbox.boot", () => {
  it("boots from the template build this code is tagged with", async () => {
    vi.mocked(Sandbox.create).mockResolvedValue(
      fakeRemote() as unknown as Sandbox,
    );

    const sandbox = await CodingSandbox.boot(BOOT_OPTIONS);

    const templates = vi
      .mocked(Sandbox.create)
      .mock.calls.map(([template]) => template);

    expect(templates).toEqual([await templateName()]);
    expect(sandbox.template).toBe(await templateTag());
    expect(sandbox.checkpoint.template).toBe(await templateTag());
  });

  it("tags the sandbox with its task and repository, so E2B's dashboard finds it by either", async () => {
    vi.mocked(Sandbox.create).mockResolvedValue(
      fakeRemote() as unknown as Sandbox,
    );

    await CodingSandbox.boot(BOOT_OPTIONS);

    expect(Sandbox.create).toHaveBeenCalledWith(
      await templateName(),
      expect.objectContaining({
        metadata: expect.objectContaining({
          taskId: "task-1",
          repository: BOOT_OPTIONS.repository,
        }),
      }),
    );
  });

  it("pauses the sandbox at its timeout and labels it for its chain's follow-ups to adopt", async () => {
    vi.mocked(Sandbox.create).mockResolvedValue(
      fakeRemote() as unknown as Sandbox,
    );

    await CodingSandbox.boot(BOOT_OPTIONS);

    expect(Sandbox.create).toHaveBeenCalledWith(
      await templateName(),
      expect.objectContaining({
        lifecycle: { onTimeout: "pause", autoResume: false },
        metadata: expect.objectContaining({
          keepable: "true",
          workbench: TEMPLATE_NAME,
          chain: BOOT_OPTIONS.chain,
          template: await templateTag(),
        }),
      }),
    );
  });

  it("labels sandboxes that reach different networks apart, so neither adopts the other", async () => {
    vi.mocked(Sandbox.create).mockResolvedValue(
      fakeRemote() as unknown as Sandbox,
    );

    await CodingSandbox.boot(BOOT_OPTIONS);
    await CodingSandbox.boot({ ...BOOT_OPTIONS, model: "gpt-6.1-sol" });

    await CodingSandbox.boot({
      ...BOOT_OPTIONS,
      secrets: [
        {
          host: "npm.pkg.github.com",
          header: "authorization",
          prefix: "Bearer ",
          secretName: "npm-token",
        },
      ],
    });

    const networks = vi
      .mocked(Sandbox.create)
      .mock.calls.map(([, options]) => options?.metadata?.network);

    expect(new Set(networks).size).toBe(3);
  });

  it("falls back to the template when the snapshot can't boot", async () => {
    vi.mocked(Sandbox.create)
      .mockRejectedValueOnce(new Error("The snapshot is gone"))
      .mockResolvedValueOnce(fakeRemote() as unknown as Sandbox);

    const sandbox = await CodingSandbox.boot({
      ...BOOT_OPTIONS,
      snapshotId: "snapshot-1",
    });

    const templates = vi
      .mocked(Sandbox.create)
      .mock.calls.map(([template]) => template);

    expect(templates).toEqual(["snapshot-1", await templateName()]);
    expect(sandbox.fromSnapshot).toBe(false);
  });

  it("says how to build the template when its build doesn't exist", async () => {
    const missing = Object.assign(new SandboxError("template not found"), {
      statusCode: 404,
    });

    vi.mocked(Sandbox.create).mockRejectedValue(missing);

    await expect(CodingSandbox.boot(BOOT_OPTIONS)).rejects.toThrow(
      `The sandbox template ${await templateName()} isn't built yet; build it with pnpm --filter agentjam-coder template:build`,
    );
  });
});

describe("the template check at boot", () => {
  it("lets the agent start when E2B has the template at this code's tag", async () => {
    const getTags = vi
      .spyOn(Template, "getTags")
      .mockResolvedValue([
        builtAt("an-older-tag"),
        builtAt(await templateTag()),
      ]);

    await expect(isTemplateBuilt()).resolves.toBe(true);
    await expect(requireBuiltTemplate()).resolves.toBeUndefined();
    expect(getTags).toHaveBeenCalledWith(TEMPLATE_NAME);
  });

  it("stops the agent, naming the build command, when only other tags are built", async () => {
    vi.spyOn(Template, "getTags").mockResolvedValue([builtAt("an-older-tag")]);

    await expect(isTemplateBuilt()).resolves.toBe(false);

    await expect(requireBuiltTemplate()).rejects.toThrow(
      `The sandbox template ${await templateName()} isn't built, so no task could start a sandbox. ` +
        "Build it with `pnpm --filter agentjam-coder template:build`, then start the agent again.",
    );
  });

  it("stops the agent the same way when the template was never built at all", async () => {
    vi.spyOn(Template, "getTags").mockRejectedValue(
      Object.assign(new SandboxError("template not found"), {
        statusCode: 404,
      }),
    );

    await expect(requireBuiltTemplate()).rejects.toThrow(
      "pnpm --filter agentjam-coder template:build",
    );
  });

  it("stops the agent when E2B can't be asked, without claiming the template is missing", async () => {
    vi.spyOn(Template, "getTags").mockRejectedValue(
      new Error("401: Invalid API key"),
    );

    const failure = await requireBuiltTemplate().catch(
      (error: Error) => error.message,
    );

    expect(failure).toBe(
      `Couldn't check that the sandbox template ${await templateName()} is built: 401: Invalid API key`,
    );

    expect(failure).not.toContain("template:build");
  });
});

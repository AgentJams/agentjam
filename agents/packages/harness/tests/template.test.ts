import { Template } from "e2b";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TemplateCommands } from "../src/template/commands.js";
import {
  BUILT_TAG_FILE,
  TEMPLATE_TAG_LENGTH,
} from "../src/template/constants.js";
import { TemplateServices } from "../src/template/services.js";
import type { SandboxTemplate } from "../src/template/types.js";

let directory: string;

const writeTemplateFile = async (path: string, text: string) => {
  await mkdir(dirname(join(directory, path)), { recursive: true });
  await writeFile(join(directory, path), text);
};

const copying = (name = "agentjam-test"): SandboxTemplate => ({
  name,
  definition: Template({ fileContextPath: directory })
    .fromImage("ubuntu:24.04")
    .copy("cli", "/opt/cli/", { user: "root" })
    .copy("config.json", "/etc/cli/", { user: "root" }),
  cpuCount: 2,
  memoryMB: 2048,
  directory,
});

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "template-"));

  await writeTemplateFile("cli/main.py", "print('ok')\n");
  await writeTemplateFile("cli/lib/util.py", "VALUE = 1\n");
  await writeTemplateFile("config.json", "{}\n");
  await writeTemplateFile("notes.md", "Not copied\n");
});

afterEach(async () => {
  await rm(directory, { recursive: true });
});

describe("template tag", () => {
  it("tags a template that copies no files by its definition and size alone", async () => {
    const definition = Template()
      .fromImage("ubuntu:24.04")
      .aptInstall(["ripgrep"]);

    const template = {
      name: "agentjam-test",
      definition,
      cpuCount: 4,
      memoryMB: 4096,
      directory,
    };

    const expected = createHash("sha256")
      .update(
        JSON.stringify({
          definition: await Template.toJSON(definition, false),
          cpuCount: 4,
          memoryMB: 4096,
        }),
      )
      .digest("hex")
      .slice(0, TEMPLATE_TAG_LENGTH);

    expect(await TemplateServices.tag(template)).toBe(expected);

    expect(await TemplateServices.name(template)).toBe(
      `agentjam-test:${expected}`,
    );
  });

  it("changes when a file the template copies changes, and only then", async () => {
    const tag = await TemplateServices.tag(copying());

    expect(tag).toMatch(new RegExp(`^[0-9a-f]{${TEMPLATE_TAG_LENGTH}}$`));

    await writeTemplateFile("notes.md", "Still not copied\n");
    await writeTemplateFile("cli/__pycache__/main.cpython-312.pyc", "bytecode");
    await writeTemplateFile("cli/lib/util.pyc", "bytecode");

    expect(await TemplateServices.tag(copying())).toBe(tag);

    await writeTemplateFile("cli/lib/util.py", "VALUE = 2\n");

    const edited = await TemplateServices.tag(copying());

    await writeTemplateFile("cli/lib/extra.py", "EXTRA = 1\n");

    const added = await TemplateServices.tag(copying());

    await writeTemplateFile("config.json", '{"debug": true}\n');

    expect(
      new Set([tag, edited, added, await TemplateServices.tag(copying())]).size,
    ).toBe(4);
  });

  it("changes with the sandbox's size", async () => {
    expect(
      await TemplateServices.tag({ ...copying(), memoryMB: 4096 }),
    ).not.toBe(await TemplateServices.tag(copying()));
  });

  it("fails when a path the template copies is missing", async () => {
    await rm(join(directory, "config.json"));

    await expect(TemplateServices.tag(copying())).rejects.toThrow(
      "config.json",
    );
  });
});

describe("template build", () => {
  it("builds the template only when E2B doesn't have that build yet, recording its tag either way", async () => {
    const template = copying();
    const name = await TemplateServices.name(template);
    const tag = await TemplateServices.tag(template);

    const build = vi
      .spyOn(TemplateCommands, "build")
      .mockResolvedValue(undefined);

    const getTags = vi.spyOn(Template, "getTags");

    getTags.mockResolvedValueOnce([
      { tag, buildId: "b1", createdAt: new Date() },
    ]);

    expect(await TemplateCommands.builtTag(directory)).toBeUndefined();

    expect(await TemplateServices.build(template)).toEqual({
      name,
      built: false,
    });

    expect(build).not.toHaveBeenCalled();

    expect(await readFile(join(directory, BUILT_TAG_FILE), "utf8")).toBe(
      `${tag}\n`,
    );

    await writeTemplateFile(BUILT_TAG_FILE, "older\n");

    getTags.mockResolvedValueOnce([
      { tag: "older", buildId: "b0", createdAt: new Date() },
    ]);

    expect(await TemplateServices.build(template)).toEqual({
      name,
      built: true,
    });

    expect(build).toHaveBeenCalledWith(template, name);
    expect(await TemplateCommands.builtTag(directory)).toBe(tag);
  });

  it("leaves the recorded tag out of the tag, even when the template copies its whole directory", async () => {
    const template = {
      ...copying(),
      definition: Template({ fileContextPath: directory })
        .fromImage("ubuntu:24.04")
        .copy(".", "/opt/all/"),
    };

    const tag = await TemplateServices.tag(template);

    await TemplateCommands.recordBuiltTag(directory, tag);

    expect(await TemplateServices.tag(template)).toBe(tag);
  });
});

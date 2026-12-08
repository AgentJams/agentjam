import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SandboxCommands } from "../../src/sandbox/commands.js";
import { SandboxServices } from "../../src/sandbox/services.js";
import type { Workspace } from "../../src/sandbox/types.js";
import { workspacePath } from "../../src/sandbox/utils.js";
import { STYLE_PACKS } from "../../src/style/constants.js";

const FONTS_FILE = "fonts.json";
const COMMAND_TIMEOUT_MS = 5 * 60_000;

describe("the sandbox template", () => {
  const signal = new AbortController().signal;
  let workspace: Workspace;

  const run = async (command: string) => {
    const { exitCode, output } = await SandboxCommands.run(
      workspace.sandbox,
      command,
      COMMAND_TIMEOUT_MS,
      signal,
    );

    expect(exitCode, output).toBe(0);
  };

  beforeAll(async () => {
    workspace = await SandboxServices.open("live-template");

    await SandboxServices.uploadHelpers(workspace);
  });

  afterAll(async () => {
    await SandboxServices.close(workspace, { incrementCost: () => {} });
  });

  it("installs every art style's font, so Manim never falls back from one", async () => {
    await run(
      `python -c "import json, manimpango; print(json.dumps(manimpango.list_fonts()))" > ${FONTS_FILE}`,
    );

    const installed: string[] = JSON.parse(
      await SandboxCommands.readText(
        workspace.sandbox,
        workspacePath(FONTS_FILE),
      ),
    );

    const fonts = Object.values(STYLE_PACKS).flatMap(({ font }) =>
      font === null ? [] : [font],
    );

    expect(fonts.filter((font) => !installed.includes(font))).toEqual([]);
  });
});

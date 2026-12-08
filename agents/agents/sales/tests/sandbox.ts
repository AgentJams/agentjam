import type { FakeSandbox } from "@agentjam/lib-testing";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { CLI_SOURCE_DIR } from "../src/leads/constants.js";
import { PROJECT_DIR } from "../src/sandbox/constants.js";
import { PYTHON } from "./cli.js";
import type { LocalSandbox } from "./types.js";

export const projectPath = (path: string) => `${PROJECT_DIR}/${path}`;

export const jsonl = (rows: object[]) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");

export const sandboxText = (sandbox: FakeSandbox, path: string) => {
  const file = sandbox.files.get(projectPath(path));

  return file === undefined || typeof file === "string"
    ? file
    : new TextDecoder().decode(file);
};

export const sandboxRows = <Row = Record<string, unknown>>(
  sandbox: FakeSandbox,
  path: string,
): Row[] =>
  (sandboxText(sandbox, path) ?? "")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Row);

const projectFiles = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? projectFiles(join(directory, entry.name))
      : [join(directory, entry.name)],
  );

/**
 * Makes a fake sandbox run its `leads` commands for real: the project's files are written to a
 * temporary directory, the command runs there with the agent's own CLI, and what it wrote is read back.
 *
 * Precondition: the scripts come from the test itself, since they run on this machine.
 *
 * @param sandbox The fake sandbox from `stubSandbox()`.
 * @return The directory the commands run in.
 */
export const runLeadsForReal = (sandbox: FakeSandbox): LocalSandbox => {
  const project = mkdtempSync(join(tmpdir(), "sandbox-"));
  const bin = mkdtempSync(join(tmpdir(), "sandbox-bin-"));

  writeFileSync(
    join(bin, "leads"),
    `#!/bin/sh\nexec ${PYTHON} ${CLI_SOURCE_DIR}leads.py "$@"\n`,
  );

  chmodSync(join(bin, "leads"), 0o755);

  sandbox.on(/\bleads /, (script) => {
    sandbox.files.forEach((data, path) => {
      if (!path.startsWith(`${PROJECT_DIR}/`)) return;

      const local = join(project, relative(PROJECT_DIR, path));

      mkdirSync(dirname(local), { recursive: true });
      writeFileSync(local, data);
    });

    const { status, stdout, stderr } = spawnSync("bash", ["-c", script], {
      cwd: project,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        LEADS_PROJECT: project,
        PYTHONDONTWRITEBYTECODE: "1",
      },
    });

    projectFiles(project).forEach((local) => {
      sandbox.files.set(
        projectPath(relative(project, local)),
        new Uint8Array(readFileSync(local)),
      );
    });

    return { exitCode: status ?? -1, output: `${stdout}\n${stderr}` };
  });

  return { project };
};

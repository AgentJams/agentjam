import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_SOURCE_DIR } from "../src/leads/constants.js";
import type { CliOutcome } from "./types.js";

export const FIXTURES_DIR = fileURLToPath(
  new URL("./fixtures/", import.meta.url),
);

// INVARIANT: the CLI's tests run on whichever Python this names, so DuckDB cases run where it has DuckDB.
export const PYTHON = process.env.LEADS_PYTHON || "python3";

const runs = (code: string) =>
  spawnSync(PYTHON, ["-c", code], { stdio: "ignore" }).status === 0;

export const HAS_PYTHON = runs(
  "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)",
);

export const HAS_DUCKDB = HAS_PYTHON && runs("import duckdb");
export const HAS_OPENPYXL = HAS_PYTHON && runs("import openpyxl");

export const createProject = (fixtures: Record<string, string> = {}) => {
  const project = mkdtempSync(join(tmpdir(), "leads-"));

  Object.entries(fixtures).forEach(([fixture, path]) => {
    mkdirSync(dirname(join(project, path)), { recursive: true });

    cpSync(join(FIXTURES_DIR, fixture), join(project, path), {
      recursive: true,
    });
  });

  return project;
};

export const writeProjectFile = (
  project: string,
  path: string,
  text: string,
) => {
  mkdirSync(dirname(join(project, path)), { recursive: true });
  writeFileSync(join(project, path), text);
};

export const runLeads = (project: string, ...args: string[]): CliOutcome => {
  const { status, stdout, stderr } = spawnSync(
    PYTHON,
    [`${CLI_SOURCE_DIR}leads.py`, ...args],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        LEADS_PROJECT: project,
        PYTHONDONTWRITEBYTECODE: "1",
      },
    },
  );

  return { exitCode: status ?? -1, output: `${stdout}${stderr}` };
};

export const readProjectRows = <Row = Record<string, unknown>>(
  project: string,
  path: string,
): Row[] =>
  readFileSync(join(project, path), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Row);

export const readSheet = (path: string): string[][] => {
  const code =
    "import json, sys; from sheets import read_xlsx; print(json.dumps(read_xlsx(sys.argv[1])))";

  const { stdout } = spawnSync(PYTHON, ["-c", code, path], {
    encoding: "utf8",
    env: {
      ...process.env,
      PYTHONPATH: CLI_SOURCE_DIR,
      PYTHONDONTWRITEBYTECODE: "1",
    },
  });

  return JSON.parse(stdout) as string[][];
};

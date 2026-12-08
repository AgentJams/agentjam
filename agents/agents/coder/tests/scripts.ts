import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scratchEnvironment } from "./environment.js";

export const DEV_DIRECTORY = fileURLToPath(
  new URL("../template/dev/", import.meta.url),
);

const runs = (program: string | undefined, args: string[]) =>
  program !== undefined &&
  spawnSync(program, args, { stdio: "ignore" }).status === 0;

export const HAS_PYTHON =
  runs("python3", ["-c", "import tomllib"]) && runs("git", ["--version"]);

export const HAS_GNU_FIND = runs("find", [
  "/",
  "-maxdepth",
  "0",
  "-printf",
  "",
]);

export const GITLEAKS = process.env.DEV_GITLEAKS ?? "gitleaks";
export const HAS_GITLEAKS = HAS_PYTHON && runs(GITLEAKS, ["version"]);

export const SEMGREP = process.env.DEV_SEMGREP ?? "semgrep";
export const HAS_SEMGREP = HAS_PYTHON && runs(SEMGREP, ["--version"]);

export const PLAYWRIGHT_PYTHON = process.env.DEV_PLAYWRIGHT_PYTHON ?? "python3";

export const HAS_PLAYWRIGHT =
  HAS_PYTHON &&
  runs(PLAYWRIGHT_PYTHON, [
    "-c",
    "from playwright.sync_api import sync_playwright\nwith sync_playwright() as p: p.chromium.launch().close()",
  ]);

const git = (repository: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd: repository,
    encoding: "utf8",
    env: scratchEnvironment(),
  }).trim();

export const writeTree = (directory: string, files: Record<string, string>) => {
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    writeFileSync(path.join(directory, name), contents);
  }
};

export const workspace = (files: Record<string, string>) => {
  const root = mkdtempSync(path.join(tmpdir(), "coder-dev-"));
  const repository = path.join(root, "repo");
  const task = path.join(root, "task");

  mkdirSync(task);
  writeTree(repository, files);
  git(repository, "init", "--quiet", "--initial-branch", "main");
  git(repository, "config", "user.email", "coder@example.com");
  git(repository, "config", "user.name", "Coder");
  git(repository, "add", "--all");
  git(repository, "commit", "--quiet", "--message", "Base");

  const baseSha = git(repository, "rev-parse", "HEAD");

  writeFileSync(path.join(task, "task.json"), JSON.stringify({ baseSha }));

  return { root, repository, task, baseSha };
};

export type Workspace = ReturnType<typeof workspace>;

export const configureGit = (
  { repository }: Workspace,
  key: string,
  value: string,
) => git(repository, "config", key, value);

export const devEnvironment = (
  { task }: Workspace,
  extra: Record<string, string> = {},
) => ({
  ...scratchEnvironment(),
  PYTHONDONTWRITEBYTECODE: "1",
  DEV_TASK_DIR: task,
  DEV_GITLEAKS: GITLEAKS,
  DEV_SEMGREP: SEMGREP,
  DEV_PLAYWRIGHT_PYTHON: PLAYWRIGHT_PYTHON,
  ...extra,
});

export const dev = (
  space: Workspace,
  args: string[],
  extra: Record<string, string> = {},
) => {
  const { status, stdout, stderr } = spawnSync(
    "python3",
    [path.join(DEV_DIRECTORY, "dev.py"), ...args],
    {
      cwd: space.repository,
      encoding: "utf8",
      env: devEnvironment(space, extra),
    },
  );

  return { status, stdout, stderr };
};

export const devAsync = (space: Workspace, args: string[]) =>
  new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      "python3",
      [path.join(DEV_DIRECTORY, "dev.py"), ...args],
      { cwd: space.repository, encoding: "utf8", env: devEnvironment(space) },
      (error, stdout, stderr) =>
        resolve({
          status: typeof error?.code === "number" ? error.code : 0,
          stdout,
          stderr,
        }),
    );
  });

export const taskJson = ({ task }: Workspace, name: string) =>
  JSON.parse(readFileSync(path.join(task, name), "utf8"));

export const status = ({ repository }: Workspace) =>
  git(repository, "status", "--porcelain");

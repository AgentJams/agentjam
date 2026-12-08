import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitVariables, scratchEnvironment } from "./environment.js";
import { fakeModel, localSandbox } from "./local.js";
import { devEnvironment, status, workspace } from "./scripts.js";

const FILES = { "README.md": "Hello\n" };

const hostRepository = () => {
  const host = mkdtempSync(path.join(tmpdir(), "coder-host-"));
  const gitDirectory = path.join(host, ".git");

  execFileSync("git", ["init", "--quiet", "--initial-branch", "main"], {
    cwd: host,
    env: scratchEnvironment(),
  });

  const config = readFileSync(path.join(gitDirectory, "config"), "utf8");

  vi.stubEnv("GIT_DIR", gitDirectory);
  vi.stubEnv("GIT_WORK_TREE", host);
  vi.stubEnv("GIT_INDEX_FILE", path.join(gitDirectory, "index"));
  vi.stubEnv("GIT_COMMON_DIR", gitDirectory);
  vi.stubEnv("GIT_OBJECT_DIRECTORY", path.join(gitDirectory, "objects"));
  vi.stubEnv("GIT_PREFIX", "");

  return {
    isUntouched: () =>
      readFileSync(path.join(gitDirectory, "config"), "utf8") === config &&
      readdirSync(path.join(gitDirectory, "refs", "heads")).length === 0 &&
      !existsSync(path.join(gitDirectory, "index")),
  };
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("The tests' scratch repositories", () => {
  it("drop every GIT_ variable a hook or git rebase --exec exports", () => {
    hostRepository();

    expect(gitVariables(scratchEnvironment())).toEqual([
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
    ]);
  });

  it("keep a dev workspace's commit out of the repository the tests were started from", () => {
    const host = hostRepository();
    const space = workspace(FILES);

    expect(existsSync(path.join(space.repository, ".git"))).toBe(true);
    expect(status(space)).toBe("");

    expect(gitVariables(devEnvironment(space))).toEqual([
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
    ]);

    expect(host.isUntouched()).toBe(true);
  });

  it("keep a local sandbox's commit out of the repository the tests were started from", async () => {
    const host = hostRepository();
    const model = await fakeModel([]);
    const local = localSandbox(model, FILES);

    await model.close();

    expect(existsSync(path.join(local.repository, ".git"))).toBe(true);
    expect(local.git("status", "--porcelain")).toBe("");

    expect(gitVariables(local.env)).toEqual([
      "GIT_AUTHOR_EMAIL",
      "GIT_AUTHOR_NAME",
      "GIT_COMMITTER_EMAIL",
      "GIT_COMMITTER_NAME",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
    ]);

    expect(host.isUntouched()).toBe(true);
  });
});

import { CommandExitError } from "e2b";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";
import {
  PI_CGROUP_LAUNCHER,
  PI_CGROUP_SETUP,
  PI_PACKAGE,
  SANDBOX_HOME,
  TEMPLATE_DIRECTORY,
  TOOLS_DIRECTORY,
} from "../src/sandbox/constants.js";
import type { SandboxFile } from "../src/sandbox/types.js";
import { scratchEnvironment } from "./environment.js";

export const PI_BIN = process.env.PI_BIN ?? "pi";

const piVersion = spawnSync(PI_BIN, ["--version"], { encoding: "utf8" });

// INVARIANT: the real-pi tests only run against the version the template installs, so they say
// what that version does rather than what a newer one on this machine does.
export const HAS_PI =
  piVersion.status === 0 &&
  PI_PACKAGE.endsWith(`@${(piVersion.stdout + piVersion.stderr).trim()}`) &&
  spawnSync("python3", ["-c", "import tomllib"]).status === 0;

const FAKE_PROVIDER = "fake";

const FAKE_MODEL = "fake-model";

export type ModelStep =
  { tool: string; args: Record<string, unknown> } | { text: string };

export interface ModelRequest {
  messages: { role: string; content: unknown }[];
}

const chunk = (delta: object, finishReason: string | null = null) => ({
  id: "chatcmpl-fake",
  object: "chat.completion.chunk",
  created: 0,
  model: FAKE_MODEL,
  choices: [{ index: 0, delta, finish_reason: finishReason }],
});

/**
 * Serves an OpenAI-compatible chat model on localhost that answers each request with the next
 * step of a script, a tool call or a final text, and "Done." once the script runs out.
 *
 * @param script What the model answers, one step per request.
 * @return The server's URL, every request it received, and how to stop it.
 */
export const fakeModel = async (script: ModelStep[]) => {
  const requests: ModelRequest[] = [];
  const steps = [...script];

  const server = createServer((request, response) => {
    let body = "";

    request.on("data", (piece) => (body += piece));

    request.on("end", () => {
      requests.push(JSON.parse(body || "{}"));

      const step = steps.shift() ?? { text: "Done." };

      const send = (data: object) =>
        response.write(`data: ${JSON.stringify(data)}\n\n`);

      response.writeHead(200, { "content-type": "text/event-stream" });

      if ("tool" in step) {
        const call = {
          index: 0,
          id: `call_${requests.length}`,
          type: "function",
          function: { name: step.tool, arguments: JSON.stringify(step.args) },
        };

        send(chunk({ role: "assistant", content: null, tool_calls: [call] }));
        send(chunk({}, "tool_calls"));
      } else {
        send(chunk({ role: "assistant", content: step.text }));
        send(chunk({}, "stop"));
      }

      send({
        ...chunk({}),
        choices: [],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      });

      response.end("data: [DONE]\n\n");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    steps,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

export type FakeModel = Awaited<ReturnType<typeof fakeModel>>;

export const requestText = ({ messages }: ModelRequest) =>
  messages
    .map(({ content }) =>
      typeof content === "string" ? content : JSON.stringify(content),
    )
    .join("\n");

/**
 * Stands a sandbox up on this machine: a root directory holding what the template bakes into
 * `/opt/agentjam` and an empty `/home/user` with a git repository of one commit, plus pi's
 * settings pointing its `fake` provider at a model on localhost.
 *
 * @param model The localhost model pi talks to.
 * @param files The files of the repository's first commit, keyed by path.
 * @return The root directory, the paths inside it, and the environment its commands run with.
 */
export const localSandbox = (
  model: FakeModel,
  files: Record<string, string>,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "coder-sandbox-"));
  const home = path.join(root, SANDBOX_HOME);
  const repository = path.join(home, "repo");
  const tools = path.join(root, TOOLS_DIRECTORY);
  const bin = path.join(root, "bin");

  const provider = {
    baseUrl: model.url,
    api: "openai-completions",
    apiKey: "test",
    models: [
      {
        id: FAKE_MODEL,
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  };

  mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  cpSync(TEMPLATE_DIRECTORY, tools, { recursive: true });

  writeFileSync(
    path.join(home, ".pi", "agent", "models.json"),
    JSON.stringify({ providers: { [FAKE_PROVIDER]: provider } }),
  );

  writeFileSync(
    path.join(bin, "dev"),
    `#!/bin/sh\nexec python3 ${tools}/dev/dev.py "$@"\n`,
    { mode: 0o755 },
  );

  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repository, name)), { recursive: true });
    writeFileSync(path.join(repository, name), contents);
  }

  const env = {
    ...scratchEnvironment(),
    HOME: home,
    PATH: `${bin}:${path.dirname(path.resolve(PI_BIN))}:${process.env.PATH}`,
    PYTHONDONTWRITEBYTECODE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    PI_OFFLINE: "1",
    DEV_TASK_DIR: path.join(home, "task"),
    DEV_GITLEAKS: process.env.DEV_GITLEAKS ?? "/missing/gitleaks",
    DEV_SEMGREP: process.env.DEV_SEMGREP ?? "/missing/semgrep",
    GIT_AUTHOR_NAME: "Coder",
    GIT_AUTHOR_EMAIL: "coder@example.com",
    GIT_COMMITTER_NAME: "Coder",
    GIT_COMMITTER_EMAIL: "coder@example.com",
  };

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repository,
      env,
      encoding: "utf8",
    }).trim();

  git("init", "--quiet", "--initial-branch", "main");
  git("add", "--all");
  git("commit", "--quiet", "--message", "Base");
  mkdirSync(path.join(home, "task"));

  writeFileSync(
    path.join(home, "task", "task.json"),
    JSON.stringify({ baseSha: git("rev-parse", "HEAD") }),
  );

  return { root, home, repository, env, git };
};

export type LocalSandbox = ReturnType<typeof localSandbox>;

const unprivileged = (command: string) =>
  command === PI_CGROUP_SETUP
    ? "true"
    : command.replace(`${PI_CGROUP_LAUNCHER} `, "");

/**
 * Builds a stand-in for the E2B sandbox behind `CodingSandbox` that really runs its commands and
 * keeps its files on this machine, under a local sandbox's root.
 *
 * WARNING: every absolute sandbox path in a command is rewritten to sit under the root, and pi's
 * provider flags are swapped for the localhost model's, since pi would otherwise call the real
 * provider. A test runs unprivileged, so pi runs without its memory-capped cgroup, whose setup is
 * skipped. Nothing else about a command changes.
 *
 * @param local The local sandbox the commands run in.
 * @return The fake E2B sandbox, with every command it ran.
 */
export const localRemote = ({ root, env }: LocalSandbox) => {
  const located = (text: string) =>
    text
      .replaceAll(
        new RegExp(
          `(?<![\\w.-])(${SANDBOX_HOME}|${TOOLS_DIRECTORY})(?![\\w.-])`,
          "g",
        ),
        `${root}$1`,
      )
      .replace(
        /--provider \S+ --model \S+ --api-key \S+/,
        `--provider ${FAKE_PROVIDER} --model ${FAKE_MODEL} --api-key test`,
      );

  const reported = (text: string) => text.replaceAll(root, "");

  const commands: string[] = [];

  const run = vi.fn(
    (
      command: string,
      options: {
        cwd?: string;
        onStdout?: (chunk: string) => void;
        onStderr?: (chunk: string) => void;
      } = {},
    ) =>
      new Promise<{ exitCode: number; stdout: string; stderr: string }>(
        (resolve, reject) => {
          commands.push(command);

          const child = spawn("bash", ["-c", located(unprivileged(command))], {
            cwd: located(options.cwd ?? SANDBOX_HOME),
            env,
            stdio: ["ignore", "pipe", "pipe"],
          });

          let stdout = "";
          let stderr = "";

          child.stdout.setEncoding("utf8").on("data", (piece: string) => {
            stdout += reported(piece);
            options.onStdout?.(reported(piece));
          });

          child.stderr.setEncoding("utf8").on("data", (piece: string) => {
            stderr += reported(piece);
            options.onStderr?.(reported(piece));
          });

          child.on("close", (code) => {
            const result = { exitCode: code ?? 1, stdout, stderr };

            if (result.exitCode === 0) {
              resolve(result);
            } else {
              reject(new CommandExitError(result));
            }
          });
        },
      ),
  );

  return {
    sandboxId: "local-sandbox",
    ran: commands,
    commands: {
      run,
      list: vi.fn(async () => []),
      kill: vi.fn(async () => true),
    },
    files: {
      write: vi.fn(async (files: SandboxFile[]) => {
        for (const { path: file, data } of files) {
          mkdirSync(path.dirname(located(file)), { recursive: true });
          writeFileSync(located(file), data as string);
        }

        return [];
      }),
      read: vi.fn(async (file: string) => readFileSync(located(file), "utf8")),
    },
    setTimeout: vi.fn(async () => {}),
    createSnapshot: vi.fn(async () => ({ snapshotId: "snapshot-1" })),
    kill: vi.fn(async () => true),
  };
};

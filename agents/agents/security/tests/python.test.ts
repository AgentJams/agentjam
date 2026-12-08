import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const AGENT_DIRECTORY = fileURLToPath(new URL("..", import.meta.url));

const hasPython = spawnSync("python3", ["--version"]).status === 0;

const modules = readdirSync(new URL("./python", import.meta.url))
  .filter((name) => /^test_.*\.py$/.test(name))
  .toSorted();

// WARNING: each module skips its own cases when what they need isn't installed, such as mitmproxy
// or openssl, so a pass here means the cases that could run on this machine did.
describe.skipIf(!hasPython)("the sandbox's Python", () => {
  it.each(modules)(
    "passes %s",
    (module) => {
      const { status, stdout, stderr } = spawnSync(
        "python3",
        ["-m", "unittest", "discover", "-s", "tests/python", "-p", module],
        {
          cwd: AGENT_DIRECTORY,
          encoding: "utf8",
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
        },
      );

      expect(status, `${stdout}\n${stderr}`).toBe(0);
    },
    300_000,
  );
});

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const cacheDirectory = join(packageRoot, "node_modules/.cache");

const consumerOptions = {
  pretty: "false",
  strict: "true",
  skipLibCheck: "false",
  module: "nodenext",
  target: "esnext",
  lib: "esnext",
  types: "node",
};

const runCompiler = (args: string[]) =>
  spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", ...args], {
    cwd: packageRoot,
    encoding: "utf8",
  });

it("emits declarations whose entrypoints resolve every name they import", () => {
  const { exports } = JSON.parse(
    readFileSync(join(packageRoot, "package.json"), "utf8"),
  ) as { exports: Record<string, { types: string }> };

  mkdirSync(cacheDirectory, { recursive: true });
  const outDir = mkdtempSync(join(cacheDirectory, "declarations-"));
  onTestFinished(() => rmSync(outDir, { recursive: true, force: true }));
  const entrypoints = Object.values(exports).map(({ types }) =>
    join(outDir, relative("dist", types)),
  );

  const build = runCompiler([
    "--project",
    "tsconfig.build.json",
    "--outDir",
    outDir,
    "--emitDeclarationOnly",
  ]);
  const { stdout } = runCompiler([
    "--ignoreConfig",
    "--noEmit",
    ...Object.entries(consumerOptions).flatMap(([name, value]) => [
      `--${name}`,
      value,
    ]),
    ...entrypoints,
  ]);
  const sdkErrors = stdout
    .split("\n")
    .filter((line) => line.startsWith(relative(packageRoot, outDir)));

  expect(build.status).toBe(0);
  expect(sdkErrors).toEqual([]);
}, 60_000);

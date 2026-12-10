import {
  chmodSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  configureGit,
  dev,
  devAsync,
  HAS_GITLEAKS,
  HAS_PLAYWRIGHT,
  HAS_PYTHON,
  HAS_SEMGREP,
  status,
  taskJson,
  workspace,
  writeTree,
  type Workspace,
} from "./scripts.js";

const FAKE_TOKEN = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");

const NODE_PROJECT = {
  "package.json": JSON.stringify({
    name: "shop",
    scripts: { test: "node --test", lint: "node lint.mjs" },
  }),
  "package-lock.json": "{}",
  "lint.mjs": `import { readFileSync } from "node:fs";\nprocess.exit(readFileSync("price.mjs", "utf8").includes("var ") ? 1 : 0);\n`,
  "price.mjs":
    "export const discounted = (price, percent) => price - percent;\n",
};

const FIX = {
  "price.mjs":
    "export const discounted = (price, percent) => price * (1 - percent / 100);\n",
};

const TEST = {
  "price.test.mjs": `import assert from "node:assert";\nimport test from "node:test";\nimport { discounted } from "./price.mjs";\ntest("takes a percentage off", () => assert.equal(discounted(200, 10), 180));\n`,
};

const PASSING_HOOK = "#!/bin/sh\nexit 0\n";

const FAILING_HOOK =
  '#!/bin/sh\nif git diff --cached --name-only | grep -q price.mjs; then echo "hook saw price.mjs"; exit 1; fi\n';

const spaces: Workspace[] = [];

const open = (files: Record<string, string>) => {
  const space = workspace(files);

  spaces.push(space);

  return space;
};

const detect = (
  files: Record<string, string>,
  task: Record<string, string> = {},
) => {
  const space = open(files);

  writeTree(space.task, task);

  return JSON.parse(dev(space, ["detect", "--json"]).stdout);
};

const installHook = ({ repository }: Workspace, script: string) => {
  const hook = path.join(repository, ".git/hooks/pre-commit");

  writeFileSync(hook, script);
  chmodSync(hook, 0o755);
};

const prove = (space: Workspace) =>
  dev(space, ["prove", "--test", "price.test.mjs", "--", "node", "--test"]);

afterEach(() => {
  for (const { root } of spaces.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe.skipIf(!HAS_PYTHON)("dev detect", () => {
  it("reads a Node project's commands from its scripts and lockfile", () => {
    const { projects } = detect({
      "pnpm-lock.yaml": "",
      "package.json": JSON.stringify({
        scripts: { build: "tsc", "test:unit": "vitest run" },
      }),
      "packages/api/package.json": JSON.stringify({
        scripts: {
          test: 'echo "Error: no test specified" && exit 1',
          lint: "eslint .",
        },
        devDependencies: { typescript: "5" },
      }),
      "packages/api/tsconfig.json": "{}",
    });

    expect(projects).toEqual([
      {
        path: ".",
        kinds: ["node"],
        commands: {
          install: "pnpm install --frozen-lockfile",
          test: "pnpm run test:unit",
          build: "pnpm run build",
        },
      },
      {
        path: "packages/api",
        kinds: ["node"],
        commands: {
          lint: "pnpm run lint",
          typecheck: "pnpm exec tsc --noEmit",
        },
      },
    ]);
  });

  it("reads a Python project's tools, and lets a Makefile fill in only what is missing", () => {
    const { projects, toolchain } = detect({
      "uv.lock": "",
      ".tool-versions": "python 3.12\n",
      "pyproject.toml":
        '[project]\nname = "app"\n[tool.ruff]\nline-length = 100\n[tool.pytest.ini_options]\n[tool.mypy]\n',
      Makefile: "test:\n\t./slow-tests.sh\nbuild:\n\tdocker build .\n",
    });

    expect(projects).toEqual([
      {
        path: ".",
        kinds: ["python", "make"],
        commands: {
          install: "uv sync",
          format: "uv run ruff format --check .",
          lint: "uv run ruff check .",
          typecheck: "uv run mypy .",
          test: "uv run pytest",
          build: "make build",
        },
      },
    ]);

    expect(toolchain).toEqual({
      files: [".tool-versions"],
      install: "mise trust && mise install",
    });
  });

  it("gives a workspace package without lint or format scripts its workspace root's, run from the root", () => {
    const space = open({
      "agents/pnpm-workspace.yaml": "packages:\n  - agents/*\n",
      "agents/pnpm-lock.yaml": "",
      "agents/package.json": JSON.stringify({
        scripts: { lint: "oxlint", "format:check": "prettier --check ." },
      }),
      "agents/agents/coder/package.json": JSON.stringify({
        scripts: { test: "vitest run", lint: "eslint ." },
      }),
      "agents/agents/mail/package.json": JSON.stringify({
        scripts: { test: "vitest run" },
      }),
    });

    const { projects } = JSON.parse(dev(space, ["detect", "--json"]).stdout);

    expect(projects).toEqual([
      {
        path: "agents",
        kinds: ["node"],
        commands: {
          install: "pnpm install --frozen-lockfile",
          format: "pnpm run format:check",
          lint: "pnpm run lint",
        },
      },
      {
        path: "agents/agents/coder",
        kinds: ["node"],
        commands: {
          format: "pnpm run format:check",
          lint: "pnpm run lint",
          test: "pnpm run test",
        },
        runIn: { format: "agents" },
      },
      {
        path: "agents/agents/mail",
        kinds: ["node"],
        commands: {
          format: "pnpm run format:check",
          lint: "pnpm run lint",
          test: "pnpm run test",
        },
        runIn: { format: "agents", lint: "agents" },
      },
    ]);

    expect(dev(space, ["detect"]).stdout).toContain(
      "  lint: pnpm run lint  (run in agents)",
    );
  });

  it("warns when the repository configures git hooks that aren't installed", () => {
    const space = open({
      ...NODE_PROJECT,
      "lefthook.yml": "pre-commit:\n",
      ".husky/pre-commit": "npx lint-staged\n",
    });

    const { hooks } = JSON.parse(dev(space, ["detect", "--json"]).stdout);
    const { stdout } = dev(space, ["detect"]);

    expect(hooks).toEqual({
      configs: ["lefthook.yml", ".husky/"],
      installed: false,
    });

    expect(stdout).toContain(
      "Git hooks are configured in lefthook.yml, .husky/, but no pre-commit hook is installed.",
    );
  });

  it("finds an installed pre-commit hook, wherever core.hooksPath points", () => {
    const space = open({
      ...NODE_PROJECT,
      ".githooks/pre-commit": PASSING_HOOK,
    });

    expect(JSON.parse(dev(space, ["detect", "--json"]).stdout).hooks).toEqual({
      configs: [".githooks/"],
      installed: false,
    });

    chmodSync(path.join(space.repository, ".githooks/pre-commit"), 0o755);
    configureGit(space, "core.hooksPath", ".githooks");

    expect(JSON.parse(dev(space, ["detect", "--json"]).stdout).hooks).toEqual({
      configs: [".githooks/"],
      installed: true,
    });

    expect(dev(space, ["detect"]).stdout).toContain(
      "A pre-commit hook is installed",
    );
  });

  it("lists the commands the repository's CI workflows run, with their jobs", () => {
    const { ci } = detect({
      "go.mod": "module example.com/shop\n",
      ".github/workflows/ci.yml": [
        "jobs:",
        "  verify:",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - run: go vet ./...",
        "      - name: Test",
        "        run: |",
        "          go test -race ./...",
        "          echo done",
        "  release:",
        "    steps:",
        '      - run: "./release.sh"',
      ].join("\n"),
    });

    expect(ci).toEqual([
      {
        workflow: ".github/workflows/ci.yml",
        job: "verify",
        run: "go vet ./...",
        kind: "lint",
      },
      {
        workflow: ".github/workflows/ci.yml",
        job: "verify",
        run: "go test -race ./...\necho done",
        kind: "test",
      },
      {
        workflow: ".github/workflows/ci.yml",
        job: "release",
        run: "./release.sh",
        kind: null,
      },
    ]);
  });

  it("lets the task's commands.json replace and drop what it detected", () => {
    const { projects } = detect(NODE_PROJECT, {
      "commands.json": JSON.stringify({
        projects: [
          {
            path: ".",
            commands: { test: "node --test price.test.mjs", lint: null },
          },
        ],
      }),
    });

    expect(projects[0].commands).toEqual({
      install: "npm ci",
      test: "node --test price.test.mjs",
    });
  });

  it("says so when the repository has no manifest", () => {
    const { stdout, status: exitCode } = dev(
      open({ "README.md": "# Notes\n" }),
      ["detect"],
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain("No manifest with commands was found");
  });
});

describe.skipIf(!HAS_PYTHON)("dev check", () => {
  it("runs the changed project's checks and records them passing", () => {
    const space = open({
      ...NODE_PROJECT,
      "docs/package.json": JSON.stringify({ scripts: { test: "exit 1" } }),
    });

    writeTree(space.repository, { ...FIX, ...TEST });

    const { status: exitCode, stdout } = dev(space, ["check"]);
    const report = taskJson(space, "checks.json");

    expect(stdout).toContain("dev check: passed");
    expect(exitCode).toBe(0);

    expect(report).toMatchObject({
      base: space.baseSha,
      passed: true,
      unchecked: [],
    });

    expect(report.changed).toEqual(["price.mjs", "price.test.mjs"]);

    expect(
      report.results.map((result: Record<string, unknown>) => [
        result.project,
        result.kind,
        result.exitCode,
        result.rerun,
      ]),
    ).toEqual([
      [".", "lint", 0, "npm run lint"],
      [".", "test", 0, "npm run test"],
    ]);
  });

  it("ends with each command it ran as a reviewer would run it from the repository's root", () => {
    const space = open({
      "api/package.json": NODE_PROJECT["package.json"],
      "api/package-lock.json": "{}",
      "api/lint.mjs": NODE_PROJECT["lint.mjs"],
      "api/price.mjs": NODE_PROJECT["price.mjs"],
      Makefile: "lint:\n\ttrue\n",
    });

    installHook(space, PASSING_HOOK);

    writeTree(space.repository, {
      "api/price.mjs": FIX["price.mjs"],
      "notes.md": "Prices are percentages.\n",
    });

    const { stdout } = dev(space, ["check", "--only", "lint,hooks"]);

    expect(stdout).toMatch(
      /dev check: passed\nCommands run, as a reviewer would run them from the repository's root:\n {2}make lint\n {2}cd api && npm run lint\n {2}git hook run pre-commit\n$/,
    );

    expect(
      taskJson(space, "checks.json").results.map(
        ({ rerun }: Record<string, unknown>) => rerun,
      ),
    ).toEqual([
      "make lint",
      "cd api && npm run lint",
      "git hook run pre-commit",
    ]);
  });

  it("quotes a project directory a shell would split", () => {
    const space = open({
      "web app/package.json": NODE_PROJECT["package.json"],
      "web app/package-lock.json": "{}",
      "web app/lint.mjs": NODE_PROJECT["lint.mjs"],
      "web app/price.mjs": NODE_PROJECT["price.mjs"],
    });

    writeTree(space.repository, { "web app/price.mjs": FIX["price.mjs"] });

    expect(dev(space, ["check", "--only", "lint"]).stdout).toContain(
      "  cd 'web app' && npm run lint",
    );
  });

  it("fails with the end of the failing command's output and a log of all of it", () => {
    const space = open(NODE_PROJECT);

    writeTree(space.repository, TEST);

    const { status: exitCode, stdout } = dev(space, ["check"]);
    const [, test] = taskJson(space, "checks.json").results;

    expect(exitCode).toBe(1);
    expect(stdout).toContain("test in .: failed with exit code 1");
    expect(stdout).toContain("takes a percentage off");
    expect(stdout).toContain("dev check: FAILED");
    expect(readFileSync(test.log, "utf8")).toContain("takes a percentage off");
    expect(taskJson(space, "checks.json").passed).toBe(false);
  });

  it("runs only the kinds asked for, and every project when asked", () => {
    const space = open({
      ...NODE_PROJECT,
      "docs/package.json": JSON.stringify({ scripts: { lint: "exit 3" } }),
    });

    writeTree(space.repository, FIX);

    expect(dev(space, ["check", "--only", "lint"]).status).toBe(0);
    expect(taskJson(space, "checks.json").results).toHaveLength(1);

    expect(dev(space, ["check", "--only", "lint", "--all"]).status).toBe(1);

    expect(
      taskJson(space, "checks.json").results.map(
        ({ project, exitCode }: Record<string, unknown>) => [project, exitCode],
      ),
    ).toEqual([
      [".", 0],
      ["docs", 3],
    ]);
  });

  it("stops a command that runs past its time", () => {
    const space = open({
      Makefile: "test:\n\tsleep 30\n",
      "notes.txt": "one\n",
    });

    writeTree(space.repository, { "notes.txt": "two\n" });

    writeTree(space.task, {
      "commands.json": JSON.stringify({
        projects: [{ path: ".", commands: { test: "sleep 30" } }],
      }),
    });

    const started = Date.now();

    const { status: exitCode, stdout } = dev(space, [
      "check",
      "--timeout",
      "0.5",
    ]);

    expect(exitCode).toBe(1);
    expect(stdout).toContain("test in .: timed out");

    expect(taskJson(space, "checks.json").results[0]).toMatchObject({
      exitCode: 124,
      timedOut: true,
    });

    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("runs a workspace root's lint once from the root for every changed package that inherits it", () => {
    const space = open({
      "js/package.json": JSON.stringify({
        workspaces: ["packages/*"],
        scripts: { lint: "node lint.mjs" },
      }),
      "js/package-lock.json": "{}",
      "js/lint.mjs": `import { readFileSync } from "node:fs";\nconst found = ["a", "b"].filter((name) => readFileSync(\`packages/\${name}/index.mjs\`, "utf8").includes("var "));\nconsole.log(found.length ? \`var in \${found}\` : "clean");\nprocess.exit(found.length ? 1 : 0);\n`,
      "js/packages/a/package.json": JSON.stringify({ name: "a" }),
      "js/packages/a/index.mjs": "export const a = 1;\n",
      "js/packages/b/package.json": JSON.stringify({ name: "b" }),
      "js/packages/b/index.mjs": "export const b = 1;\n",
    });

    writeTree(space.repository, {
      "js/packages/a/index.mjs": "var a = 1;\nexport { a };\n",
      "js/packages/b/index.mjs": "export const b = 2;\n",
    });

    const { status: exitCode, stdout } = dev(space, [
      "check",
      "--only",
      "lint",
    ]);

    expect(exitCode).toBe(1);
    expect(stdout).toContain("lint in js: failed with exit code 1");
    expect(stdout).toContain("var in a");

    expect(
      taskJson(space, "checks.json").results.map(
        ({ project, command }: Record<string, unknown>) => [project, command],
      ),
    ).toEqual([["js", "npm run lint"]]);
  });

  it("runs the installed pre-commit hook on the staged change, after the projects' checks", () => {
    const space = open(NODE_PROJECT);

    installHook(space, FAILING_HOOK);
    writeTree(space.repository, { ...FIX, ...TEST });

    const { status: exitCode, stdout } = dev(space, ["check"]);
    const { results } = taskJson(space, "checks.json");

    expect(exitCode).toBe(1);
    expect(stdout).toContain("hooks in .: failed with exit code 1");
    expect(stdout).toContain("hook saw price.mjs");

    expect(
      results.map(({ kind, command }: Record<string, unknown>) => [
        kind,
        command,
      ]),
    ).toEqual([
      ["lint", "npm run lint"],
      ["test", "npm run test"],
      ["hooks", "git hook run pre-commit"],
    ]);
  });

  it("leaves the hook out when only some kinds are asked for, or nothing changed", () => {
    const space = open(NODE_PROJECT);

    installHook(space, FAILING_HOOK);

    expect(dev(space, ["check"]).status).toBe(0);

    writeTree(space.repository, FIX);

    expect(dev(space, ["check", "--only", "lint"]).status).toBe(0);
    expect(taskJson(space, "checks.json").results).toHaveLength(1);
  });

  it("passes with nothing to run when nothing changed", () => {
    const space = open(NODE_PROJECT);
    const { status: exitCode, stdout } = dev(space, ["check"]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("Nothing differs from the base commit.");
    expect(stdout).not.toContain("Commands run");

    expect(taskJson(space, "checks.json")).toMatchObject({
      changed: [],
      results: [],
      passed: true,
    });
  });

  it("names the changed files no project's checks cover", () => {
    const space = open({
      "api/package.json": NODE_PROJECT["package.json"],
      "api/package-lock.json": "{}",
      "api/lint.mjs": "",
      "api/price.mjs": "",
    });

    writeTree(space.repository, {
      "api/price.mjs": "export const free = 0;\n",
      "infra/deploy.sh": "echo deploy\n",
    });

    const { stdout } = dev(space, ["check", "--only", "lint"]);

    expect(stdout).toContain("No project's checks cover: infra/deploy.sh");

    expect(taskJson(space, "checks.json").unchecked).toEqual([
      "infra/deploy.sh",
    ]);
  });

  it("explains itself when it can't tell what changed", () => {
    const space = open(NODE_PROJECT);

    writeTree(space.task, { "task.json": "{}" });

    const { status: exitCode, stderr } = dev(space, ["check"]);

    expect(exitCode).toBe(2);
    expect(stderr).toContain("dev check:");
  });
});

describe.skipIf(!HAS_PYTHON)("dev ci", () => {
  const VITEST_LOG = [
    "2026-11-20T10:00:00.1234567Z ##[group]Run actions/checkout@v4",
    "2026-11-20T10:00:01.1234567Z ##[endgroup]",
    "2026-11-20T10:00:02.1234567Z ##[group]Run pnpm test",
    "2026-11-20T10:00:02.3234567Z ##[endgroup]",
    ...Array.from(
      { length: 40 },
      (_, index) =>
        `2026-11-20T10:00:03.0000000Z  ✓ tests/passing-${index}.test.ts (3 tests) 12ms`,
    ),
    "2026-11-20T10:00:06.2234567Z \u001b[31m FAIL \u001b[39m tests/coupons.test.ts > coupons > applies a percentage",
    "2026-11-20T10:00:06.3234567Z AssertionError: expected 90 to be 80 // Object.is equality",
    "2026-11-20T10:00:07.2234567Z ##[error]Process completed with exit code 1.",
  ].join("\n");

  it("pulls the failing step, test and first error out of each failed job's whole log", () => {
    const space = open({ "README.md": "" });

    writeTree(space.task, {
      "ci/failures.json": JSON.stringify([
        {
          workflow: "CI",
          job: "test",
          steps: ["Run tests"],
          url: "https://ci.test/1",
          log: "test.log",
        },
      ]),
      "ci/test.log": VITEST_LOG,
    });

    const { status: exitCode, stdout } = dev(space, ["ci"]);
    const [summary] = taskJson(space, "ci/summary.json");

    expect(exitCode).toBe(0);

    expect(summary).toMatchObject({
      workflow: "CI",
      job: "test",
      failedStep: "pnpm test",
      failingTests: ["tests/coupons.test.ts > coupons > applies a percentage"],
      firstError: {
        line: 45,
        text: "FAIL  tests/coupons.test.ts > coupons > applies a percentage",
      },
      errorLines: 2,
      lines: 47,
    });

    expect(summary.firstError.context).toContain(
      "AssertionError: expected 90 to be 80 // Object.is equality",
    );

    expect(summary.firstError.context).not.toContain(
      " ✓ tests/passing-0.test.ts (3 tests) 12ms",
    );

    expect(stdout).toContain("== CI / test (test.log, 47 lines)");
    expect(stdout).toContain("Running when it failed: pnpm test");
  });

  it("recognizes each test runner's failing tests", () => {
    const space = open({ "README.md": "" });

    writeTree(space.task, {
      "pytest.log":
        "FAILED tests/test_price.py::test_discount - assert 90 == 80\n",
      "go.log": "--- FAIL: TestDiscount (0.00s)\n",
      "cargo.log": "test price::tests::discount ... FAILED\n",
      "jest.log": "  ● price › takes a percentage off\n",
    });

    const tests = (log: string) =>
      JSON.parse(
        dev(space, ["ci", "--json", path.join(space.task, log)]).stdout,
      )[0].failingTests;

    expect(tests("pytest.log")).toEqual(["tests/test_price.py::test_discount"]);
    expect(tests("go.log")).toEqual(["TestDiscount"]);
    expect(tests("cargo.log")).toEqual(["price::tests::discount"]);
    expect(tests("jest.log")).toEqual(["price › takes a percentage off"]);
  });

  it("shows the log up to the failure when no line looks like an error", () => {
    const space = open({ "README.md": "" });

    writeTree(space.task, {
      "ci/deploy.log":
        "##[group]Run ./deploy.sh\n##[endgroup]\nbucket is missing\n##[error]Process completed with exit code 7.\n",
    });

    const { stdout } = dev(space, ["ci"]);

    expect(stdout).toContain(
      "No line looks like an error, so here is the log up to the failure at line 4",
    );

    expect(stdout).toContain("bucket is missing");
    expect(stdout).toContain("Running when it failed: ./deploy.sh");
  });

  it("says so when there is no log to read", () => {
    const { status: exitCode, stderr } = dev(open({ "README.md": "" }), ["ci"]);

    expect(exitCode).toBe(2);
    expect(stderr).toContain("No CI logs");
  });
});

describe.skipIf(!HAS_PYTHON)("dev prove", () => {
  it("proves a test that fails once the fix is taken out, and puts the fix back", () => {
    const space = open(NODE_PROJECT);

    writeTree(space.repository, {
      ...FIX,
      ...TEST,
      "rounding.mjs": "export const cents = Math.round;\n",
    });

    const before = status(space);
    const { status: exitCode, stdout } = prove(space);

    expect(stdout).toContain(
      "PROVED: the command passes with the fix, and fails with exit code 1",
    );

    expect(stdout).toMatch(
      /\nCommands run, as a reviewer would run them from the repository's root:\n {2}node --test\n$/,
    );

    expect(exitCode).toBe(0);

    expect(taskJson(space, "prove.json")).toMatchObject({
      command: "node --test",
      rerun: "node --test",
      tests: ["price.test.mjs"],
      revertedFiles: ["price.mjs", "rounding.mjs"],
      withFix: { exitCode: 0 },
      withoutFix: { exitCode: 1 },
      proved: true,
    });

    expect(readFileSync(path.join(space.repository, "price.mjs"), "utf8")).toBe(
      FIX["price.mjs"],
    );

    expect(existsSync(path.join(space.repository, "rounding.mjs"))).toBe(true);
    expect(status(space)).toBe(before);
  });

  it("runs a command given as one argument through a shell from the repository's root, without a wrapper", () => {
    const space = open({
      "shop/package.json": NODE_PROJECT["package.json"],
      "shop/price.mjs": NODE_PROJECT["price.mjs"],
    });

    writeTree(space.repository, {
      "shop/price.mjs": FIX["price.mjs"],
      "shop/price.test.mjs": TEST["price.test.mjs"],
    });

    const { status: exitCode, stdout } = dev(space, [
      "prove",
      "--test",
      "shop/price.test.mjs",
      "--",
      "cd shop && node --test",
    ]);

    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/ {2}cd shop && node --test\n$/);
    expect(taskJson(space, "prove.json").rerun).toBe("cd shop && node --test");
  });

  it("refuses a test that passes with or without the fix", () => {
    const space = open(NODE_PROJECT);

    writeTree(space.repository, {
      ...FIX,
      "price.test.mjs": `import test from "node:test";\ntest("runs", () => {});\n`,
    });

    const { status: exitCode, stdout } = prove(space);

    expect(exitCode).toBe(1);

    expect(stdout).toContain(
      "NOT PROVED: the command still passes without the fix",
    );

    expect(taskJson(space, "prove.json").proved).toBe(false);

    expect(readFileSync(path.join(space.repository, "price.mjs"), "utf8")).toBe(
      FIX["price.mjs"],
    );
  });

  it("refuses a test that fails with the fix in place, without taking the fix out", () => {
    const space = open(NODE_PROJECT);

    writeTree(space.repository, { "lint.mjs": "process.exit(0);\n", ...TEST });

    const { status: exitCode, stdout } = prove(space);

    expect(exitCode).toBe(1);

    expect(stdout).toContain(
      "NOT PROVED: the command fails with the fix in place",
    );

    expect(taskJson(space, "prove.json")).toMatchObject({
      withoutFix: null,
      proved: false,
    });
  });

  it("explains itself when only tests changed or no command was given", () => {
    const space = open(NODE_PROJECT);

    writeTree(space.repository, TEST);

    expect(prove(space)).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("no fix to take out"),
    });

    expect(dev(space, ["prove", "--test", "price.test.mjs"])).toMatchObject({
      status: 2,
      stderr: expect.stringContaining(
        "Give the command that runs the tests after --",
      ),
    });

    expect(
      dev(space, [
        "prove",
        "--test",
        "missing.test.mjs",
        "--",
        "node",
        "--test",
      ]),
    ).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("No such test path: missing.test.mjs"),
    });
  });
});

describe.skipIf(!HAS_PYTHON)("dev ledger", () => {
  it("adds numbered rows after the ones a ledger already has", () => {
    const space = open({ "README.md": "" });

    writeTree(space.task, {
      "ledger.json": JSON.stringify({
        rows: [{ id: "r4", text: "Coupons stack" }],
      }),
    });

    expect(
      dev(space, ["ledger", "add", "Expired coupons are refused"]).stdout,
    ).toContain("Added r5: Expired coupons are refused");

    expect(taskJson(space, "ledger.json").rows).toEqual([
      { id: "r4", text: "Coupons stack" },
      {
        id: "r5",
        text: "Expired coupons are refused",
        verdict: "open",
        note: null,
      },
    ]);

    expect(dev(space, ["ledger"]).stdout).toBe(
      "r4 [open] Coupons stack\nr5 [open] Expired coupons are refused\n",
    );
  });

  it("starts a ledger when the task has none, and refuses a file that isn't one", () => {
    const space = open({ "README.md": "" });

    expect(dev(space, ["ledger"]).stdout).toContain("No acceptance rows yet");

    expect(
      dev(space, ["ledger", "add", "The", "total", "is", "shown"]).status,
    ).toBe(0);

    expect(taskJson(space, "ledger.json").rows).toMatchObject([
      { id: "r1", text: "The total is shown" },
    ]);

    writeTree(space.task, {
      "ledger.json": JSON.stringify({ rows: [{ id: 1 }] }),
    });

    expect(dev(space, ["ledger"])).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("must be"),
    });
  });
});

describe.skipIf(!HAS_PYTHON)("dev scan", () => {
  it("passes, naming the scanners it couldn't find, rather than failing for them", () => {
    const space = open(NODE_PROJECT);

    writeTree(space.repository, {
      "config.mjs": `export const token = "${FAKE_TOKEN}";\n`,
    });

    const { status: exitCode, stdout } = dev(space, ["scan"], {
      DEV_GITLEAKS: "/missing/gitleaks",
      DEV_SEMGREP: "/missing/semgrep",
    });

    expect(exitCode).toBe(0);
    expect(stdout).toContain("gitleaks is missing, so it scanned nothing.");
    expect(stdout).toContain("dev scan: nothing scanned");

    expect(taskJson(space, "scan.json")).toMatchObject({
      tools: { gitleaks: "missing", semgrep: "missing" },
      clean: true,
    });
  });

  it.skipIf(!HAS_GITLEAKS)(
    "finds a secret on a changed line without repeating it",
    () => {
      const space = open({
        ...NODE_PROJECT,
        "old.mjs": `export const old = "${FAKE_TOKEN}";\n`,
      });

      writeTree(space.repository, {
        "old.mjs": `export const old = "${FAKE_TOKEN}";\nexport const more = 1;\n`,
        "src/config.mjs": `export const retries = 3;\nexport const token = "${FAKE_TOKEN}";\n`,
      });

      const { status: exitCode, stdout } = dev(space, ["scan", "--secrets"]);
      const report = taskJson(space, "scan.json");

      expect(exitCode).toBe(1);
      expect(report.tools).toEqual({ gitleaks: "ran" });

      expect(report.findings).toMatchObject([
        {
          tool: "gitleaks",
          rule: "github-pat",
          file: "src/config.mjs",
          line: 2,
        },
      ]);

      expect(stdout).toContain("src/config.mjs:2: [gitleaks github-pat]");
      expect(stdout).toContain("dev scan: 1 FINDINGS");
      expect(stdout + JSON.stringify(report)).not.toContain(FAKE_TOKEN);
    },
  );

  it.skipIf(!HAS_GITLEAKS)("is clean when the change holds no secret", () => {
    const space = open(NODE_PROJECT);

    writeTree(space.repository, FIX);

    expect(dev(space, ["scan", "--secrets"])).toMatchObject({
      status: 0,
      stdout: expect.stringContaining("dev scan: clean"),
    });
  });

  it.skipIf(!HAS_SEMGREP)(
    "finds unsafe code on changed lines with the rules it ships",
    () => {
      const space = open({
        ...NODE_PROJECT,
        "legacy.py":
          "import subprocess\n\ndef run(name):\n    subprocess.run('ls ' + name, shell=True)\n",
      });

      writeTree(space.repository, {
        "legacy.py":
          "import subprocess\n\ndef run(name):\n    subprocess.run('ls ' + name, shell=True)\n\ndef safe():\n    subprocess.run(['ls'])\n",
        "render.ts":
          "export function render(element: HTMLElement, name: string) {\n  element.innerHTML = name;\n}\n",
        "load.py":
          "import pickle\n\ndef load(data):\n    return pickle.loads(data)\n",
      });

      const { status: exitCode } = dev(space, ["scan"], {
        DEV_GITLEAKS: "/missing/gitleaks",
      });

      const found = taskJson(space, "scan.json").findings.map(
        ({ file, line, rule }: Record<string, unknown>) => [file, line, rule],
      );

      expect(exitCode).toBe(1);
      expect(found).toHaveLength(2);

      expect(found).toEqual(
        expect.arrayContaining([
          ["render.ts", 2, "javascript-html-injection"],
          ["load.py", 4, "python-unsafe-deserialization"],
        ]),
      );
    },
  );
});

describe.skipIf(!HAS_PLAYWRIGHT)("dev shot and dev record", () => {
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const found = request.url === "/";

      response.writeHead(found ? 200 : 404, { "content-type": "text/html" });

      response.end(
        found
          ? '<title>Checkout</title><h1 id="total">Total</h1><script>console.error("cart failed to load")</script>'
          : "<title>Missing</title>",
      );
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );

    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.close();
  });

  it("screenshots a page and reports what went wrong on it", async () => {
    const space = open({ "README.md": "" });

    const { status: exitCode, stdout } = await devAsync(space, [
      "shot",
      `${origin}/`,
      "--name",
      "Checkout page",
      "--wait-for",
      "#total",
      "--json",
    ]);

    const result = JSON.parse(stdout);
    const shot = path.join(space.task, "shots", "checkout-page.png");

    expect(exitCode).toBe(0);

    expect(result).toMatchObject({
      status: 200,
      title: "Checkout",
      path: shot,
      saved: true,
      consoleErrors: ["cart failed to load"],
    });

    expect(readFileSync(shot).subarray(1, 4).toString()).toBe("PNG");
  }, 60_000);

  it("fails for a page that answers with an error or doesn't answer", async () => {
    const space = open({ "README.md": "" });
    const missing = await devAsync(space, ["shot", `${origin}/missing`]);

    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain("FAILED: The page answered 404.");

    const closed = createServer();

    await new Promise<void>((resolve) =>
      closed.listen(0, "127.0.0.1", resolve),
    );

    const { port } = closed.address() as AddressInfo;

    await new Promise((resolve) => closed.close(resolve));

    const refused = await devAsync(space, [
      "shot",
      `http://127.0.0.1:${port}/`,
    ]);

    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain("ERR_CONNECTION_REFUSED");
  }, 60_000);

  it("records a page as a WebM video once it settles", async () => {
    const space = open({ "README.md": "" });

    const { status: exitCode, stdout } = await devAsync(space, [
      "record",
      `${origin}/`,
      "--name",
      "Checkout page",
      "--seconds",
      "1",
      "--wait-for",
      "#total",
      "--json",
    ]);

    const result = JSON.parse(stdout);
    const video = path.join(space.task, "recordings", "checkout-page.webm");

    expect(exitCode).toBe(0);

    expect(result).toMatchObject({
      status: 200,
      title: "Checkout",
      path: video,
      saved: true,
      consoleErrors: ["cart failed to load"],
    });

    expect([...readFileSync(video).subarray(0, 4)]).toEqual([
      0x1a, 0x45, 0xdf, 0xa3,
    ]);
  }, 60_000);

  it("refuses to record for longer than a minute", () => {
    const space = open({ "README.md": "" });
    const args = ["record", `${origin}/`, "--seconds", "61"];
    const { status: exitCode, stderr } = dev(space, args);

    expect(exitCode).toBe(2);
    expect(stderr).toContain("--seconds must be more than 0 and at most 60");
  });
});

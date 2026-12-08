"""Finds the commands a repository installs, checks and builds itself with, from its manifests and CI."""

import json
import os
import re
import tomllib
from pathlib import Path, PurePosixPath

from .context import git, task_dir

KINDS = ("install", "format", "lint", "typecheck", "test", "build")
MANIFEST_NAMES = {
    "package.json",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "requirements.txt",
    "go.mod",
    "Cargo.toml",
    "Makefile",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "Gemfile",
}
TOOLCHAIN_FILES = (".tool-versions", "mise.toml", ".mise.toml", ".nvmrc", ".node-version", ".python-version", "rust-toolchain", "rust-toolchain.toml")
MISE_FILES = {".tool-versions", "mise.toml", ".mise.toml"}
MISE_INSTALL = "mise trust && mise install"
# INVARIANT: only names, never install steps, since each repository documents how its hooks get installed.
HOOK_CONFIGS = (
    "lefthook.yml",
    "lefthook.yaml",
    ".lefthook.yml",
    ".lefthook.yaml",
    ".pre-commit-config.yaml",
    ".husky/",
    ".overcommit.yml",
    ".githooks/",
    ".simple-git-hooks.json",
    ".simple-git-hooks.js",
    ".simple-git-hooks.cjs",
)
NODE_LOCKFILES = (("pnpm-lock.yaml", "pnpm"), ("yarn.lock", "yarn"), ("bun.lockb", "bun"), ("bun.lock", "bun"), ("package-lock.json", "npm"))
NODE_INSTALL = {"pnpm": "pnpm install --frozen-lockfile", "yarn": "yarn install --frozen-lockfile", "bun": "bun install --frozen-lockfile", "npm": "npm ci"}
NODE_EXEC = {"pnpm": "pnpm exec", "yarn": "yarn", "bun": "bunx", "npm": "npx"}
NODE_SCRIPTS = {
    "test": ("test", "test:unit", "test:ci"),
    "lint": ("lint", "lint:check", "eslint"),
    "typecheck": ("typecheck", "type-check", "check-types", "check:types", "types", "tsc"),
    "build": ("build",),
    "format": ("format:check", "fmt:check", "prettier:check", "check:format"),
}
NPM_PLACEHOLDER_TEST = "no test specified"
# INVARIANT: a workspace package lacking these scripts gets its workspace root's, which run from that root.
WORKSPACE_KINDS = ("format", "lint")
MAX_LISTED_CI_RUNS = 20
MAKE_TARGETS = {
    "test": ("test", "tests"),
    "lint": ("lint",),
    "typecheck": ("typecheck", "type-check", "types"),
    "build": ("build",),
    "format": ("format-check", "fmt-check", "check-format"),
}
MAKE_TARGET = re.compile(r"^([A-Za-z0-9_.-]+)\s*:(?!=)", re.MULTILINE)
PYTHON_RUNNERS = (("uv.lock", "uv run ", "uv sync"), ("poetry.lock", "poetry run ", "poetry install"), ("pdm.lock", "pdm run ", "pdm install"))
RUN_STEP = re.compile(r"^(\s*)(?:-\s+)?run:\s*(.*)$")
JOB_ID = re.compile(r"^  ([A-Za-z0-9_-]+):\s*$")
BLOCK_SCALAR = re.compile(r"^[|>][+-]?\d*$")
CI_KINDS = (
    ("install", re.compile(r"\b(npm ci|(npm|pnpm|yarn|bun|pip|poetry|pdm|bundle) install|uv sync|go mod download)\b")),
    ("typecheck", re.compile(r"\b(tsc|typecheck|type-check|mypy|pyright|cargo check)\b")),
    ("lint", re.compile(r"\b(lint|eslint|ruff check|clippy|go vet|rubocop|flake8|golangci-lint)\b")),
    ("format", re.compile(r"\b(prettier|fmt|format)\b")),
    ("test", re.compile(r"\b(test|tests|pytest|vitest|jest|rspec)\b")),
    ("build", re.compile(r"\bbuild\b")),
)


def tracked_files(root: Path) -> list[str]:
    listed = git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], root).split("\0")

    return [path for path in listed if path and (root / path).is_file()]


def _read(root: Path, path: PurePosixPath) -> str:
    try:
        return (root / path).read_text(errors="replace")
    except OSError:
        return ""


def _first(names: tuple[str, ...], available) -> str | None:
    return next((name for name in names if name in available), None)


def _node_package_manager(directory: PurePosixPath, manifest: dict, files: set[str]) -> str:
    for folder in [directory, *directory.parents]:
        for lockfile, manager in NODE_LOCKFILES:
            if str(folder / lockfile) in files:
                return manager

    return str(manifest.get("packageManager", "npm")).split("@")[0] or "npm"


def _node_commands(root: Path, directory: PurePosixPath, files: set[str]) -> dict[str, str]:
    try:
        manifest = json.loads(_read(root, directory / "package.json"))
    except ValueError:
        return {}

    scripts = manifest.get("scripts") if isinstance(manifest, dict) else None
    scripts = scripts if isinstance(scripts, dict) else {}
    manager = _node_package_manager(directory, manifest, files)
    has_lockfile = any(str(directory / lockfile) in files for lockfile, _ in NODE_LOCKFILES)
    commands = {"install": NODE_INSTALL[manager]} if has_lockfile else {}

    for kind, names in NODE_SCRIPTS.items():
        script = _first(names, scripts)

        if script and NPM_PLACEHOLDER_TEST not in str(scripts[script]):
            commands[kind] = f"{manager} run {script}"

    dependencies = {**manifest.get("dependencies", {}), **manifest.get("devDependencies", {})}

    if "typecheck" not in commands and str(directory / "tsconfig.json") in files and "typescript" in dependencies:
        commands["typecheck"] = f"{NODE_EXEC[manager]} tsc --noEmit"

    return commands


def _python_commands(root: Path, directory: PurePosixPath, files: set[str]) -> dict[str, str]:
    def has(name: str) -> bool:
        return str(directory / name) in files

    try:
        pyproject = tomllib.loads(_read(root, directory / "pyproject.toml"))
    except tomllib.TOMLDecodeError:
        pyproject = {}

    tool = pyproject.get("tool", {})
    requirements = "".join(_read(root, PurePosixPath(path)) for path in files if PurePosixPath(path).parent == directory and re.match(r"requirements.*\.txt$", PurePosixPath(path).name))
    declared = (json.dumps(pyproject) + requirements + _read(root, directory / "setup.cfg")).lower()
    runner, install = next(((prefix, command) for lockfile, prefix, command in PYTHON_RUNNERS if has(lockfile)), ("", ""))

    if not runner and "poetry" in tool:
        runner, install = "poetry run ", "poetry install"

    if not install:
        install = "pip install -r requirements.txt" if has("requirements.txt") else "pip install -e ." if has("pyproject.toml") or has("setup.py") else ""

    commands = {"install": install} if install else {}
    uses_pytest = "pytest" in tool or has("pytest.ini") or has("conftest.py") or "pytest" in declared

    if uses_pytest:
        commands["test"] = f"{runner}pytest" if runner else "python -m pytest"
    elif any(PurePosixPath(path).parts[: len(directory.parts) + 1] == (*directory.parts, "tests") for path in files):
        commands["test"] = f"{runner}python -m unittest discover"

    if "ruff" in tool or has("ruff.toml") or has(".ruff.toml") or "ruff" in declared:
        commands["lint"] = f"{runner}ruff check ."
        commands["format"] = f"{runner}ruff format --check ."
    elif has(".flake8") or "flake8" in declared:
        commands["lint"] = f"{runner}flake8"

    if "format" not in commands and ("black" in tool or "black" in declared):
        commands["format"] = f"{runner}black --check ."

    if "mypy" in tool or has("mypy.ini") or "mypy" in declared:
        commands["typecheck"] = f"{runner}mypy ."
    elif "pyright" in tool or has("pyrightconfig.json"):
        commands["typecheck"] = f"{runner}pyright"

    return commands


def _go_commands(_root: Path, directory: PurePosixPath, files: set[str]) -> dict[str, str]:
    linted = any(str(directory / name) in files for name in (".golangci.yml", ".golangci.yaml", ".golangci.toml"))

    return {"install": "go mod download", "lint": "golangci-lint run" if linted else "go vet ./...", "test": "go test ./...", "build": "go build ./..."}


def _rust_commands(_root: Path, _directory: PurePosixPath, _files: set[str]) -> dict[str, str]:
    return {
        "format": "cargo fmt --check",
        "lint": "cargo clippy --all-targets -- -D warnings",
        "typecheck": "cargo check --all-targets",
        "test": "cargo test",
        "build": "cargo build",
    }


def _make_commands(root: Path, directory: PurePosixPath, _files: set[str]) -> dict[str, str]:
    targets = set(MAKE_TARGET.findall(_read(root, directory / "Makefile")))

    return {kind: f"make {target}" for kind, names in MAKE_TARGETS.items() if (target := _first(names, targets))}


def _maven_commands(_root: Path, _directory: PurePosixPath, _files: set[str]) -> dict[str, str]:
    return {"test": "mvn -q test", "build": "mvn -q -DskipTests package"}


def _gradle_commands(_root: Path, directory: PurePosixPath, files: set[str]) -> dict[str, str]:
    gradle = "./gradlew" if str(directory / "gradlew") in files else "gradle"

    return {"test": f"{gradle} test", "build": f"{gradle} assemble"}


def _ruby_commands(_root: Path, directory: PurePosixPath, files: set[str]) -> dict[str, str]:
    has_specs = str(directory / ".rspec") in files or any(PurePosixPath(path).parts[: len(directory.parts) + 1] == (*directory.parts, "spec") for path in files)
    commands = {"install": "bundle install", "test": "bundle exec rspec" if has_specs else "bundle exec rake test"}

    if str(directory / ".rubocop.yml") in files:
        commands["lint"] = "bundle exec rubocop"

    return commands


# INVARIANT: a directory's commands come from the first ecosystem here that gives each kind, so a
# Makefile only fills in what the directory's own toolchain doesn't say.
ECOSYSTEMS = (
    ("node", ("package.json",), _node_commands),
    ("python", ("pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"), _python_commands),
    ("go", ("go.mod",), _go_commands),
    ("rust", ("Cargo.toml",), _rust_commands),
    ("maven", ("pom.xml",), _maven_commands),
    ("gradle", ("build.gradle", "build.gradle.kts"), _gradle_commands),
    ("ruby", ("Gemfile",), _ruby_commands),
    ("make", ("Makefile",), _make_commands),
)


def _is_workspace_root(root: Path, directory: PurePosixPath, files: set[str]) -> bool:
    if str(directory / "pnpm-workspace.yaml") in files:
        return True

    try:
        manifest = json.loads(_read(root, directory / "package.json"))
    except ValueError:
        return False

    return isinstance(manifest, dict) and "workspaces" in manifest


def _workspace_commands(root: Path, directory: PurePosixPath, files: set[str]) -> tuple[str, dict[str, str]]:
    workspace = next((folder for folder in directory.parents if str(folder / "package.json") in files and _is_workspace_root(root, folder, files)), None)

    if workspace is None:
        return "", {}

    inherited = _node_commands(root, workspace, files)

    return str(workspace), {kind: inherited[kind] for kind in WORKSPACE_KINDS if kind in inherited}


def _project(root: Path, directory: PurePosixPath, names: set[str], files: set[str]) -> dict | None:
    kinds: list[str] = []
    commands: dict[str, str] = {}

    for kind, manifests, detect_commands in ECOSYSTEMS:
        if names.intersection(manifests):
            found = detect_commands(root, directory, files)
            kinds += [kind] if found else []
            commands = {**found, **commands}

    run_in: dict[str, str] = {}

    if "package.json" in names and any(kind not in commands for kind in WORKSPACE_KINDS):
        workspace, inherited = _workspace_commands(root, directory, files)
        run_in = {kind: workspace for kind in inherited if kind not in commands}
        commands = {**inherited, **commands}
        kinds = kinds if "node" in kinds or not run_in else ["node", *kinds]

    if not commands:
        return None

    project = {"path": str(directory), "kinds": kinds, "commands": {kind: commands[kind] for kind in KINDS if kind in commands}}

    return {**project, "runIn": run_in} if run_in else project


def workflow_runs(text: str) -> list[dict]:
    """
    Pulls the shell commands out of a GitHub Actions workflow without a YAML parser.

    :param text: The workflow file's contents.
    :return: Each `run:` step in order, with the id of the job it belongs to, its command, and the
        kind of check the command looks like, if any.
    """
    runs: list[dict] = []
    job = None
    lines = text.splitlines()
    index = 0

    while index < len(lines):
        line = lines[index]
        index += 1
        job = match.group(1) if (match := JOB_ID.match(line)) else job
        step = RUN_STEP.match(line)

        if not step:
            continue

        indent, value = len(step.group(1)), step.group(2).strip()

        if BLOCK_SCALAR.match(value):
            block = []

            while index < len(lines) and (not lines[index].strip() or len(lines[index]) - len(lines[index].lstrip()) > indent):
                block.append(lines[index].strip())
                index += 1

            value = "\n".join(line for line in block if line)
        elif len(value) > 1 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]

        kind = next((name for name, pattern in CI_KINDS if pattern.search(value)), None)
        runs.append({"job": job, "run": value, "kind": kind})

    return runs


def pre_commit_hook(root: Path) -> Path | None:
    hooks = root / git(["rev-parse", "--git-path", "hooks"], root).strip()
    hook = hooks / "pre-commit"

    return hook if hook.is_file() and os.access(hook, os.X_OK) else None


def _hook_configs(files: set[str]) -> list[str]:
    top_directories = {path.split("/")[0] + "/" for path in files if "/" in path}

    return [name for name in HOOK_CONFIGS if name in files or name in top_directories]


def _overrides() -> dict[str, dict]:
    try:
        projects = json.loads((task_dir() / "commands.json").read_text()).get("projects", [])
    except (OSError, ValueError, AttributeError):
        return {}

    return {str(project.get("path", ".")): project.get("commands", {}) for project in projects if isinstance(project, dict)}


def detect(root: Path) -> dict:
    """
    Finds how a repository installs, formats, lints, type checks, tests and builds itself.

    Each directory holding a manifest is a project with its own commands. A workspace package with
    no lint or format script takes its workspace root's, which `runIn` maps to the root's path,
    since they run from there. A `commands.json` in the task directory, `{"projects": [{"path": ".", "commands": {"test": "...", "lint": null}}]}`,
    replaces a project's detected commands kind by kind, and null drops one.

    :param root: The repository's root.
    :return: The projects with their commands, the files that pin tool versions, the git hook
        configs and whether a pre-commit hook is installed, and the commands the repository's
        GitHub Actions workflows run.
    """
    files = set(tracked_files(root))
    by_directory: dict[PurePosixPath, set[str]] = {}

    for path in map(PurePosixPath, files):
        if path.name in MANIFEST_NAMES:
            by_directory.setdefault(path.parent, set()).add(path.name)

    projects = [project for directory in sorted(by_directory) if (project := _project(root, directory, by_directory[directory], files))]
    overrides = _overrides()

    for path, commands in overrides.items():
        project = next((project for project in projects if project["path"] == path), None)

        if project is None:
            project = {"path": path, "kinds": ["custom"], "commands": {}}
            projects.append(project)

        merged = {**project["commands"], **commands}
        project["commands"] = {kind: merged[kind] for kind in KINDS if merged.get(kind)}
        run_in = {kind: path for kind, path in project.pop("runIn", {}).items() if kind not in commands}

        if run_in:
            project["runIn"] = run_in

    toolchain = [name for name in TOOLCHAIN_FILES if name in files]
    workflows = sorted(path for path in files if re.match(r"\.github/workflows/[^/]+\.ya?ml$", path))

    return {
        "root": str(root),
        "projects": projects,
        "toolchain": {"files": toolchain, "install": MISE_INSTALL if MISE_FILES.intersection(toolchain) else None},
        "hooks": {"configs": _hook_configs(files), "installed": pre_commit_hook(root) is not None},
        "ci": [{"workflow": path, **run} for path in workflows for run in workflow_runs(_read(root, PurePosixPath(path)))],
    }


def describe(found: dict) -> str:
    lines = []

    for project in found["projects"]:
        lines.append(f"{project['path']} ({', '.join(project['kinds'])})")
        run_in = project.get("runIn", {})
        lines += [f"  {kind}: {command}" + (f"  (run in {run_in[kind]})" if kind in run_in else "") for kind, command in project["commands"].items()]

    if not found["projects"]:
        lines.append("No manifest with commands was found. Read the README and the CI workflows for how to check a change.")

    if found["toolchain"]["files"]:
        install = found["toolchain"]["install"]
        lines.append(f"Tool versions are pinned in {', '.join(found['toolchain']['files'])}." + (f" Install them with `{install}`, then run commands as `mise exec -- <command>`." if install else ""))

    hooks = found["hooks"]

    if hooks["installed"]:
        lines.append("A pre-commit hook is installed, which your commits and `dev check` run.")
    elif hooks["configs"]:
        lines.append(f"Git hooks are configured in {', '.join(hooks['configs'])}, but no pre-commit hook is installed. Install them the way the repository's README, CONTRIBUTING or AGENTS.md says, so your commits and `dev check` run them.")

    checks = [run for run in found["ci"] if run["kind"]][:MAX_LISTED_CI_RUNS]

    if checks:
        lines.append("CI runs these, which --json lists in full:")
        lines += [f"  {run['kind']} [{run['job']}]: {run['run'].splitlines()[0]}{' …' if chr(10) in run['run'] else ''}" for run in checks]

    return "\n".join(lines)


def run(arguments, root: Path) -> int:
    found = detect(root)

    print(json.dumps(found, indent=2) if arguments.json else describe(found))

    return 0

"""Where a task's directory and repository are, and what the host recorded about the checkout."""

import json
import os
import subprocess
from pathlib import Path

DEFAULT_TASK_DIR = "/home/user/task"
TAIL_CHARS = 4000


class DevError(Exception):
    """A problem to report to whoever ran the command, without a traceback."""


def task_dir() -> Path:
    return Path(os.environ.get("DEV_TASK_DIR", DEFAULT_TASK_DIR))


def git(args: list[str], cwd: Path, check: bool = True) -> str:
    done = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True)

    if check and done.returncode != 0:
        raise DevError(f"git {' '.join(args)} failed: {done.stderr.strip() or done.returncode}")

    return done.stdout


def repo_root() -> Path:
    configured = os.environ.get("DEV_REPO")

    if configured:
        return Path(configured).resolve()

    inside = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True)

    if inside.returncode != 0:
        raise DevError("Run dev inside the repository's checkout.")

    return Path(inside.stdout.strip())


def task_info() -> dict:
    try:
        info = json.loads((task_dir() / "task.json").read_text())
    except (OSError, ValueError):
        return {}

    return info if isinstance(info, dict) else {}


def write_json(name: str, value: object) -> Path:
    path = task_dir() / name

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2) + "\n")

    return path


def tail(text: str, limit: int = TAIL_CHARS) -> str:
    return text if len(text) <= limit else "…" + text[-limit:]

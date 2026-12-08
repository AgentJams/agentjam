"""What a checkout changed since the commit its task started from."""

import re
from pathlib import Path

from .context import DevError, git, task_info

HUNK = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@", re.MULTILINE)
WHOLE_FILE = None


def is_commit(root: Path, revision: str) -> bool:
    return bool(revision) and git(["rev-parse", "--verify", "--quiet", f"{revision}^{{commit}}"], root, check=False).strip() != ""


def resolve_base(root: Path, requested: str | None) -> str:
    """
    Finds the commit a task's changes are measured from.

    :param root: The repository's root.
    :param requested: The revision given with --base, if any.
    :return: The merge base of HEAD and the requested revision, else of HEAD and the base commit the
        host recorded in task.json, else of HEAD and the remote's default branch.
    :raises DevError: When none of them is a commit this checkout has.
    """
    candidates = [requested] if requested else [task_info().get("baseSha"), "origin/HEAD", "origin/main", "origin/master"]

    for candidate in candidates:
        if isinstance(candidate, str) and is_commit(root, candidate):
            merge_base = git(["merge-base", "HEAD", candidate], root, check=False).strip()

            return merge_base or git(["rev-parse", candidate], root).strip()

    raise DevError("Couldn't find the commit to compare with. Pass it with --base <revision>.")


def changed_files(root: Path, base: str) -> list[str]:
    """
    Lists the files that differ from a base commit and still exist: committed, uncommitted and untracked.

    :param root: The repository's root.
    :param base: The commit to compare with.
    :return: The files' paths from the repository's root, sorted.
    """
    tracked = git(["diff", "--name-only", "--diff-filter=ACMRT", "-z", base], root).split("\0")
    untracked = git(["ls-files", "--others", "--exclude-standard", "-z"], root).split("\0")

    return sorted({path for path in [*tracked, *untracked] if path and (root / path).is_file()})


def deleted_files(root: Path, base: str) -> list[str]:
    return sorted(path for path in git(["diff", "--name-only", "--diff-filter=D", "-z", base], root).split("\0") if path)


def changed_lines(root: Path, base: str, path: str) -> list[range] | None:
    """
    Finds which lines of a file its changes added or rewrote.

    :param root: The repository's root.
    :param base: The commit to compare with.
    :param path: The file's path from the repository's root.
    :return: The changed line ranges in the file as it is now, or `WHOLE_FILE` when the base commit
        doesn't have the file.
    """
    if git(["ls-tree", "--name-only", base, "--", path], root, check=False).strip() == "":
        return WHOLE_FILE

    diff = git(["diff", "--unified=0", base, "--", path], root)

    return [range(int(start), int(start) + int(count or "1")) for start, count in HUNK.findall(diff) if count != "0"]


def on_changed_line(lines: list[range] | None, first: int, last: int) -> bool:
    return lines is WHOLE_FILE or any(first <= changed.stop - 1 and last >= changed.start for changed in lines)

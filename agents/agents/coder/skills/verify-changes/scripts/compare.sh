#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 3 ] || [ "$2" != "--" ]; then
  echo "usage: compare.sh <base revision> -- <command>" >&2
  exit 2
fi

base="$1"
shift 2

root="$(git rev-parse --show-toplevel)"
prefix="$(git rev-parse --show-prefix)"
work="$(mktemp -d)"
baseline="$work/baseline"

remove_baseline() {
  git -C "$root" worktree remove --force "$baseline" >/dev/null 2>&1 || true
}

trap remove_baseline EXIT

git -C "$root" worktree add --detach "$baseline" "$base" >/dev/null

set +e
(cd "$baseline/$prefix" && "$@") >"$work/baseline.txt" 2>&1
before=$?
(cd "$root/$prefix" && "$@") >"$work/branch.txt" 2>&1
after=$?
set -e

echo "== baseline at $base: exit code $before (full output in $work/baseline.txt)"
tail -n 100 "$work/baseline.txt"
echo "== your checkout: exit code $after (full output in $work/branch.txt)"
tail -n 100 "$work/branch.txt"
echo "== difference, baseline to your checkout"

if cmp -s "$work/baseline.txt" "$work/branch.txt"; then
  echo "(the outputs are identical)"
else
  diff "$work/baseline.txt" "$work/branch.txt" | head -n 200 || true
fi

exit 0

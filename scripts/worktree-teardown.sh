#!/usr/bin/env bash
# Tear down per-worktree runtime state before `git worktree remove`.
set -euo pipefail

worktree="${1:?usage: worktree-teardown.sh <worktree-path>}"
worktree="$(cd "$worktree" && pwd -P)"
top_level="$(cd "$(git -C "$worktree" rev-parse --show-toplevel)" && pwd -P)"
if [ "$worktree" != "$top_level" ]; then
  echo "worktree-teardown: expected a worktree root, got: $worktree" >&2
  exit 1
fi

common_dir="$(cd "$(git -C "$worktree" rev-parse --path-format=absolute --git-common-dir)" && pwd -P)"
registry="$common_dir/worktree-ports.tsv"
lock="$registry.lock"

# This repository owns no Compose services. Never execute a checkout's env file.
if [ -f "$registry" ]; then
  exec 9>"$lock"
  flock 9
  tmp="$(mktemp "$registry.tmp.XXXXXX")"
  awk -F'\t' -v w="$worktree" '$2 != w' "$registry" >"$tmp"
  mv "$tmp" "$registry"
fi

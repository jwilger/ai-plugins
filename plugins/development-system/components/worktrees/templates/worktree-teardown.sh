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

env_file="$worktree/.env.worktree"
common_dir="$(cd "$(git -C "$worktree" rev-parse --path-format=absolute --git-common-dir)" && pwd -P)"
registry="$common_dir/worktree-ports.tsv"
lock="$registry.lock"

# TAILOR this trusted path when bootstrap starts Compose services.
# Leave empty only in projects with no services.
compose_file=''
if [[ -f "$env_file" ]]; then
  namespace=$(printf '%s' "$worktree" | sha256sum)
  project=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$env_file")
  [[ "$project" == "wt_${namespace:0:24}" ]] || exit 1
elif [[ -n "$compose_file" ]]; then
  exit 1
fi
if [[ -n "$compose_file" ]]; then
  docker compose -f "$compose_file" -p "$project" down
  remaining=$(docker compose -f "$compose_file" -p "$project" ps -aq)
  [[ -z "$remaining" ]] || exit 1
fi

if [ -f "$registry" ]; then
  exec 9>"$lock"
  flock 9
  tmp="$(mktemp "$registry.tmp.XXXXXX")"
  awk -F'\t' -v w="$worktree" '$2 != w' "$registry" >"$tmp"
  mv "$tmp" "$registry"
fi

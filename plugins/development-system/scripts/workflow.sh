#!/usr/bin/env bash
# Run in the trusted checkout. Never infer a binding from the latest file.
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
case "${1:-}" in
  init)
    [[ $# -eq 4 || $# -eq 6 ]] || exit 2
    [[ -n $2 ]] || exit 2
    if [[ $2 =~ ^[0-9]{8}-[a-z0-9]{4}$ ]]; then
      id=$2
    else
      id=$(printf '%s\0%s' "$(git rev-parse --show-toplevel)" "$2" | sha256sum | cut -c1-32)
    fi
    umask 077
    request=$(mktemp)
    trap 'rm -f -- "$request"' EXIT
    jq -cn --arg mode "$3" --arg causal_edit "$4" --arg remote "${5:-}" --arg ref "${6:-}" '
      {expected_generation:0,expected_predecessor:null,$mode,$causal_edit}
      + (if $mode=="local-only" then {} else {$remote,$ref} end)' >"$request"
    "$here/transition-local-checkpoint.sh" "$id" initialize initialize "$request" |
      jq -c --arg id "$id" '{checkpoint_id:$id,generation:.record.generation,next_action:.record.next_action}'
    ;;
  status)
    [[ $# -eq 2 && $2 =~ ^[A-Za-z0-9._-]+$ ]] || exit 2
    node "$here/checkpoint-operations.mjs" workflow-status "$(git rev-parse --path-format=absolute --git-common-dir)/development-system/checkpoints/$2.latest"
    ;;
  *) echo 'usage: workflow.sh init TASK MODE INTENT [REMOTE REF] | status ID' >&2; exit 2 ;;
esac

#!/usr/bin/env bats

setup() {
  ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  transition="$ROOT/plugins/development-system/scripts/transition-local-checkpoint.sh"
  repo="$BATS_TEST_TMPDIR/repo"
  records="$BATS_TEST_TMPDIR/records"
  mkdir -p "$repo" "$records"
  export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
  git -C "$repo" init -q
  git -C "$repo" config user.name Test
  git -C "$repo" config user.email test@example.invalid
  git -C "$repo" config commit.gpgsign false
  git -C "$repo" config core.hooksPath "$repo/.git/hooks"
  printf 'baseline\n' >"$repo/source"
  git -C "$repo" add source
  git -C "$repo" commit -qm baseline
  baseline=$(git -C "$repo" rev-parse HEAD)
  target="$repo/.git/development-system/checkpoints/task.latest"
  evidence="$records/evidence.log"
  printf 'bounded actual test or review evidence\n' >"$evidence"
  ssh-keygen -q -t ed25519 -N '' -f "$records/check-key"
  printf 'test@example.invalid %s\n' "$(<"$records/check-key.pub")" >"$records/check-signers"
  configure_signing
  sequence=0
}

configure_signing() {
  git -C "$repo" config gpg.format ssh
  git -C "$repo" config user.signingkey "$records/check-key"
  git -C "$repo" config gpg.ssh.allowedSignersFile "$records/check-signers"
  git -C "$repo" config commit.gpgsign true
}

invoke() {
  local operation=$1 fields=${2:-'{}'} id=${3:-"op-$sequence"}
  if [ -f "$target" ]; then
    generation=$(tail -c +15 "$target" | jq '.generation + 1')
    predecessor=$(sha256sum "$target" | cut -d ' ' -f 1)
  else generation=0; predecessor=null; fi
  jq -cn --argjson generation "$generation" --arg predecessor "$predecessor" --argjson fields "$fields" \
    '$fields + {expected_generation:$generation, expected_predecessor:(if $predecessor == "null" then null else $predecessor end)}' >"$records/request.json"
  run bash -c 'cd "$1" && exec "$2" task "$3" "$4" "$5"' _ "${invoke_cwd:-$repo}" "$transition" "$id" "$operation" "$records/request.json"
  sequence=$((sequence + 1))
}

accepted() {
  if [ "$status" -ne 0 ]; then echo "$output"; return 1; fi
  record=$(tail -c +15 "$target")
}

initialize() {
  invoke initialize '{"mode":"local-only","causal_edit":"implement fixture"}'
  accepted
}

evidence_fields() {
  local extra=${1:-'{}'}
  jq -cn --arg receipt "$evidence" --argjson extra "$extra" '{receipt_file:$receipt,command:"focused check"} + $extra'
}

passing() {
  initialize
  printf 'implemented\n' >"$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
}

reviewed() {
  passing
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
}

committed() {
  reviewed
  cat >"$repo/.git/hooks/pre-commit" <<'HOOK'
#!/bin/sh
printf 'real pre-commit passed\n'
HOOK
  chmod +x "$repo/.git/hooks/pre-commit"
  git -C "$repo" add source
  git -C "$repo" commit -m 'test: fixture committed' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  accepted
}

local_delivery() {
  committed
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
  invoke local-delivery '{}'
  accepted
}

@test "checkpoint status uses an explicit binding and preserves the recorded gate" {
  initialize
  printf 'checkpoint decoy\n' >"${target%/*}/other.latest"
  linked="$BATS_TEST_TMPDIR/linked"
  git -C "$repo" worktree add -qd "$linked"
  mkdir -p "$linked/nested"
  cli="$ROOT/plugins/development-system/bin/development-system"
  run "$cli" checkpoint-status --project "$linked/nested" --format json
  [ "$status" -eq 0 ]
  jq -e --arg root "$linked" '.status == "unbound" and .checkout == $root and .checkpoint_id == null' <<<"$output"

  before=$(sha256sum "$target")
  digest=${before%% *}
  target_listing=$(ls -la "${target%/*}")
  # Same HEAD does not attest to the live source in this linked checkout.
  printf 'changed in linked checkout\n' >"$linked/source"
  run "$cli" checkpoint-status --project "$linked/nested" --checkpoint-id task --format json
  [ "$status" -eq 0 ]
  jq -e --arg root "$linked" --arg oid "$baseline" --arg digest "$digest" '
    .status == "recorded" and .checkout == $root and .head_oid == $oid and
    .checkpoint_id == "task" and .generation == 0 and .record_sha256 == $digest and
    .next_action == "causal-edit: implement fixture" and .live_reconciliation == "not_performed"
  ' <<<"$output"
  [ "$(sha256sum "$target")" = "$before" ]
  [ "$(ls -la "${target%/*}")" = "$target_listing" ]
  [ "$(<"$linked/source")" = 'changed in linked checkout' ]
}

@test "checkpoint status uses the requested checkout despite inherited Git selection" {
  initialize
  other="$BATS_TEST_TMPDIR/other"
  git -C "$repo" worktree add --detach -q "$other" HEAD
  git -C "$other" commit -q --allow-empty -m alternate
  git_dir=$(git -C "$other" rev-parse --absolute-git-dir)
  mkdir "$repo/nested"
  run env GIT_DIR="$git_dir" GIT_WORK_TREE="$other" GIT_COMMON_DIR="$git_dir" GIT_CEILING_DIRECTORIES="$repo" \
    "$ROOT/plugins/development-system/bin/development-system" checkpoint-status --project "$repo/nested" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e --arg root "$repo" --arg head "$baseline" '
    .checkout == $root and .head_oid == $head and .status == "recorded" and .checkpoint_id == "task"
  ' <<<"$output"
}

@test "checkpoint status holds for missing, pending, legacy and mismatched evidence" {
  initialize
  cli="$ROOT/plugins/development-system/bin/development-system"
  run "$cli" checkpoint-status --project "$repo" --checkpoint-id ../task
  [ "$status" -ne 0 ]
  run "$cli" checkpoint-status --project "$repo" --checkpoint-id --format
  [ "$status" -ne 0 ]
  [[ "$output" == *"missing_option_value option=--checkpoint-id"* ]]
  run "$cli" checkpoint-status --project "$repo" --checkpoint-id missing
  [ "$status" -eq 0 ]
  jq -e '.status == "hold" and .reason == "missing_checkpoint" and .next_action == null' <<<"$output"

  printf 'interrupted\n' >"$target.pending-operation"
  pending_before=$(sha256sum "$target.pending-operation")
  run "$cli" checkpoint-status --project "$repo" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e '.status == "hold" and .reason == "pending_publication" and .next_action == null' <<<"$output"
  [ "$(sha256sum "$target.pending-operation")" = "$pending_before" ]
  rm "$target.pending-operation"

  printf 'checkpoint-v1 %s\n' "$(jq -c '.generation = 1 | .predecessor_sha256 = "unbound"' <<<"$record")" >"$target"
  run "$cli" checkpoint-status --project "$repo" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e '.status == "hold" and .reason == "invalid_checkpoint"' <<<"$output"
  printf 'checkpoint-v1 %s\n' "$record" >"$target"

  git -C "$repo" commit -q --allow-empty -m successor
  run "$cli" checkpoint-status --project "$repo" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e --arg old "$baseline" '.status == "hold" and .reason == "head_mismatch" and .recorded_head_oid == $old and .next_action == "causal-edit: implement fixture"' <<<"$output"

  printf 'checkpoint-v1 %s\n' "$(jq -c '.next_action = "causal-edit: INVALID_BYTE"' <<<"$record")" | LC_ALL=C sed $'s/INVALID_BYTE/\377/' >"$target"
  run "$cli" checkpoint-status --project "$repo" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e '.status == "hold" and .reason == "invalid_checkpoint" and .next_action == null' <<<"$output"

  printf 'checkpoint-v1 %s\n' "$(jq -c '.next_action = "free-form legacy note"' <<<"$record")" >"$target"
  run "$cli" checkpoint-status --project "$repo" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e '.status == "hold" and .reason == "invalid_checkpoint" and .next_action == null' <<<"$output"
  rm "$target"
  ln -s "$evidence" "$target"
  run "$cli" checkpoint-status --project "$repo" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e '.status == "hold" and .reason == "invalid_checkpoint"' <<<"$output"
  rm "$target"
  mkfifo "$target"
  run timeout 5 "$cli" checkpoint-status --project "$repo" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e '.status == "hold" and .reason == "invalid_checkpoint"' <<<"$output"
}

@test "checkpoint status holds oversized evidence without changing it" {
  initialize
  cli="$ROOT/plugins/development-system/bin/development-system"
  jq -cr '.next_action = ("causal-edit: " + ("x" * 1048576)) | "checkpoint-v1 " + tojson' <<<"$record" >"$target"
  before=$(sha256sum "$target")
  run "$cli" checkpoint-status --project "$repo" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e '.status == "hold" and .reason == "invalid_checkpoint" and .next_action == null' <<<"$output"
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "checkpoint status holds when HEAD moves while the record is parsed" {
  initialize
  successor=$(git -C "$repo" commit-tree 'HEAD^{tree}' -p HEAD -m successor)
  export STATUS_REPO="$repo" STATUS_TARGET="$successor" STATUS_GIT="$(command -v git)" STATUS_JQ="$(command -v jq)"
  mkdir "$records/bin"
  printf '%s\n' '#!/bin/sh' '"$STATUS_GIT" -C "$STATUS_REPO" update-ref HEAD "$STATUS_TARGET" || exit' 'exec "$STATUS_JQ" "$@"' >"$records/bin/jq"
  chmod +x "$records/bin/jq"
  PATH="$records/bin:$PATH" run "$ROOT/plugins/development-system/bin/development-system" checkpoint-status --project "$repo" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e --arg head "$successor" '.status == "hold" and .reason == "head_changed" and .head_oid == $head and .next_action == null' <<<"$output"
}

@test "checkpoint status holds when a same-HEAD successor replaces the record" {
  initialize
  export STATUS_RECORD="$target" STATUS_MARKER="$records/seen-head" STATUS_GIT="$(command -v git)"
  printf 'checkpoint-v1 %s\n' "$(jq -c --arg digest "$(sha256sum "$target" | cut -d ' ' -f 1)" '.generation = 1 | .predecessor_sha256 = $digest | .next_action = "causal-edit: successor"' <<<"$record")" >"$STATUS_RECORD.replacement"
  mkdir "$records/bin"
  printf '%s\n' '#!/bin/sh' 'if [ "$*" = "rev-parse --verify --quiet HEAD" ]; then' '  if [ -e "$STATUS_MARKER" ]; then' '    mv "$STATUS_RECORD.replacement" "$STATUS_RECORD" || exit' '  else' '    touch "$STATUS_MARKER"' '  fi' 'fi' 'exec "$STATUS_GIT" "$@"' >"$records/bin/git"
  chmod +x "$records/bin/git"
  PATH="$records/bin:$PATH" run "$ROOT/plugins/development-system/bin/development-system" checkpoint-status --project "$repo" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e '.status == "hold" and .reason == "checkpoint_changed" and .next_action == null' <<<"$output"
}

@test "checkpoint status identifies a new Git checkout without a HEAD" {
  unborn="$BATS_TEST_TMPDIR/unborn"
  git init -q "$unborn"
  run "$ROOT/plugins/development-system/bin/development-system" checkpoint-status --project "$unborn"
  [ "$status" -eq 0 ]
  jq -e --arg root "$unborn" '.status == "unbound" and .checkout == $root and .head_oid == null' <<<"$output"
  [ ! -e "$unborn/.git/development-system" ]
}

@test "typed initialization derives clean identity and edit pass requires the next causal action" {
  initialize
  [ "$(jq -r '.baseline_oid' <<<"$record")" = "$baseline" ]
  [ "$(jq -r '.generation' <<<"$record")" = 0 ]
  [ "$(jq -r '.next_action' <<<"$record")" = 'causal-edit: implement fixture' ]
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  [ "$status" -ne 0 ]
  printf 'implemented\n' >"$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = lightweight-review ]
}

@test "stable operation retries return the original receipt after later progress and reject changed input" {
  initialize
  cp "$records/request.json" "$records/initialize.json"
  initial_digest=$(sha256sum "$target" | cut -d ' ' -f 1)
  printf 'implemented\n' >"$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  before=$(sha256sum "$target")
  run bash -c 'cd "$1" && exec "$2" task op-0 initialize "$3"' _ "$repo" "$transition" "$records/initialize.json"
  [ "$status" -eq 0 ]
  [ "$(jq -r '.record_sha256' <<<"$output")" = "$initial_digest" ]
  [ "$(sha256sum "$target")" = "$before" ]
  invoke edit-pass "$(evidence_fields)" op-0
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "edit failure and unexpected passing RED clear all credits until fresh review" {
  initialize
  printf 'bad\n' >"$repo/source"
  invoke edit-fail "$(evidence_fields '{"failure_kind":"assertion","causal_repair":"repair fixture"}')"
  accepted
  [ "$(jq -r '.state' <<<"$record")" = failing ]
  invoke edit-invalid-test "$(evidence_fields '{"causal_repair":"make the assertion discriminate"}')"
  accepted
  [ "$(jq -r '.test.outcome' <<<"$record")" = pass ]
  [ "$(jq -r '.next_action' <<<"$record")" = 'rewrite-invalid-test: make the assertion discriminate' ]
  invoke edit-pass "$(evidence_fields)"
  accepted
  [ "$(jq '[.gates[]] | all(. == null)' <<<"$record")" = true ]
}

@test "lightweight and standalone fast gate failures preserve evidence and allow only causal repair" {
  passing
  invoke lightweight-review-fail "$(evidence_fields '{"causal_repair":"repair review finding"}')"
  accepted
  [ "$(jq -r '.test.failure_kind' <<<"$record")" = lightweight-review ]
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"local-snapshot"}')"
  accepted
  invoke fast-gate-fail "$(evidence_fields '{"causal_repair":"repair fast check"}')"
  accepted
  [ "$(jq -r '.test.failure_kind' <<<"$record")" = fast-gate ]
  [ "$(jq '[.gates[]] | all(. == null)' <<<"$record")" = true ]
}

@test "hook failure preserves staged unstaged and newly staged content" {
  reviewed
  printf '#!/bin/sh\necho actual-failure >&2\nexit 1\n' >"$repo/.git/hooks/pre-commit"
  chmod +x "$repo/.git/hooks/pre-commit"
  printf 'new content\n' >"$repo/new file"
  git -C "$repo" add source 'new file'
  run git -C "$repo" commit -m failed
  [ "$status" -eq 1 ]
  printf '%s\n' "$output" >"$evidence"
  printf 'unstaged\n' >>"$repo/source"
  index_before=$(git -C "$repo" write-tree)
  source_before=$(sha256sum "$repo/source" "$repo/new file")
  (cd "$repo" && "$(dirname "$transition")/workflow.sh" status task) | jq -e '.available_operations == ["hook-failure"]'
  invoke hook-failure "$(evidence_fields '{"causal_repair":"repair actual hook failure"}')"
  accepted
  [ "$(jq -r '.test.failure_kind' <<<"$record")" = pre-commit-hook ]
  [ "$(git -C "$repo" write-tree)" = "$index_before" ]
  [ "$(sha256sum "$repo/source" "$repo/new file")" = "$source_before" ]
  [ "$(git -C "$repo" rev-parse HEAD)" = "$baseline" ]
  printf '#!/bin/sh\ngrep -qx repaired source\n' >"$repo/.git/hooks/pre-commit"
  printf 'repaired\n' >"$repo/source"
  invoke focused-check '{"argv":["grep","-qx","repaired","source"]}'
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  git -C "$repo" add source
  git -C "$repo" commit -qm 'fix: satisfy hook' -m 'Restore the required source after failure.'
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  accepted
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
  invoke local-delivery '{}'
  accepted
  [ "$(jq -r '.baseline_oid' <<<"$record")" = "$baseline" ]
}

@test "successful real commit exact verification failure repair retry and local delivery follow gate order" {
  committed
  [ "$(jq -r '.state' <<<"$record")" = committed ]
  invoke local-delivery '{}'
  [ "$status" -ne 0 ]
  invoke exact-verify-fail "$(evidence_fields)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = repair-exact-identity-verification ]
  invoke exact-verify-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  invoke exact-verify-retry "$(evidence_fields)"
  accepted
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
  invoke local-delivery '{}'
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = terminal-review ]
  [ "$(jq -r '.baseline_oid' <<<"$record")" = "$baseline" ]
}

@test "local snapshot delivery never invents a commit" {
  passing
  invoke lightweight-review-pass "$(evidence_fields '{"route":"local-snapshot"}')"
  accepted
  invoke fast-gate-pass "$(evidence_fields)"
  accepted
  invoke local-snapshot-delivery "$(evidence_fields)"
  accepted
  [ "$(jq -r '.delivery.commit_oid' <<<"$record")" = null ]
  [ "$(git -C "$repo" rev-parse HEAD)" = "$baseline" ]
  [ "$(jq -r '.next_action' <<<"$record")" = terminal-review ]
}

@test "terminal pass records exact source and terminal remediation clears gates" {
  local_delivery
  invoke terminal-review-remediation "$(evidence_fields '{"causal_repair":"repair terminal finding"}')"
  accepted
  [ "$(jq -r '.state' <<<"$record")" = failing ]
  [ "$(jq '[.gates[]] | all(. == null)' <<<"$record")" = true ]
}

@test "terminal pass is idempotent and rejects changed source" {
  local_delivery
  printf 'unreviewed\n' >"$repo/source"
  before=$(sha256sum "$target")
  invoke terminal-review-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  git -C "$repo" restore source
  invoke terminal-review-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = complete ]
}

@test "gate pass rejects source drift and absent evidence without publishing" {
  passing
  before=$(sha256sum "$target")
  invoke lightweight-review-pass '{"receipt_file":"/nonexistent","command":"review","route":"commit"}'
  [ "$status" -ne 0 ]
  printf 'unreviewed\n' >"$repo/source"
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "operations reject unknown fields stale CAS and malformed authority" {
  initialize
  before=$(sha256sum "$target")
  invoke edit-pass "$(evidence_fields '{"baseline_oid":"invented"}')"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  jq '.expected_generation = 42 | del(.baseline_oid)' "$records/request.json" >"$records/stale.json"
  run bash -c 'cd "$1" && exec "$2" task stale edit-pass "$3"' _ "$repo" "$transition" "$records/stale.json"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  corrupt=$(jq -c '.test = {bad:"data"}' <<<"$record")
  printf 'checkpoint-v1 %s\n' "$corrupt" >"$target"
  before=$(sha256sum "$target")
  invoke edit-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
}

remote_reviewed() {
  remote="$BATS_TEST_TMPDIR/remote.git"
  git init --bare -q "$remote"
  git -C "$repo" remote add origin "$remote"
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke initialize "$(jq -cn --arg mode "${remote_initialize_mode:-pull-request}" '{mode:$mode,causal_edit:"implement remote fixture",remote:"origin",ref:"refs/heads/main"}')"
  accepted
  printf 'remote implementation\n' >"$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
}

remote_committed() {
  remote_reviewed
  printf '#!/bin/sh\necho real-hook-pass\n' >"$repo/.git/hooks/pre-commit"
  chmod +x "$repo/.git/hooks/pre-commit"
  git -C "$repo" add source
  git -C "$repo" commit -m 'test: remote fixture' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
  invoke commit-success "$(evidence_fields "$(jq -cn --arg mode "${remote_commit_mode:-pull-request}" '{mode:$mode}')")"
  accepted
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
}

metadata_candidate() {
  git -C "$repo" branch -M main
  remote_initialize_mode=direct-to-trunk remote_commit_mode=direct-to-trunk remote_committed
  git -C "$repo" branch --set-upstream-to=origin/main main >/dev/null
  metadata_identity
}

metadata_identity() {
  original=$(git -C "$repo" rev-parse HEAD)
  candidate_tree=$(git -C "$repo" rev-parse HEAD^{tree})
  candidate_parent=$(git -C "$repo" rev-parse HEAD^)
  review="$records/independent-review.json"
  jq -cn --arg candidate "$original" '{verdict:"NEEDS_CHANGES",candidate:$candidate,findings:[{scope:"commit metadata",title:"Conventional subject required"}]}' >"$review"
}

metadata_fields() {
  jq -cn --arg receipt "$review" --arg original "$original" --arg replacement "$(git -C "$repo" rev-parse HEAD)" \
    --arg tree "$candidate_tree" --arg parent "$candidate_parent" \
    '{command:"independent publication review",receipt_file:$receipt,review_kind:"independent-publication",original_oid:$original,replacement_oid:$replacement,tree_oid:$tree,parent_oid:$parent,remote:"origin",ref:"refs/heads/main"}'
}

@test "metadata review failure reconciles a sibling amendment and requires fresh exact verification and review" {
  metadata_candidate
  before=$record
  git -C "$repo" commit --amend -qm 'test: docs: corrected metadata' -m 'Exercise checkpoint evidence.'
  replacement=$(git -C "$repo" rev-parse HEAD)
  invoke increment-review-metadata-failure "$(metadata_fields)" metadata-failure
  accepted
  cp "$records/request.json" "$records/recovery-request.json"
  recovery_output=$output
  [ "$(jq -r '.next_action' <<<"$record")" = repair-exact-identity-verification ]
  [ "$(jq -r '.delivery.commit_oid' <<<"$record")" = "$replacement" ]
  [ "$(jq -r '.gates.exact_identity_verification_receipt.outcome' <<<"$record")" = fail ]
  [ "$(jq -r '.gates.increment_review_receipt // .gates.terminal_review_receipt' <<<"$record")" = null ]
  [ "$(jq -c '[.baseline_oid,.test,.gates.lightweight_review_receipt,.gates.fast_gate_receipt,.ci]' <<<"$record")" = "$(jq -c '[.baseline_oid,.test,.gates.lightweight_review_receipt,.gates.fast_gate_receipt,.ci]' <<<"$before")" ]
  [ "$(jq -r '.metadata_recovery.original_oid' <<<"$output")" = "$original" ]
  [ "$(jq -r '.metadata_recovery.observed_remote_oid' <<<"$output")" = "$candidate_parent" ]
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  [ "$status" -ne 0 ]
  invoke exact-verify-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  invoke exact-verify-retry "$(evidence_fields)"
  accepted
  invoke increment-review-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = increment-review ]
  invoke increment-review-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = push ]
  latest=$(sha256sum "$target")
  run bash -c 'cd "$1" && exec "$2" task metadata-failure increment-review-metadata-failure "$3"' _ "$repo" "$transition" "$records/recovery-request.json"
  [ "$status" -eq 0 ]
  [ "$(jq -cS . <<<"$output")" = "$(jq -cS . <<<"$recovery_output")" ]
  [ "$(sha256sum "$target")" = "$latest" ]
}

@test "metadata review failure supports original HEAD then normal amendment and preserves earlier CI history" {
  metadata_candidate
  invoke increment-review-pass "$(evidence_fields)"
  accepted
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  earlier_success=$(ci_fields old-run success)
  invoke ci-register "$(ci_fields old-run running)"
  accepted
  invoke begin-edit "$(evidence_fields '{"causal_edit":"next fixture increment"}')"
  accepted
  printf 'next increment\n' >>"$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  git -C "$repo" commit -qam 'test: second increment' -m 'Exercise checkpoint evidence.'
  invoke commit-success "$(evidence_fields '{"mode":"direct-to-trunk"}')"
  accepted
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
  metadata_identity
  before=$record
  invoke increment-review-metadata-failure "$(metadata_fields)"
  accepted
  [ "$(jq -c '.ci.runs' <<<"$record")" = "$(jq -c '.ci.runs' <<<"$before")" ]
  [ "$(jq -r '.baseline_oid' <<<"$record")" = "$baseline" ]
  invoke ci-observe "$earlier_success"
  accepted
  git -C "$repo" commit --amend -qm 'test: docs: actual repair' -m 'Exercise checkpoint evidence.'
  invoke exact-verify-retry "$(evidence_fields)"
  accepted
  [ "$(jq -r '.delivery.commit_oid' <<<"$record")" = "$(git -C "$repo" rev-parse HEAD)" ]
  [ "$(jq -r '.next_action' <<<"$record")" = verify-exact-commit ]
}

@test "metadata review failure rejects dirty source index untracked files and changed tree or parent" {
  metadata_candidate
  before=$(sha256sum "$target")
  printf 'dirty\n' >>"$repo/source"
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]; [[ "$output" == *"changed source"* ]]
  git -C "$repo" add source
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]; [[ "$output" == *"changed source"* ]]
  git -C "$repo" restore --source=HEAD --staged --worktree source
  printf 'untracked\n' >"$repo/extra"
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]; [[ "$output" == *"changed source"* ]]
  rm "$repo/extra"
  printf 'changed committed source\n' >>"$repo/source"
  git -C "$repo" commit -qam 'test: changed source' -m 'Exercise checkpoint evidence.'
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]; [[ "$output" == *"changed source"* ]]
  git -C "$repo" restore --source="$original" --staged --worktree source
  git -C "$repo" commit -qm 'test: restored source but changed parent' -m 'Exercise checkpoint evidence.'
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]; [[ "$output" == *"tree and single parent"* ]]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "metadata review failure rejects index-only changes concealed by restored worktree bytes" {
  metadata_candidate
  before=$(sha256sum "$target")
  before_receipts=$(sha256sum "$target.operations/"*.json)
  printf 'staged source change\n' >>"$repo/source"
  git -C "$repo" add source
  git -C "$repo" restore --source=HEAD --worktree source
  run git -C "$repo" diff --exit-code HEAD --
  [ "$status" -eq 0 ]
  run git -C "$repo" diff --cached --quiet HEAD --
  [ "$status" -eq 1 ]
  invoke increment-review-metadata-failure "$(metadata_fields)" index-only
  [ "$status" -ne 0 ]; [[ "$output" == *"clean index"* ]]
  [ "$(sha256sum "$target")" = "$before" ]
  [ "$(sha256sum "$target.operations/"*.json)" = "$before_receipts" ]
  [ ! -e "$target.operations/index-only.json" ]
}

@test "metadata review failure rejects clean-filter hidden source changes" {
  printf 'source filter=normalize\n' >"$repo/.gitattributes"
  git -C "$repo" config filter.normalize.clean "sed 's/hidden/implementation/'"
  git -C "$repo" add .gitattributes
  git -C "$repo" commit -qm 'test: test filter configuration' -m 'Exercise checkpoint evidence.'
  metadata_candidate
  printf 'remote hidden\n' >"$repo/source"
  run git -C "$repo" diff --exit-code
  [ "$status" -eq 0 ]
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]; [[ "$output" == *"changed source"* ]]
}

@test "metadata review failure rejects published candidates descendants and wrong upstream authority" {
  metadata_candidate
  before=$(sha256sum "$target")
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]; [[ "$output" == *"authoritative remote ref"* ]]
  descendant=$(printf 'published descendant\n' | git -C "$repo" commit-tree "$candidate_tree" -p "$original")
  git -C "$repo" push -q origin "$descendant":refs/heads/main
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]; [[ "$output" == *"authoritative remote ref"* ]]
  git -C "$repo" remote add alternate "$remote"
  invoke increment-review-metadata-failure "$(metadata_fields | jq '.remote="alternate"')"
  [ "$status" -ne 0 ]; [[ "$output" == *"configured trunk upstream"* ]]
  invoke increment-review-metadata-failure "$(metadata_fields | jq '.ref="refs/heads/other"')"
  [ "$status" -ne 0 ]; [[ "$output" == *"configured trunk upstream"* ]]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "metadata review failure rejects wrong identities review evidence and stale requests without mutation" {
  metadata_candidate
  before=$(sha256sum "$target")
  for field in original_oid replacement_oid tree_oid parent_oid; do
    invalid_oid=$baseline
    if [ "$field" = parent_oid ]; then
      invalid_oid=$original
    fi
    invoke increment-review-metadata-failure "$(metadata_fields | jq --arg field "$field" --arg oid "$invalid_oid" '.[$field]=$oid')"
    [ "$status" -ne 0 ]
  done
  cp "$review" "$records/good-review.json"
  for edit in '.verdict="PASS"' '.candidate="stale"' '.findings=[]' '.findings[0].scope="source"'; do
    jq "$edit" "$records/good-review.json" >"$review"
    invoke increment-review-metadata-failure "$(metadata_fields)"
    [ "$status" -ne 0 ]; [[ "$output" == *"failed independent metadata review"* ]]
  done
  : >"$review"
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]; [[ "$output" == *"nonempty"* ]]
  rm "$review"
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]
  cp "$records/good-review.json" "$review"
  invoke increment-review-metadata-failure "$(metadata_fields | jq '.review_kind="self-review"')"
  [ "$status" -ne 0 ]
  jq '.expected_generation=0' "$records/request.json" >"$records/stale.json"
  run bash -c 'cd "$1" && exec "$2" task stale increment-review-metadata-failure "$3"' _ "$repo" "$transition" "$records/stale.json"
  [ "$status" -ne 0 ]; [[ "$output" == *"stale checkpoint"* ]]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "metadata review failure reads the push destination and holds unavailable ambiguous or credentialed authority" {
  metadata_candidate
  before=$(sha256sum "$target")
  published="$BATS_TEST_TMPDIR/published.git"
  git init --bare -q "$published"
  git -C "$repo" push -q "$published" HEAD:refs/heads/main
  git -C "$repo" config remote.origin.pushurl "$published"
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]; [[ "$output" == *"authoritative remote ref"* ]]
  git -C "$repo" config --add remote.origin.pushurl "$remote"
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]; [[ "$output" == *"one push destination"* ]]
  git -C "$repo" config --unset-all remote.origin.pushurl
  git -C "$repo" config remote.origin.pushurl "$BATS_TEST_TMPDIR/missing.git"
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]
  git -C "$repo" config remote.origin.pushurl 'https://example.invalid/repo?token=test-secret'
  invoke increment-review-metadata-failure "$(metadata_fields)"
  [ "$status" -ne 0 ]; [[ "$output" == *"must not embed credentials"* ]]
  [[ "$output" != *test-secret* ]]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "metadata review failure cannot be minted by a compatibility record or replayed with changed input" {
  metadata_candidate
  before=$(sha256sum "$target")
  predecessor=$(sha256sum "$target" | cut -d ' ' -f 1)
  generation=$(jq '.generation + 1' <<<"$record")
  printf 'checkpoint-v1 %s\n' "$(jq -c --arg predecessor "$predecessor" '.generation += 1 | .predecessor_sha256=$predecessor | .next_action="repair-exact-identity-verification" | .gates.exact_identity_verification_receipt={outcome:"fail",receipt_ref:"fabricated fixture evidence"}' <<<"$record")" >"$records/compatibility.txt"
  run bash -c 'cd "$1" && operation=increment-review-metadata-failure "$2" task "$3" "$4" "$5"' _ "$repo" "$ROOT/plugins/development-system/scripts/write-local-checkpoint.sh" "$generation" "$predecessor" "$records/compatibility.txt"
  [ "$status" -ne 0 ]; [[ "$output" == *"commit verification requires a typed transition"* ]]
  [ "$(sha256sum "$target")" = "$before" ]
  invoke increment-review-metadata-failure "$(metadata_fields)" metadata-failure
  accepted
  latest=$(sha256sum "$target")
  invoke increment-review-metadata-failure "$(metadata_fields | jq '.command="different review"')" metadata-failure
  [ "$status" -ne 0 ]; [[ "$output" == *"operation id already used"* ]]
  [ "$(sha256sum "$target")" = "$latest" ]
}

ci_fields() {
  evidence_fields "$(jq -cn --arg head "$(git -C "$repo" rev-parse HEAD)" --arg run "$1" --arg status "$2" '{provider:"fixture",run_id:$run,commit_oid:$head,status:$status}')"
}

@test "retained running CI failure can be observed after beginning the next increment" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields outstanding running)"
  accepted
  invoke begin-edit "$(evidence_fields '{"causal_edit":"next approved increment"}')"
  accepted
  workflow="$(dirname "$transition")/workflow.sh"
  echo modified >>"$repo/source"
  (cd "$repo" && "$workflow" status task) | jq -e '.available_operations | index("ci-observe")==null'
  git -C "$repo" show HEAD:source >"$repo/source"
  invoke ci-observe "$(ci_fields outstanding failure)"
  accepted
  [ "$(jq -r '.ci.runs[-1].status' <<<"$record")" = failure ]
  [ "$(jq -r '.next_action' <<<"$record")" = enter-ci-recovery ]
  invoke ci-recovery "$(evidence_fields '{"causal_repair":"repair observed required CI failure"}')"
  accepted
}

@test "a failed required CI hold cannot be cleared by an undiagnosed retry" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields failed failure)"
  accepted
  invoke ci-register "$(ci_fields retry success)"
  [ "$status" -ne 0 ]
  [ "$(jq -r '.next_action' <<<"$(tail -c +15 "$target")")" = enter-ci-recovery ]
}

@test "terminal findings can enter causal repair while exact SHA CI registration is pending" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke terminal-review-remediation "$(evidence_fields '{"causal_repair":"repair independently confirmed terminal finding"}')"
  accepted
  [ "$(jq -r '.state' <<<"$record")" = failing ]
  [ "$(jq -r '.next_action' <<<"$record")" = 'causal-edit: repair independently confirmed terminal finding' ]
}

@test "causally repaired successor may complete CI while preserving historical failure" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  failed_oid=$(git -C "$repo" rev-parse HEAD)
  invoke ci-register "$(ci_fields broken failure)"
  accepted
  invoke ci-recovery "$(evidence_fields '{"causal_repair":"fix actual source failure"}')"
  accepted
  printf 'causally repaired source\n' > "$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  git -C "$repo" add source
  git -C "$repo" commit -m 'test: causal repair' -m 'Exercise checkpoint evidence.' > "$evidence" 2>&1
  invoke commit-success "$(evidence_fields '{"mode":"pull-request"}')"
  accepted
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields repaired success)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = terminal-review ]
  [ "$(jq -r '.ci.runs[0].commit_oid' <<<"$record")" = "$failed_oid" ]
  [ "$(jq -r '.ci.runs[0].status' <<<"$record")" = failure ]
}

@test "transient failure after terminal readiness requires fresh CI before returning" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields initial success)"
  accepted
  invoke ci-register "$(ci_fields later failure)"
  accepted
  invoke ci-retry-diagnosis "$(ci_fields later failure | jq 'del(.status) + {classification:"transient",rationale:"isolated infrastructure fault"}')"
  accepted
  [ "$(jq -r '.ci.terminal_success_run_id' <<<"$record")" = null ]
  [ "$(jq -r '.next_action' <<<"$record")" = monitor-exact-sha-ci ]
  invoke ci-register "$(ci_fields fresh success)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = terminal-review ]
}

@test "remote delivery requires authoritative readback and CI observations append exact SHA history" {
  remote_committed
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  [ "$status" -ne 0 ]
  [ "$(git --git-dir="$remote" rev-parse refs/heads/main)" = "$baseline" ]
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = register-exact-sha-ci-monitor ]
  invoke ci-register "$(ci_fields run-1 queued)"
  accepted
  first=$(jq -c '.ci.runs' <<<"$record")
  invoke ci-observe "$(ci_fields run-1 running)"
  accepted
  invoke ci-observe "$(ci_fields run-1 success)"
  accepted
  [ "$(jq -c '.ci.runs[0:1]' <<<"$record")" = "$first" ]
  [ "$(jq '.ci.runs | length' <<<"$record")" = 3 ]
  [ "$(jq -r '.next_action' <<<"$record")" = terminal-review ]
  invoke terminal-review-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = complete ]
}

@test "terminal review reconciles the exact worktree and confirms one guarded transition" {
  submodule_fixture
  baseline=$(git -C "$repo" rev-parse HEAD)
  git -C "$repo" branch -M review-candidate
  ssh-keygen -q -t ed25519 -N '' -f "$records/review-signing-key"
  printf 'test@example.invalid %s\n' "$(<"$records/review-signing-key.pub")" >"$records/review-allowed-signers"
  git -C "$repo" config gpg.format ssh
  git -C "$repo" config user.signingkey "$records/review-signing-key"
  git -C "$repo" config gpg.ssh.allowedSignersFile "$records/review-allowed-signers"
  git -C "$repo" config commit.gpgsign true
  remote_committed
  git -C "$repo" verify-commit HEAD
  probe="$ROOT/plugins/development-system/scripts/checkpoint-operations.mjs"
  run node "$probe" inspect-repair-push "$repo" task refs/heads/review-candidate
  [ "$status" -eq 0 ]
  jq -e --arg head "$(git -C "$repo" rev-parse HEAD)" '
    .candidate_oid == $head and .completion == null and .generation == 4
  ' <<<"$output"
  git -C "$repo" push -q origin HEAD:refs/heads/review-candidate
  invoke push-readback '{"remote":"origin","ref":"refs/heads/review-candidate"}'
  accepted
  invoke ci-register "$(ci_fields branch-build success)"
  accepted
  invoke ci-register "$(ci_fields pull-request-build success)"
  accepted
  before=$(sha256sum "$target")
  candidate=$(git -C "$repo" rev-parse HEAD)
  run node "$probe" inspect-repair-push "$repo" task refs/heads/review-candidate
  [ "$status" -ne 0 ]
  [[ "$output" == *'not at the exact verified repair push stage'* ]]
  run node "$probe" inspect-terminal-review "$repo" task refs/heads/review-candidate
  [ "$status" -eq 0 ]
  jq -e --arg candidate "$candidate" --arg baseline "$baseline" --arg digest "${before%% *}" '
    .candidate_oid == $candidate and .baseline_oid == $baseline and .record_sha256 == $digest and
    .checkpoint_id == "task" and .generation == 7 and .ref == "refs/heads/review-candidate" and
    .ci.terminal_success_run_id == "pull-request-build" and
    ([.ci.runs[] | select(.commit_oid == $candidate and .status == "success") | .run_id]
      == ["branch-build", "pull-request-build"])
  ' <<<"$output"
  first=$output
  other="$BATS_TEST_TMPDIR/other"
  git -C "$repo" worktree add -qb same-head "$other" HEAD
  run env GIT_DIR="$repo/.git" GIT_WORK_TREE="$repo" node "$probe" inspect-terminal-review "$other" task refs/heads/review-candidate
  [ "$status" -ne 0 ]
  [[ "$output" == *'wrong worktree branch for terminal review'* ]]
  run env GIT_DIR="$other/.git" GIT_WORK_TREE="$other" node "$probe" inspect-terminal-review "$repo" task refs/heads/review-candidate
  [ "$status" -eq 0 ]
  [ "$output" = "$first" ]
  duplicate="$BATS_TEST_TMPDIR/duplicate"
  git -C "$repo" worktree add -q --force "$duplicate" review-candidate
  run node "$probe" inspect-terminal-review "$repo" task refs/heads/review-candidate
  [ "$status" -ne 0 ]
  [[ "$output" == *'terminal review branch does not identify a unique worktree'* ]]
  git -C "$repo" worktree remove "$duplicate"

  git -C "$repo" update-index --assume-unchanged source
  printf 'hidden raw drift\n' >"$repo/source"
  run node "$probe" inspect-terminal-review "$repo" task refs/heads/review-candidate
  [ "$status" -ne 0 ]
  [[ "$output" == *'live source differs from the committed candidate'* ]]
  git -C "$repo" update-index --no-assume-unchanged source
  git -C "$repo" restore source
  git -C "$repo/child" update-index --assume-unchanged file
  printf 'hidden child drift\n' >"$repo/child/file"
  [ -z "$(git -C "$repo/child" status --porcelain)" ]
  run node "$probe" inspect-terminal-review "$repo" task refs/heads/review-candidate
  [ "$status" -ne 0 ]
  [[ "$output" == *'submodule live source differs from its committed candidate'* ]]
  git -C "$repo/child" update-index --no-assume-unchanged file
  git -C "$repo/child" restore file
  printf 'pending\n' >"$target.pending-operation"
  run node "$probe" inspect-terminal-review "$repo" task refs/heads/review-candidate
  [ "$status" -ne 0 ]
  [[ "$output" == *'pending checkpoint publication; recovery hold'* ]]
  [ "$(<"$target.pending-operation")" = pending ]
  rm "$target.pending-operation"
  review_fields=$(evidence_fields "$(jq -c '{expected_ref:.ref,expected_source_sha256:.source_sha256}' <<<"$first")")
  evidence_digest=$(sha256sum "$evidence")
  review_op="pi-terminal-${evidence_digest%% *}"
  invoke_cwd=$other invoke terminal-review-pass "$review_fields" "$review_op"
  [ "$status" -ne 0 ]
  [[ "$output" == *'wrong worktree branch for terminal review'* ]]
  [ "$(sha256sum "$target")" = "$before" ]
  invoke terminal-review-pass "$(jq -c '.expected_source_sha256 = "stale-scope"' <<<"$review_fields")" "$review_op"
  [ "$status" -ne 0 ]
  [[ "$output" == *'terminal-review worktree fence changed'* ]]
  git -C "$repo" commit -q --allow-empty -m replacement
  run node "$probe" inspect-terminal-review "$repo" task refs/heads/review-candidate
  [ "$status" -ne 0 ]
  [[ "$output" == *'checkpoint candidate differs from HEAD'* ]]
  [ "$(sha256sum "$target")" = "$before" ]
  git -C "$repo" reset -q --hard "$candidate"
  invoke terminal-review-pass "$review_fields" "$review_op"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = complete ]
  [ "$(jq -r '.generation' <<<"$record")" -eq 8 ]
  after=$(sha256sum "$target")
  run bash -c 'cd "$1" && exec "$2" task "$3" terminal-review-pass "$4"' _ "$repo" "$transition" "$review_op" "$records/request.json"
  [ "$status" -eq 0 ]
  [ "$(sha256sum "$target")" = "$after" ]
  jq -e --arg candidate "$candidate" '.record.gates.terminal_review_receipt.head_oid == $candidate and .terminal_review_fence.ref == "refs/heads/review-candidate"' <<<"$output"
  run node "$probe" inspect-completed-terminal-review "$repo" task refs/heads/review-candidate "$review_op"
  [ "$status" -eq 0 ]
  jq -e --arg digest "${after%% *}" --arg previous "${before%% *}" --arg op "$review_op" '
    .record_sha256 == $digest and .generation == 8 and
    .completion.operation_id == $op and .completion.predecessor_sha256 == $previous
  ' <<<"$output"
  completed=$output
  run node "$probe" inspect-terminal-review-resume "$repo" task refs/heads/review-candidate
  [ "$status" -eq 0 ]
  [ "$output" = "$completed" ]
  run node "$probe" inspect-terminal-review-resume "$other" task refs/heads/review-candidate
  [ "$status" -ne 0 ]
  run node "$probe" inspect-completed-terminal-review "$other" task refs/heads/review-candidate "$review_op"
  [ "$status" -ne 0 ]
  run node "$probe" inspect-completed-terminal-review "$repo" task refs/heads/review-candidate wrong-operation
  [ "$status" -ne 0 ]
  run bash -c 'cd "$1" && exec "$2" task "$3" terminal-review-pass "$4"' _ "$other" "$transition" "$review_op" "$records/request.json"
  [ "$status" -ne 0 ]
  [[ "$output" == *'wrong worktree branch for terminal review'* ]]
  [ "$(sha256sum "$target")" = "$after" ]
}

@test "failed CI preserves its observations across a new run and recovery cannot reuse a terminal run" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields 305 failure)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = enter-ci-recovery ]
  invoke ci-observe "$(ci_fields 305 success)"
  [ "$status" -ne 0 ]
  invoke ci-register "$(ci_fields 305/attempts/2 running)"
  [ "$status" -ne 0 ]
  invoke ci-retry-diagnosis "$(ci_fields 305 failure | jq 'del(.status) + {classification:"caused",rationale:"fixture diagnosis"}')"
  [ "$status" -ne 0 ]
  invoke ci-retry-diagnosis "$(ci_fields 305 failure | jq 'del(.status) + {classification:"transient",rationale:"isolated fixture proves infrastructure failed without source change"}')"
  accepted
  invoke ci-register "$(ci_fields 305/attempts/2 running)"
  accepted
  invoke ci-observe "$(ci_fields 305/attempts/2 success)"
  accepted
  [ "$(jq '.ci.runs | length' <<<"$record")" = 3 ]
  [ "$(jq -r '.ci.runs[0].status' <<<"$record")" = failure ]
  [ "$(jq -r '.ci.terminal_success_run_id' <<<"$record")" = 305/attempts/2 ]
  [ "$(jq -r '.next_action' <<<"$record")" = terminal-review ]
}

@test "publication interruption after rename recovers exactly one operation without rewriting authority" {
  shim="$BATS_TEST_TMPDIR/shim"
  mkdir "$shim"
  real_mv=$(command -v mv)
  cat >"$shim/mv" <<'SHIM'
#!/usr/bin/env bash
"$REAL_MV" "$@"
case "${!#}" in *.latest) kill -KILL "$PPID";; esac
SHIM
  chmod +x "$shim/mv"
  export REAL_MV="$real_mv"
  saved_path=$PATH
  export PATH="$shim:$PATH"
  invoke initialize '{"mode":"local-only","causal_edit":"implement fixture"}'
  [ "$status" -ne 0 ]
  [ -f "$target" ]
  [ -f "$target.pending-operation" ]
  before=$(sha256sum "$target")
  export PATH=$saved_path
  run bash -c 'cd "$1" && exec "$2" task op-0 initialize "$3"' _ "$repo" "$transition" "$records/request.json"
  [ "$status" -eq 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  [ ! -e "$target.pending-operation" ]
  [ "$(jq '.record.generation' <<<"$output")" = 0 ]
  printf '{}\n' >"$records/read.json"
  run bash -c 'cd "$1" && exec "$2" task op-0 read "$3"' _ "$repo" "$transition" "$records/read.json"
  [ "$status" -eq 0 ]
  [ "$(jq '.record.generation' <<<"$output")" = 0 ]
}

@test "concurrent retries share one operation receipt and one generation" {
  jq -cn '{expected_generation:0,expected_predecessor:null,mode:"local-only",causal_edit:"implement fixture"}' >"$records/request.json"
  run bash -c '
    cd "$1"
    "$2" task same initialize "$3" >"$4/first" & a=$!
    "$2" task same initialize "$3" >"$4/second" & b=$!
    wait "$a" && wait "$b"
  ' _ "$repo" "$transition" "$records/request.json" "$records"
  [ "$status" -eq 0 ]
  cmp "$records/first" "$records/second"
  [ "$(tail -c +15 "$target" | jq '.generation')" = 0 ]
}

@test "recording a commit rejects unreviewed source and never creates Git commits" {
  reviewed
  before=$(sha256sum "$target")
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  [ "$status" -ne 0 ]
  [ "$(git -C "$repo" rev-parse HEAD)" = "$baseline" ]
  printf 'unreviewed change\n' >"$repo/source"
  git -C "$repo" add source
  git -C "$repo" commit -qm unreviewed
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "exact verification retry accepts a metadata-only repair and rejects source-changing amendments" {
  committed
  invoke exact-verify-fail "$(evidence_fields)"
  accepted
  original_head=$(git -C "$repo" rev-parse HEAD)
  git -C "$repo" commit --amend -qm 'test: repair commit metadata' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
  [ "$(git -C "$repo" rev-parse HEAD)" != "$original_head" ]
  invoke exact-verify-retry "$(evidence_fields)"
  accepted
  [ "$(jq -r '.delivery.commit_oid' <<<"$record")" = "$(git -C "$repo" rev-parse HEAD)" ]
  invoke exact-verify-fail "$(evidence_fields)"
  accepted
  before=$(sha256sum "$target")
  printf 'unverified source\n' >"$repo/source"
  git -C "$repo" add source
  git -C "$repo" commit --amend -qm 'test: source changed' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
  invoke exact-verify-retry "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "reviewed untracked executable symlink and newline paths survive staging and commit" {
  initialize
  printf '#!/bin/sh\nexit 0\n' >"$repo/executable"
  chmod +x "$repo/executable"
  printf 'odd path\n' >"$repo/line
break"
  ln -s executable "$repo/link"
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  printf '#!/bin/sh\necho actual-hook-pass\n' >"$repo/.git/hooks/pre-commit"
  chmod +x "$repo/.git/hooks/pre-commit"
  git -C "$repo" add .
  git -C "$repo" commit -m 'test: path fixture' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = verify-exact-commit ]
}

@test "pre-publication interruption retries without treating a prepared operation as applied" {
  shim="$BATS_TEST_TMPDIR/shim"
  mkdir "$shim"
  real_mv=$(command -v mv)
  cat >"$shim/mv" <<'SHIM'
#!/usr/bin/env bash
case "${!#}" in *.latest) kill -KILL "$PPID"; exit 1;; esac
exec "$REAL_MV" "$@"
SHIM
  chmod +x "$shim/mv"
  export REAL_MV="$real_mv"
  saved_path=$PATH
  export PATH="$shim:$PATH"
  invoke initialize '{"mode":"local-only","causal_edit":"implement fixture"}'
  [ "$status" -ne 0 ]
  [ ! -f "$target" ]
  [ -f "$target.pending-operation" ]
  export PATH=$saved_path
  run bash -c 'cd "$1" && exec "$2" task op-0 initialize "$3"' _ "$repo" "$transition" "$records/request.json"
  [ "$status" -eq 0 ]
  [ "$(tail -c +15 "$target" | jq '.generation')" = 0 ]
  [ ! -f "$target.pending-operation" ]
}

@test "new CI registered before terminal review supersedes earlier green readiness" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields first-build success)"
  accepted
  invoke ci-register "$(ci_fields later-build running)"
  accepted
  [ "$(jq -r '.ci.terminal_success_run_id' <<<"$record")" = null ]
  invoke terminal-review-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  invoke ci-observe "$(ci_fields later-build failure)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = enter-ci-recovery ]
  invoke ci-recovery "$(evidence_fields '{"causal_repair":"repair actual build failure"}')"
  accepted
  [ "$(jq -r '.state' <<<"$record")" = failing ]
  [ "$(jq '.ci.runs | length' <<<"$record")" = 3 ]
  [ "$(jq '[.gates[]] | all(. == null)' <<<"$record")" = true ]
}

@test "subdirectory calls reject commits containing unreviewed tracked or untracked source elsewhere" {
  mkdir -p "$repo/sub"
  printf 'baseline\n' >"$repo/sub/inside"
  git -C "$repo" add sub/inside
  git -C "$repo" commit -qm 'test: subdirectory fixture' -m 'Exercise checkpoint evidence.'
  baseline=$(git -C "$repo" rev-parse HEAD)
  invoke_cwd="$repo/sub"
  initialize
  printf 'reviewed\n' >"$repo/sub/inside"
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  before=$(sha256sum "$target")
  printf 'unreviewed tracked\n' >"$repo/source"
  git -C "$repo" add .
  git -C "$repo" commit -m 'test: fixture with unreviewed outside tracked source' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]

  git -C "$repo" reset -q "$baseline"
  git -C "$repo" checkout -- source
  printf 'unreviewed untracked\n' >"$repo/outside-new"
  git -C "$repo" add .
  git -C "$repo" commit -m 'test: fixture with unreviewed outside new source' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "explicit remote delivery mode rebind preserves required verification and push gates" {
  remote_commit_mode=pull-request
  remote_committed
  [ "$(jq -r '.delivery.mode' <<<"$record")" = pull-request ]
  [ "$(jq -r '.next_action' <<<"$record")" = push ]
  [ "$(jq -r '.baseline_oid' <<<"$record")" = "$baseline" ]
}

@test "explicit PR to trunk rebind retains remote delivery gates" {
  remote_initialize_mode=pull-request
  remote_commit_mode=direct-to-trunk
  remote_committed
  [ "$(jq -r '.delivery.mode' <<<"$record")" = direct-to-trunk ]
  [ "$(jq -r '.next_action' <<<"$record")" = increment-review ]
}

@test "delivery mode rebind cannot cross local and remote gate families" {
  reviewed
  git -C "$repo" add source
  git -C "$repo" commit -m 'test: actual local fixture' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
  before=$(sha256sum "$target")
  invoke commit-success "$(evidence_fields '{"mode":"pull-request"}')"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "begin edit from pending CI clears credits preserves history and permits the next gated increment" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields pending-build running)"
  accepted
  first=$(jq -c '.ci.runs' <<<"$record")
  invoke begin-edit "$(evidence_fields '{"causal_edit":"repair reproduced delivery helper gap"}')" causal-increment
  accepted
  [ "$(jq -r '.state' <<<"$record")" = awaiting-causal-edit ]
  [ "$(jq -r '.next_action' <<<"$record")" = 'causal-edit: repair reproduced delivery helper gap' ]
  [ "$(jq -r '.baseline_oid' <<<"$record")" = "$baseline" ]
  [ "$(jq -c '.ci.runs' <<<"$record")" = "$first" ]
  [ "$(jq '[.test,.delivery,.ci.terminal_success_run_id,.gates[]] | all(. == null)' <<<"$record")" = true ]
  cp "$records/request.json" "$records/begin-request.json"
  before=$(sha256sum "$target")
  run bash -c 'cd "$1" && exec "$2" task causal-increment begin-edit "$3"' _ "$repo" "$transition" "$records/begin-request.json"
  [ "$status" -eq 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  [ "$status" -ne 0 ]
  printf 'causal next increment\n' >"$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  git -C "$repo" add source
  git -C "$repo" commit -m 'test: causal next increment' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
  invoke commit-success "$(evidence_fields '{"mode":"pull-request"}')"
  accepted
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields next-build queued)"
  accepted
  [ "$(jq -c '.ci.runs[0:1]' <<<"$record")" = "$first" ]
  [ "$(jq '.ci.runs | length' <<<"$record")" = 2 ]
}

@test "begin edit rejects source drift and failed CI recovery holds" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  printf 'premature edit\n' >"$repo/source"
  before=$(sha256sum "$target")
  invoke begin-edit "$(evidence_fields '{"causal_edit":"next increment"}')"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  git -C "$repo" checkout -- source
  invoke ci-register "$(ci_fields failed-build failure)"
  accepted
  before=$(sha256sum "$target")
  invoke begin-edit "$(evidence_fields '{"causal_edit":"next increment"}')"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  invoke ci-recovery "$(evidence_fields '{"causal_repair":"fix actual CI failure"}')"
  accepted
}

@test "remote delivery mode cannot weaken to local-only at successful commit" {
  remote_reviewed
  git -C "$repo" add source
  git -C "$repo" commit -m 'test: actual remote fixture' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
  before=$(sha256sum "$target")
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  [[ "$output" == *'cannot cross local-only and remote delivery gates'* ]]
}

@test "begin edit after terminal success retires its current CI credit without losing observations" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields completed-build success)"
  accepted
  invoke terminal-review-pass "$(evidence_fields)"
  accepted
  first=$(jq -c '.ci.runs' <<<"$record")
  invoke begin-edit "$(evidence_fields '{"causal_edit":"next approved increment"}')"
  accepted
  [ "$(jq -c '.ci.runs' <<<"$record")" = "$first" ]
  [ "$(jq -r '.ci.terminal_success_run_id' <<<"$record")" = null ]
  [ "$(jq -r '.state' <<<"$record")" = awaiting-causal-edit ]
}

@test "begin edit after local delivery preserves the local gate family" {
  local_delivery
  invoke begin-edit "$(evidence_fields '{"causal_edit":"next approved local increment"}')"
  accepted
  [ "$(jq -r '.state' <<<"$record")" = awaiting-causal-edit ]
  [ "$(jq '.ci.runs | length' <<<"$record")" = 0 ]
  printf 'next local increment\n' >"$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"local-snapshot"}')"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = fast-gate ]
}

@test "signed commits ignore signature display configuration in machine-readable ancestry queries" {
  reviewed
  ssh-keygen -q -t ed25519 -N '' -f "$records/signing-key"
  printf 'test@example.invalid %s\n' "$(cat "$records/signing-key.pub")" >"$records/allowed-signers"
  git -C "$repo" config gpg.format ssh
  git -C "$repo" config user.signingkey "$records/signing-key"
  git -C "$repo" config gpg.ssh.allowedSignersFile "$records/allowed-signers"
  git -C "$repo" config log.showSignature true
  printf '#!/bin/sh\necho actual-hook-passed\n' >"$repo/.git/hooks/pre-commit"
  chmod +x "$repo/.git/hooks/pre-commit"
  git -C "$repo" add source
  git -C "$repo" commit -S -m 'test: actually signed fixture' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
  git -C "$repo" verify-commit HEAD >>"$evidence" 2>&1
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = verify-exact-commit ]
  invoke exact-verify-fail "$(evidence_fields)"
  accepted
  git -C "$repo" commit --amend -S -m 'test: repaired signed commit metadata' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
  git -C "$repo" verify-commit HEAD >>"$evidence" 2>&1
  invoke exact-verify-retry "$(evidence_fields)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = verify-exact-commit ]
  [ "$(git -C "$repo" config log.showSignature)" = true ]
}

@test "begin edit after verified push does not invent a CI run when registration awaits PR" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/feature
  invoke push-readback '{"remote":"origin","ref":"refs/heads/feature"}'
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = register-exact-sha-ci-monitor ]
  invoke begin-edit "$(evidence_fields '{"causal_edit":"fix delivery helper before opening PR"}')"
  accepted
  [ "$(jq -r '.state' <<<"$record")" = awaiting-causal-edit ]
  [ "$(jq '.ci.runs | length' <<<"$record")" = 0 ]
  [ "$(jq -r '.ci.terminal_success_run_id' <<<"$record")" = null ]
  [ "$(jq -r '.baseline_oid' <<<"$record")" = "$baseline" ]
}

compatibility_failure() {
  local kind=$1
  generation=$(tail -c +15 "$target" | jq '.generation + 1')
  predecessor=$(sha256sum "$target" | cut -d ' ' -f 1)
  run bash -c 'cd "$1" && exec "$2" task "$3" "$4" "$5" "actual failed gate" "$6" "repair failed gate"' _ "$repo" "$ROOT/plugins/development-system/scripts/record-checkpoint-failure.sh" "$generation" "$predecessor" "$kind" "$evidence"
  accepted
}

compatibility_recovery() {
  local mode=$1 kind=$2
  if [ "$mode" = local-only ]; then passing; else
    remote_reviewed
    if [ "$kind" = lightweight-review ]; then
      invoke hook-failure "$(evidence_fields '{"causal_repair":"prepare another reviewed attempt"}')"
      accepted
      invoke edit-pass "$(evidence_fields)"
      accepted
    fi
  fi
  if [ "$kind" = pre-commit-hook ]; then
    if [ "$mode" = local-only ]; then
      invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
      accepted
    fi
    printf '#!/bin/sh\necho actual-hook-failure >&2\nexit 1\n' >"$repo/.git/hooks/pre-commit"
    chmod +x "$repo/.git/hooks/pre-commit"
    git -C "$repo" add source
    run bash -c 'git -C "$1" commit -m failed >"$2" 2>&1' _ "$repo" "$evidence"
    [ "$status" -ne 0 ]
  else
    printf 'actual review finding: repair fixture\n' >"$evidence"
  fi
  compatibility_failure "$kind"
  printf '#!/bin/sh\necho repaired-hook\n' >"$repo/.git/hooks/pre-commit"
  chmod +x "$repo/.git/hooks/pre-commit"
  printf 'repaired source\n' >"$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  git -C "$repo" add source
  git -C "$repo" commit -m "test: repaired" -m "Exercise repair." >"$evidence" 2>&1
  before=$(sha256sum "$target")
  if [ "$mode" != local-only ]; then
    invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
    [ "$status" -ne 0 ]
    [ "$(sha256sum "$target")" = "$before" ]
  fi
  invoke commit-success "$(evidence_fields "$(jq -cn --arg mode "$mode" '{mode:$mode}')")"
  accepted
}

@test "repair compatibility hook failure retains remote gate family" { compatibility_recovery direct-to-trunk pre-commit-hook; }
@test "repair compatibility review failure retains remote gate family" { compatibility_recovery direct-to-trunk lightweight-review; }
@test "repair compatibility hook failure retains genuine local mode" { compatibility_recovery local-only pre-commit-hook; }
@test "repair compatibility review failure retains genuine local mode" { compatibility_recovery local-only lightweight-review; }

@test "legacy retest cannot downgrade a retained remote delivery family" {
  remote_reviewed
  rm "$target.operations/op-2.json"
  invoke legacy-retest "$(evidence_fields '{"mode":"local-only"}')"
  [ "$status" -ne 0 ]
  [[ "$output" == *"delivery family"* ]]
  invoke legacy-retest "$(evidence_fields '{"mode":"pull-request"}')"
  accepted
  jq -e '.delivery_mode == "pull-request" and .record.next_action == "lightweight-review"' <<<"$output"
}

@test "legacy retest restores explicit mode before fresh review and signed commit" {
  reviewed
  invoke legacy-retest "$(evidence_fields '{"mode":"local-only"}')"
  [ "$status" -ne 0 ]
  rm "$target.operations/op-2.json"
  (cd "$repo" && "$(dirname "$transition")/workflow.sh" status task) | jq -e '.available_operations == ["legacy-retest"]'
  invoke legacy-retest "$(evidence_fields '{"mode":"local-only"}')"
  accepted
  jq -e '.next_action == "lightweight-review" and .gates.lightweight_review_receipt == null' <<<"$record"
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  git -C "$repo" commit -qam 'test: resume legacy work' -m 'Exercise recovery without relying on earlier receipts.'
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  accepted
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
}

@test "repair unknown legacy mode holds typed continuation without reusing older receipts" {
  passing
  # Publish the supported compatibility failure as a legacy record: its original
  # typed receipt is deliberately absent, but the older initialize receipt stays.
  rm "$target.operations/op-1.json"
  compatibility_failure lightweight-review
  (cd "$repo" && "$(dirname "$transition")/workflow.sh" status task) | jq -e '.hold and .available_operations==[]'
  before=$(sha256sum "$target")
  invoke edit-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [[ "$output" == *'delivery mode'*'compatibility'* ]]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "repair filtered snapshot preserves raw reviewed bytes across staging and commit" {
  printf '*.txt text eol=lf\n*.clean filter=fixture\n' >"$repo/.gitattributes"
  git -C "$repo" config filter.fixture.clean 'tr -d X'
  git -C "$repo" add .gitattributes
  git -C "$repo" commit -qm attributes
  initialize
  printf 'one\r\ntwo\r\n' >"$repo/new.txt"
  printf 'aXb\n' >"$repo/new.clean"
  printf 'executable\n' >"$repo/odd"$'\n\377'
  chmod +x "$repo/odd"$'\n\377'
  ln -s $'target\n' "$repo/link"
  invoke edit-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.snapshot.untracked_sha256' <<<"$record")" = "$(legacy_untracked_digest)" ]
  raw_source=$(jq -r '.source_sha256' <<<"$output")
  printf 'one\ntwo\n' >"$repo/new.txt"
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  [ "$status" -ne 0 ]
  printf 'one\r\ntwo\r\n' >"$repo/new.txt"
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  git -C "$repo" add .
  git -C "$repo" commit -qm 'test: filtered' -m 'Exercise filtered source.'
  # Raw drift hidden by the clean filter must not inherit review credit.
  printf 'abX\n' >"$repo/new.clean"
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  [ "$status" -ne 0 ]
  printf 'aXb\n' >"$repo/new.clean"
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  accepted
  [ "$(jq -r '.source_sha256' <<<"$output")" = "$raw_source" ]
  invoke exact-verify-fail "$(evidence_fields)"
  accepted
  invoke exact-verify-retry "$(evidence_fields)"
  accepted
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
}

submodule_fixture() {
  child="$records/child"
  git init -q "$child"
  git -C "$child" config user.name Test
  git -C "$child" config user.email test@example.invalid
  printf 'child baseline\n' >"$child/file"
  git -C "$child" add file
  git -C "$child" commit -qm child
  git -C "$repo" -c protocol.file.allow=always submodule add -q "$child" child
  git -C "$repo/child" config user.name Test
  git -C "$repo/child" config user.email test@example.invalid
  git -C "$repo" commit -qam submodule
}

@test "repair clean gitlink uses actual child HEAD and survives parent staging" {
  submodule_fixture
  initialize
  printf 'child successor\n' >"$repo/child/file"
  git -C "$repo/child" commit -qam successor
  invoke edit-pass "$(evidence_fields)"
  accepted
  source_identity=$(jq -r '.source_sha256' <<<"$output")
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  git -C "$repo" add child
  git -C "$repo" commit -qm successor
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  accepted
  [ "$(jq -r '.source_sha256' <<<"$output")" = "$source_identity" ]
}

@test "repair gitlink dirty untracked missing and different child HEAD hold without publishing" {
  submodule_fixture
  initialize
  printf 'parent edit\n' >"$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  before=$(sha256sum "$target")
  git -C "$repo" config submodule.child.ignore all
  printf 'dirty child\n' >"$repo/child/file"
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  [ "$status" -ne 0 ]
  [[ "$output" == *'submodule'*'dirty'* ]]
  git -C "$repo/child" restore file
  touch "$repo/child/untracked"
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  [ "$status" -ne 0 ]
  rm "$repo/child/untracked"
  printf 'unreviewed child\n' >"$repo/child/file"
  git -C "$repo/child" commit -qam drift
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  [ "$status" -ne 0 ]
  git -C "$repo" submodule deinit -q -f child
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  [ "$status" -ne 0 ]
  [[ "$output" == *'submodule'*'initialize'* ]]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "repair source hashing bounds regular file reads and equals raw Git blobs" {
  initialize
  dd if=/dev/zero of="$repo/large" bs=1048576 count=3 status=none
  cat >"$records/bounded.cjs" <<'JS'
const fs = require('node:fs');
const original = fs.readFileSync;
fs.readFileSync = function (file, ...args) {
  if (String(file).endsWith('/large')) throw new Error('whole source file allocation forbidden');
  return original.call(this, file, ...args);
};
const read = fs.readSync;
fs.readSync = function (fd, buffer, offset, length, position) {
  if (fs.readlinkSync(`/proc/self/fd/${fd}`).endsWith('/large')) {
    if (buffer.length > 65536 || length > 65536) throw new Error('unbounded source chunk');
    fs.appendFileSync(process.env.CHUNK_LOG, `${length}\n`);
  }
  return read.call(this, fd, buffer, offset, length, position);
};
JS
  export NODE_OPTIONS="--require=$records/bounded.cjs" CHUNK_LOG="$records/chunks"
  invoke edit-pass "$(evidence_fields)"
  accepted
  [ "$(wc -l <"$CHUNK_LOG")" -ge 48 ]
  actual=$(jq -r '.source_sha256' <<<"$output")
  expected=$( { for name in large source; do
    printf '100644\0%s\0%s\n' "$name" "$(git -C "$repo" hash-object --no-filters -- "$name")"
  done; } | sha256sum | cut -d ' ' -f 1)
  [ "$actual" = "$expected" ]
}

@test "repair compatibility stable retry recovers interrupted receipt publication and preserves CAS" {
  remote_reviewed
  compatibility_failure pre-commit-hook
  failure_generation=$generation
  failure_predecessor=$predecessor
  failure_target=$(sha256sum "$target")
  receipt=$(find "$target.operations" -name 'compat-failure-*.json')
  [ -n "$receipt" ]
  # Reconstruct the real writer crash window after publishing .latest but before
  # moving its durable operation intent to the retained receipt directory.
  mv "$receipt" "$target.pending-operation"
  run bash -c 'cd "$1" && exec "$2" task "$3" "$4" pre-commit-hook "actual failed gate" "$5" "repair failed gate"' _ "$repo" "$ROOT/plugins/development-system/scripts/record-checkpoint-failure.sh" "$failure_generation" "$failure_predecessor" "$evidence"
  [ "$status" -eq 0 ]
  [ ! -e "$target.pending-operation" ]
  [ -e "$receipt" ]
  [ "$(sha256sum "$target")" = "$failure_target" ]
  invoke edit-pass "$(evidence_fields)"
  accepted
  before=$(sha256sum "$target")
  run bash -c 'cd "$1" && exec "$2" task "$3" "$4" pre-commit-hook "actual failed gate" "$5" "repair failed gate"' _ "$repo" "$ROOT/plugins/development-system/scripts/record-checkpoint-failure.sh" "$failure_generation" "$failure_predecessor" "$evidence"
  [ "$status" -eq 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  run bash -c 'cd "$1" && exec "$2" task "$3" "$4" pre-commit-hook "different request" "$5" "repair failed gate"' _ "$repo" "$ROOT/plugins/development-system/scripts/record-checkpoint-failure.sh" "$failure_generation" "$failure_predecessor" "$evidence"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "repair nested submodule dirt cannot hide behind ignore settings" {
  submodule_fixture
  git -C "$repo/child" -c protocol.file.allow=always submodule add -q "$child" nested
  git -C "$repo/child" commit -qam nested
  git -C "$repo" commit -qam nested
  initialize
  printf 'parent edit\n' >"$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  git -C "$repo" config submodule.child.ignore all
  git -C "$repo/child" config submodule.nested.ignore all
  printf 'nested dirt\n' >"$repo/child/nested/file"
  before=$(sha256sum "$target")
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  [ "$status" -ne 0 ]
  [[ "$output" == *'submodule'*'dirty'* ]]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "repair SHA256 raw identities preserve executable symlink and odd path bytes" {
  repo="$BATS_TEST_TMPDIR/sha256"
  git init -q --object-format=sha256 "$repo"
  git -C "$repo" config user.name Test
  git -C "$repo" config user.email test@example.invalid
  printf 'baseline\n' >"$repo/source"
  git -C "$repo" add source
  git -C "$repo" commit -qm baseline
  target="$repo/.git/development-system/checkpoints/task.latest"
  initialize
  odd=$'odd\n\377'
  printf 'binary\0payload\n' >"$repo/$odd"
  chmod +x "$repo/$odd"
  ln -s $'target\n' "$repo/link"
  invoke edit-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.snapshot.untracked_sha256' <<<"$record")" = "$(legacy_untracked_digest)" ]
  actual=$(jq -r '.source_sha256' <<<"$output")
  expected=$( {
    printf '120000\0link\0%s\n' "$(printf 'target\n' | git -C "$repo" hash-object --stdin)"
    printf '100755\0%s\0%s\n' "$odd" "$(git -C "$repo" hash-object --no-filters -- "$odd")"
    printf '100644\0source\0%s\n' "$(git -C "$repo" hash-object --no-filters -- source)"
  } | sha256sum | cut -d ' ' -f 1)
  [ "$actual" = "$expected" ]
}

@test "repair changing a file during chunk reading holds publication" {
  initialize
  dd if=/dev/zero of="$repo/large" bs=1048576 count=1 status=none
  cat >"$records/change-during-read.cjs" <<'JS'
const fs = require('node:fs');
const read = fs.readSync;
let changed = false;
fs.readSync = function (fd, ...args) {
  const count = read.call(this, fd, ...args);
  const name = fs.readlinkSync(`/proc/self/fd/${fd}`);
  if (!changed && name.endsWith('/large')) {
    changed = true;
    fs.truncateSync(name, 0);
  }
  return count;
};
JS
  export NODE_OPTIONS="--require=$records/change-during-read.cjs"
  before=$(sha256sum "$target")
  invoke edit-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [[ "$output" == *'source file changed while hashing'* ]]
  [ "$(sha256sum "$target")" = "$before" ]
}

# Independent checkpoint-v1 oracle: the publisher's original shell algorithm,
# using path-aware Git hashes and raw symlink targets rather than the JS helper.
legacy_untracked_digest() {
  git -C "$repo" ls-files --full-name --others --exclude-standard -z |
    while IFS= read -r -d '' name; do
      if [ -L "$repo/$name" ]; then
        mode=120000
        oid=$(node -e 'process.stdout.write(require("node:fs").readlinkSync(process.argv[1], {encoding:"buffer"}))' "$repo/$name" | git -C "$repo" hash-object --stdin)
      else
        mode=100644
        [ ! -x "$repo/$name" ] || mode=100755
        oid=$(git -C "$repo" hash-object -- "$name")
      fi
      printf '%s\0%s\0%s\n' "$mode" "$name" "$oid"
    done | sha256sum | cut -d ' ' -f 1
}

@test "repair canonical mode retains legacy execute access while raw mode binds execute bits" {
  initialize
  printf 'group execute only\n' >"$repo/group-only"
  chmod 0654 "$repo/group-only"
  [ ! -x "$repo/group-only" ]
  invoke edit-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.snapshot.untracked_sha256' <<<"$record")" = "$(legacy_untracked_digest)" ]
  expected=$( {
    printf '100755\0group-only\0%s\n' "$(git -C "$repo" hash-object --no-filters -- group-only)"
    printf '100644\0source\0%s\n' "$(git -C "$repo" hash-object --no-filters -- source)"
  } | sha256sum | cut -d ' ' -f 1)
  [ "$(jq -r '.source_sha256' <<<"$output")" = "$expected" ]
}

@test "repair normalized raw edit during publication rejects stale review credit" {
  printf '*.txt text eol=lf\n' >"$repo/.gitattributes"
  git -C "$repo" add .gitattributes
  git -C "$repo" commit -qm attributes
  initialize
  printf 'text\n' >"$repo/new.txt"
  invoke edit-pass "$(evidence_fields)"
  accepted
  real_node=$(command -v node)
  mkdir "$records/wrappers"
  cat >"$records/wrappers/node" <<'SH'
#!/usr/bin/env bash
if [[ ${2:-} == stage && -e $RACE_MARKER ]]; then
  rm "$RACE_MARKER"
  printf 'text\r\n' >"$RACE_SOURCE"
fi
exec "$REAL_NODE" "$@"
SH
  chmod +x "$records/wrappers/node"
  export REAL_NODE="$real_node" RACE_MARKER="$records/race" RACE_SOURCE="$repo/new.txt"
  export PATH="$records/wrappers:$PATH"
  touch "$RACE_MARKER"
  before=$(sha256sum "$target")
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  [ "$status" -ne 0 ]
  [[ "$output" == *'raw source changed while publishing'* ]]
  [ "$(sha256sum "$target")" = "$before" ]
  [ ! -e "$target.pending-operation" ]
  # Record the real publication failure and rerun testing/review on the changed
  # bytes. A rejected review cannot silently credit the new content.
  printf 'publication rejected normalized concurrent source edit\n' >"$evidence"
  invoke lightweight-review-fail "$(evidence_fields '{"causal_repair":"retest changed raw source"}')"
  accepted
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
}

@test "repair invalid UTF8 gitlink paths retain clean child identity through nested review and staging" {
  export TMPDIR="$records/gitlink-temp"
  mkdir "$TMPDIR"
  child_name=$'child-\377'
  nested_name=$'nested-\376'
  child_path="$repo/$child_name"
  nested_path="$child_path/$nested_name"
  git init -q "$child_path"
  git -C "$child_path" config user.name Test
  git -C "$child_path" config user.email test@example.invalid
  printf 'child source\n' >"$child_path/file"
  git init -q "$nested_path"
  git -C "$nested_path" config user.name Test
  git -C "$nested_path" config user.email test@example.invalid
  printf 'nested source\n' >"$nested_path/file"
  git -C "$nested_path" add file
  git -C "$nested_path" commit -qm nested
  git -C "$child_path" add .
  git -C "$child_path" commit -qm child
  git -C "$repo" add -- "$child_name"
  git -C "$repo" commit -qm gitlink
  [ -z "$(git -C "$repo" status --porcelain)" ]
  [ -z "$(git -C "$child_path" status --porcelain)" ]
  initialize
  [ -z "$(find "$TMPDIR" -mindepth 1 -print -quit)" ]
  printf 'reviewed child successor\n' >"$child_path/file"
  git -C "$child_path" commit -qam successor
  invoke edit-pass "$(evidence_fields)"
  accepted
  reviewed_source=$(jq -r '.source_sha256' <<<"$output")
  before=$(sha256sum "$target")
  printf 'nested dirty\n' >"$nested_path/file"
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  [ "$status" -ne 0 ]
  [[ "$output" == *'submodule'*'dirty'* ]]
  [ "$(sha256sum "$target")" = "$before" ]
  [ -z "$(find "$TMPDIR" -mindepth 1 -print -quit)" ]
  git -C "$nested_path" restore file
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  git -C "$repo" add -- "$child_name"
  git -C "$repo" commit -qm successor
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  accepted
  [ "$(jq -r '.source_sha256' <<<"$output")" = "$reviewed_source" ]
  [ -z "$(find "$TMPDIR" -mindepth 1 -print -quit)" ]
}

ignored_gitlink_review() {
  if [ "${1:-sha1}" = sha256 ]; then
    export GIT_DEFAULT_HASH=sha256
    repo="$BATS_TEST_TMPDIR/sha256-repo"
    git init -q "$repo"
    git -C "$repo" config user.name Test
    git -C "$repo" config user.email test@example.invalid
    printf 'baseline\n' >"$repo/source"
    git -C "$repo" add source
    git -C "$repo" commit -qm baseline
    configure_signing
    target="$repo/.git/development-system/checkpoints/task.latest"
  fi
  submodule_fixture
  gitlink_name=child
  if [ "${1:-sha1}" = sha256 ]; then
    gitlink_name=$'child-\377'
    git -C "$repo" mv child "$gitlink_name"
    git -C "$repo" commit -qam 'test: rename child' -m 'Exercise checkpoint evidence.'
  fi
  git -C "$repo" config submodule.child.ignore all
  initialize
  printf 'reviewed child successor\n' >"$repo/$gitlink_name/file"
  git -C "$repo/$gitlink_name" commit -qam successor
  child_head=$(git -C "$repo/$gitlink_name" rev-parse HEAD)
  printf 'parent change\n' >"$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  git -C "$repo" add source
  git -C "$repo" commit -qm 'test: parent file only' -m 'Exercise checkpoint evidence.'
  [ -z "$(git -C "$repo" diff --binary --full-index HEAD --)" ]
}

ignored_gitlink_commit_control() {
  ignored_gitlink_review "$1"
  before=$(sha256sum "$target")
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  [ "$status" -ne 0 ]
  [[ "$output" == *'committed gitlink'* ]]
  [ "$(sha256sum "$target")" = "$before" ]
  git -C "$repo" add -- "$gitlink_name"
  # Staging does not repair the already-created commit.
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  # Amend only this disposable fixture's rejected attempt; the accepted commit
  # must still be a direct successor of the reviewed checkpoint's HEAD.
  git -C "$repo" commit --amend --no-edit -q
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  accepted
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
  invoke local-delivery '{}'
  accepted
}

@test "repair ignored reviewed gitlink omitted from parent commit rejects until actually committed" {
  ignored_gitlink_commit_control sha1
}

@test "repair ignored SHA256 odd-byte gitlink requires the authoritative committed child OID" {
  ignored_gitlink_commit_control sha256
}

@test "repair ignored child drift cannot initialize an uncommitted baseline" {
  submodule_fixture
  git -C "$repo" config submodule.child.ignore all
  printf 'uncommitted child reference\n' >"$repo/child/file"
  git -C "$repo/child" commit -qam successor
  invoke initialize '{"mode":"local-only","causal_edit":"new work"}'
  [ "$status" -ne 0 ]
  [[ "$output" == *'committed gitlink'* ]]
  [ ! -e "$target" ]
  git -C "$repo" add child
  git -C "$repo" commit -qm child
  initialize
}

@test "repair legacy omitted gitlink cannot gain exact verification but can record and repair failure" {
  ignored_gitlink_review sha1
  generation=$(jq '.generation + 1' <<<"$record")
  predecessor=$(sha256sum "$target" | cut -d ' ' -f 1)
  head=$(git -C "$repo" rev-parse HEAD)
  empty=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
  # The compatibility API can hold records created before this repair. Publish
  # such a legacy committed record using the actual omitted-gitlink commit.
  legacy=$(jq -c --argjson generation "$generation" --arg predecessor "$predecessor" --arg head "$head" --arg empty "$empty" --arg evidence "$evidence" '
    .generation=$generation | .predecessor_sha256=$predecessor |
    .snapshot={head_oid:$head,tracked_sha256:$empty,untracked_sha256:$empty} |
    .state="committed" | .gates.fast_gate_receipt=$evidence |
    .delivery={mode:"local-only",commit_oid:$head,pushed_oid:null,local_snapshot:null} |
    .next_action="verify-exact-commit"' <<<"$record")
  printf 'checkpoint-v1 %s\n' "$legacy" >"$records/legacy"
  run bash -c 'cd "$1" && exec "$2" task "$3" "$4" "$5"' _ "$repo" "$ROOT/plugins/development-system/scripts/write-local-checkpoint.sh" "$generation" "$predecessor" "$records/legacy"
  [ "$status" -ne 0 ]
  [[ "$output" == *"commit verification requires a typed transition"* ]]
  # Simulate a record already on disk from an older writer.
  cp "$records/legacy" "$target"
  before=$(sha256sum "$target")
  invoke exact-verify-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [[ "$output" == *'committed gitlink'* ]]
  [ "$(sha256sum "$target")" = "$before" ]
  invoke exact-verify-fail "$(evidence_fields)"
  accepted
  before=$(sha256sum "$target")
  invoke exact-verify-retry "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  git -C "$repo" add child
  git -C "$repo" commit --amend --no-edit -q
  invoke exact-verify-retry "$(evidence_fields)"
  accepted
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
}

committed_gitlink_shape() {
  submodule_fixture
  git -C "$repo" config submodule.child.ignore all
  initialize
  case "$1" in
    added)
      git -C "$repo" -c protocol.file.allow=always submodule add -q "$child" second
      git -C "$repo" config submodule.second.ignore all
      ;;
    removed) git -C "$repo" rm -q child ;;
    renamed) git -C "$repo" mv child $'renamed-\377' ;;
  esac
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  reviewed_source=$(jq -r '.source_sha256' <<<"$output")
  git -C "$repo" commit -qam "$1 gitlink"
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  accepted
  [ "$(jq -r '.source_sha256' <<<"$output")" = "$reviewed_source" ]
}

@test "repair committed gitlink check accepts actually added references" { committed_gitlink_shape added; }
@test "repair committed gitlink check accepts actually removed references" { committed_gitlink_shape removed; }
@test "repair committed gitlink check accepts actually renamed byte paths" { committed_gitlink_shape renamed; }

@test "repair local snapshot may deliver reviewed child before a parent commit" {
  submodule_fixture
  git -C "$repo" config submodule.child.ignore all
  initialize
  printf 'local child successor\n' >"$repo/child/file"
  git -C "$repo/child" commit -qam successor
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"local-snapshot"}')"
  accepted
  invoke fast-gate-pass "$(evidence_fields)"
  accepted
  invoke local-snapshot-delivery "$(evidence_fields)"
  accepted
  invoke terminal-review-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.delivery.commit_oid' <<<"$record")" = null ]
  [ "$(jq -r '.next_action' <<<"$record")" = complete ]
}

@test "repair committed gitlink check catches ignored index drift during publication" {
  ignored_gitlink_review sha1
  old_child=$(git -C "$repo" rev-parse HEAD:child)
  git -C "$repo" add child
  git -C "$repo" commit --amend --no-edit -q
  mkdir "$records/wrappers"
  real_node=$(command -v node)
  cat >"$records/wrappers/node" <<'SH'
#!/usr/bin/env bash
if [[ ${2:-} == stage && -e $GITLINK_RACE_MARKER ]]; then
  rm "$GITLINK_RACE_MARKER"
  git -C "$GITLINK_RACE_REPO" update-index --cacheinfo "160000,$GITLINK_RACE_OLD,child"
fi
exec "$REAL_NODE" "$@"
SH
  chmod +x "$records/wrappers/node"
  export REAL_NODE="$real_node" GITLINK_RACE_MARKER="$records/race"
  export GITLINK_RACE_REPO="$repo" GITLINK_RACE_OLD="$old_child"
  export PATH="$records/wrappers:$PATH"
  touch "$GITLINK_RACE_MARKER"
  before=$(sha256sum "$target")
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  [ "$status" -ne 0 ]
  [[ "$output" == *'committed gitlinks'* ]]
  [ "$(sha256sum "$target")" = "$before" ]
  [ ! -e "$target.pending-operation" ]
  git -C "$repo" reset -q -- child
  invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
  accepted
}

@test "historical failure diagnosis restores registration for an unregistered successor" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  old_oid=$(git -C "$repo" rev-parse HEAD)
  invoke ci-register "$(ci_fields old running)"
  accepted
  invoke begin-edit "$(evidence_fields '{"causal_edit":"next increment"}')"
  accepted
  printf 'new successor source\n' > "$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
  accepted
  git -C "$repo" add source
  git -C "$repo" commit -m "test: successor" -m "Exercise successor." > "$evidence" 2>&1
  invoke commit-success "$(evidence_fields '{"mode":"pull-request"}')"
  accepted
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  old_fields=$(ci_fields old failure | jq --arg oid "$old_oid" '.commit_oid=$oid')
  invoke ci-observe "$old_fields"
  accepted
  invoke ci-retry-diagnosis "$(jq 'del(.status) + {classification:"unrelated",rationale:"old run infrastructure failure"}' <<< "$old_fields")"
  accepted
  [ "$(jq -r '.next_action' <<< "$record")" = register-exact-sha-ci-monitor ]
}

@test "compatibility gate progress cannot delete existing CI diagnoses" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields failed failure)"
  accepted
  invoke ci-recovery "$(evidence_fields '{"causal_repair":"repair diagnosed source failure"}')"
  accepted
  invoke edit-pass "$(evidence_fields)"
  accepted
  generation=$(jq '.generation+1' <<< "$record")
  predecessor=$(sha256sum "$target" | cut -d ' ' -f 1)
  { printf 'checkpoint-v1 '; jq -c --argjson gen "$generation" --arg pred "$predecessor" --arg receipt "$evidence" 'del(.ci.recoveries) | .generation=$gen | .predecessor_sha256=$pred | .gates.lightweight_review_receipt=$receipt | .next_action="commit-through-pre-commit-hook"' <<< "$record"; } > "$records/drop-diagnosis.json"
  run bash -c 'cd "$1" && exec "$2" task "$3" "$4" "$5"' _ "$repo" "${DIAGNOSIS_REPRO_WRITER:-$ROOT/plugins/development-system/scripts/write-local-checkpoint.sh}" "$generation" "$predecessor" "$records/drop-diagnosis.json"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target" | cut -d ' ' -f 1)" = "$predecessor" ]
}

@test "compatibility CI observation cannot skip the distinct terminal review" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields held running)"
  accepted
  generation=$(jq '.generation+1' <<< "$record")
  predecessor=$(sha256sum "$target" | cut -d ' ' -f 1)
  { printf 'checkpoint-v1 '; jq -c --argjson gen "$generation" --arg pred "$predecessor" '.generation=$gen | .predecessor_sha256=$pred | .ci.runs += [(.ci.runs[-1] | .status="success")] | .ci.terminal_success_run_id="held" | .next_action="complete"' <<< "$record"; } > "$records/skip-terminal.json"
  run bash -c 'cd "$1" && exec "$2" task "$3" "$4" "$5"' _ "$repo" "$ROOT/plugins/development-system/scripts/write-local-checkpoint.sh" "$generation" "$predecessor" "$records/skip-terminal.json"
  [ "$status" -ne 0 ]
}

compatibility_stale_ci_success() {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields prior success)"
  accepted
  generation=$(jq '.generation+1' <<< "$record")
  predecessor=$(sha256sum "$target" | cut -d ' ' -f 1)
  before=$(sha256sum "$target")
  { printf 'checkpoint-v1 '; jq -c --argjson gen "$generation" --arg pred "$predecessor" --arg status "$1" '.generation=$gen | .predecessor_sha256=$pred | .ci.runs += [(.ci.runs[-1] | .run_id="newer" | .status=$status)]' <<< "$record"; } > "$records/stale-ci-success.json"
  run bash -c 'cd "$1" && exec "$2" task "$3" "$4" "$5"' _ "$repo" "$ROOT/plugins/development-system/scripts/write-local-checkpoint.sh" "$generation" "$predecessor" "$records/stale-ci-success.json"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "compatibility newer running CI invalidates older success credit" {
  compatibility_stale_ci_success running
}

@test "compatibility newer failed CI preempts older success credit" {
  compatibility_stale_ci_success failure
}

@test "trunk local checkpoints can accumulate but push requires current increment review" {
  remote_initialize_mode=direct-to-trunk remote_commit_mode=direct-to-trunk remote_committed
  [ "$(jq -r '.next_action' <<<"$record")" = increment-review ]
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  [ "$status" -ne 0 ]
  invoke begin-edit "$(evidence_fields '{"causal_edit":"next local increment"}')"
  accepted
  [ "$(jq -r '.state' <<<"$record")" = awaiting-causal-edit ]
  [ "$(jq -r '.gates.increment_review_receipt' <<<"$record")" = null ]
}

@test "trunk increment review permits push but CI still requires final acceptance" {
  remote_initialize_mode=direct-to-trunk remote_commit_mode=direct-to-trunk remote_committed
  invoke increment-review-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = push ]
  [ "$(jq -r '.gates.increment_review_receipt.head_oid' <<<"$record")" = "$(git -C "$repo" rev-parse HEAD)" ]
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields reviewed-trunk success)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = terminal-review ]
  invoke terminal-review-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = complete ]
}

@test "source drift after trunk review blocks push readback and a new edit clears review" {
  remote_initialize_mode=direct-to-trunk remote_commit_mode=direct-to-trunk remote_committed
  invoke increment-review-pass "$(evidence_fields)"
  accepted
  printf 'drift\n' >>"$repo/source"
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  [ "$status" -ne 0 ]
  git -C "$repo" restore source
  invoke begin-edit "$(evidence_fields '{"causal_edit":"renew review for next change"}')"
  accepted
  [ "$(jq -r '.gates.increment_review_receipt' <<<"$record")" = null ]
}

compatibility_forged_review() {
  if [ "$1" = direct-to-trunk ]; then
    remote_initialize_mode=direct-to-trunk remote_commit_mode=direct-to-trunk remote_committed
    next_action=push
  else
    local_delivery
    next_action=complete
  fi
  generation=$(jq '.generation+1' <<< "$record")
  predecessor=$(sha256sum "$target" | cut -d ' ' -f 1)
  { printf 'checkpoint-v1 '; jq -c --argjson gen "$generation" --arg pred "$predecessor" --arg action "$next_action" --arg receipt "$evidence" '.generation=$gen | .predecessor_sha256=$pred | .next_action=$action | .gates.terminal_review_receipt={receipt_ref:$receipt,head_oid:.snapshot.head_oid,baseline_oid:.baseline_oid,source_sha256:("0" * 64)}' <<< "$record"; } > "$records/forged-review.json"
  run bash -c 'cd "$1" && exec "$2" task "$3" "$4" "$5"' _ "$repo" "$ROOT/plugins/development-system/scripts/write-local-checkpoint.sh" "$generation" "$predecessor" "$records/forged-review.json"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target" | cut -d ' ' -f 1)" = "$predecessor" ]
}

@test "compatibility cannot mint trunk publication review credit" {
  compatibility_forged_review direct-to-trunk
}

@test "compatibility cannot mint local completion review credit" {
  compatibility_forged_review local-only
}

@test "two trunk increments publish before final acceptance with immutable task baseline" {
  remote_initialize_mode=direct-to-trunk remote_commit_mode=direct-to-trunk remote_committed
  task_baseline=$(jq -r '.baseline_oid' <<<"$record")
  for increment in first second; do
    invoke terminal-review-pass "$(evidence_fields)"
    [ "$status" -ne 0 ]
    invoke increment-review-pass "$(evidence_fields)"
    accepted
    git -C "$repo" push -q origin HEAD:refs/heads/main
    invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
    accepted
    invoke ci-register "$(ci_fields "$increment" success)"
    accepted
    [ "$(jq -r '.next_action' <<<"$record")" = terminal-review ]
    [ "$(jq -r '.gates.terminal_review_receipt' <<<"$record")" = null ]
    [ "$(jq -r '.baseline_oid' <<<"$record")" = "$task_baseline" ]
    if [ "$increment" = first ]; then
      invoke begin-edit "$(evidence_fields '{"causal_edit":"implement second increment"}')"
      accepted
      [ "$(jq -r '.gates.increment_review_receipt' <<<"$record")" = null ]
      printf 'next implementation\n' >>"$repo/source"
      invoke edit-pass "$(evidence_fields)"
      accepted
      invoke lightweight-review-pass "$(evidence_fields '{"route":"commit"}')"
      accepted
      git -C "$repo" add source
      git -C "$repo" commit -m 'test: second increment' -m 'Exercise checkpoint evidence.' >"$evidence" 2>&1
      invoke commit-success "$(evidence_fields '{"mode":"direct-to-trunk"}')"
      accepted
      invoke exact-verify-pass "$(evidence_fields)"
      accepted
      invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
      [ "$status" -ne 0 ]
    fi
  done
  invoke terminal-review-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = complete ]
}

@test "compatibility cannot mint typed increment review credit" {
  remote_initialize_mode=direct-to-trunk remote_commit_mode=direct-to-trunk remote_committed
  generation=$(jq '.generation+1' <<<"$record")
  predecessor=$(sha256sum "$target" | cut -d ' ' -f 1)
  { printf 'checkpoint-v1 '; jq -c --argjson gen "$generation" --arg pred "$predecessor" --arg receipt "$evidence" '.generation=$gen | .predecessor_sha256=$pred | .next_action="push" | .gates.increment_review_receipt={receipt_ref:$receipt,head_oid:.snapshot.head_oid,baseline_oid:.baseline_oid,source_sha256:("0" * 64)}' <<<"$record"; } >"$records/forged-increment.json"
  run bash -c 'cd "$1" && exec "$2" task "$3" "$4" "$5"' _ "$repo" "$ROOT/plugins/development-system/scripts/write-local-checkpoint.sh" "$generation" "$predecessor" "$records/forged-increment.json"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target" | cut -d ' ' -f 1)" = "$predecessor" ]
}

# Model persisted pre-split records: their terminal receipt meant publication review.
legacy_publication_receipt() {
  record=$(jq '.gates.terminal_review_receipt = .gates.increment_review_receipt | del(.gates.increment_review_receipt)' <<<"$record")
  { printf 'checkpoint-v1 '; jq -c . <<<"$record"; } >"$target"
}

@test "checkpoint status holds for pre-split trunk publication review" {
  remote_initialize_mode=direct-to-trunk remote_commit_mode=direct-to-trunk remote_committed
  cli="$ROOT/plugins/development-system/bin/development-system"
  reviewed=$(jq -c '.next_action = "terminal-review"' <<<"$record")
  printf 'checkpoint-v1 %s\n' "$reviewed" >"$target"
  run "$cli" checkpoint-status --project "$repo" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e '.status == "hold" and .reason == "legacy_review" and .next_action == "terminal-review"' <<<"$output"
  printf 'checkpoint-v1 %s\n' "$(jq -c . <<<"$record")" >"$target"
  invoke increment-review-pass "$(evidence_fields)"
  accepted
  legacy_publication_receipt
  before=$(sha256sum "$target")
  run "$cli" checkpoint-status --project "$repo" --checkpoint-id task
  [ "$status" -eq 0 ]
  jq -e '.status == "hold" and .reason == "legacy_review" and .next_action == "push"' <<<"$output"
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "legacy ready to push review reconciles unchanged source without final credit" {
  remote_initialize_mode=direct-to-trunk remote_commit_mode=direct-to-trunk remote_committed
  invoke increment-review-pass "$(evidence_fields)"
  accepted
  legacy_publication_receipt
  (cd "$repo" && "$(dirname "$transition")/workflow.sh" status task) | jq -e '.available_operations | index("increment-review-pass") != null and index("push-readback") == null'
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  [ "$status" -ne 0 ]
  git -C "$repo" config gpg.ssh.allowedSignersFile "$records/missing"
  invoke increment-review-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [[ "$output" == *"signature verification failed"* ]]
  configure_signing
  invoke increment-review-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = push ]
  [ "$(jq -r '.gates.terminal_review_receipt' <<<"$record")" = null ]
}

@test "legacy publication receipt with pending CI cannot earn final acceptance" {
  remote_initialize_mode=direct-to-trunk remote_commit_mode=direct-to-trunk remote_committed
  invoke increment-review-pass "$(evidence_fields)"
  accepted
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields legacy running)"
  accepted
  legacy_publication_receipt
  invoke ci-observe "$(ci_fields legacy success)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = terminal-review ]
  invoke terminal-review-pass "$(evidence_fields)"
  accepted
  [ "$(jq -r '.next_action' <<<"$record")" = complete ]
  [ "$(jq -r '.gates.terminal_review_receipt.scope' <<<"$record")" = final-acceptance ]
}

@test "compatibility legacy trunk push cannot bypass increment reconciliation" {
  remote_initialize_mode=direct-to-trunk remote_commit_mode=direct-to-trunk remote_committed
  invoke increment-review-pass "$(evidence_fields)"
  accepted
  legacy_publication_receipt
  generation=$(jq '.generation+1' <<<"$record")
  predecessor=$(sha256sum "$target" | cut -d ' ' -f 1)
  { printf 'checkpoint-v1 '; jq -c --argjson gen "$generation" --arg pred "$predecessor" '.generation=$gen | .predecessor_sha256=$pred | .state="pushed-or-delivery-mode-equivalent" | .delivery.pushed_oid=.snapshot.head_oid | .next_action="register-exact-sha-ci-monitor"' <<<"$record"; } >"$records/legacy-push.json"
  run bash -c 'cd "$1" && exec "$2" task "$3" "$4" "$5"' _ "$repo" "$ROOT/plugins/development-system/scripts/write-local-checkpoint.sh" "$generation" "$predecessor" "$records/legacy-push.json"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target" | cut -d ' ' -f 1)" = "$predecessor" ]
}

@test "focused verification captures a multi-file behavior and rejects mutating checks" {
  initialize
  printf 'changed\n' >"$repo/source"
  printf 'new\n' >"$repo/second"
  invoke focused-check '{"argv":["touch","third"]}'
  [ "$status" -ne 0 ]
  [[ "$output" == *"changed during verification"* ]]
  invoke focused-check '{"argv":["grep","changed","source"]}'
  accepted
  [ "$(jq -r .next_action <<<"$record")" = lightweight-review ]
  run bash -c 'cd "$1" && "$2" status task' _ "$repo" "$(dirname "$transition")/workflow.sh"
  [ "$status" -eq 0 ]
  jq -e '.source_current and .available_operations == ["lightweight-review-pass","lightweight-review-fail"]' <<<"$output"
}

@test "external receipts cannot certify unsigned commits, missing rationale or attribution" {
  for failure in unsigned rationale attribution ai-trailer subject; do
    reviewed
    git -C "$repo" add source
    case "$failure" in
      unsigned) git -C "$repo" commit --no-gpg-sign -qm 'test: example' -m 'Exercise verification.' ;;
      rationale) git -C "$repo" commit -qm 'test: no body' ;;
      attribution) git -C "$repo" commit -qm 'test: trailers' -m 'Reason' -m 'Co-Authored-By: Nobody <n@example.invalid>' ;;
      ai-trailer) git -C "$repo" commit -qm 'test: assistance' -m 'Reason' -m 'AI-Assisted-By: example' ;;
      subject) git -C "$repo" commit -qm 'bad subject' -m 'Reason' ;;
    esac
    invoke commit-success "$(evidence_fields '{"mode":"local-only"}')"
    accepted
    invoke exact-verify-pass "$(evidence_fields)"
    [ "$status" -ne 0 ]
    [[ "$output" == *"commit policy"* ]]
    configure_signing
    target="$repo/.git/development-system/checkpoints/task.latest"
    mv "$target" "$records/$failure"
    printf '%s\n' "$failure" >"$repo/source"
    git -C "$repo" commit -qam baseline
  done
}

@test "workflow init captures a stable binding and status reports stale review inputs" {
  workflow="$(dirname "$transition")/workflow.sh"
  cd "$repo"
  result=$("$workflow" init fixture local-only 'test behavior')
  jq -e '.generation==0 and (.next_action|startswith("causal-edit:"))' <<<"$result"
  id=$(jq -er .checkpoint_id <<<"$result")
  [ "$result" = "$("$workflow" init fixture local-only 'test behavior')" ]
  "$workflow" status "$id" | jq -e '.expected_generation==1 and .source_current'
}

@test "focused RED rejects an unexpected pass and records failing evidence before repair" {
  initialize
  invoke focused-check '{"argv":["true"],"expect":"red"}'
  accepted
  jq -e '.test.failure_kind=="invalid-test"' <<<"$record"
  invoke focused-check '{"argv":["false"],"expect":"red"}'
  accepted
  jq -e '.test.outcome=="fail" and (.next_action|startswith("causal-edit:"))' <<<"$record"
}

@test "status distinguishes completed acceptance from stale review evidence" {
  local_delivery
  invoke terminal-review-pass "$(evidence_fields)"
  accepted
  cd "$repo"
  workflow="$(dirname "$transition")/workflow.sh"
  "$workflow" status task | jq -e '.reviews.terminal=="current" and (.available_operations|index("begin-edit")!=null)'
  echo edit >>source
  "$workflow" status task | jq -e '.reviews.terminal=="renew" and .hold and .available_operations==[]'
}

@test "status offers registration and live CI observation only at applicable gates" {
  remote_committed
  git -C "$repo" push -q origin HEAD:refs/heads/main
  invoke push-readback '{"remote":"origin","ref":"refs/heads/main"}'
  accepted
  invoke ci-register "$(ci_fields outstanding running)"
  accepted
  workflow="$(dirname "$transition")/workflow.sh"
  (cd "$repo" && "$workflow" status task) | jq -e '.available_operations | index("ci-register") != null and index("ci-observe") != null and index("terminal-review-remediation") != null'
  invoke ci-observe "$(ci_fields outstanding success)"
  accepted
  (cd "$repo" && "$workflow" status task) | jq -e '.available_operations | index("ci-register") != null and index("ci-observe") == null'
}

@test "workflow init preserves canonical Tiber ids for Pi review" {
  workflow="$(dirname "$transition")/workflow.sh"
  cd "$repo"
  "$workflow" init 20261211-a1b2 local-only 'test behavior' | jq -e '.checkpoint_id=="20261211-a1b2"'
  "$workflow" status 20261211-a1b2 | jq -e '.source_current'
}

@test "legacy exact verification reconciles signed HEAD but rejects hidden source drift" {
  committed
  rm "$target.operations/op-3.json"
  workflow="$(dirname "$transition")/workflow.sh"
  before=$(sha256sum "$target")
  git -C "$repo" update-index --assume-unchanged source
  echo drift >>"$repo/source"
  invoke exact-verify-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  git -C "$repo" show HEAD:source >"$repo/source"
  (cd "$repo" && "$workflow" status task) | jq -e '.hold==null and (.available_operations|index("exact-verify-pass")!=null)'
  git -C "$repo" config --unset gpg.ssh.allowedSignersFile
  invoke exact-verify-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [[ "$output" == *"signature verification failed"* ]]
  configure_signing
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
  invoke local-delivery '{}'
  accepted
}

@test "focused verification deadline holds credit and releases the lock even with inherited pipes" {
  initialize
  before=$(sha256sum "$target")
  export DEVELOPMENT_SYSTEM_FOCUSED_TIMEOUT_MS=300
  invoke focused-check '{"argv":["sh","-c","sleep 4 & exit 0"]}' hung
  [ "$status" -ne 0 ]
  [[ "$output" == *"verification timed out"* ]]
  [ "$(sha256sum "$target")" = "$before" ]
  invoke focused-check '{"argv":["sh","-c","sleep 4 & exit 0"]}' hung
  [ "$status" -ne 0 ]
  [[ "$output" == *"EEXIST"* ]]
  invoke focused-check '{"argv":["true"]}'
  accepted
}

@test "legacy verification never credits a replacement tree for the original signature" {
  committed
  rm "$target.operations/op-3.json"
  before=$(sha256sum "$target")
  git -C "$repo" replace HEAD "$baseline"
  git -C "$repo" restore --source=HEAD --staged --worktree source
  invoke exact-verify-pass "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "focused verification interruption terminates the command group without granting credit" {
  initialize
  before=$(sha256sum "$target")
  export MARKER="$records/survived"
  invoke focused-check '{"argv":["sh","-c","kill -TERM $PPID; sleep 0.5; touch $MARKER"]}'
  [ "$status" -ne 0 ]
  sleep 1
  [ ! -e "$MARKER" ]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "cancelling the public writer stops its focused check" {
  initialize
  before=$(sha256sum "$target")
  export MARKER="$records/orphan"
  jq -cn --arg predecessor "${before%% *}" '{expected_generation:1,expected_predecessor:$predecessor,argv:["sh","-c","kill -TERM $WRITER; sleep 0.5; touch $MARKER"]}' >"$records/cancel.json"
  run bash -c 'cd "$1" && export WRITER=$$ && exec "$2" task cancel focused-check "$3"' _ "$repo" "$transition" "$records/cancel.json"
  [ "$status" -ne 0 ]
  sleep 1
  [ -f "$target.operations/cancel.check" ]
  [ ! -e "$MARKER" ]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "legacy verification failure cannot grant retry credit to hidden source drift" {
  committed
  rm "$target.operations/op-3.json"
  git -C "$repo" update-index --assume-unchanged source
  echo drift >>"$repo/source"
  invoke exact-verify-fail "$(evidence_fields)"
  accepted
  before=$(sha256sum "$target")
  invoke exact-verify-retry "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
  git -C "$repo" show HEAD:source >"$repo/source"
  workflow="$(dirname "$transition")/workflow.sh"
  (cd "$repo" && "$workflow" status task) | jq -e '.available_operations | index("exact-verify-retry") != null'
  invoke exact-verify-retry "$(evidence_fields)"
  accepted
  invoke exact-verify-pass "$(evidence_fields)"
  accepted
}

@test "legacy verification failure cannot promote hidden drift by amending the commit" {
  committed
  rm "$target.operations/op-3.json"
  git -C "$repo" update-index --assume-unchanged source
  echo drift >>"$repo/source"
  invoke exact-verify-fail "$(evidence_fields)"
  accepted
  before=$(sha256sum "$target")
  git -C "$repo" update-index --no-assume-unchanged source
  git -C "$repo" add source
  git -C "$repo" commit --amend --no-edit -q
  invoke exact-verify-retry "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [ "$(sha256sum "$target")" = "$before" ]
}

@test "TEML approval must still be present before local delivery" {
  printf '[features]\nevent_modeling = true\n' >"$repo/.development-system.toml"
  sed 's/Approved: false/Approved: true/' "$ROOT/plugins/event-modeling/example.teml.yaml" >"$repo/model.teml.yaml"
  git -C "$repo" add .
  git -C "$repo" commit -qm approved
  invoke initialize '{"mode":"local-only","causal_edit":"place order","event_model":"model.teml.yaml#PlaceOrder"}'
  accepted
  printf 'implemented\n' >"$repo/source"
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"local-snapshot"}')"
  accepted
  invoke fast-gate-pass "$(evidence_fields)"
  accepted
  sed -i 's/Approved: true/Approved: false/' "$repo/model.teml.yaml"
  invoke local-snapshot-delivery "$(evidence_fields)"
  [ "$status" -ne 0 ]
  [[ "$output" == *unapproved* ]]
  git -C "$repo" restore model.teml.yaml
  invoke local-snapshot-delivery "$(evidence_fields)"
  accepted
}

@test "a modeling exception never carries over to an implementation increment" {
  printf '[features]\nevent_modeling = true\n' >"$repo/.development-system.toml"
  cp "$ROOT/plugins/event-modeling/example.teml.yaml" "$repo/model.teml.yaml"
  git -C "$repo" add .
  git -C "$repo" commit -qm sketch
  invoke initialize '{"mode":"local-only","causal_edit":"record approval","event_model":"modeling:human reviewed PlaceOrder"}'
  accepted
  sed -i 's/Approved: false/Approved: true/' "$repo/model.teml.yaml"
  invoke edit-pass "$(evidence_fields)"
  accepted
  invoke lightweight-review-pass "$(evidence_fields '{"route":"local-snapshot"}')"
  accepted
  invoke fast-gate-pass "$(evidence_fields)"
  accepted
  invoke local-snapshot-delivery "$(evidence_fields)"
  accepted
  invoke begin-edit "$(evidence_fields '{"causal_edit":"implement order"}')"
  [[ "$status" != 0 && "$output" == *'justify an exemption'* ]]
  invoke begin-edit "$(evidence_fields '{"causal_edit":"implement order","event_model":"model.teml.yaml#PlaceOrder"}')"
  accepted
}

#!/usr/bin/env bats
setup_file() {
  local manifest="$BATS_TEST_DIRNAME/../../plugins/development-system/components/development-discipline/rust/Cargo.toml"
  cargo build --manifest-path "$manifest" --bin development-discipline-mcp --message-format=json-render-diagnostics >"$BATS_FILE_TMPDIR/build.jsonl"
  cli=$(jq -er 'select(.reason == "compiler-artifact" and .target.name == "development-discipline-mcp" and .executable != null) | .executable' "$BATS_FILE_TMPDIR/build.jsonl")
  test -x "$cli"
  export cli
}
setup() {
  cd "$BATS_TEST_TMPDIR"
  git init -q -b main
  git config user.email test@example.org
  git config user.name Test
  git config commit.gpgsign false
  printf '.worktrees/\ntarget/\n.private\n' >.gitignore
  git add .gitignore
  git commit -qm seed
  export WORKTREE_OWNER_PID="$BASHPID"
  path=.worktrees/one
}
wt() { "$cli" --worktree "$@"; }
create() {
  claim=$(wt create one task | tail -1 | jq -er .claim)
  test -n "$claim"
}
finish() { wt finish "$path" "$claim" "$(git -C "$path" rev-parse HEAD)"; }
build_output() {
  mkdir -p "$path/app/target/debug"
  touch "$path/app/Cargo.toml"
  printf '%s\n' 'Signature: 8a477f597d28d172789f06886806bc55' '# This file is a cache directory tag created by cargo.' >"$path/app/target/CACHEDIR.TAG"
  touch "$path/app/target/debug/output"
}
@test "active participants survive sweeps until last release" {
  create
  other=$(wt acquire "$path" task | jq -er .claim)
  finish
  wt sweep
  test -d "$path"
  claim=$other
  finish
  test ! -d "$path"
  wt sweep
}
@test "failed slice retains work and removes nested Cargo output" {
  create
  build_output
  finish
  test -f "$path/app/Cargo.toml"
  test ! -e "$path/app/target"
}
@test "legacy requires confirmed idle identity" {
  git worktree add -q -b one "$path"
  wt inventory | jq -e '.reason=="legacy"'
  wt sweep
  test -d "$path"
  wt reclaim "$path" --confirmed-idle "$(git rev-parse HEAD)"
  test ! -d "$path"
}
@test "ignored user data, unpushed commits and locks protect work" {
  create
  touch "$path/.private"
  finish
  test -f "$path/.private"
  git -C "$path" commit -qm local --allow-empty
  wt sweep
  test -d "$path"
  git worktree lock "$path"
  wt sweep
  test -d "$path"
}
@test "creation reclaims exited owner while other processes remain protected" {
  (export WORKTREE_OWNER_PID="$BASHPID"; wt create one task; true)
  wt create two task
  test ! -d "$path"
  test -d .worktrees/two
}
@test "teardown failure leaves artifacts for retry" {
  create
  build_output
  mkdir scripts
  echo 'exit 1' >scripts/worktree-teardown.sh
  run finish
  test "$status" -ne 0
  test -f "$path/app/target/debug/output"
  echo 'exit 0' >scripts/worktree-teardown.sh
  wt sweep
  test ! -d "$path/app/target"
}
@test "symlink targets remain protected" {
  create
  mkdir external
  touch "$path/Cargo.toml" external/file
  ln -s "$PWD/external" "$path/target"
  finish
  test -f external/file
  test -L "$path/target"
}
@test "trusted shutdown releases only the calling process" {
  create
  (export WORKTREE_OWNER_PID="$BASHPID"; wt shutdown; true)
  test -d "$path"
  wt shutdown
  test ! -d "$path"
}
@test "unverifiable process cannot start a managed unit" {
  export WORKTREE_OWNER_PID=1
  run wt create one task
  test "$status" -ne 0
  test ! -d "$path"
}
@test "inventory reports allocated bytes without creating ownership records" {
  git worktree add -q -b one "$path"
  build_output
  wt inventory | jq -e '.cargo_bytes > 0 and .bytes >= .cargo_bytes and .eligible_cargo_bytes == 0'
  test ! -e .git/development-system-worktrees.lock
}
@test "locked checkout protects target until unlocked" {
  create
  build_output
  git worktree lock "$path"
  finish
  test -f "$path/app/target/debug/output"
  git worktree unlock "$path"
  wt sweep
  test ! -d "$path/app/target"
}
@test "unpublished work survives finalization and repeated sweeps" {
  create
  git -C "$path" commit --allow-empty -qm local
  finish
  wt sweep
  test -d "$path"
}
@test "a racing acquisition cannot claim a checkout during teardown" {
  create
  mkdir scripts
  cat >scripts/worktree-teardown.sh <<'SH'
touch teardown-started
for i in {1..200}; do
  [[ -e resume ]] && exit 0
  sleep 0.05
done
exit 1
SH
  finish >finish.log &
  finishing=$!
  for i in {1..200}; do
    [[ -e teardown-started ]] && break
    sleep 0.05
  done
  test -e teardown-started
  wt acquire "$path" task >acquire.log 2>&1 &
  acquiring=$!
  touch resume
  wait "$finishing"
  if wait "$acquiring"; then return 1; fi
  test ! -d "$path"
}
@test "teardown must not change the checkout namespace" {
  mkdir scripts
  echo 'echo unexpected >"$1/.env.worktree"' >scripts/worktree-teardown.sh
  create
  build_output
  run finish
  test "$status" -ne 0
  test -f "$path/app/target/debug/output"
}
@test "cancelled participant protects work while another session is in the checkout" {
  create
  build_output
  (cd "$path"; exec sleep 30) &
  visitor=$!
  finish
  test -f "$path/app/target/debug/output"
  kill "$visitor"
  wait "$visitor" || true
  wt sweep
  test ! -e "$path/app/target"
}
@test "generic cache markers and symlinked tags do not authorize removal" {
  create
  build_output
  mv "$path/app/target/CACHEDIR.TAG" "$PWD/tag"
  head -1 tag >"$path/app/target/CACHEDIR.TAG"
  finish
  test -f "$path/app/target/debug/output"
  ln -sf "$PWD/tag" "$path/app/target/CACHEDIR.TAG"
  wt sweep
  test -f "$path/app/target/debug/output"
}
@test "retired environment cannot reclaim ports now allocated to a sibling" {
  mkdir scripts
  cp "$BATS_TEST_DIRNAME"/../worktree-{teardown,ports}.sh scripts/
  printf '#!/bin/sh\n"$PWD/../../scripts/worktree-ports.sh" "$PWD" >.env.worktree\n' >.git/hooks/post-checkout
  chmod +x .git/hooks/post-checkout
  create
  touch "$path/dirty"
  finish
  wt create two sibling
  cmp "$path/.env.worktree" .worktrees/two/.env.worktree
  run wt acquire "$path" task
  test "$status" -ne 0
}
@test "hidden edits survive finish and sweep" {
  create
  git -C "$path" update-index --assume-unchanged .gitignore
  echo local >>"$path/.gitignore"
  finish
  grep local "$path/.gitignore"
  git -C "$path" update-index --no-assume-unchanged .gitignore
  git -C "$path" update-index --skip-worktree .gitignore
  wt sweep
  grep local "$path/.gitignore"
}

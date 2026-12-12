# Low-level checkpoint compatibility

Use the validated local record under `$(git rev-parse --git-common-dir)/development-system/checkpoints/<checkpoint-id>.latest`. Retain existing IDs. For new work use `workflow.sh init` with the exact active Tiber ID when available. Record that ID in every handoff. Use the bundled
`<plugin-root>/scripts/transition-local-checkpoint.sh CHECKPOINT_ID OPERATION_ID OPERATION INPUT_FILE`
with the [typed operation contract](checkpoint-operations.md).
Supply operation-specific evidence plus the expected successor generation and
predecessor digest; never manually construct a successor for an ordinary
transition. Keep input and retained evidence outside the worktree. Choose and
retain one stable operation ID before the call; use `read` with `{}` or retry
the exact request after interruption, without repeating an external action.
The helper derives the successor from the validated authoritative predecessor
under the writer's exclusive task-scoped lock, and retains a durable operation
receipt. Reusing an ID with different input is rejected. After an interrupted
publication, the writer reconciles the prepared receipt against authoritative
bytes before any new transition. The compatibility
`write-local-checkpoint.sh` still accepts a complete outside-worktree proposal
and uses the same validation, lock, and publication path. The helper creates
the owner-only parent, then validates a private same-directory candidate.
It reads the current complete record and requires the candidate's
`generation` to equal the current generation plus one and its
`predecessor_sha256` to equal SHA-256 of the exact current `checkpoint-v1` line;
the bootstrap record uses generation zero and a null predecessor. It also
requires the candidate to perform the predecessor's exact `next_action`, so a
schema-valid record cannot skip or reorder an edit, test, review, gate,
verification, delivery, CI-monitoring, recovery, or terminal-review transition.
Reject a missing, stale, or action-incompatible predecessor without replacing
the current record. The helper
flushes the private candidate,
recomputes the complete worktree identity and rejects publication if it changed
since validation, atomically renames the stable record over the target, flushes
the directory, and releases the lock; never synthesize a second writer or append
in place. Keep this local file
untracked and out of the content snapshot. After every transition, persist
exactly one authoritative local record before the next action. When task-board
remote publication is independently authorized, append that successfully
validated transition to the active Tiber task with `tiber.note.add` (CLI:
`tiber note add`) as an optional mirror. Mirror failure does not replace or
invalidate the authoritative local transition; retain the publication failure
for handoff and retry it only while remote mutation remains authorized. The
canonical wire form is the literal prefix
`checkpoint-v1 ` followed by one compact JSON object (no Markdown) with these
required keys: `generation`, `predecessor_sha256`, `baseline_oid`, `snapshot`,
`state`, `test`, `gates`, `delivery`, `ci`, and `next_action`. `generation` is
a non-negative integer and `predecessor_sha256` is a SHA-256 string except on
the generation-zero bootstrap, where it is `null`. Use strings for other scalar values and `null`
only where the following exact shapes permit it. `snapshot` is exactly
`{"head_oid":string,"tracked_sha256":string,"untracked_sha256":string}`.
`test` is either `null` or exactly
`{"command":string,"receipt_ref":string,"outcome":"pass"|"fail","failure_kind":string|null}`.
It records the immediate test or, when a pending gate fails, that gate's actual
command and bounded failure evidence. A failed pre-commit hook uses
`failure_kind:"pre-commit-hook"`; a lightweight review requiring remediation
uses `failure_kind:"lightweight-review"`. These are truthful failed gate
receipts, not claims that the preceding focused test failed.
`gates` has these required fields (legacy records may omit terminal review):
`{"lightweight_review_receipt":string|null,"fast_gate_receipt":string|null,"exact_identity_verification_receipt":{"receipt_ref":string,"outcome":"pass"|"fail"}|null}`.
`gates.increment_review_receipt` and `gates.terminal_review_receipt`, when present, each use
`{"receipt_ref":string,"head_oid":string,"baseline_oid":string,"source_sha256":string}`.
`increment-review-pass` records independent review of the declared publication increment,
bound to the exact verified source and immutable task baseline, and permits trunk `push`.
It does not certify final acceptance. Missing legacy evidence earns no publication credit;
a legacy committed `terminal-review` checkpoint must explicitly use `increment-review-pass`.
The final receipt additionally carries `scope:"final-acceptance"`; legacy unscoped receipts
never earn new final acceptance credit. Legacy ready-to-push records explicitly renew
increment review before publication.
`terminal-review-pass` records scope-complete final acceptance only after delivery and required
exact-SHA CI success. Successful CI after increment publication leads to `terminal-review`,
or use `begin-edit` to continue the next increment. `begin-edit` clears both review receipts
while preserving the original task baseline and CI history for cumulative final review.
`delivery` is either `null` or exactly
`{"mode":"local-only"|"direct-to-trunk"|"pull-request","commit_oid":string|null,"pushed_oid":string|null,"local_snapshot":string|null}`.
`ci` is exactly
`{"runs":[{"provider":string,"run_id":string,"commit_oid":string,"status":"queued"|"running"|"success"|"failure"}],"terminal_success_run_id":string|null}`;
`runs` is append-ordered by observation and every successor must retain the
predecessor's complete array as an exact prefix. A non-null
`terminal_success_run_id` must name the final array entry.
Every command, receipt, provider, run ID, and local-snapshot string used as
evidence must contain at least one non-whitespace character.
The snapshot hashes are defined as follows:

- `tracked_sha256` is SHA-256 of the exact byte stream from
  `git diff --binary --full-index HEAD --`.
- `untracked_sha256` is SHA-256 of the byte stream produced by iterating
  `git ls-files --others --exclude-standard -z` in its emitted order and, for
  each path, appending its Git mode token (`100755` for an executable regular
  file, `100644` for another regular file, or `120000` for a symlink), one NUL
  byte, the path bytes, one NUL byte, the file's `git hash-object -- <path>`
  OID, and one newline byte. An unsupported file type is a recovery hold. The
  empty stream has the standard SHA-256 empty digest.

State-specific absent values remain `null` or empty arrays; never omit or
rename keys. JSON escaping is the only escaping. Before the first edit on a
clean task-start worktree, bootstrap the first record as
`pushed-or-delivery-mode-equivalent`: use the ticket-start OID for
`snapshot.head_oid`, set `test` to `null`, describe the already-authorized
starting identity in `delivery` (a pushed OID for a remote mode or
`local_snapshot` for local-only), and make the first planned causal edit the
sole `next_action`. This is the only delivered-state gate exception: all three
gate receipts are `null`, and CI may be empty, only when `baseline_oid` equals
`snapshot.head_oid`, both snapshot hashes prove the clean starting worktree,
and `delivery` identifies that same pre-existing baseline. A dirty,
non-baseline, or unreconciled starting worktree is a recovery hold, not a
bootstrap shortcut. Store bounded references rather than raw logs or secrets.

For upgrade compatibility, a pre-6.2 `checkpoint-v1` record whose only
noncanonical field is a free-form `next_action` remains readable evidence, but
its action is never executable authority. Under the same task lock, derive the
canonical action from its state and receipts, append the next generation through
the bundled writer, and reconcile that successor before acting. Any other
schema, identity, or lineage mismatch remains a recovery hold.

- `failing`: commit and push are prohibited. Permit only the next causal edit
  needed to address that failure, reject unrelated or convenience changes, and
  immediately test again. `test` is required and `delivery` is `null`.
  Every gate receipt is `null`; CI entries may only describe already-delivered
  earlier commits and cannot satisfy a gate for this snapshot.
  A newly written test that passes unexpectedly is still `failing`: preserve
  the truthful `outcome:"pass"`, set `failure_kind:"invalid-test"`, and record
  only `rewrite-invalid-test: <specific causal rewrite>` as `next_action`; do
  not represent the execution as a failed test or introduce a fifth state.
  Other failing records use `causal-edit: <specific causal change>` so the
  exact RED evidence, diagnosis, and next edit survive interruption.
- `passing-awaiting-gates-or-review`: freeze further implementation and test
  edits. Run the bounded lightweight review; any required remediation must
  first enter the failed-gate transition above, then permit its causal edit and
  another immediate focused test. `test` is
  required and `delivery` is `null`. Then create the authorized signed commit.
  Git must trigger the Lefthook pre-commit gate during that operation; do not
  run the gate separately. Record the hook receipt and commit together, using
  `lightweight-review` and then `commit-through-pre-commit-hook` as the exact
  successive `next_action` values.
  exact-identity verification remains `null` until a commit or reviewed
  local-only snapshot exists.
- `committed`: record the signed commit OID and whether the next action is the
  delivery-mode checkpoint or a locally complete checkpoint; `delivery` is
  required and its commit OID must equal `snapshot.head_oid`. Lightweight-review
  and the pre-commit hook receipt are required. Immediately after commit creation,
  `exact_identity_verification_receipt` may be `null` only while `next_action` is
  `verify-exact-commit`; append the next committed checkpoint after verification.
  Exact-identity verification checks source identity, message, and signature;
  it never reruns repository verification already owned by Lefthook. A failed
  verification stays `committed`, records the bounded
  `outcome:"fail"` receipt,
  sets `next_action` to `repair-exact-identity-verification`, prohibits delivery,
  and permits only the causal repair action followed by
  another exact verification. Push or local completion requires a successful
  exact-identity verification receipt; then use `increment-review` for direct-to-trunk, `push` for an authorized PR
  branch (subject to the linked-request repair safeguards), or `record-local-delivery` for local-only. A verified local
  committed checkpoint may use `begin-edit` to continue the next increment as the exact `next_action`. CI for this
  new commit may still have no runs before remote delivery.
- `pushed-or-delivery-mode-equivalent`: record the exact pushed OID and CI runs,
  or the exact local-only terminal snapshot and the fact that remote mutation
  is unauthorized; `delivery` is required and must identify the exact
  state-appropriate commit or snapshot, and all three gate receipts remain
  required, with exact-identity `outcome:"pass"`, except for the exact clean
  bootstrap above. For a
  local-only no-commit checkpoint, exact-identity verification binds the
  reviewed local snapshot; it never implies commit authority or fabricates a
  commit receipt. Immediately after a
  successful remote push, `ci.runs` may be empty only while `next_action` is
  `register-exact-sha-ci-monitor`; append the next checkpoint as soon as the run
  reference exists. Otherwise direct-to-trunk and pull-request records require
  at least one CI run for the exact pushed OID. Use `monitor-exact-sha-ci` while
  all runs are queued/running without terminal success, `enter-ci-recovery` as
  the sole action when an exact-SHA run fails and no replacement has reached
  terminal success, and `terminal-review` after the named terminal success. Increment publication
  review never implies feature completion. Use `complete` only with retained final acceptance,
  which must be the final append-ordered CI observation. Retained CI history
  may contain earlier failures. Local-only
  requires no remote run and uses `terminal-review`. A remote push must trigger
  the Lefthook pre-push gate; do not run its verification commands separately.
  Set `terminal_success_run_id` only when it names an included exact-OID success
  run; queued, running, older-OID, or failed runs never satisfy readiness. When Tiber's opt-in final-review policy requires reviewed
  source and verification paths in a commit tree, the local equivalent is a
  required local commit; if commit authority is explicitly withheld, completion
  blocks without authorizing a push.

Every interruption or handoff must preserve the ticket-start baseline, state,
exact snapshot, test receipt, completed gates, and sole next permitted action.
Never infer progress from an unbound green test or a clean worktree alone.

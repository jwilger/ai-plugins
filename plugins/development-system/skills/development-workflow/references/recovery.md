# Recover interrupted work

Read the bound record at `$(git rev-parse --git-common-dir)/development-system/checkpoints/<id>.latest`. Use `workflow.sh status ID` to inspect current gates. Reconcile source, HEAD, baseline and outstanding external effects before retrying. Recover an interrupted [typed operation](checkpoint-operations.md) using the original operation ID and `read` with `{}`. Never replay a commit or push just because the response was lost.

At session start, restart, or handoff, always read the authoritative local
`.latest` file regardless of repository delivery mode. Select its latest
`checkpoint-v1` record, verify its generation/predecessor chain when history is
available, and reconcile every identity with current Git and forge state before
acting. When task publication was authorized, use `tiber.show` only to compare
the optional mirror and recover any retained publication failure; a missing or
behind mirror does not override valid local authority. A malformed, missing,
non-atomic or stale local, or mismatched authoritative record is a fail-closed
recovery hold: do not edit, commit, push, or infer progress until the same task
record is reconciled. This note protocol records evidence only; it does not
claim to enforce harness capabilities.

For legacy schema details or noncanonical pre-6.2 records consult [checkpoint-v1](checkpoint-v1.md). A legacy verified trunk candidate awaiting unscoped review or lacking publication credit needs explicit independent `increment-review-pass`. It earns no final acceptance.

### Failed pending gates and stranded-checkpoint recovery

When `next_action` is `commit-through-pre-commit-hook` and the actual Git
operation fails in pre-commit without creating a commit, publish a `failing`
successor before any repair. Likewise, a `lightweight-review` finding requiring
remediation first publishes a `failing` successor. Record `test.outcome:"fail"`,
`pre-commit-hook` or `lightweight-review` respectively, the failed command or review identity, and a
bounded reference to the actual failure evidence. Keep HEAD unchanged, retain
the immutable baseline and CI history, clear every gate receipt, set `delivery`
to `null`, and use `causal-edit: <specific repair>` as the sole next action.
Never fabricate a commit, a passing hook receipt, or a passing review. Commit
and push remain prohibited while failing. After the causal repair, run fresh
focused testing immediately, then fresh lightweight review, then a new normal
commit attempt through the installed pre-commit hook. Exact identity
verification, authorized delivery, exact-SHA CI, and terminal review remain
required; failed or pre-repair receipts cannot satisfy the repaired snapshot.

For records already stranded at either pending gate, use the bundled
`<plugin-root>/scripts/record-checkpoint-failure.sh CHECKPOINT_ID EXPECTED_GENERATION EXPECTED_PREDECESSOR FAILURE_KIND COMMAND RECEIPT_FILE CAUSAL_REPAIR`.
Load the authoritative predecessor, use its generation plus one and its exact
SHA-256 digest, and supply a readable, nonempty retained failure-evidence file
outside the worktree. This helper copies the predecessor, records the evidence
path and digest, computes the current canonical snapshot, and publishes only
through `write-local-checkpoint.sh`. It preserves staged, unstaged, and
untracked work, including previously untracked files now staged; it never
changes the index, edits source, runs the failed action, or writes `.latest`
directly. A stale caller or changed HEAD is rejected without publication.

First reconcile Git and the failed action's actual evidence. Staging can change
the tracked/untracked snapshot partition without changing source; hook-made
changes must be identified and included in the actual failing snapshot. An
unexplained source change, missing evidence, malformed predecessor, or commit
already created is still a recovery hold. Do not restore an old snapshot or
discard staged work to make hashes match. If failure evidence is unavailable,
recover it from the blocked session; otherwise the still-pending normal commit
action may be retried with captured output, recording its actual success or
failure. A commit that succeeds follows the normal committed transition and
cannot be relabeled as a failed pre-commit attempt. Recovery records evidence;
the helper cannot attest that a caller's supplied failure report is truthful.

When a test and its implementation cannot independently pass, declare one
bounded RED-to-GREEN pair before the implementation edit. Persist the expected
RED result and causal claim, allow only the paired implementation across related files, test
immediately, and enter `passing-awaiting-gates-or-review` at GREEN. This is not
permission to bundle another behavior. The pair is not a fifth durable state:
its RED snapshot remains canonical `failing` with the paired implementation as
the sole next action until the immediate retest reaches GREEN.

Apply proportional checkpoints outside implementation and test files.
Documentation, configuration, and formatting-only changes run the smallest
relevant formatter, parser, validation, or executable example before their
lightweight review and delivery checkpoint. Generated output and mechanically
required metadata may accompany only the causal source snapshot that produces
or requires them. Never batch already-passing unrelated work for convenience.

For direct-to-trunk final acceptance, publish the final verified increment after its independent increment review before starting cumulative final review. A still-local checkpoint takes that publication route first; full feature acceptance
never blocks incremental publication. Review the delivered final identity against
the immutable ticket-start baseline. Required CI may run alongside independent
final review; completion requires both clean final review and terminal-success CI
for that exact SHA. Local-only final review uses the recorded local identity
without publication; PR/MR branch publication may precede final readiness review.

In PR/MR mode, an authorized initial branch push may collect exact-SHA CI, but open a ready PR/MR only after current independent review passes for that exact candidate. Creating a draft or converting a ready request to draft requires an explicit instruction from the user in this session for that specific PR/MR. Before pushing a repair to a linked PR/MR, confirm auto-merge is off and verify enforced server-side protection prevents the replacement head from inheriting stale approval, CI, or merge eligibility. Stop before pushing if any protection is unavailable or unverifiable. During authorized delivery of an existing draft, honor any instruction in this session to keep that specific request in draft. Otherwise confirm the exact independently reviewed head before marking it ready, then re-read the PR and head. If readiness cannot be confirmed or the head changed, stop delivery; a changed head needs fresh review before arming or merging. The forge enforces merge rules. Renew affected review before enabling auto-merge or entering a merge queue. Local-only work remains local and uses the authorized commit or no-commit evidence route. In all modes, source, dependency, baseline, scope, or conflict-resolution changes invalidate affected evidence; metadata-only changes require exact identity verification. Required remote CI follows push, and a failure preempts unrelated work through CI recovery. Neither passing CI nor forge approval substitutes for required independent review.

Any terminal-review finding remediation must leave review and complete the
normal immediate-test and lightweight-review checkpoint. Then use a
signed additive commit plus exact verification, renewed affected review before
trunk push (or PR readiness), and authorized push for remote modes, or the same frequent signed local commits for local-only. An explicit
no-commit restriction instead uses a new exact reviewed snapshot. Submit the diff-bound independent
delta assessment and obtain fresh affected-behavior/dependency review under v3,
preserving proven peer receipts and every recorded responsibility and sample
floor. An ordinary delta cannot omit an obligation or lower its sample count.
Full renewal requires whole-scope impact or unisolatable
provenance; v2 retains its recorded full-reset contract. Comprehensive, slow, integration, mutation, and pipeline-scale suites
remain in CI rather than being duplicated in a local exact-commit gate. A
completed exact-SHA CI failure immediately preempts review or other work through
the existing Tiber-owned recovery hold.

Keep checkpoint CI bounded per ref while continuing increments. Use existing
provider or repository coalescing/cancellation for superseded non-terminal runs
when available and authorized; otherwise wait for capacity before another push
would add obsolete queued work. Never cancel the current terminal candidate's
exact-SHA run, and never accept a successful older run as its readiness
evidence. `register-exact-sha-ci-monitor`, `monitor-exact-sha-ci`, and
`enter-ci-recovery` are delivery-readiness actions, not a serialization barrier
for local causal work: after the next increment's immediate focused test, the
successor may enter `failing` or the initial `passing-awaiting-gates-or-review`
stage while retaining the complete CI observation history.

Keep managed worktree claims through dependent delivery and recovery. Follow the
worktrees skill to finish each claim on every exit, including failure and cancellation.

## Carried rejection evidence recovery

If an old `final_review.advance` was rejected after a carried independently
rejected finding's source dependencies changed, read the authoritative session
with `final_review.resume_latest` after updating and restarting the runtime.
Preserve the original baseline and all completed `lens_results` exactly.
When the fingerprint and reviewed source still match, retry the saved advance
unchanged. The corrected host observes changed dependency identities and
returns `verifier_required`; use that exact returned assignment in a fresh
independent verifier context. Do not invent a new reviewer allegation, alter
completed clean results, fabricate `resolution_reopen` evidence or replace state.
After the verifier finishes and closes, resubmit the same review request with
its genuine `verifier_result` and the caller's actual assigned-model,
fresh-context and post-close lifecycle attestation. A rejection refreshes
source-bound evidence only with all actually checked current dependency blobs,
which the host independently observes. A confirmed or uncertain verdict leaves
the finding open. A genuinely finding-free submitted round can retain normal
clean credit after successful adjudication; a newly submitted allegation still
remains visible even after rejection. V3 can retain valid coverage after genuine independent adjudication; v2 keeps its recorded complete clean rounds until explicit migration. If source or fingerprint changed, reconcile the
authoritative pending assignment and required delta review before resubmitting.

## Review decisions

Use the [proportional review policy](../../../components/development-discipline/skills/final-review/references/proportional-review-policy.md) for applicability, scoped repair and reuse. Before creating review state or claiming readiness, apply [final review](../../../components/development-discipline/skills/final-review/SKILL.md), including connected protocol preflight and legacy session rules. For pre-edit impact, RED applicability or CI incident records see [workflow rules](workflow-rules.md).

After repairs verify regression coverage, exact commit signature, required CI and CodeRabbit evidence, and post-close reviewer attestations even when unaffected review receipts remain valid.

- Honor every explicit baseline, path scope, and read-only boundary. Otherwise,
  review the pinned baseline plus every unexcluded staged, unstaged, committed,
  renamed, mode-changed, and untracked byte. A review-only request reports
  findings and never edits; remediate valid findings only when remediation was
  requested.
- With no explicit base, use the immutable full ticket-start OID—never a newly
  resolved `origin/main`. For both base and explicitly uncommitted review, use
  the one-revision `git diff --find-renames --find-copies --end-of-options
<baseline-oid> --` content surface plus separately NUL-parse `git status
--short -z --untracked-files=all` as exact path bytes without display
  unquoting. Read in-scope untracked content, including newline-containing
  paths. Write the deduplicated inventory to a temporary NUL-delimited file,
  pass it with the full OID to `scripts/final-review-scope-hash.sh`, use exact
  helper stdout for plan `diff_hash` and every advance `current_diff_hash`, and
  delete the temporary file after each call. Reject triple-dot, index-only,
  bare-worktree, symbolic-baseline, and caller-invented hashes.
- Use a genuine fresh-context reviewer for every applicable assigned responsibility.
  One complete risk-selected round is the v3 default. Additional 2–10 samples
  require explicit consequential high/exceptional risk, residual uncertainty,
  affected scope, and count rationale; exceptional dimensions need at least two.
- Select production-risk-footguns for concrete deployment/resource/data-access
  consequences. Keep model/document, instruction, visual, tooling, and production
  code obligations distinct. Actual security/safety boundaries still select scrutiny.
- Submit source-bound inspected dependencies and real model-role, fresh-context,
  post-close lifecycle attestations. Missing/forged/stale/reused evidence earns no
  credit. Execute the exact returned fresh pending assignments.
- Freshly verify and review repaired behavior, callers, contracts, consumers,
  and dependencies. Retain proven unaffected receipts with original identities
  and current applicability proofs. Whole renewal needs concrete whole-scope
  impact or unisolatable shared provenance. Independent rejection/report-only
  disposition can retain coverage; caller defense never substitutes for adjudication.
- When Tiber's opt-in final-review policy applies, explicitly require every
  fresh independent clean review and every substantive finding to be recorded
  through the durable `tiber.review.record` surface. Prose instructions,
  coordinator state, or an unrecorded reviewer result are not completion or
  delivery evidence.
- For pushed work, the most recently completed in-scope build must be green.
  A queued or running build is only waiting, never replacement evidence, and a
  completed failed required job creates the CI-recovery hold.
- For exceptional risk:
  1. Reject an empty, unknown, or invented exceptional trigger. The only
     supported IDs are `destructive-or-irreversible-operation`,
     `authentication-or-authorization-boundary`,
     `sensitive-data-migration`, `cryptographic-behavior`, and
     `safety-critical-behavior`.
  2. Require both a supported trigger and an explicitly exceptional dimension
     for an exceptional overall profile.
  3. Keep supported triggers recorded on a lower profile when concrete
     mitigations keep risk below exceptional.
  4. Require at least two samples for exceptional dimensions; other extra samples require explicit consequential high residual risk and justified scope/count.
  5. Validate every later delta with the same supported-trigger and
     explicitly-exceptional-dimension rules.
  6. Preserve trigger/history evidence, independently reassess affected behavior
     and dependencies, invalidate their receipts, and retain proven unaffected
     coverage. Whole-scope renewal requires concrete whole-scope impact.

## Review recovery and evidence operations

For timer, completed-session, rejected-finding, or review-yield questions, read
the [final-review protocol](../../../components/development-discipline/skills/final-review/references/mcp-protocol.md)
before choosing or explaining a recovery. Name the supported operation and its
required evidence; a generic instruction to continue or start over is insufficient.
When explaining a completed-session reopen, explicitly name preservation of
the baseline, history, and unresolved obligations as well as the clean-credit
reset. When a yield question supplies no scope or evidence references, label
its counts provisional and request the actual report and evidence; never
invent identifiers or source-change facts to complete a report.

- After a 75-minute checkpoint, use `final_review.continue_review` with the
  authoritative `state_ref`, a stable `operation_id`, and concrete progress
  rationale. Retry the exact request after a lost response. It preserves the
  original start, unresolved blockers, recorded coverage obligations, and failure holds. Resolve a legacy escalation with its concrete recovery
  reference. A locked signer blocks signing; continue independent authorized
  work and never bypass its signature gate. Elapsed time alone needs no human
  permission.
- For a required source change after completion, use `final_review.reopen`
  with the authoritative `state_ref`, stable `operation_id`, reason, current
  scope hash, complete changed-file inventory, and fresh bound test evidence.
  Preserve baseline, history, and unresolved obligations; suspend completion, obtain independent delta assessment, and renew affected coverage while retaining proven peers. V2 keeps its recorded full-reset policy until migration.
- For independent adjudication of a new ordinary disputed finding, include
  `verification_requests` with its exact `finding_id` and `lens` on the initial
  `final_review.advance`. Run the returned fresh verifier and preserve its frozen
  targets on a full resubmission; compact restart recovery uses retained targets.
  Unknown or reused-rejection targets cannot bypass evidence-backed reopening.
- Give reviewers retained rejection rationale, concrete evidence, verifier
  provenance, and reviewed scope. Match exact finding/lens identity rather
  than wording. An unsupported repeat is a non-clean duplicate without renewed
  escalation. A challenge needs `resolution_reopen`, new contradictory evidence,
  relevant source change, or a demonstrated verification gap, plus an explicit
  explanation of why the prior resolution fails and independent adjudication.
  Unrelated documentation changes preserve source-bound evidence. Reopened
  allegations also remain non-clean.
- Use `final_review.yield_report` and inspect its references with
  `final_review.evidence`. Separate actual completed rounds from iteration and
  delta/reset bookkeeping, and raw allegations from confirmed, duplicate,
  rejected, reopened, and verified-repair outcomes. Bind every count to its
  reviewed scope and whether source changed between rounds. Missing evidence
  is unavailable, not zero; request the evidence rather than inventing counts.
  Clean rounds supply required scrutiny and never lower review policy.

When a `final_review.plan` handoff is truncated, recover it instead of
replanning. Call `final_review.pending_assignments` with the retained
`state_ref`; its compact summary is authoritative for every pending lens,
verifier, or delta-risk assignment, including the exact `subagent_key`, exact
`model_role`, phase metadata, close policy, result-schema version, and the
phase-specific assignment identity and evidence references. Pass one exact
`subagent_key` back to that tool to retrieve only that assignment's original
durable prompt and schema. An incomplete `final_review.resume_latest` returns
the same compact summary. Supply `work_item_id` when the original review was
ticket-bound, and never mix a session, project root, work item, or fingerprint
from different handoffs. These retrievals are read-only and idempotent: they
append no event, change no revision, fingerprint, scope, or hash, and never
reassign a lens or role. If a pre-upgrade pending verifier or delta-risk record
lacks recoverable assignment facts, follow its explicit
`recovery=restart_final_review` guidance; never reconstruct it from partial
projection state. A missing or invalid lifecycle/model attestation earns no credit. Execute the
actual returned fresh pending scope; never repair or re-credit an invalid
assignment. V3 retains independent valid peers and replaces malformed adjudication
over frozen targets. Shared provenance compromise invalidates all dependent
coverage. V2 retains its original reset rules until explicit migration.

The pinned ticket-start Git baseline plus in-repository paths, contents, modes, and untracked
inventory define reviewed source scope. Coordinator events, snapshots, state
files, and projections are bookkeeping outside that hash. After terminal source
review, a content-identical commit does not reopen review merely because HEAD,
staging partition, signature, or commit metadata changed. Real path, content,
mode, untracked-content, pinned-baseline, or requested-scope changes do reopen
it. The terminal sequence is verified local checkpoint, proportional independent increment review before trunk
push, or full review before PR readiness, then exact-SHA post-push readiness evidence. A clean unchanged
review adds review evidence only. Pushed readiness requires terminal-success CI
for the exact final-reviewed SHA; pending CI is
`review-complete-awaiting-exact-sha-ci`. Source-changing remediation creates a
new mode-specific checkpoint and resets review as described above.

Load `delivery-workflow` before the first implementation or test increment so
the configured delivery mode and green-increment preservation cadence are known
before even a standalone test edit, commit, or push. After final review, recheck it only to confirm that
the reviewed identity is published only as authorized and has the required exact-SHA CI or local
readiness evidence; a clean unchanged review creates no additional commit.

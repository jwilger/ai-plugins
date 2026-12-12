## Scope-Growth Guardrail

Tell the initial risk assessment and `final_review.plan` whether the reviewed
work is `review_lifecycle: landed` or `unlanded`; the coordinator propagates it
through delta reassessment. When reviewing a child created from a prior split,
also pass its contract-bound `split_lineage` (root and parent work item IDs,
generation, and source diff hash). Generation one is the maximum: a
generation-one child cannot split recursively, even after its diff changes.

For unlanded work, the risk scout must set `split_required: true` when the ticket
meets either predicate below:

- `new-subsystem`: scope added beyond the original request or acceptance
  criteria crosses a runtime, ownership, or delivery boundary and can ship with
  its own acceptance criteria plus build, test, and shipping mechanisms.
- `unusually-broad-diff`: the work contains at least two internally cohesive,
  low-coupling increments that can be accepted and shipped independently.
  File count, path count, generated churn, or diff size alone never satisfies
  this predicate.

If the scout cannot construct valid independently shippable candidates, it must
not assert either trigger merely because review is large; use risk-selected
review batching instead. When a predicate is met, name the corresponding
`scope_growth_triggers`, give a nonblank split rationale, and propose 2-16
`split_candidates`.
Every candidate needs a stable ID, title, normalized scope paths, independent
acceptance criteria, an independently shippable reason, and structured
`delivery_boundaries` proving distinct build, test, and shipping mechanisms.
Paths, path aliases, or synthetic path-filtered diffs are not delivery-boundary
evidence. Candidate ownership cannot fully overlap, and their combined paths
must cover the changed-file inventory. A candidate is cohesive when its paths
serve one acceptance contract; candidates are low-coupling when one can build,
test, and ship without the other's unfinished behavior.

The coordinator persists a contract-bound `scope_split_hold`. The hold means
exactly: it returns no assignments, the review remains incomplete, and no later
advance or weakened same-session replan can bypass confirmation. It
returns
`split_confirmation_required` with a bounded preview; tracker mutation and
blocking dependencies remain unauthorized. Show that exact preview to the
user. Call `final_review.confirm_split` only after explicit user confirmation;
standing execution approval never confirms a split.

These invariants are non-bypassable:

- Reject weakened same-session replanning while the hold is active.
- Never infer split confirmation from standing execution approval.
- Reject every recursive child split, even after the child's diff changes.
- Reject a risk plan that selects no deep-review lens.
- Require each currently pending selected responsibility and assigned verifier. Normalize schema, lifecycle, provenance, and coverage failures as bounded non-clean results inside the authoritative `final_review.advance` transition. Under v3, replace invalid assignments without credit, preserving independently valid peers. A malformed v3 verifier replaces adjudication and retains authenticated source results without counting them as fresh samples.
- For retained v2, explicitly describe **bounded classification inside authoritative `final_review.advance`**: the coordinator bounds and classifies schema-invalid lens evidence, invalid caller attestations, and malformed/provenance-invalid verifier evidence before recording the non-clean transition. It clears both `clean_streak` and durable verified-clean evidence, closes any pending verifier, and advances to a fresh iteration with the complete selected lens set. No corrected retry preserves the old streak or frozen verifier assignment. Three new consecutive complete finding-free iterations remain required. The v3 adjudication-only replacement does not apply.
- Require complete applicable independent coverage. Each selected responsibility
  normally needs one genuine fresh-context result. Additional samples require the
  concrete consequential risk, residual uncertainty, scope, and count rationale
  recorded by the independent risk scout.
- Repairs invalidate affected behavior, dependencies, and checks. Preserve proven
  unaffected peer receipts with their original source identities and a current
  applicability proof. A whole reset requires independently recorded whole-scope
  impact or unisolatable shared provenance.
- Independently rejected or properly dispositioned report-only findings remain
  visible without a ritual finding-free rerun. Confirmed correctness/acceptance,
  security, safety, verification, and delivery blockers remain required work;
  caller defense alone never closes an independent obligation.
- Malformed assigned evidence earns zero credit. Execute the exact fresh pending
  assignments returned by the coordinator. A failed v3 verifier replaces adjudication
  over frozen targets while valid source-review peers remain usable.

Use `delivery-tickets` by default, which forbids blocking dependencies. Use
`delivery-tickets-with-blocking-dependencies` only when the user confirms it
and supplies a concrete causal prerequisite—not administrative review ordering.

For already-landed work, broadness authorizes retrospective review batching
only. It does not authorize delivery decomposition, tracker tickets, or a
review-only branch. Never manufacture or push synthetic review-only branches,
create recursive split tickets, or use Tiber `blocks` relationships for
administrative review. Review batches stay inside the original work item; only
a concrete unresolved defect or unfinished independently deliverable change may
become a follow-up ticket.

## Medium-Risk Review Budget

For a medium-risk session, the coordinator records a server-timed 75-minute
checkpoint. Apply this contract when `advance_kind` is
`review_budget_checkpoint`:

- The coordinator has already persisted the submitted review or delta findings
  to authoritative state and returned no further reviewer assignments.
- Assess progress against the approved goal. When required repairs or fresh independent
  reviews remain and no human decision is necessary, call
  `final_review.continue_review` with the returned `state_ref`, a stable
  `operation_id`, and a concrete `rationale`. This records the assessment and
  opens another 75-minute window. It preserves blockers, clean-round credit,
  required lens coverage, and the original start time. Retry the exact same
  request after an interrupted response; changed requests need a new operation ID.
- Stop for a human only when a specific unresolved decision or action requires
  one. Record that dependency explicitly. A locked signing agent blocks the
  signing operation; continue independent authorized work that can still progress.
- `ship`, `split`, and `escalate` remain explicit choices through
  `final_review.advance` with unchanged `current_diff_hash`, empty `lens_results`,
  and one `review_budget_decision`. `split` is available only for unlanded
  reviews and requires two distinct ticket references. Escalation requires a
  concrete escalation reference; elapsed time alone is not a human dependency.
- Reject `ship` until every planned increment and acceptance criterion is
  delivered, every blocking finding is resolved, and the durable review state
  contains complete valid independent coverage and all required consequential-risk samples. For
  direct-to-trunk or PR/MR mode, also require terminally successful CI for the
  exact final-reviewed pushed SHA with no current completed failed job. For
  local-only mode, instead require fresh readiness evidence bound to the exact
  final-reviewed local identity and require no remote CI. Once valid, `ship` is
  terminal and schedules no more reviewers.
- `split` preserves its explicit hold. A legacy `escalate` hold can be resolved
  with `final_review.continue_review` plus `recovery_reference` explaining why
  the recorded dependency is resolved. This resumes the existing obligations;
  it grants no review or verification credit.

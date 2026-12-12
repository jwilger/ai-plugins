## Independent rejection evidence and review yield

Inspect `resolution_history` in each reviewer packet. It retains independently
rejected findings with exact finding/lens identity, rationale, checked evidence,
assumptions, verifier provenance, reviewed scope, and source dependency identities.
Reuse the stable identity for the same failure path; wording similarity does not
establish a duplicate. An unsupported repeat remains a raw non-clean allegation
and a duplicate, without renewed escalation or verifier work.

To challenge a retained resolution, include `resolution_reopen` in the finding
with its exact `resolution_id`, `reason` (`contradictory-evidence`,
`relevant-change`, or `incomplete-prior-verification`), `explanation` of why the
prior resolution no longer holds, and concrete `evidence_ref`. The challenge
requires independent adjudication. Source dependency changes invalidate reuse;
unrelated documentation changes do not. Missing historical dependency evidence
cannot establish reusable rejection credit.

When a carried previously rejected finding has actually changed source
dependencies, submit the preserved complete `lens_results` unchanged. The host
observes the current dependency identities and returns `verifier_required`
for independent reverification of the historical finding. This is not a new
reviewer allegation: do not edit a completed clean result or invent
`resolution_reopen` evidence to make the verifier eligible. Preserve the original
baseline and authoritative `state_ref`; use only the returned assignment.
After the fresh verifier closes, resubmit the same review request with its real
`verifier_result` and lifecycle attestation. A rejection can refresh reusable
resolution evidence only with all actually checked dependency identities; a
confirmed or uncertain result leaves the finding open. Stale assignments,
invented blobs and incomplete results remain invalid. Finding-free submitted
rounds retain normal clean credit after successful adjudication; a newly
submitted allegation still makes its round non-clean even if later rejected.
V3 completion uses valid scoped coverage and justified samples. A retained v2 session still requires its recorded three complete clean rounds until explicit migration.

Independent verifiers rejecting a finding should name the concrete evidence in
`causality_evidence`, state the rationale and actually checked `assumptions`,
and supply all actual repository-relative `dependency_blobs` as Git
`mode:blob-OID` identities. The host re-observes them; invented identities fail.
Do not omit a dependency merely to make a resolution survive a relevant change.
The caller adds the real assigned model and fresh/closed lifecycle attestations
only after the independent verifier has completed.

Use `final_review.yield_report` with the current `state_ref` to report actual
completed lens rounds separately from coordinator iteration, delta and reset
bookkeeping. Report raw allegations separately from confirmed defects,
duplicates, independent rejections, reopenings, and verified repairs. Each
round binds its counts to the reviewed scope, shows source changes, and returns
evidence references. Inspect a reference with `final_review.evidence`; do not
infer counts from iteration numbers or filtered bucket totals. Legacy evidence
that was never retained is unavailable, not zero. An all-clean round supplies
required scrutiny; its yield never changes the review policy automatically.
Report `review_counts` (submitted, accepted, malformed) and `round_attempts`
separately from eligible completed rounds. Inspect the round's `review_attempts`
for each reviewer's submitted status, native disposition, assigned key, scope
binding and caller model/lifecycle attestations, including clean reviewers and
accepted peers of a malformed report. Concrete `actual_model` is unavailable;
never substitute the attested `model_role`. When full review counts are null,
label `observed_review_counts` as retained evidence only and state the missing
legacy/pruned coverage.
A malformed findings container leaves raw allegation totals null while bounded
reviewer attempts remain inspectable; label `retained_raw_allegations` as a
partial count. An absent submitted status is unavailable, even when the native
disposition is malformed.

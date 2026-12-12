# Checkpoint CI observations

CI observations bind an already registered provider/run/commit and may arrive
while the next increment is in progress. Historical success adds evidence without
crediting the current candidate. A failed required run preempts work with
`enter-ci-recovery`. For a change-caused failure, use `ci-recovery` and fresh causal
repair gates. For a proven transient or unrelated failure with unchanged source,
use `ci-retry-diagnosis` with `provider`, `run_id`, `commit_oid`, `classification`
(`transient` or `unrelated`), concrete `rationale`, and the normal evidence fields.
The diagnosis is append-only and binds the recorded failed run; it permits a fresh
registered retry and never fabricates CI success. For GitHub Actions, retain a
plain decimal `run_id` for attempt 1; for attempts 2 and later, use
`<run-id>/attempts/<attempt-number>` so a rerun never overwrites the earlier
attempt. Use `provider: github` and confirm the attempt, exact SHA, required
workflow, and terminal result from GitHub rather than inferring them from the
run ID. Undiagnosed retries cannot clear
failure holds. Terminal findings may enter `terminal-review-remediation` while CI
registration or observation is pending; a failed CI hold takes precedence.

An observation for a newer current-SHA run invalidates older success credit.
Unresolved failures in retained history preempt readiness; a historical success
for another SHA adds evidence without crediting the current candidate. CI
observation never completes terminal review. After the recorded final-review contract completes its required independent
coverage and adjudication, and required CI succeeds for the unchanged delivered
SHA, record the actual review evidence with
`terminal-review-pass`. Only that separate transition sets `complete`.

---
name: test-driven-development
description: Use when implementing a feature, bugfix, production behavior change, removal, or refactor to decide whether RED applies and, when it does, work from one failing public behavior test at a time.
---

# Test-Driven Development

Require RED only for new or changed first-party production behavior without a
clear existing failing test. When RED applies, write a test first through a
stable observable boundary, watch it fail for the intended behavioral reason,
write the smallest implementation that makes it pass, and refactor only while
green.

A stable observable boundary is a supported interface whose result survives an
internal rewrite: for example CLI arguments plus exit status/stdout/files, an
HTTP request and response, a public API result, or an emitted event. A test is
not black-box merely because it runs outside the production module; it must not
read private symbols, source files, committed repository text, or workflow
structure to infer behavior.

## Decide Whether RED Applies

Do not create a new failing test for:

- documentation, metadata, or another change that is not code;
- functionality removal;
- a test that would primarily restate documented third-party behavior;
- assertions that committed static text or file structure exists;
- a change already proved by a clear failing test;
- straightforward CI workflow scripting, where executing CI is the test;
- a non-shipped, stateless developer-environment helper with no concurrency,
  persistence, destructive I/O, recovery contract, or production effect;
- behavior-preserving refactoring whose existing green stable-boundary tests
  would fail if any preserved externally observable invariant regressed.

If an existing failing test is correct but unclear, improve its diagnostic
message when possible without weakening the test. For third-party integrations,
explicitly reject tests that restate the vendor API. Test only the application's
observable product contract through a public, end-to-end black-box boundary;
the test should remain valid if the dependency is replaced. If that product
behavior is new and uncovered, write this application-level integration test
RED first. Verify exempt work with the owning formatter or validator, unchanged
component suite, repository-required gate, CI run, or direct utility execution.
A developer utility with concurrency, persistence, destructive I/O, or recovery
semantics is not a simple-helper exemption; extract it into a maintained project
or shipped subsystem and preserve coverage there.

For a removal, change production code first while leaving tests untouched. Run
the relevant suite and classify every failure. Delete or update only tests that
genuinely specify the removed behavior. Any failure covering behavior that must
remain means the implementation removed too much; repair it before returning
the full relevant suite to green. Never replace the old tests with a test that
only asserts the capability is absent.

## Rules

- One test at a time.
- One contract and failure reason per test. Multiple assertions may observe one
  contract outcome.
- Prefer tests through a stable observable boundary.
- Never open a committed repository file merely to assert expected text or
  structure. This includes documentation, fixtures, policies, skills,
  manifests, and configuration.
- Never test CI workflow definitions or job structure. Executing the workflow
  in CI is the test.
- RED must fail because the behavior is missing, not because of typos, compile
  errors, broken setup, or missing fixtures.
- GREEN is the smallest change that passes the current test without weakening
  another preserved contract.
- REFACTOR starts only after the focused test, owning component suite, and
  repository-required Lefthook pre-commit gate and commit are green.
- No production code before the failing test has been observed when RED applies.

When a program creates or edits a file, first test the behavioral effect visible
to an end user. Assert exact generated text only when no behavioral-effect test
can prove the requirement, and only against output produced by the program
under test—not a pre-existing committed file. If there is no meaningful product
behavior to exercise, do not invent a test for coverage.

Apply this rule in every project. Whenever you encounter an existing test that
violates the applicability rules above, remove it, replace it with public
black-box behavior coverage, or preserve it until an overgrown utility is
extracted. Report the violation during review even when it predates the current
change.

For every proposed test, state the observable product behavior it proves. If a
file is involved, say whether it is pre-existing repository content or output
created by the program, and why a behavioral-effect assertion is or is not
possible. During implementation and review, inspect the surrounding test scope
for the same anti-pattern and remove or replace any instances you find.

Gherkin or acceptance specs may define a coherent scenario set up front. Even
then, implementation proceeds one step or scenario at a time.

## Loop

1. Classify whether RED applies and record the reason when it does not.
2. When RED applies, name the behavior in concrete user-observable terms and
   write the smallest failing test for it.
3. Run it and read the failure. If it fails for setup or syntax, fix the test
   until RED proves the behavior is missing.
4. Implement only enough code for that test. For removal work, instead follow
   the remove-first sequence above with the old tests unchanged.
5. Run the focused test and the owning component suite.
6. Run a lightweight post-implementation review, then the
   repository-required pre-commit hook, before the next testing cycle.
7. Refactor only after the current GREEN snapshot has completed its commit hook,
   signed commit or authorized local-only equivalent, and delivery checkpoint;
   the refactor begins the next per-edit cycle.
8. Repeat for the next behavior.

## Green Increment Delivery

Treat every individual implementation-file or test-file edit as an interruptible
increment boundary. Immediately run the smallest relevant test and durably
record the exact snapshot as `failing` or
`passing-awaiting-gates-or-review`.

An immediately passing newly written test is not GREEN and must not enter
`passing-awaiting-gates-or-review`. Record the snapshot in canonical `failing`
state while preserving the truthful `outcome: pass`, set
`failure_kind: invalid-test`, and record
`rewrite-invalid-test: <specific causal rewrite>` as its sole next action, then
rerun it immediately. Other failing records use
`causal-edit: <specific causal change>` so the RED evidence and exact next edit
survive interruption. Commit and push remain prohibited until
a valid RED result (or an explicitly recorded RED exemption) is followed by
GREEN. `failure_kind` explains the failure without introducing another durable
checkpoint state.

At `failing`, prohibit commit, push, unrelated edits, cleanup, and convenience
changes. Permit only the next causal edit, then run the smallest relevant test
again immediately. When test and implementation cannot independently pass,
declare one bounded RED-to-GREEN pair: record the expected RED and causal claim,
make only the paired implementation edit, retest immediately, and continue from
GREEN.

At `passing-awaiting-gates-or-review`, stop all implementation and test editing:

1. Run the lightweight review below. Before required remediation, publish a
   canonical `failing` checkpoint with the actual review identity and failure
   evidence, `failure_kind: lightweight-review`, cleared gate receipts, null
   delivery, and the sole `causal-edit: <repair>` action. Then make that causal
   edit and return immediately to the focused-test boundary.
2. When the selected mode authorizes or requires a commit, use
   `rationale-commit-messages` and create the signed commit. That Git operation
   must trigger Lefthook's repository fast pre-commit gate; never run the same
   gate separately first. Record the hook receipt, exact OID, and transition to
   `committed` together. Local-only uses the same frequent commit route unless an explicit
   no-commit restriction applies; that restriction uses the exact snapshot route
   with fresh proportionate checks, never a fabricated commit-hook receipt.
   An explicit committed-evidence policy still requires a commit tree and blocks
   completion when commit authority is withheld.
   If pre-commit fails and no commit was created, first publish `failing` with
   the actual failed Git command and hook evidence, `failure_kind:
pre-commit-hook`, cleared gate receipts, null delivery, unchanged HEAD, and
   the sole causal repair. Commit and push are prohibited while failing. After
   repair, require fresh focused tests and fresh lightweight review before
   another normal hook-backed commit attempt. Use the public
   `development-workflow` recovery helper for a stranded pending-gate record;
   preserve staged work and never replace checkpoint files manually.
3. Complete the authorized local checkpoint immediately. Direct-to-trunk remains
   `committed` until proportional independent review of that publication increment,
   then pushes without waiting for feature completion; PR
   mode pushes only the already-authorized branch and does not infer permission
   to open or merge. The Git push must trigger Lefthook's pre-push verification;
   do not invoke that gate separately. Local-only records the verified commit
   or exact authorized no-commit snapshot and performs no remote mutation.

Every interruption preserves the immutable ticket-start baseline, exact
snapshot, immediate-test receipt, durable state, completed gates, and sole next
permitted action. Documentation, configuration, formatting-only changes,
generated output, and mechanically required metadata use proportional
formatter/parser/validation gates and the same checkpoint discipline. Generated
or required companions may travel only with their causal source snapshot;
unrelated passing work is never batched for convenience.

After a verified local checkpoint, the next increment may begin. After an authorized PR branch push, monitor
the exact pushed OID's CI concurrently. A queued or running build is not green,
but does not serialize feature work when the most recently completed in-scope
build is successful and no current required run has a completed failed job. Any
completed CI failure immediately preempts the current edit and invokes
`ci-failure-follow-up`; its recovery hold permits only the selected causal repair
or authorized unchanged-SHA rerun until terminal success.

Keep checkpoint CI bounded per ref. Use the repository or provider's existing
superseded-run cancellation or coalescing policy when available; otherwise,
before another checkpoint push would create an additional obsolete queued run,
wait for capacity or cancel only the superseded non-terminal run when that
mutation is already authorized. Never cancel the current terminal-review
candidate's exact-SHA run, and never let an older run satisfy its readiness
gate.

Long-running integration, mutation, exhaustive, full-suite, and similarly
expensive checks belong in CI unless a local run is directly required to
diagnose a failure. Do not make every local increment wait for them.

Full review is the ticket-completion gate after all planned increments and the
actual acceptance criteria are locally complete; it is not a prerequisite for
preserving each green increment, and lightweight review never substitutes for
its configured clean iterations.
When full review requires a code or guidance edit, first confirm that the most
recently completed in-scope CI has no unresolved failed job, classify whether
RED applies and use it when required, then repeat the immediate focused test,
lightweight review, signed commit through the pre-commit hook, and exact
verification. In direct-to-trunk mode, obtain proportional independent increment
review and publish the verified repair with the already-authorized normal push.
Then renew affected cumulative final review against the delivered repair through
its diff-bound delta/reset protocol, preserving valid unaffected evidence under
the recorded protocol. Final acceptance requires terminal-success CI on that
exact reviewed SHA. In PR/MR mode, converting to draft requires an explicit user
instruction in this session for that specific request. Before
pushing a repair, confirm auto-merge is off and verify enforced server-side
protection prevents the replacement head inheriting stale approval, CI, or
merge eligibility. Otherwise stop before pushing. After the repair, renew
affected full review before enabling auto-merge or entering a merge queue.
Local-only uses the same frequent signed local commit cadence and performs
no remote mutation. An explicit no-commit restriction uses the exact reviewed
no-commit snapshot instead. Remote readiness still waits for terminal CI success on
the exact final-reviewed SHA.

## Lightweight Review

After each implementation step, run one fresh-context review subagent before
moving to the next RED test or scenario. This is a compact version of
`final-review`:

Apply `model-routing` to the review assignment. Ordinary lightweight review is
substantive work; activated ambiguity, security, human-safety, disputed
verification, or readiness responsibility must use the stronger route defined
there.

- combine the repository-agnostic final-review lenses into one reviewer prompt;
- include production-risk and footgun checks, especially data-access or
  resource-use patterns that pass lower environments but fail under production
  scale or burst load;
- ask for findings against the just-completed implementation step and its tests;
- treat committed-text assertions and CI-workflow-definition tests as
  actionable test-quality findings;
- apply the complete RED-applicability rules above before demanding coverage,
  and report any existing violation found in the surrounding test scope;
- require removal, observable-behavior replacement, or extraction as
  appropriate without deleting complex utility coverage prematurely;
- fix valid findings, or record a concise defense when not changing the code;
- continue only after one clean review, or after the next review accepts the
  defense.

For review-only or no-subagent environments, state that the lightweight review
cannot be completed to this standard instead of silently skipping it.

## Stop Signals

| Signal                                                        | Action                                                                                     |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Production code exists without prior RED when required        | Revert or discard it, then restart from the test                                           |
| Test passes immediately                                       | Replace it with a test for missing behavior                                                |
| Test checks internals or mocks instead of behavior            | Rewrite against the public surface                                                         |
| Test checks committed text or CI workflow structure           | Remove it or replace it with observable behavior                                           |
| Several cases are bundled into one test                       | Split them unless this is the acceptance scenario table                                    |
| You want to "add tests after"                                 | Stop; that is not TDD                                                                      |
| Lightweight review is skipped after GREEN                     | Run it before starting the next RED cycle                                                  |
| Another implementation/test edit follows uncheckpointed GREEN | Stop and finish review, signed commit through the pre-commit hook, and delivery checkpoint |
| Unrelated passing work is added to the checkpoint             | Remove it and preserve only the causal snapshot                                            |

## Completion Check

When RED applies, point to the RED output, GREEN output, and the small
implementation step connecting them. For exempt work, point to the applicability
decision and fresh verification; for removals, also show the unchanged-suite
failure classification. Before starting the next cycle, also point to the exact
durable state and next action, the clean lightweight review or defended finding
accepted by a follow-up review, and the signed commit plus authorized push or
the exact authorized local-only no-commit equivalent. Track exact-SHA CI
concurrently; a completed failure
preempts the next cycle.

## Publication boundary

Commit small, coherent passing increments extremely frequently in every delivery mode; do not wait for a feature, vertical slice, or final MVP to be complete. Direct-to-trunk pushes go to origin’s configured trunk; PR/MR pushes go to the selected branch; local-only commits stay local. An explicit no-commit instruction takes precedence and uses the reviewed snapshot route. Each commit runs the configured pre-commit checks at minimum, preserves signing and exact source/message/signature verification, and receives proportional independent review before trunk publication. Review the actual increment and its affected dependencies; unfinished acceptance criteria for later increments are not publication blockers unless the current increment breaks an existing contract. Keep required CI gates and record the exact pushed SHA. Supporting commits are progress toward a slice, not delivered user value. Continue completing usable vertical slices regularly and perform scope-complete final review and acceptance before claiming feature or MVP completion.

In direct-to-trunk mode, use one checkout on the configured trunk branch and push directly to origin’s trunk. Do not create a branch, linked worktree, or parallel source checkout unless the user explicitly authorizes a different approach. Serialize mutable work in that checkout, including CI repair; read-only reviewers may inspect it. Use affected independent review for each increment rather than accumulating a completed local batch for one eventual publication review. Keep the immutable task-start baseline for final acceptance while recording each increment’s reviewed scope and exact identity separately.

In PR/MR mode, an authorized initial branch push may collect exact-SHA CI, but open a ready PR/MR only after current independent review passes for that exact candidate. Creating a draft or converting a ready request to draft requires an explicit instruction from the user in this session for that specific PR/MR. Before pushing a repair to a linked PR/MR, confirm auto-merge is off and verify enforced server-side protection prevents the replacement head from inheriting stale approval, CI, or merge eligibility. Stop before pushing if any protection is unavailable or unverifiable. During authorized delivery of an existing draft, honor any instruction in this session to keep that specific request in draft. Otherwise confirm the exact independently reviewed head before marking it ready, then re-read the PR and head. If readiness cannot be confirmed or the head changed, stop delivery; a changed head needs fresh review before arming or merging. The forge enforces merge rules. Renew affected review before enabling auto-merge or entering a merge queue. Local-only work remains local and uses the authorized commit or no-commit evidence route. In all modes, source, dependency, baseline, scope, or conflict-resolution changes invalidate affected evidence; metadata-only changes require exact identity verification. Required remote CI follows push, and a failure preempts unrelated work through CI recovery. Neither passing CI nor forge approval substitutes for required independent review.

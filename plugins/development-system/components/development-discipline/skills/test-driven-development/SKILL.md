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

## Verify one behavior

Demonstrate the missing behavior with a focused failing test. Rule out setup errors. If the test passes prematurely, record invalid-test and rewrite it to distinguish the intended behavior. Implement the smallest causal change across related files, run the focused test and owning suite, and retain RED and GREEN evidence. Follow development-workflow for durable gates and delivery of each coherent green behavior before moving on. Refactor with fresh verification.

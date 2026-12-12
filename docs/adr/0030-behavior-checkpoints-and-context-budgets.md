# 0030. Check coherent behaviors and measure instruction cost

Accepted 2026-12-11. Refines [proportional review](0019-proportional-independent-review.md).

## Context

Related edits often span a test, an interface and its implementation. Checking every file separately repeats work without demonstrating another behavior. Instructions alone cannot establish which commit was signed or which source was checked.

## Decision

Keep vertical-slice TDD, causal debugging and semantic review. Require genuine RED evidence where applicable and focused verification of each coherent behavior. Allow related edits across files. Escalate stalled diagnosis based on missing evidence. Avoid fixed attempt counts and mandatory narration.

Commit each small green behavior when authorized. Recommend ready PRs even for new solo projects. Respect configured modes, including this repository's direct pushes. Require proportional independent review before trunk publication or ready PR creation. Keep cumulative acceptance separate. Reuse current evidence under the recorded protocol and renew affected coverage after changes. Preserve signing, rationale, approval and exact-revision CI obligations.

Use the shared checkpoint writer and runtime for mechanical verification. Keep project policy and authority explicit. Ordinary shell and editor use stay independent. A signed commit and a nonempty body do not establish that its rationale is sound. Reviewers still judge coverage and intent.

## Consequences

Load exceptional procedures on demand. Run `python3 scripts/check-context-budgets.py` in marketplace validation. Its UTF-8 byte limits guard the public skill set, selected hot paths, Pi checkpoint instructions and agent definitions. Review budget increases against matched provider runs including loaded references and tool output. A smaller skill alone cannot demonstrate the 30% median input-token target. Check lost successes individually and preserve historical failure cases. Keep raw provider results local.

## When to revisit

Revisit shared checkpoint ownership if supported runtimes need incompatible evidence or repeated upgrades strand valid work. Reconsider context limits when matched runs show lost successes or increased total input from extra lookups.

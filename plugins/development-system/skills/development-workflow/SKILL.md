---
name: development-workflow
description: Use when making repository changes, debugging, handling review feedback, verifying work, conducting final review, recovering CI, deciding the next development lifecycle step, or handling a missing or weaker final_review_protocol attestation or coordinator clean-iteration minimum.
---

# Development workflow

Use model-routing before spawning. For linked checkouts follow worktrees through finalization.

For execution check `workspace-reader.status`. Without valid Git configuration keep guidance advisory. Inspection and host tools remain available.

## Choose the next action

Follow explicit project policy and user boundaries. Recommend [architecture practices](../engineering-standards/references/architecture-policy.md) prospectively. Enforce only adopted rules. For policy questions use this guide and the applicable [delivery](../delivery/SKILL.md) mode. Batch independent reads. Follow links only for gaps or execution. Recommend ready PRs for new projects, including solo work.

- Before starting work check required CI for the exact starting revision. A failed required job holds unrelated work across the repository. Use Tiber's incident owner and [CI recovery](../../components/development-discipline/skills/ci-failure-follow-up/SKILL.md). Pending CI cannot establish completion.
- Resume from `$(git rev-parse --git-common-dir)/development-system/checkpoints/<id>.latest`, reconciling baseline, source, HEAD and forge before acting. Before new edits run `<plugin-root>/scripts/workflow.sh init TASK MODE INTENT [REMOTE REF]` from a clean checkout. Use a stable task key, configured delivery mode and full branch ref for remote delivery. Retain the returned ID and immutable task-start baseline.
- Use `workflow.sh status ID` for the next gate and evidence. Advance via [typed transitions](references/checkpoint-operations.md) with a stable operation ID. A legacy unscoped trunk review requires explicit `increment-review-pass` before push, with no final credit. For stranded gates, legacy records or ambiguous writes use [recovery](references/recovery.md). Never repeat an external effect on assumption.
- Use [vertical-slice TDD](../../components/development-discipline/skills/test-driven-development/SKILL.md) for behavior changes and [causal debugging](../../components/development-discipline/skills/systematic-debugging/SKILL.md) for failures. Test a coherent behavior across related files. Record focused failing or passing evidence against the exact source before starting another behavior. An unexpected pass on a new RED test requires a causal rewrite.
- On green, complete lightweight review, configured fast checks and signed commit through the installed hook. Check exact source, signature and rationale-bearing Conventional Commit without attribution. Local-only still requires these commits unless prohibited. For no-commit work verify the reviewed local snapshot via standalone fast gate. Fix failures causally and renew affected gates. Avoid duplicating hook or CI work.
- Obtain proportional independent review before trunk push or opening a ready PR. An authorized initial branch push can collect CI first. Push trunk increments to origin’s configured trunk. Verify remote and ref by readback. Register and monitor CI for each pushed SHA before unrelated work. Publish reviewed increments even with unfinished feature work. Reserve cumulative acceptance for the delivered planned scope. A clean unchanged review needs no commit or push.
- For [independent review](references/review.md) follow the recorded protocol and coordinator. New v3 reviews start with an independent broad scout including security and human safety separately. Filter before risk-selected lenses. Escalate disputed, blocking or uncertain findings. Preserve valid coverage and sample floors after independent delta assessment. Renew changed dependencies or all coverage if impact cannot be isolated.
- Verify the whole requested outcome against the original baseline before final acceptance. Do not create an empty commit for unchanged reviewed work. Check each receipt against source or covered behavior, scope, baseline, inputs, environment, configuration and freshness. Never deduplicate away acceptance criteria, review resets, CI holds or required reruns. Verify the repaired commit signature, required CI and CodeRabbit evidence, genuine fresh reviewer results and post-close attestations, and Tiber review floors.

On scope correction stop optional work promptly and retain valid results. Report progress, blockers and how to stop long operations. Compare findings with the goal, acceptance criteria, trust boundaries and completion claim. Resolve causal blockers. Offer distinct improvements separately. Tools never grant authority.

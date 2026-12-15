---
name: delivery
description: Use when committing, pushing, opening or babysitting a PR/MR, merging, or deciding whether verified work is complete under the configured delivery mode.
---

# Delivery

For routine decisions use the gates here. Consult linked procedures only to execute the relevant operation or resolve missing details. Batch independent reads. Use authorized host tools. Receipts establish evidence, never authority.

In PR/MR mode, default to ready. Opening a draft or converting a ready
request to draft requires an explicit user instruction in this session
identifying the specific PR/MR or its head branch. Only that instruction
supplies draft authorization, including in projects with older draft-first
guidance. Resolve conflicts via [delivery-workflow](../../components/development-discipline/skills/delivery-workflow/SKILL.md).

For ongoing PR/MR monitoring through merge or an external-intervention blocker,
load the retained [babysit PR
contract](../../components/babysit-pr/skills/babysit-pr/SKILL.md).

For a bound PR checkpoint in Pi, when the user asks to deliver and
provides their private operator request path, invoke `development_system_delivery`
yourself; do not ask the operator to type each slash command. Use the same path
throughout. Do not read, create, or rewrite the request file. The tool checks the
binding and asks for operator confirmation; never substitute your own consent or
bypass a hold with raw forge commands.

Pi's bound delivery tool creates ready PRs. If the user explicitly requests a
draft for a bound PR, report that the tool cannot perform the requested
draft operation and leave the PR state as it is.

For bound checkpoints follow [Pi delivery actions and recovery](references/pi.md).
Treat `WAITING_FOR_MERGE` and `WAITING_FOR_TRUNK_CI` as read-only waits. Resume with `verify`.

When the configured value is unavailable, do not choose a mode. State that
`.development-system.toml` is authoritative and summarize all three modes so
the user knows what evidence is missing.

- A commit must consume a
  `passing-awaiting-gates-or-review` behavior checkpoint whose bounded
  lightweight review has completed. The commit operation itself must trigger
  the Lefthook pre-commit gate and return both its gate receipt and a signed
  commit receipt when signing is required. Never run the same gate separately
  before committing.
- A failed pre-commit attempt that created no commit, or a lightweight review
  requiring remediation, must first record canonical `failing` with actual
  failure evidence through the public `development-workflow` state machine.
  Commit and push are prohibited while failing. Preserve staged work; permit
  only the causal repair followed by fresh tests, review, and a new normal
  hook-backed commit attempt. Use its recovery helper for a stranded record,
  never manual checkpoint replacement or fabricated passing receipts.
- A tag operation is separate from an increment commit: it consumes
  the repository-authorized delivered revision and release evidence required
  by policy, and returns a tag receipt when signing is required.
- A push operation must trigger the Lefthook pre-push gate and return
  its verification plus exact remote readback evidence. Never run that gate
  separately before pushing. PR/merge operations return their idempotent remote
  evidence.
- Failed pushed CI is blocking recovery work; use the installed Tiber
  CI-recovery workflow.

For a PR/MR check failure, inspect the failed job and step before acting.
Classify it as change-caused, transient/flaky, or infrastructure/external; route
a causal failure through the configured repair lifecycle, use an authorized
rerun for a transient failure, and do not disguise infrastructure failure with
an unrelated code edit.

Before creating any authorized commit, write a concise Conventional Commit
subject and a non-empty body that explains why the change exists. The body must
capture the motivation, decision context, tradeoff, or failure being prevented;
it must not merely restate the subject or summarize the diff. Reject a
subject-only message. Never add `Co-Authored-By` or another AI-attribution
trailer.

## Delivery gates

Use the configured mode. Check adopted architecture and decision-history rules against actual commits, including squash landings. Never impose unadopted recommendations.

- **Direct to trunk.** Publish each independently reviewed signed green increment to origin’s configured trunk even if the feature is unfinished. Verify remote readback, register and monitor each exact SHA before unrelated work. Reserve cumulative final review against the original baseline for the full delivered scope. A clean unchanged review needs no new commit or push.
- **PR/MR.** An authorized initial branch push can collect CI. Require current independent review on the exact head before ready creation, promotion, auto-merge or merge queue. Honor active draft instructions. Verify head and readiness again after promotion. Before a linked update, confirm auto-merge is off and enforced server rules invalidate stale approval, CI and merge eligibility. Stop if uncertain.
- **Local only.** Local-only limits remote actions. By default commit every small green behavior locally through the normal hook, even for an unfinished prototype. Only an explicit no-commit instruction or policy withholding commit authority changes this to the gated snapshot route. Run proportionate checks and final review. Report checks and worktree state. No push, PR, merge or remote CI claim.

For all modes check each reused receipt against source or covered behavior, scope, baseline, configuration, environment, inputs and freshness. Preserve acceptance criteria, review resets and mandatory reruns. Require genuine independent results and post-close lifecycle attestations. For remote delivery require applicable CodeRabbit evidence and successful exact-SHA CI. Coalesce obsolete runs, cancel only when authorized or wait for capacity. Protect terminal runs.

If the same-MCP final-review protocol preflight reports a stale skill/runtime
or coordinator mismatch, reject terminal delivery, PR/MR creation or update,
merge, and readiness claims until the required recovery succeeds. That
mismatch does not retroactively forbid a separately authorized intermediate or
terminal-finding-remediation checkpoint: it may still preserve a local commit or push an authorized, unlinked PR branch; trunk push and
PR readiness remain blocked, but it cannot be called terminal delivery or readiness evidence.

Require explicit authority for each protected action. Never infer permission to
force-push, merge, or delete remote state.

When trunk CI failure interrupts WIP, load the [trunk recovery protocol](../../components/development-discipline/skills/ci-failure-follow-up/references/trunk-wip-recovery.md)
for exact stash identity, unpublished commit handling, index-preserving
restoration, conflicts and interruption recovery. Keep the single checkout and
incident-owner boundaries while preserving WIP.

Keep managed worktree claims through dependent delivery and recovery. Follow the
worktrees skill to finish each claim on every exit, including failure and cancellation.

---
name: delivery
description: Use when committing, pushing, opening or babysitting a PR/MR, merging, or deciding whether verified work is complete under the configured delivery mode.
---

# Delivery

Use the host's normal Git and forge tools when the user has authorized
delivery. Plugin records provide evidence; they do not authorize repository
effects or restrict ordinary host tools.

In PR/MR mode, default to ready. Opening a draft or converting a ready
request to draft requires an explicit user instruction in this session
identifying the specific PR/MR or its head branch. Only that instruction
supplies draft authorization, including in projects with older draft-first
guidance. Follow the retained
[delivery-workflow](../../components/development-discipline/skills/delivery-workflow/SKILL.md)
contract for policy conflicts and ordinary delivery gates.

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

- For a new PR, use `pre-open-review` for the signed pushed candidate with exact push CI. After it completes, use `open` to create and link a ready PR only. Wait for linked PR CI and then follow the normal `review` flow; pre-open review does not clear terminal review. If creation is uncertain, preserve the original private request and journal for readback; never open a second PR.
- For a linked repair, use `repair-push` at the canonical `push` gate with the signed replacement and exact previous PR head. If an active incident owns a causal repair, follow `ci-failure-follow-up` and use `ci-recovery-push` only as its current owner, with the exact incident and epoch. If protection, ownership, or the push result cannot be confirmed, stop and reconcile; never resend a replacement already visible remotely. Record the canonical push readback, register replacement CI, and get fresh terminal review before arming or merging. A recovery push does not release the incident.
- Use `review` for one independent step at a time. Follow the coordinator's next
  action; use `finalize` only after the tool reports coordinator review complete.
- For an existing legacy draft use `ready` only after finalization and only
  when authorized to deliver it as ready. Once ready,
  use `arm` when exact CI and eligible approval are available. Do not request
  direct merge unless the tool explicitly offers `squash` after the clean
  auto-merge rejection; that action requires separate confirmation.
- Use `verify` to monitor landing and exact trunk CI. `WAITING_FOR_MERGE` and
  `WAITING_FOR_TRUNK_CI` are expected read-only results, not holds. Recheck
  with `verify` after a sensible interval or on the next operator turn; avoid
  rapid polling. After a restart with auto-merge already armed, resume with
  `verify`, not `arm`. Use `close` only when verify explicitly confirms both
  the signed landing and successful required trunk CI. Stop on declined
  confirmation, changed evidence, failed CI, or unresolved publication. Do not
  loop on a hold or repeat an uncertain write. On failed CI, stop ordinary
  delivery and load [CI failure follow-up](../../components/development-discipline/skills/ci-failure-follow-up/SKILL.md).
  Use the canonical checkpoint and Tiber incident authorities; a new successful
  run alone never releases a recovery hold.

When the configured value is unavailable, do not choose a mode. State that
`.development-system.toml` is authoritative and summarize all three modes so
the user knows what evidence is missing.

- A commit must consume a
  `passing-awaiting-gates-or-review` per-edit checkpoint whose bounded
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

Load the retained `delivery-workflow` contract before the first increment.

Strongly recommend the [architecture and decision-history practices](../engineering-standards/references/architecture-policy.md)
for project adoption. First inspect the project's current architecture and
local policy. Existing conventions and explicit user choices take precedence;
installation or setup alone does not adopt these recommendations. Record the
accepted subset, any overrides, document paths and prospective adoption boundary
in project-owned guidance. Do not add requirements or block delivery solely
because an unadopted recommendation is absent.

For adopted rules, check the actual candidate and resulting trunk commits,
including squash delivery. Use only the corresponding checker rules and retain
semantic review evidence separately from mechanical receipts. Offer unadopted
practices as recommendations, not findings of noncompliance.

PR readiness has independent gates:

- Require an explicit current-session user instruction for the specific PR/MR
  before creating it as a draft or converting it to draft.
  Use the selected forge capability if it supports the requested operation.
  While a current-session instruction keeps a specific request in draft, hold
  readiness and merge actions for it.
- Before updating a linked PR/MR, confirm auto-merge is off and verify that
  enforced server-side rules prevent the replacement head inheriting stale
  approval, CI, or merge eligibility. Otherwise do not push.
- Current independent review on the exact head precedes opening a ready PR/MR,
  moving a legacy draft to ready, enabling auto-merge, or entering a merge queue.
  For legacy draft migration, re-read the PR and head after marking it ready; stop if the head changed or readiness is unconfirmed.

Commit small, coherent passing increments extremely frequently in every delivery mode; do not wait for a feature, vertical slice, or final MVP to be complete. Direct-to-trunk pushes go to origin’s configured trunk; PR/MR pushes go to the selected branch; local-only commits stay local. An explicit no-commit instruction takes precedence and uses the reviewed snapshot route. Each commit runs the configured pre-commit checks at minimum, preserves signing and exact source/message/signature verification, and receives proportional independent review before trunk publication. Review the actual increment and its affected dependencies; unfinished acceptance criteria for later increments are not publication blockers unless the current increment breaks an existing contract. Keep required CI gates and record the exact pushed SHA. Supporting commits are progress toward a slice, not delivered user value. Continue completing usable vertical slices regularly and perform scope-complete final review and acceptance before claiming feature or MVP completion.

In direct-to-trunk mode, use one checkout on the configured trunk branch and push directly to origin’s trunk. Do not create a branch, linked worktree, or parallel source checkout unless the user explicitly authorizes a different approach. Serialize mutable work in that checkout, including CI repair; read-only reviewers may inspect it. Use affected independent review for each increment rather than accumulating a completed local batch for one eventual publication review. Keep the immutable task-start baseline for final acceptance while recording each increment’s reviewed scope and exact identity separately.

In PR/MR mode, an authorized initial branch push may collect exact-SHA CI, but open a ready PR/MR only after current independent review passes for that exact candidate. Creating a draft or converting a ready request to draft requires an explicit instruction from the user in this session for that specific PR/MR. Before pushing a repair to a linked PR/MR, confirm auto-merge is off and verify enforced server-side protection prevents the replacement head from inheriting stale approval, CI, or merge eligibility. Stop before pushing if any protection is unavailable or unverifiable. During authorized delivery of an existing draft, honor any instruction in this session to keep that specific request in draft. Otherwise confirm the exact independently reviewed head before marking it ready, then re-read the PR and head. If readiness cannot be confirmed or the head changed, stop delivery; a changed head needs fresh review before arming or merging. The forge enforces merge rules. Renew affected review before enabling auto-merge or entering a merge queue. Local-only work remains local and uses the authorized commit or no-commit evidence route. In all modes, source, dependency, baseline, scope, or conflict-resolution changes invalidate affected evidence; metadata-only changes require exact identity verification. Required remote CI follows push, and a failure preempts unrelated work through CI recovery. Neither passing CI nor forge approval substitutes for required independent review.

Keep checkpoint CI bounded per pushed ref. Use forge/repository coalescing for
superseded non-terminal runs, or cancel an obsolete run only when cancellation
is authorized; otherwise wait for capacity before another push would create
obsolete queued work. Protect the current terminal candidate's exact-SHA run
from cancellation, and reject a successful older-SHA run as readiness evidence
for the newer checkpoint.

If the same-MCP final-review protocol preflight reports a stale skill/runtime
or coordinator mismatch, reject terminal delivery, PR/MR creation or update,
merge, and readiness claims until the required recovery succeeds. That
mismatch does not retroactively forbid a separately authorized intermediate or
terminal-finding-remediation checkpoint: it may still preserve a local commit or push an authorized, unlinked PR branch; trunk push and
PR readiness remain blocked, but it cannot be called terminal delivery or readiness evidence.

Always state each protected action explicitly: never infer permission to
force-push, merge, or delete remote state.

When trunk CI failure interrupts WIP, load the [trunk recovery protocol](../../components/development-discipline/skills/ci-failure-follow-up/references/trunk-wip-recovery.md)
for exact stash identity, unpublished commit handling, index-preserving
restoration, conflicts and interruption recovery. Keep the single checkout and
incident-owner boundaries while preserving WIP.

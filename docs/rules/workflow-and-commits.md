# Workflow, commits, and delivery

- **Repository-local delivery policy wins.** Route delivery through
  `development-discipline:delivery-workflow`: current user direction comes
  first and may narrow standing authorization, then repository-local
  instructions select direct-to-trunk, PR/MR, or local-only mode before
  specialist testing, review, CI, or release guidance is applied. A specialist
  may add proportionate gates within that mode but may not replace its workflow,
  commit cadence, or evidence level, or invent a pull request.
- **One major change per worktree at a time.** In PR mode, do not start another
  major task in that worktree while its PR is still waiting on CI, review,
  approval, merge, or local cleanup.
- **This repository explicitly uses trunk push CI. Recommend ready PRs for new projects, including solo projects.** Direct pushes
  to the default branch run the full gate. PR mode also uses merge-queue CI and
  requires **≥1 approval** plus **automated code review/approval**. CI gates:
  formatting, tests, and Codex marketplace and manifest verification. A newer
  revision cancels obsolete CI only within the same
  workflow, event type, and Git ref, keeping direct pushes, pull requests, and
  merge-queue validation isolated. Delivery evidence still binds to the exact
  latest pushed revision and waits for its terminal result.
- **Failed pushed CI holds unrelated work.** Use
  `development-discipline:ci-failure-follow-up`: inspect the exact failed
  job, step, and logs; record the causal diagnosis; then either push only the
  diagnosed repair with its rationale or, for an evidence-backed unrelated or
  transient classification, rerun the unchanged revision with no intervening
  push. Wait for that replacement run's terminal success before resuming
  unrelated implementation.
- **Rationale-bearing Conventional Commits.** Commit each coherent green behavior through the pre-commit hook. Related edits may span files before focused verification. Obtain proportional independent review before each trunk push or ready PR. Reuse evidence only while scope, dependencies and revision bindings remain valid. CI runs the full, expensive gate after the push.
  Every authored commit needs a concise Conventional Commit
  subject and a non-empty body explaining why the change is necessary, such as
  the motivation, tradeoff, or failure it prevents. A subject-only message, or
  a body that merely repeats what changed, is not complete.
- **One-hour scope check.** As a rough heuristic, if no commit has been pushed
  in the past hour, pause and ask whether the current increment is being
  over-engineered. Prefer a smaller semantic increment when possible; the
  heuristic never permits skipping tests, review, or another required gate.
- **No `Co-Authored-By` trailers** (and no other AI-attribution trailers).
- **Forge-agnostic, no preference:** GitHub, Forgejo, and GitLab are first-class
  peers. Use the forge tooling that matches the repository remote.
- **Document every architectural decision** as an ADR in `docs/adr/` (why,
  alternatives considered, and the conditions under which to revisit).

## Review before publication

Commit each small, coherent green behavior in every mode. Related files may change together between focused checks; do not wait for a feature, vertical slice, or final MVP to be complete. Direct-to-trunk pushes go to origin’s configured trunk; PR/MR pushes go to the selected branch; local-only commits stay local. An explicit no-commit instruction takes precedence and uses the reviewed snapshot route. Each commit runs the configured pre-commit checks at minimum, preserves signing and exact source/message/signature verification, and receives proportional independent review before trunk publication. Review the actual increment and its affected dependencies; unfinished acceptance criteria for later increments are not publication blockers unless the current increment breaks an existing contract. Keep required CI gates and record the exact pushed SHA. Supporting commits are progress toward a slice, not delivered user value. Continue completing usable vertical slices regularly and perform scope-complete final review and acceptance before claiming feature or MVP completion.

In direct-to-trunk mode, use one checkout on the configured trunk branch and push directly to origin’s trunk. Do not create a branch, linked worktree, or parallel source checkout unless the user explicitly authorizes a different approach. Serialize mutable work in that checkout, including CI repair; read-only reviewers may inspect it. Use affected independent review for each increment rather than accumulating a completed local batch for one eventual publication review. Keep the immutable task-start baseline for final acceptance while recording each increment’s reviewed scope and exact identity separately.

In PR/MR mode, an authorized initial branch push may collect exact-SHA CI, but open a ready PR/MR only after current independent review passes for that exact candidate. Creating a draft or converting a ready request to draft requires an explicit instruction from the user in this session for that specific PR/MR. Before pushing a repair to a linked PR/MR, confirm auto-merge is off and verify enforced server-side protection prevents the replacement head from inheriting stale approval, CI, or merge eligibility. Stop before pushing if any protection is unavailable or unverifiable. During authorized delivery of an existing draft, honor any instruction in this session to keep that specific request in draft. Otherwise confirm the exact independently reviewed head before marking it ready, then re-read the PR and head. If readiness cannot be confirmed or the head changed, stop delivery; a changed head needs fresh review before arming or merging. The forge enforces merge rules. Renew affected review before enabling auto-merge or entering a merge queue. Local-only work remains local and uses the authorized commit or no-commit evidence route. In all modes, source, dependency, baseline, scope, or conflict-resolution changes invalidate affected evidence; metadata-only changes require exact identity verification. Required remote CI follows push, and a failure preempts unrelated work through CI recovery. Neither passing CI nor forge approval substitutes for required independent review.

The one-hour push heuristic never bypasses this review boundary.

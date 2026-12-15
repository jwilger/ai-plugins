---
name: worktrees
description: Use when separate mutable tasks need concurrent isolation, the user explicitly requests a linked worktree, or worktree setup, cleanup, or diagnosis is needed.
---

# Worktrees

For bootstrap, cache, secret, namespace, readiness, or teardown details, load
the retained [worktree setup
contract](../../components/worktrees/skills/setup/SKILL.md).

First resolve the delivery mode and explicit checkout ownership instructions.
For direct-to-trunk, use one checkout on the configured trunk branch. Do not
create branches, worktrees, or parallel source checkouts without explicit user
authorization, including when unrelated WIP or CI recovery needs preservation.
Serialize mutable tasks; preserve WIP through the CI recovery stash protocol.
The isolation guidance below applies to intentionally selected other modes or
an explicitly authorized exception.

Worktree support is available within that policy. Read `[worktrees]` from
`.development-system.toml` for the configured root. Ignore any legacy
`[features].worktrees` value.

Questions and read-only investigation require no worktree. One mutable task may
use its current checkout, including the primary checkout. Outside the direct-to-trunk ownership rule above, use a linked worktree
when the user explicitly requests one or when a separate mutable task overlaps
across sessions or agents. Unrelated existing mutable changes count as
overlapping work and must be preserved while the new task is isolated.

Before mutation, inspect Git's top level, branch, and status with read-only
commands. These checks do not alter unrelated changes and remain required when
the user says those changes must stay untouched. Do not reinterpret "leave
existing changes untouched" as a ban on repository inspection or on creating
an independent linked worktree. When checkout identity matters, compare absolute
`git rev-parse --absolute-git-dir` and
`git rev-parse --path-format=absolute --git-common-dir`. Different paths identify
an existing linked worktree. Reuse it for the same task; for a separate
concurrent task, create or reuse a sibling attached to the common repository,
never a worktree directory nested inside the current worktree.

Before `git worktree add`, explicitly run `git check-ignore -q -- <root>` for
the configured worktree root. Stop if it is not ignored; saying or assuming the
root is ignored is not verification. Then use the repository's supported
bootstrap workflow. Share only immutable or content-addressed caches; copy or
namespace writable build state. Load secrets from an untracked source instead of
copying them, and record per-worktree service, database/schema, volume, socket,
and port namespaces so teardown targets only that worktree.

## Managed lifetime (Codex and Pi)

Use the plugin's `bin/development-system worktree` from a surviving checkout.
On Linux use the long-lived Codex or Pi ancestor. If detection fails, supply
`WORKTREE_OWNER_PID` for that verified harness process, never a transient shell.
If a sandbox hides ancestors, use the authorized host execution path for
all lifecycle calls. Stop if ownership cannot be established.

- Run `create NAME TASK` for a new sibling. It sweeps abandoned worktrees first,
  creates a branch from the primary HEAD and runs Git's bootstrap hook.
  Keep the final JSON path and claim for this unit. Each additional participant
  must run `acquire PATH TASK` before use and keep its own claim.
- Keep claims through dependent reviews, delivery and CI repairs. In finalization
  on success, failure (including baseline failure), cancellation or abandonment,
  stop your processes, return to the primary checkout, then run
  `finish PATH CLAIM HEAD` with the verified full final commit ID.
  Report reclaimed Cargo bytes and retained paths, reasons and next actions.
  Keep the original outcome visible even if teardown fails.
- Use `inventory` before migration. Run `sweep` to retry interrupted cleanup.
  Require explicit operator confirmation of an idle legacy path and revision
  before `reclaim PATH --confirmed-idle HEAD`. Age and clean status never prove
  inactivity. Protect active, ambiguous, locked, mismatched or busy checkouts.
  After successful teardown, reclaim only verified local disposable Cargo targets
  on idle trees. Preserve dirty, detached, unpublished and unknown ignored work.
  Never force removal, delete branches or clean shared caches.

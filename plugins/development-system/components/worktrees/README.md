# worktrees

Make a repository worktree-ready so separate concurrent mutable tasks can use
isolated checkouts without reserving the primary checkout.

By default, generated workflows place linked worktrees under the repo-local,
git-ignored `./.worktrees/` directory. The scripts do not require `just`, Make,
npm, or any other task runner: the setup skill detects what a project already
uses, confirms the selected wrapper with the user, and falls back to direct shell
usage when no wrapper should be added.

## Retired guard compatibility

`scripts/worktree-guard.sh` is a no-op compatibility shim for older managed
hooks. Do not install it. Primary-checkout commits and pushes are supported.

## Setup skill

The goal-driven `setup` skill (`skills/setup/`) makes a repository worktree-ready:
it defines the isolation goals (filesystem, secrets, warm caches, container/DB
isolation, ports, lifecycle hooks, enforcement) and guides tailoring a
project-specific bootstrap. Reusable building blocks: `scripts/worktree-ports.sh`
(slot-based, idempotent port allocator) and the `templates/` bootstrap/teardown
starting points. Generated convenience commands must adapt to the target repo's
existing command surface rather than assuming this marketplace repo's tooling.

The skill keeps one mutable task in the current checkout and creates a linked
worktree only for an explicit request or separate concurrent mutable work.

## Harnesses

Codex and Pi share the Linux lifecycle described in the [worktrees skill](../../skills/worktrees/SKILL.md).
Use a trusted local repository and cooperating sessions. A process hidden from
/proc or an unregistered editor may be invisible. Git-lock manually reserved
checkouts before leaving them idle.

For migration run the following from the primary checkout with the plugin
launcher on PATH. Review the largest paths first. Sizes are allocated bytes,
not a guarantee of free space on compressed or shared filesystems.

```sh
development-system worktree inventory | jq -s 'sort_by(-.bytes)[]'
```

Check each legacy path with its users, inspect ignored files and compare HEAD.
Only after confirmation run `development-system worktree reclaim PATH --confirmed-idle HEAD`.
Re-run inventory and inspect stderr for skipped paths. Reclaimable Cargo
estimates exclude protected owners. Teardown, identity and filesystem checks
may still prevent removal. For retained work, resolve the reported cause and retry.

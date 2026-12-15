# 0031. Tie linked checkouts to development units

Accepted 2026-12-15

## Context

Copying and retaining Rust build output multiplies disk consumption. A clean
checkout can still be in use by another agent.

## Decision

Share one Linux native helper across Codex and Pi. Serialize lifecycle operations
under Git's common directory and atomically record claims per Git worktree.
Require explicit finalization and sweep on creation. Recover only released or
provably exited local process incarnations. Require operator confirmation for
legacy worktrees. Preserve branches and separate disposal of verified Cargo
output from Git's non-forced checkout removal.

## Consequences

No timer or daemon is required. Interrupted cleanup can wait until the next
creation. This assumes trusted local repositories, stable host identity and
cooperating sessions. Foreign owners, changed identities and unknown ignored
files may require manual reconciliation. Process inspection is supplementary.

## Alternatives and review

An age threshold could delete an idle session's checkout. A shutdown hook alone
misses crashes. Sharing writable build output couples concurrent builds and
complicates safe removal. Revisit the ownership model if repositories must span
hosts or if the harness exposes durable, independently verifiable session IDs.

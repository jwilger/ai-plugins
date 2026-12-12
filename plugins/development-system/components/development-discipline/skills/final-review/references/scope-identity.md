## Scope

Resolve the reviewed diff from the user's requested scope. Always check current
branch and worktree status first. Use the full immutable `baseline_commit`
captured before the ticket's first commit or push. Do not resolve a movable base
again when final review starts: incremental pushes may already have advanced it
past part or all of the ticket. If the ticket-start baseline was not recorded
and the named base may have moved, stop rather than claiming a complete final
review.

| User asks for                  | Review scope                                            |
| ------------------------------ | ------------------------------------------------------- |
| No explicit base               | ticket-start baseline to the complete tracked worktree  |
| Uncommitted changes            | ticket-start baseline to the complete tracked worktree  |
| Since a branch, tag, or commit | that ref to the complete tracked worktree               |
| Existing PR/MR                 | PR/MR base to the checked-out complete tracked worktree |

Run this argv vector from the project root to inspect content, replacing
`<baseline-commit>` with that full ticket-start OID for both base and
uncommitted scope:

```text
["git","diff","--find-renames","--find-copies","--end-of-options","<baseline-commit>","--"]
```

Discover exact tracked paths from the same one-revision surface with:

```text
["git","diff","--name-only","-z","--find-renames","--find-copies","--end-of-options","<baseline-commit>","--"]
```

Parse its NUL-delimited records as exact paths; never derive names from the
human-readable content diff. Also run
`["git","status","--short","-z","--untracked-files=all"]`, parse its
porcelain-v1 `-z` output without display unquoting: each primary record is two
status bytes plus one space followed by the raw path. Remove only that three-byte
prefix. When either status byte is `R` or `C`, consume the following NUL field as
the source path; `-z` emits destination then source and omits `->`. Retain the
actual destination and source paths, never status bytes or separators, and
inspect declared in-scope untracked files directly because Git diff omits their
content. Merge and exact-byte-deduplicate the tracked-diff and status paths to
derive the complete `changed_files` inventory. A clean status does not make base
scope empty when the branch contains committed changes. Resolve `<plugin-root>`
as the development-discipline plugin directory containing this skill, then
derive `diff_hash` only with the bundled helper:

```text
["bash","<plugin-root>/scripts/final-review-scope-hash.sh","--project-root","<project-root>","--scope","base","--base","<base>","--baseline-commit","<baseline-commit>","--changed-files-from","<nul-inventory-file>"]
```

Write every exact changed path to a temporary NUL-delimited inventory file, in
any order, and pass only that file path through `--changed-files-from`; never
expand the inventory into helper argv. Delete the temporary file after the hash
call. For uncommitted scope, use `--scope uncommitted`, omit `--base`, and keep
the same ticket-start `--baseline-commit`. The helper rejects symbolic or
abbreviated baselines, then deterministically sorts and chunks the inventory and
binds the exact baseline, base-to-index diff, index-to-worktree diff, and current
content of the declared paths, including untracked files. Pass that same
`baseline_commit` to `final_review.assess_risk` and the risk-planned
`final_review.plan`. Use the helper's exact stdout as `diff_hash`; stop if it
fails. Re-resolve the inventory, rewrite the NUL-delimited file, and
rerun the helper immediately before every `final_review.advance` call. Do not
substitute a triple-dot, index-only, bare worktree, caller-invented hash, or
path-per-argument invocation; those can omit scope or fail at valid large-scope
sizes.

If the base is ambiguous, infer the safest local scope and state it. Do not
review excluded local dirt; disclose it before any readiness claim. Capture the
changed files/diff hash plus the request, acceptance criteria, explicit concerns,
and prior defenses. When an accepted defense predates this MCP session, include
it in `final_review.plan` as a bounded `prior_defenses` entry with exact `id`,
`lens`, `decision` (`defended` or `accepted-risk`), and a `defense` containing
at least one non-whitespace character.
The MCP binds imported defenses into the initial contract and gives each one to
the matching first-iteration lens. Do not rely on conversation context alone.

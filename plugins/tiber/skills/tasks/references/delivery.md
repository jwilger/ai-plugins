# Delivery and review

- When the development workflow requires a durable behavior checkpoint, first
  persist it through the atomic Git-common-directory local owner defined by
  `development-workflow`. When task-board remote publication is independently
  authorized, append that successfully validated single-line `checkpoint-v1`
  record to the active task with `tiber.note.add` (CLI: `tiber note add`) as an
  optional mirror. If remote publication is not authorized, do not call a
  mutating Tiber operation. A mirror failure never makes the generic note API
  authoritative or invalidates the local record; retain it for handoff and
  retry only while publication remains authorized.
  Use the canonical `checkpoint-v1 ` compact-JSON wire form and deterministic
  tracked/untracked snapshot algorithm defined by the public
  `development-workflow` skill; that skill is the sole schema owner. Do not
  invent alternate keys, delimiters, hashes, or state-specific nullability.
  For the authoritative local owner, use the task-scoped lock and generation/predecessor
  compare-and-swap writer bundled with the public skill so a stale
  linked-worktree writer cannot replace a newer transition; do not synthesize a
  second filesystem implementation.
  Never put raw logs, credentials, or secrets in the note. On restart or
  handoff, read the authoritative local `.latest` owner first, then use
  `tiber.show` only to compare an authorized optional mirror or recover a
  retained publication failure. Reconcile the local record with Git and forge
  state before acting; a missing or behind mirror does not override valid local
  authority. Missing, malformed, non-atomic local, or mismatched authoritative
  evidence is a recovery hold, not
  permission to infer progress. These notes are evidence records; they do not
  emulate the unavailable native `workflow.*` scheduler.
- When `.tiber.toml` configures `[final_review].minimum_clean_reviews`, record
  every clean result and substantive finding through `tiber.review.record`.
  Explicit minima one and two are supported; preserve stronger configured minima.
  Scope receipts to independently reviewed behavior and verification dependencies
  so unrelated evidence is reusable only while both fingerprints remain current.
  Include the review identity, reviewer identity and type, exact Git pathspec
  scope, resolvable commit range, outcome, evidence, timestamp, current source
  fingerprint, verification-evidence scope, and its current fingerprint. Pass
  each pathspec as a separate array item or repeated CLI option; use `auto` for
  both fingerprints so Tiber computes them. Tiber resets the effective sequence
  on findings or changed scope/range/fingerprints. In policy mode, source and
  verification receipts must be committed: completion and trailer delivery
  recompute the v5 path manifests from one resolved full commit/tree identity,
  persist that immutable identity, and reject mutable or legacy-v4 evidence
  with condition-specific diagnostics. There is no runtime bypass; opting out
  requires an auditable repository configuration change.
  This requirement covers the source and verification paths selected by the
  review record, not the later Tiber review event itself. In local-only mode it
  makes a local commit repository-required; it never authorizes a push. If the
  user forbids committing while this policy is enabled, completion is blocked
  rather than replaced by a no-commit snapshot, empty post-review commit, or
  remote action.
- Treat `close-from-trailers` as successful only when it synchronizes the
  authoritative board, resolves every `Closes:` line from the current `HEAD`
  commit, prints `closed <task-id>` for every requested task, and leaves every
  named task no longer open. A missing or invalid task, synchronization
  conflict, or publication/push failure must produce a specific diagnostic and
  a nonzero exit; never accept exit zero or empty output alone as closure
  evidence.

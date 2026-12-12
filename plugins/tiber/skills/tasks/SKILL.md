---
name: tasks
description: Use whenever Tiber or origin/tiber is mentioned, including repository task tracking, EventCore publication conflicts, ambiguous pushes, tiber sync recovery, force-push safety, cross-worktree task-board coordination, setup, and task workflows.
---

# Tiber

Use Tiber for repository-local task boards backed by EventCore and eventcore-fs
on the shared Git `tiber` branch. Markdown task files are no longer persistent
state. Tiber is also the sole EventCore authority for pushed-CI recovery;
Development Discipline consumes its unresolved hold only for delivery gating.
The bundled launcher is `<plugin-root>/bin/tiber`; resolve `<plugin-root>`
relative to this skill file and prefer that launcher before probing `PATH`.

## Tool Selection

- Check for an installed `tiber` MCP server before using CLI commands.
- If the MCP tools are available, initialize the server with `tiber.init` only when setup is required, then use MCP tools for task reads and writes.
- If MCP tools are unavailable or fail to expose the needed operation, fall back to the bundled `tiber` CLI.
- Use `<plugin-root>/bin/tiber` before any `PATH` fallback.
- Offer `tiber install-bin --target-dir ~/.local/bin --dry-run` on setup or
  upgrade. Run `--apply` only after explicit user approval.
- Use bounded list/search pages (`limit` 1–100 and `offset`). Follow `next_offset` before concluding there are no matches.
- On publication failure follow required_action and run tiber.sync first. Confirm reconciliation before continuing. Reissue a discarded transaction only after fresh readback. Hold unresolved writes. See [recovery](references/recovery.md) for transport, signing and sandbox issues.
- For setup, dashboard, scaffold and administrative commands see [administration](references/administration.md). For checkpoint, review floors and trailer closure use [delivery](references/delivery.md). Failed pushed CI preempts unrelated work. Follow [incident coordination](references/ci.md) before claiming or repairing it.

## Rules

- Never mutate a repo merely because the plugin is installed or a session starts.
- Task reads and writes may run from a coordination-only primary checkout when
  Git reports it as bare but explicitly declares the source root through
  `core.worktree`; relative values resolve from the Git directory. Refuse a true
  bare repository or another context without an explicit worktree root with
  actionable repository-context guidance.
- Run `tiber init` only for explicit setup or when a requested task operation
  needs an initialized board. Legacy `.tasks` state is ignored rather than
  migrated; recreate any worthwhile historical tickets manually.
- Use CLI/MCP writes, not direct edits to the event store or authoritative Git
  ref. Legacy `.tasks` files and `order.md` are ignored history, not Tiber state.
- Invoke the `tiber:new-task` skill for quick backlog capture when the user
  wants a new task recorded from chat. That skill writes only through structured
  Tiber MCP tools and leaves the task in `backlog` unless the user explicitly
  asks to start work immediately.
- Before admitting a candidate, use `tiber.search` (CLI:
  `tiber search "<outcome terms>"`) across all statuses, including `done` and
  `abandoned`. Compare historical matches with the candidate. Combine genuinely
  overlapping work or reject a duplicate; create only when the candidate is
  materially distinct. Discovery alone does not create an obligation.
- When you open or discover a PR/MR for an in-progress task, update the task
  with `tiber update <ref> --pr-mr-url <url> --pr-mr-status <status>`, and keep
  `pr_mr_status` current as checks/review/merge state changes. Use stable
  lowercase statuses such as `draft`, `open`, `review-required`,
  `checks-pending`, `checks-passing`, `checks-failing`, `approved`, `merged`,
  `closed`, or `blocked`.
- Before actively working on an existing Tiber task, move it to `in-progress`
  with `tiber transition <ref> in-progress`; do not leave active work in the
  backlog as an informal reservation.
- When `.tiber.toml` sets `[backlog].max_queued`, only `backlog` tasks count.
  The active `in-progress` task does not count. Creating, reopening, or moving
  work into `backlog` refuses once the limit is full across CLI and MCP.
- Treat `tiber.backlog_capacity_exceeded` as an admission decision, not a
  retryable sync failure. Do not create overflow, icebox, shadow, or hidden
  work. Require the user to replace a lower-value queued task, combine
  genuinely overlapping work, or reject the candidate.
- A confirmed expected stream-version mismatch is an optimistic-concurrency
  conflict: Tiber refreshes the authoritative branch and retries with the same
  invocation identity and inputs. An ambiguous publication outcome means durable
  publication was not confirmed or rejected; stop all mutations and use
  `tiber sync` to reconcile that exact pending invocation. Never force-push or
  rewrite `tiber`.
- Before any task-board health claim, run and name `tiber validate --fix`.
  Safe autofixes include misplaced claims and missing reciprocal links.
  Dangling refs and dependency cycles are report-and-resolve.
- `claim:` is valid only on in-progress tasks. Backlog claims are invalid, not
  reservations; use `tiber transition <ref> in-progress`.

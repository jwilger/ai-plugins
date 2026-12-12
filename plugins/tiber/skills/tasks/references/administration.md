# Administration

- Established-repository scaffold is a safety preflight, not file generation:
  verify the active executable hook-manager dispatcher, require pinned workflow
  and Tiber revisions with locked dependencies and only `contents: write`,
  target the repository's publication branch, and refuse generated publication
  when repository policy requires signing but no repository-owned automation
  supplies the key.
- The dashboard can reorder backlog priority, which does not change capacity.
  It has no create or status-transition route. Admission writes go through CLI
  or stdio MCP tools and share the same capacity enforcement.
- Start a dashboard with `tiber dashboard serve --open` when the user wants it
  opened in a browser. An unconfigured launch selects an available localhost
  port and prints the complete URL. Repeated launches for the same project
  reuse its healthy server without opening another browser window. Use
  `--port <port>` only when the user requests a fixed port; a conflicting
  running instance or occupied requested port must be reported, not bypassed
  with a second project server.
- For repo integration, run only `tiber scaffold repo --dry-run`, show the
  planned hook/workflow, trailer workflow, and optional
  `justfile` additions, already-configured integrations, and conflicts, then
  stop until explicit approval. Evaluate hooks and workflows independently: an
  equivalent existing workflow suppresses only the generated
  workflow, and an equivalent existing hook suppresses only the generated hook.
  Preview any distinct missing integration. Legacy `.tasks`, `tasks`, and
  `tiber-coordination` state is ignored and never migrated automatically.
  Verify that Git's active executable `post-commit` hook
  dispatches the proposed Tiber snippet; a file that the active hook manager
  never invokes is not installed automation. Generated GitHub automation must
  pin both checkout and Tiber source revisions, install locked dependencies,
  target the repository's publication branch, declare only `contents: write`,
  and refuse signed-publication policy unless repository-owned automation
  supplies a signing key. Apply
  refuses ambiguous integration-file replacements; use `--replace-conflicts`
  only after the user explicitly chooses to replace every reported conflict.
  "No follow-up questions" is not approval to apply.

## Commands

```shell
tiber init
tiber codex-sandbox --dry-run
tiber create "Task title"
tiber list
tiber list --status done
tiber search "outcome terms"
tiber show <task-ref>
tiber metadata <task-ref>
tiber next
tiber transition <task-ref> <status>
tiber review <task-ref> --review-id <id> --reviewer <identity> --reviewer-type <type> --scope '<git-pathspec>' [--scope '<git-pathspec>' ...] --commit-range <start>..<end> --outcome <clean|finding> --evidence <receipt> --timestamp <timestamp> --source-fingerprint auto --verification-scope '<evidence-pathspec>' [--verification-scope '<evidence-pathspec>' ...] --verification-fingerprint auto
tiber prioritize <task-ref> --before <task-ref>
tiber link <task-ref> blocks <task-ref>
tiber unlink <task-ref> blocks <task-ref>
tiber subtask add <task-ref> "Subtask title" --after s1,s2
tiber update <task-ref> --summary "..."
tiber update <task-ref> --pr-mr-url <url> --pr-mr-status checks-pending
tiber acceptance add <task-ref> "Observable condition"
tiber note add <task-ref> "Progress note"
tiber validate --fix
tiber close-from-trailers
tiber mcp stdio
tiber dashboard serve [--open] [--port <port>]
```

Pass multiline summary and context values directly through the structured CLI
or MCP update surface. Preserve actual line breaks and literal backslashes; do
not flatten text or substitute literal `\n` sequences. If Tiber rejects an
embedded heading reserved by the task schema, follow its recovery guidance to
demote or rename that heading.

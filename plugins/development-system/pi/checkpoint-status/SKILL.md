---
name: checkpoint-status
description: Use in Pi to inspect a Development System handoff or explain the recorded next gate for an explicitly identified checkpoint. Read-only; does not run or clear gates.
---

# Development System checkpoint status in Pi

Ask for the exact checkpoint ID from the handoff when it is not known. Do not
select a checkpoint by timestamp, current branch, matching HEAD, or the task
board. The user can bind the ID to the Pi session using
`/development-system bind <checkpoint-id>` and inspect it with
`/development-system doctor`.

From this skill, resolve the bundled `../../bin/development-system` launcher and
run it with `checkpoint-status --project <checkout> --checkpoint-id <id>`.
Give the checkout, checkpoint ID, generation, and exact **recorded**
`next_action` returned by the command. If status is a hold, report its reason
and do not treat any displayed gate as ready. If unbound, request the exact ID.
Never recover or write a record as part of status reporting.

Live source, lineage, and forge reconciliation were not performed. This
status does not authorize an edit, a review claim, a commit, or a push. Pi
reports unsupported gates as recorded; it does not silently move past them.
For supported actions use the delivery skill and development-system-review with explicit binding, a private operator request and interactive confirmation. Respect waiting and held results.

# Event Modeling before implementation

Always search the project for tracked and new unignored `*.teml.yaml` and `*.teml.yml` files before changing behavior. Skip examples, fixtures, generated files, build outputs and dependencies unless explicitly targeted. Follow includes from their root. Match the task reference in metadata, slice names and business intent. Resolve ambiguity with the user. Use the event-modeling skill for modeling and handoff. If unavailable, read relevant files directly for advisory context.

Absent or false `[features].event_modeling` makes this advisory. When true, install event-modeling@ai-plugins if missing. Before the first failing test or implementation edit, validate every relevant slice and append `--slice docs/event-models/orders.teml.yaml#PlaceOrder,OrderSummary` to workflow.sh init. Use one root per increment. If missing or unapproved, facilitate modeling and record approval in a separate modeling increment first. Start implementation on a clean approved baseline.

For genuine non-behavior work supply `--exempt 'documentation:correct spelling'` or use modeling, infrastructure or refactoring with a specific reason. Never exempt a behavior change. For typed begin-edit supply event_model with the slice binding or a justified exemption for each increment. Record slice names in test evidence and review coverage.

Run workflow.sh status ID before resuming, committing, pushing, opening a ready PR or accepting delivery. Stop on failure or hold. Restore accidentally changed model content or reconcile the change with the user, clear obsolete approval, renew approval explicitly and start a fresh checkpoint from a clean approved baseline. Preserve existing work and evidence throughout.

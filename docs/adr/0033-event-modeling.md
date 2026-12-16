# ADR-0033 Gate implementation on approved TEML slices

## Status

Accepted

## Date

2026-12-16

## Context

Teams need to detect unresolved business decisions before investing in implementation.
They also need to sketch incomplete models without blocking modeling work.

## Decision

Keep TEML models portable and reviewable in Git. A standalone Codex skill bundles
a pinned offline checker, renderer and comparison tool. Sketches can support
discovery while compliant TEML roots support implementation.

Development System discovers relevant models in all projects. Projects opt into
enforcement with `features.event_modeling`. A human grants reusable approval
through the boolean slice metadata field `meta.Approved`. Typed checkpoint
receipts retain the selection and a digest of its behavior and referenced
definitions. Check before the first failing test and recheck before delivery.

## Consequences

Existing projects remain advisory. Name matching can conservatively include
extra dependencies. Workflows trust the classification of non-behavior changes
and the approval metadata. They cannot authenticate that metadata or prevent
direct edits outside the workflow.

## Alternatives considered

A delivery-only check would discover missing approval after implementation.
Hosting the model externally would require a network dependency and a decision
about sharing domain data.

## Revisit when

Changes to the TEML specification require tool updates and fixture verification.

## Related

- [ADR-0030](0030-behavior-checkpoints-and-context-budgets.md)

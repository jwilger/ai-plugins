# ADR-0029: Restore bounded experimental Development System support for Pi

## Status

Accepted. Supersedes the Development System Pi retirement statements in
[ADR-0020](0020-independent-tiber-plugin.md) and
[ADR-0025](0025-standalone-tiber-pi-package.md) only. Their independent Tiber
contract is unchanged. Codex remains the required marketplace runtime.

## Context

Setup, evidence, and Git delivery rules need the same meaning across harnesses.
Pi 1.7.0 has native session events, skill discovery, and session-scoped MCP
registration. It does not follow that a Pi installation can execute the
Codex review workflow or that a status display can authorize a transition.

## Decision

Start with Pi 1.7.0 on Linux x86_64. Deliver a separately versioned
`pi-development-system` npm package. It bundles the matching, verified native
Development Discipline executable and an allowlisted closure of the shared
skills, references, and helpers. It does not ship Tiber, Codex hooks or agents,
or a persistent MCP configuration. It has no dependency on a Codex install or
startup download. The native executable and packaged policy must come from the
same released source commit. Verify the archive digest and build attestation,
and retain the commit and executable digest in the Pi artifact.

Use Pi's native API to register only `development-discipline` as a session
MCP server with the existing `plugin-advisory` service surface. Report overrides
and unavailable services rather than rewriting settings. Setup uses the existing
`.development-system.toml` parser, preview approval, and hook selections, but
must not run Codex MCP migration from Pi. `features.tiber` controls integration,
not Tiber installation: when enabled, an unavailable companion gets a separate
pinned install or repair instruction; disabled is normal. No automatic install,
registration of a second Tiber server, or alteration of board history.

Start, resume, and `/development-system doctor` show the active Git checkout
and the status of a bound checkpoint. Bind the exact checkpoint ID supplied by
the user or handoff to the Pi session; do not infer it from file ordering,
matching HEAD, or the task board. Use a shared read-only command for both
harnesses. Read the existing `checkpoint-v1` record under Git's common directory
and report its literal `next_action` as the **recorded** next gate. Report a hold
for malformed, missing, legacy-action, or pending publication evidence and
indicate which live reconciliation has not been performed. Keep status inert:
no transitions, recovery writes, network reconciliation, agent prompting, or
automatic continuation. Before applying the recorded action, the workflow
still requires the same live Git, lineage, and forge reconciliation as Codex.

### Skill compatibility inventory

The Pi adapter discovers only the supported entry points below. Files included
as shared references do not become automatically discovered skills.

| Entry point                                                                                   | Pi experiment contract                                                                                                                                |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engineering-standards`, `worktrees`                                                          | Shared advisory guidance. No mutation interception or automatic changes to repository policy.                                                         |
| `agentic-systems`, `eval-case-reporting`                                                      | Shared, opt-in guidance when the corresponding project feature is enabled. No expanded authorization to run or post evals.                            |
| `setup`                                                                                       | Shared configuration and preview/approval rules, with Pi-specific companion and restart instructions. No Codex configuration migration.               |
| Checkpoint status                                                                             | A narrow Pi entry point referencing the shared checkpoint contract. Report the required gate, even when Pi does not implement it.                     |
| `development-workflow`, `delivery`, `advisor`, `model-routing`, `tasks`, and component skills | Not discovered as Pi skills. Shared workflow and delivery evidence rules still apply; Tiber's own skills and tools come from its independent package. |

Hyprland, wrong-worktree mutation interception, native reviewer delegation,
autonomous workflow continuation, and end-to-end review/delivery parity are
outside the experiment.

## Alternatives considered

- Restore the retired adapter unchanged. It predates independent Tiber and the
  current Pi runtime; restoring it would expose Codex-only routes or duplicate
  registration without evidence.
- Download or compile the binary on startup. Shipping the preverified binary
  avoids first-launch network access, Codex cache dependencies, and a second
  repair path. The tradeoff is an architecture-specific npm artifact.
- Pick a checkpoint automatically. Different tasks and worktrees can share a
  Git common directory and HEAD. Guessing risks presenting another task's gate.

## Validation and release

Use deterministic contract and regression tests and real disposable Pi and Codex
profiles. Compare checkout, checkpoint ID, generation, and literal gate; confirm
status does not mutate evidence. Exercise setup with no MCP settings changes,
companion present/missing/disabled, independent install and uninstall, and
focused behavior evaluations for the supported skill routes. A passing
validation of package metadata alone does not prove runtime support.

Follow the isolated build/test and opt-in publish split in
[ADR-0028](0028-tiber-pi-npm-direct-oidc.md) for this separate package. Require
successful trunk CI on the exact native release commit. Smoke-test the exact npm
tarball before publication, use the `experimental` dist-tag, and verify the
public exact pin in another clean Pi profile. Document the pin only as published
after that verification.

## Revisit when

Pi needs a supported path for independent review, additional runtime/platform
versions, or automatic continuation. Each expansion requires its own evidence;
reading an existing evidence record does not establish execution parity.

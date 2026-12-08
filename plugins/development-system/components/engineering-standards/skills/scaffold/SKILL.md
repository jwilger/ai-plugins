---
name: scaffold
description: Use when setting up, bootstrapping, or scaffolding a new or existing project's tooling and config to enforce the engineering standards — generating a reproducible dev environment, pinned toolchain, strict lints, mutation and BDD harnesses, ADR structure, and CI/CD gates tailored to the detected stack.
---

# Scaffold the engineering standards

Set up a repository so the engineering standards are enforced by tooling, not by
memory. This is **goal-driven and stack-agnostic**: detect the stack and machine
first, then realize each goal in _that_ stack's idioms. Generate artifacts
tailored to what you detect and have the human confirm before writing — never
copy a fixed bootstrap or assume a language. For the standards themselves, defer
to the `engineering-standards` guardrail skill; this skill operationalizes them.
Strongly recommend the [architecture and decision-history practices](../../../../skills/engineering-standards/references/architecture-policy.md).
They are explicit project-adoption choices. Respect existing policy and record
accepted rules, overrides and the prospective boundary before generating them.
Declined or unadopted recommendations do not block scaffold completion.

## 1. Detect first

Before generating anything, detect:

- **Language(s) and package manager / build tool** (manifests, lockfiles).
- **Test runner**, and whether an acceptance/BDD layer already exists.
- **Whether `nix` is available** (and `direnv`); the **OS / platform**.
- **Existing** toolchain pins, lint config, CI config, `ARCHITECTURE.md`, and ADRs.
  Identify conflicting authority, ADR dependencies, and history-editing rules.
  Propose prospective adoption; preserve merged ADRs and unrelated work rather
  than rewriting historical records or reconstructing old pairing commits.

Summarize what you found and the proposed plan, then confirm with the human
before writing files.

## 2. Realize each goal in the detected stack

For each area: hit the **goal**, understand the **why**, then realize it with the
detected stack's idioms. Architecture/ADR practices in section f are optional
project-adoption choices; for the other areas, skip only when the ecosystem
genuinely cannot support them. Record gaps in the owning project guidance; create an ADR only when
the resulting decision is architecturally significant or hard to reverse.

### a. Reproducible dev environment

- **Goal:** anyone — and CI — gets the identical toolchain from one command, and
  "global" package-manager installs never leak into `$HOME`.
- **Why:** reproducibility and isolation; machine state can't silently drift.
- **Realize:** if `nix` is available, generate a flake `devShell` that pins the
  toolchain and redirects "global" installs into a git-ignored, project-local
  sandbox (e.g. a `.dependencies/` dir, via the package manager's prefix/cache
  env vars); wire `direnv` (`use flake`) if present. Otherwise use the stack's
  nearest equivalent — a version manager (e.g. mise, asdf), a per-runtime pin
  (e.g. `.tool-versions`, `.nvmrc`/volta, a toolchain file, `.python-version`),
  or a devcontainer — and still redirect global installs into a git-ignored
  project-local dir. Add the sandbox dir to `.gitignore`.

### b. Pinned toolchain

- **Goal:** exact compiler/runtime/tool versions are declared in-repo and used
  everywhere, and dependency resolution is captured by the ecosystem's lockfile
  or equivalent resolved graph.
- **Why:** eliminate "works on my machine"; make upgrades explicit, reviewable
  changes.
- **Realize:** pin the toolchain through the environment from (a) (flake inputs,
  a tool-versions file, a toolchain file, or an exact runtime constraint). Manage
  dependencies through the package-manager CLI so the lockfile or resolved graph
  records versions and feature flags at change time; do not hand-edit dependency
  tables.

### c. Warnings-as-errors lint baseline

- **Goal:** strict, stable static analysis appropriate to the detected toolchain
  is on by default, warnings fail the gate, and every relaxation is a deliberate,
  documented decision.
- **Why:** the friction is the point — confronting each lint forces an
  intentional choice about what correct code looks like here. Only ever ratchet
  stricter.
- **Realize:** enable the strict, stable lint groups appropriate to the project,
  treat warnings as errors in the gate, and forbid panic-prone constructs on
  production paths where the language can express that policy. Relax individual
  lints only with a narrowly scoped, reason-carrying suppression recorded as a
  project-policy decision. Wire format and lint into the local gate.

### d. Mutation testing

- **Goal:** the tests are proven to detect injected faults — a **100% actionable
  mutation score** target where a mature tool exists.
- **Why:** coverage shows a line ran; mutation shows the tests would actually
  catch a regression.
- **Realize:** if the ecosystem has a mature mutation-testing tool, wire it,
  define the score denominator, and target 100% of actionable mutants in CI
  (release-gated if it is slow). Record verified equivalent/non-viable mutants,
  tool errors, and timeouts explicitly. If no mature tool exists, document the gap
  in testing guidance and compensate with the strongest property-based and
  coverage discipline the stack offers. The gap alone does not require an ADR.

### e. Black-box BDD / acceptance harness

- **Goal:** externally observable behavior, including edge cases, is covered by
  executable specs that exercise only the public surface, built one scenario or
  vertical slice at a time.
- **Why:** black-box specs survive refactors; one-step-at-a-time keeps every
  commit green and reviewable.
- **Realize:** set up the stack's acceptance/BDD tooling (Gherkin-style or plain
  specs that drive the CLI / API / UI from outside). Specs must never touch
  internal modules or private types. Establish the rhythm: get one observable
  scenario green with **all gates passing**, then preserve that increment. Commit
  only when the selected delivery policy authorizes or requires it. For
  cross-target behavior, parametrize examples so parity is part of each slice's
  definition of done.

### f. Decisions + guardrail docs

Strongly recommend the following profile; generate only the rules explicitly
adopted by the project, adapting document paths and overrides. Partial adoption
is valid, and existing policy takes precedence. The requirements below describe
the full profile after adoption, not a prerequisite for using this plugin.

- **Goal:** root `ARCHITECTURE.md` is the self-contained authority for current
  architecture and goals; significant decision rationale remains in immutable
  historical ADRs. Code conforms to the architecture document.
- **Why:** developers and reviewers need current requirements without
  reconstructing them from decision history, and rationale must survive changes.
- **Realize:** establish `ARCHITECTURE.md` with boundaries, responsibilities,
  flows, invariants, constraints, goals, and evidence distinguishing implemented
  capabilities from intent. Include no ADR backlinks, source tables, or
  directions to consult ADRs for current requirements. Create `docs/adr/` and a
  historical-decision template with context, decision, rejected alternatives,
  consequences, and reconsideration conditions. Do not seed a monolithic
  overall-architecture ADR or create ADRs for routine choices.
- Introduce significant decisions one at a time: one new ADR and its substantive
  cumulative architecture update, verification, independent review, then commit.
  Each intermediate architecture contains only decisions introduced so far.
  Never write every ADR first and manufacture incremental history afterward.
  Premerge edits require the corresponding substantive architecture update in
  the same commit. Merged ADRs change only in superseded status alongside their
  replacement decision and paired architecture update; other ADRs in an adding
  commit may change only for that supersession.
- Generate `AGENTS.md` and `docs/rules/` guidance for the adopted subset,
  including historical-rationale consultation before retrying rejected ideas
  and evidence of materially changed context. Include commit and resulting
  trunk/squash checks: at most one new ADR per commit, never cosmetic pairing,
  separate delivery units when a squash would combine new decisions. Distinguish
  configured checks from actually verified mechanical and semantic enforcement.

### g. CI/CD themes

For the selected PR/MR mode, generate ready-by-default delivery guidance in
`AGENTS.md` or its referenced workflow rules. Require an explicit instruction
in the current session identifying the specific PR/MR or its head branch
before opening a draft or converting a ready request to draft. Reconcile
older conflicting instructions only with permission to edit project guidance.

- **Goal:** changes follow the repository-local delivery policy and ship through
  managed, automated releases where applicable — on whatever forge and runner
  the project already uses.
- **Why:** the gate must be enforced off the author's machine, and releases must
  be repeatable.
- **Realize:** require gate parity between local and CI execution: use the same
  tool versions, configuration, and logical format, lint, test, mutation, and
  dependency-audit checks, while allowing CI to stage or parallelize them. When
  `development-discipline:delivery-workflow` is available, use it; otherwise
  apply the same self-contained fallback: current user direction, then
  repository-local instructions, then direct-to-trunk, PR/MR, or local-only.
  Do not invent PR-based delivery. When PR/MR mode is selected, configure the
  stated approvals and automated review. Add managed/automated releases (versioning,
  changelog, publish) where the project ships releases. Stay platform-agnostic —
  detect the forge and runner from the repo; never hard-code one provider,
  registry, or service as a requirement.
- Model CI as a dependency graph with explicit cost stages, not one undifferentiated
  job list. Put cheap deterministic checks in the fast stage and run independent
  jobs within a stage in parallel. Start browser, mutation, packaging, deployment,
  or other expensive work only after every required fast prerequisite succeeds.
- End with one always-run aggregate/reporting job that inspects every required
  prerequisite outcome, reports actionable failures and cancellations, and is the
  required status. A failed dependency must skip its expensive dependents without
  skipping this aggregator.
- Choose cancellation semantics deliberately. It is usually useful to cancel an
  older run superseded by a newer revision, but never let cancellation erase the
  current run's failure evidence, retained artifacts, or final aggregate result.
  Detect the CI platform before translating these semantics into its syntax.

## 3. How to apply

1. Detect the stack + machine, read existing config, summarize the plan, and
   confirm with the human.
2. Realize each applicable goal, generating artifacts tailored to the stack;
   adapt or skip what the ecosystem can't support and document the gap in its
   owning guidance. Apply the significance threshold before creating any ADR.
3. Install Lefthook and wire separate `pre-commit` and `pre-push` jobs from the
   detected stack. The commit hook owns fast format, lint, unit, manifest, and
   configuration checks; the push hook owns the remaining local verification
   required before publication. CI may fan those same logical checks into
   dependency-staged jobs, but it must not weaken or silently omit the contract.
   Agents must trigger these checks through normal `git commit` and `git push`;
   do not also invoke the same gate commands manually unless the user explicitly
   requests that diagnostic run.
4. Establish the harness and a green gate; then build behavior one BDD step at a
   time. Use the commit cadence selected by repository-local delivery policy.
5. Validate through the installed Git hooks: the commit and push gates pass,
   the dev environment builds from a clean checkout, and CI mirrors the local
   contract.

For per-ecosystem tool choices and copy-paste templates (env-redirect snippets,
strict-lint configs, the ADR template, the guardrail-docs layout, and a
provider-agnostic CI gate outline), see
[`references/playbook.md`](references/playbook.md) — load it on demand when you
need the concrete artifact for the detected stack.

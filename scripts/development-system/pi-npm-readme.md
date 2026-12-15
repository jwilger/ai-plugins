# Development System for Pi (experimental)

`pi-development-system` is a separately versioned Pi package for **Pi 1.10.x,
Pi 1.8.x or Pi 1.7.0 on Linux x86_64**. It bundles the Development Discipline executable and a limited
set of shared Development System guidance. It does not need Codex, a startup
download, or a persistent MCP configuration.

## Requirements and availability

Use stable Pi 1.10.x, 1.8.x or 1.7.0 with its built-in MCP support enabled.
The shared helpers need Bash, Git, Node.js (Pi requires 22.19 or later), and `jq`.
Applying approved Git hook configuration also requires Lefthook and the project
tools selected in setup.
Tiber is an independent optional companion. If project configuration enables
Tiber, follow the separate pinned companion guidance; this package does not
install it or start a second Tiber server. Confirmed terminal review finalization
uses shared Tiber receipt publication, not the companion server.

Do not assume the npm pin is available from a local artifact. **Only after** the
release has been published on the `experimental` dist-tag and that exact public
pin has been verified in a clean Pi profile, install it with
`pi install npm:pi-development-system@0.4.0`. Restart Pi in the intended Git
checkout and check `/development-system doctor` and `/mcp` for the
session-scoped `development-discipline` server and any reported override.
When Pi denies project trust, the adapter does not register the server or
read project configuration or checkpoint state. Pi implicitly trusts
folders without Pi-local resources unless it has an explicit denial.

## What the experiment supports

- Use the setup skill to preview and explicitly approve project configuration
  and Git hook selections. Pi setup does not migrate Codex MCP configuration.
- Engineering standards and worktree guidance are advisory. Agentic systems
  and eval-case reporting guidance are enabled only by their project features;
  they do not grant authority to run or post evals.
- To inspect a handoff, bind the exact ID with
  `/development-system bind <checkpoint-id>` in a persistent Pi session with
  a conversation. Pi does not save a bind-only session. The doctor
  reports the recorded gate, not readiness to proceed. It does not perform
  live Git, lineage, or forge reconciliation, advance a checkpoint, or
  continue the workflow.
- Pi provides an explicit terminal-review preview for a linked same-repository
  GitHub PR with auto-merge off and an active Tiber task. It can also review a
  legacy draft and mark that existing PR ready after review, with exact-head
  checks before and after the readiness change. Use that action only during
  authorized ready delivery. The bound tool creates ready PRs and has no draft
  operation. The `arm` action can request squash auto-merge for the reviewed
  head of a ready PR. The read-only `verify` action checks the signed landing
  and exact trunk CI. The separate `close` action rechecks those gates and
  records closure for the linked Tiber task.

### Resume a terminal-review checkpoint

In a trusted interactive Pi session, bind the checkpoint and give Pi the
absolute path to your private request file. Ask Pi to resume the linked PR
using the `delivery` skill. Pi can select one guarded action at a time through
`development_system_delivery`. It still asks you to confirm each operation
and stops when a gate holds. Do not paste the request contents into chat. The
slash commands below are the equivalent manual controls.

1. Start Pi in the worktree that owns the pushed candidate branch. Bind the exact
   checkpoint ID with `/development-system bind <checkpoint-id>` and check
   `/development-system doctor`. A status of `terminal-review` is not authorization.
2. Put a UTF-8 JSON request in an operator-owned file (mode `0600`) at an absolute,
   non-symlink path outside the worktree. Specify the exact `checkpointId`, integer
   `generation`, full `candidate` SHA, GitHub `origin` (`owner/repo`), `baseRef`
   (branch name, e.g. `main`), and `requiredRuns` as objects with numeric
   `workflowId` and `event` (`push` or `pull_request`). Use the project's actual
   CI policy; it must also include the checkpoint's recorded exact-SHA successes.
   Set `intent` with `userRequest`, `acceptanceCriteria` (array), and
   `verificationPaths` (array of committed paths), and `routes` with `role`,
   `provider`, and exact `model` for the native coordinator's assigned Pi roles.
   Keep this request and its sibling `development-system-review-journal` private.
3. Run `/development-system-review review <absolute-request-file>` from a trusted,
   idle interactive Pi session and confirm the recipient and candidate. This sends
   bounded immutable source and verification evidence to an independent, isolated
   Pi process, one step per invocation. The implementation uses only explicit
   `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY` credentials for the
   respective route; do not put credentials in the request. It does not fall back
   to the parent Pi login or another model. Configure GitHub CLI and Git remote
   authentication separately.
4. Repeat `review` as directed until the coordinator reports completion. Use
   `/development-system-review finalize <absolute-request-file>` to confirm a
   separate write of attributable clean Tiber receipts and the shared checkpoint
   transition. Finalization does not invoke a reviewer. If the checkpoint was
   written but confirmation was interrupted, repeat `finalize` with the original
   request and journal to confirm the exact successor and its current Tiber
   receipts without another write. On a hold, do not edit or delete the journal
   to force a retry. An assignment intent with an unknown outcome requires
   intervention rather than another dispatch.

5. For a linked legacy draft, add `eligibleReviewerIds` (the GitHub node IDs
   of eligible reviewers from the project's policy) to the original request.
   Run `/development-system-review ready <absolute-request-file>` and confirm.
   Pi checks the exact reviewed head before and after the readiness toggle; if
   the head changes or the result is unconfirmed, it stops without requesting a
   merge or returning the PR to draft. A changed head needs fresh review. If the
   original head is now ready, rerunning `ready` reports that without writing.

6. For a ready PR, include the same `eligibleReviewerIds` policy and run
   `/development-system-review arm <absolute-request-file>`. Pi rechecks the
   recorded review, exact CI, eligible current-head approval, and forge state
   before requesting squash auto-merge for the exact SHA. This action never
   requests a direct merge. If GitHub explicitly refuses auto-merge because
   the PR is already mergeable, Pi offers a separate action:
   `/development-system-review squash <absolute-request-file>`. Configure
   `requiredMainWorkflows` before requesting it. Pi asks for separate confirmation and rechecks all
   delivery gates before requesting a squash of the exact SHA. An ambiguous
   outcome or any other refusal does not qualify. Keep the original journal and
   use `verify` to reconcile an uncertain squash; do not delete the intent to
   force a retry.

7. Set `requiredMainWorkflows` to the positive numeric workflow IDs required
   for a push to the configured trunk branch. After GitHub reports the merge,
   run `/development-system-review verify <absolute-request-file>` with the
   original checkpoint generation, candidate, and journal. Pi verifies the
   signed squash commit, its reviewed tree and trunk ancestry, and the latest
   successful runs on the exact landed SHA. If the PR has not merged or CI is
   pending, rerun `verify` later; it does not write to GitHub or Tiber. A failed
   or unproven landing is not authorization to close the task.
8. Run `/development-system-review close <absolute-request-file>` to recheck the
   landing and publish closure for the linked Tiber task. The landed commit
   must contain a `Closes:` trailer for that task. Pi confirms the exact landed
   commit and tree in Tiber; re-running after confirmed closure does not write
   again. If publication is ambiguous, preserve the journal and reconcile the
   Tiber pending operation before retrying. This action does not write to GitHub.

### Open a ready PR from an unlinked checkpoint

For a signed pushed candidate with exact push CI, include a `readyPull` object
with the head `branch` (without `refs/heads/`), `title`, and `body` in the
private request. Start with the actual push-only `requiredRuns` policy. Ask Pi
to run `pre-open-review` until complete, then confirm `open`. It creates a ready
PR and links the active Tiber task without arming a merge. On restart use the
original request and journal; an uncertain creation is read back, never sent
a second time. After linking, record the required exact linked PR CI through the
shared checkpoint workflow and use the resulting generation and full CI policy
for `review` and `finalize`. The pre-open proof cannot substitute for linked review.

A GitHub Actions retry needs its own canonical checkpoint observation. Retain
legacy decimal run IDs for attempt 1; for subsequent attempts record the exact
`<run-id>/attempts/<attempt-number>` after the shared CI recovery gates permit
it. A successful retry does not clear an active Tiber incident or inherit
review credit from an earlier attempt. Pi holds on unrecorded attempts and
unsupported evidence such as binary review blobs or oversized review packets.

### Push a replacement to a linked PR

For an existing ready PR, use a request for the signed replacement at the
canonical `push` gate. Add a `repair` object with `branch`, `oldHead` (the full
previous PR head SHA), and `checks` instead of `readyPull`, then confirm
`repair-push`. Each `checks` entry maps a configured `requiredRuns` pair
(`event`, `workflowId`) to a required GitHub check `context` and positive
`appId`. Supply the trusted mapping for every required workflow and check;
check context names and Actions workflow IDs are not interchangeable. The operation requires the exact linked PR, auto-merge and queue
off, and GitHub branch protection that enforces new approval and CI on a new
head. Unavailable or ambiguous protection stops the push. A successful push
still needs canonical push readback, exact replacement CI, and fresh terminal
review. If the replacement is already visible after a lost reply, reconcile
rather than pushing it again.

For an active causal CI incident, first use the shared `ci-failure-follow-up`
skill and Tiber to diagnose the exact failed run and select a repair. The
current incident owner uses the same `TIBER_CLAIM_SESSION` as their Tiber CLI
session and adds `repair.recovery` with the incident's `incidentId` and `epoch`
to the private request. Confirm `ci-recovery-push`, not `repair-push`. Pi checks
ownership, lease, diagnosis, and the failed head again immediately before the
leased Git push. This is not an atomic transaction with the Tiber branch.
The push leaves the incident held. Record the replacement run and resolve the
incident through the shared CI recovery workflow only after exact replacement
CI succeeds; then collect fresh terminal review on the replacement candidate.

## Artifact verification

`pi/native-release.json` records the native tag, source commit, archive SHA-256,
and bundled executable SHA-256. These are identifiers, not an attestation.
The packer checks that Git snapshot and native archive agree; the release job
must independently verify the immutable GitHub release and build attestation
for the exact archive and commit before packaging. With Bash, Git, and Python
3.11 or later, run the packer in a checkout containing the verified native tag:

```shell
scripts/development-system/pi-pack-npm.sh <native-tag> <archive.tar.gz> <archive.tar.gz.sha256> <output-directory>
```

The packer reads the tagged files, not the working tree, and writes
`pi-development-system-<version>.tgz`. It has no untagged or checksum-skipping mode.
The deterministic pack fixture checks the packaging contract, not Pi runtime
or public availability.

To check pinned replacements before publication, run this from the
repository with Pi 1.10.x on `PATH`:

```shell
nix develop -c python3 scripts/development-system/pi-smoke.py \
  --npm-tarball /path/to/pi-development-system-0.4.0.tgz --version 0.4.0 --pinned-upgrades
```

This opt-in smoke uses disposable profiles, a loopback registry for the local
candidate, and the public `pi-tiber@1.6.1` and `pi-tiber@1.7.0` pins. It uses
`pi install` with each new exact pin, not `pi update`. It replaces the
manifest-only **synthetic** Development System predecessor with the candidate,
then replaces the real Tiber pin. It checks the other pin, local and remote Git
refs, the Tiber board, the bound checkpoint and Pi session, and MCP settings
across each replacement. This does not test migration from a published
Development System release or verify public availability of the candidate;
`--public --version 0.4.0` is the separate post-publication install/remove smoke.

To exercise linked-PR review and delivery with the exact packaged binary, use
an installed Pi 1.10.x package directory (containing `dist/bundle/cli.js`) and a local
Tiber CLI:

```shell
nix develop -c python3 scripts/development-system/pi-linked-review-smoke.py \
  --npm-tarball /path/to/pi-development-system-0.4.0.tgz --version 0.4.0 \
  --tiber /path/to/tiber --pi-package /path/to/installed/pi-coding-agent
```

The fixture uses disposable signed Git and Tiber repositories, a synthetic
forge, and loopback reviewer responses. It checks legacy readiness, the
expected-head squash request, signed landing, exact trunk CI, and closure
readback; repeating arm and closure must not add writes. It does not contact
a live forge or test reviewer judgment. Run the same command with `--unlinked`
to check ready-only creation and recovery after a lost creation response, and
with `--repair` to check that an armed PR blocks the push, a signed replacement
runs the normal push hook once, and a fresh process refuses a stale retry.

The supported Pi path requires no Codex executable, login, or session. Its scope
is same-repository GitHub pull requests with Tiber. Review requires an explicit
supported Pi reviewer route and credential. Other forges, fork PRs, and
unverified branch-protection shapes are not supported by these Pi operators;
a hold is not permission to bypass the shared gates.

Use the bundled `bin/development-system worktree` for linked checkout claims.
Follow the worktrees skill to finish on all unit exits. Trusted Pi quit attempts
to release this process's claims. Reload and session switching preserve them.

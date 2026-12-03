# Development System for Pi (experimental)

`pi-development-system` is a separately versioned Pi package for **Pi 1.8.x
or Pi 1.7.0 on Linux x86_64**. It bundles the Development Discipline executable and a limited
set of shared Development System guidance. It does not need Codex, a startup
download, or a persistent MCP configuration.

## Requirements and availability

Use a stable Pi 1.8.x release or Pi 1.7.0 with its built-in MCP support enabled.
The shared helpers need Bash, Git, Node.js (Pi requires 22.19 or later), and `jq`.
Applying approved Git hook configuration also requires Lefthook and the project
tools selected in setup.
Tiber is an independent optional companion. If project configuration enables
Tiber, follow the separate pinned companion guidance; this package does not
install it, start a second Tiber server, or modify its task board.

Do not assume the npm pin is available from a local artifact. **Only after** the
release has been published on the `experimental` dist-tag and that exact public
pin has been verified in a clean Pi profile, install it with
`pi install npm:pi-development-system@0.1.2`. Restart Pi in the intended Git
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
- Codex remains the supported runtime for production review and delivery.
  This experiment does not provide native reviewer delegation, automatic
  workflow continuation, wrong-worktree mutation blocking, or delivery parity.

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
repository with Pi 1.8.x on `PATH`:

```shell
nix develop -c python3 scripts/development-system/pi-smoke.py \
  --npm-tarball /path/to/pi-development-system-0.1.2.tgz --version 0.1.2 --pinned-upgrades
```

This opt-in smoke uses disposable profiles, a loopback registry for the local
candidate, and the public `pi-tiber@1.6.0` and `pi-tiber@1.6.1` pins. It uses
`pi install` with each new exact pin, not `pi update`. It replaces the
manifest-only **synthetic** Development System predecessor with the candidate,
then replaces the real Tiber pin. It checks the other pin, local and remote Git
refs, the Tiber board, the bound checkpoint and Pi session, and MCP settings
across each replacement. This does not test migration from a published
Development System release or verify public availability of the candidate;
`--public --version 0.1.2` is the separate post-publication install/remove smoke.

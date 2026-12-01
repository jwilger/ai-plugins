# ADR-0025: Deliver standalone Tiber as a Pi package

## Status

Accepted. Extends [ADR-0020](0020-independent-tiber-plugin.md) for Tiber only;
Development System's experimental Pi package remains retired. The later
[ADR-0026](0026-tiber-pi-npm-channel.md) adds a separate npm channel.

## Date

2026-12-01

## Context

Tiber already provides a native executable, version-matched GitHub release
assets, and a portable stdio MCP server. Pi can install packages from Git and
connect session-scoped MCP servers declared by an extension. A user should
not need Codex, a global Tiber command, or a persistent MCP configuration edit.

## Decision

- Make the repository's root `package.json` point only to Tiber's Pi extension.
  Pi installs the Git repository root, not a plugin subdirectory. Use the
  existing `tiber-v<version>` release tag so the extension and release assets
  select the same version. No npm publishing or runtime npm dependencies.
- Register one session-scoped `tiber` stdio server. Use Pi's default codemode
  exposure rather than adding every Tiber tool to the model's initial tool
  list. Let Pi own the connection and respect same-name user/project overrides.
- Use the package-relative Pi launcher to drop inherited Codex plugin context,
  use the session working directory and current SSH agent, and execute the
  shared Tiber launcher. Pi's binaries live under its XDG data namespace, so
  Codex caches cannot satisfy Pi's first-install check. Keep the release
  checksum, installation lock, and atomic publication in the shared installer.
- Support Linux x86_64 and leave Codex behavior, Tiber's task storage, and the
  Codex-specific skills unchanged. Start with Pi 1.7.0 as the verified harness.

## Consequences

The Git install clones the repository, but only Tiber contributes resources to
Pi. First startup needs the published release and working HTTPS access; pinning
users to an available release tag avoids depending on an unreleased `main`
version. `pi remove` stops future session registration and leaves versioned
binaries and task history untouched.

## Alternatives considered

- A plugin-local package would avoid a root manifest but requires a second
  publication channel to offer a one-command remote install.
- A persistent `pi mcp add` step would separate the two registrations and edit
  user-owned configuration. The built-in session registration already covers
  startup, reconnection, status, and teardown.
- A Pi-owned downloader or server would duplicate the release trust and board
  logic. The existing launcher and binary are sufficient.

## Validation

Run `python3 scripts/tiber/pi-smoke.py` from a checkout that matches the Tiber
release. It uses real Pi, a disposable profile and repository, and a scripted
model fixture with no credentials. It checks discovery, mutation and readback,
cache reuse without network access, uninstall, and failed first-install
reporting. Existing Tiber, marketplace, and eval configuration checks still apply.

## Revisit when

Pi supports Git package subdirectories, another plugin needs Pi delivery, or
there is a concrete requirement for skill or platform support beyond this package.

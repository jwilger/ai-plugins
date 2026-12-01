# ADR-0028: Publish Tiber for Pi directly using npm Trusted Publishing

## Status

Accepted. Supersedes the staged approval requirement for subsequent releases
in [ADR-0027](0027-tiber-pi-npm-token-free-ci.md). The completed first release
used interactive staging to create the package without an Actions secret.

## Decision

Use `npm publish` with GitHub OIDC to publish the exact tarball tested by the
npm release workflow. Keep the manual dispatch from `main`, with a separate
opt-in publish input and build-only by default. Keep the public release,
tagged-commit CI, and real-Pi smoke-test gates. Only the publish job receives
OIDC permission; it does not check out source or run package lifecycle scripts.
Enable direct publishing for that trusted publisher without adding an npm
secret. See the [release runbook](../tiber-pi-npm-release.md).

## Alternatives considered

Stage-only OIDC also avoids npm secrets, but requires a second maintainer
action with npm 2FA for every release. Manual workflow dispatch already
provides the maintainer's release decision, and the workflow still verifies
and smoke-tests the artifact before any registry write. Publishing on every
GitHub release would remove the separate decision to release on npm.

## Revisit when

We want independent approval for each npm release or want to publish
automatically whenever a Tiber release is created.

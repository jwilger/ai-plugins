# ADR-0027: Keep npm credentials out of GitHub Actions

## Status

Accepted. Supersedes the first-release credential decision in
[ADR-0026](0026-tiber-pi-npm-channel.md). The staged approval requirement for
subsequent releases is superseded by
[ADR-0028](0028-tiber-pi-npm-direct-oidc.md).

## Decision

A maintainer stages the first version from an interactive npm session using
the exact tarball built and smoke-tested by GitHub Actions. npm requires an
existing package before a maintainer can configure Trusted Publishing. Once
the package exists, GitHub Actions stages subsequent versions exclusively
through Trusted Publishing (OIDC). Both paths require maintainer approval
with 2FA before a version becomes installable. See the
[release runbook](../tiber-pi-npm-release.md).

## Alternatives considered

A temporary stage-only Actions secret would let CI create the package, but
requires giving CI an npm credential that can create new unscoped packages.
Staging interactively avoids that credential without rebuilding the tarball
or bypassing the Actions checks. A direct interactive publish would skip the
staged artifact review.

## Revisit when

npm supports creating a new package from a GitHub Actions trusted publisher
without a prior authenticated operation.

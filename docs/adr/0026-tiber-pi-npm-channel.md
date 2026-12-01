# ADR-0026: Publish Tiber for Pi on npm from GitHub Actions

## Status

Accepted. Extends [ADR-0025](0025-standalone-tiber-pi-package.md) with an npm
channel; the tagged Git channel remains supported. Its first-release
credential decision is superseded by
[ADR-0027](0027-tiber-pi-npm-token-free-ci.md).

## Context

Pi can install by npm package name. The marketplace root is private and also
holds unrelated plugins and development tooling. The standalone package needs
only the reviewed release's Pi extension and shared native installer. npm does
not let a maintainer configure a new package's trusted publisher before the
package exists.

## Decision

Use a manually dispatched GitHub Actions workflow on `main`. It checks that
the requested tag has a public Tiber release, is in trunk history, and points
to an exact successful trunk CI revision. It packages only the Pi runtime
closure under `pi-tiber`, with the existing Tiber version, license, and
platform support. The native installer and GitHub asset verification are
unchanged; the npm tarball does not carry a native executable, dependencies,
or npm lifecycle scripts.

Smoke-test the exact npm tarball through a loopback registry with real Pi,
then pass the same tarball to a separate staging job without checking out code.
Use a temporary stage-only npm token for the first version and npm Trusted
Publishing (GitHub OIDC) thereafter. Every public version requires npm
maintainer approval with 2FA. See the
[release runbook](../tiber-pi-npm-release.md) for the bootstrap and verification.

## Alternatives considered

- Publishing the repository root would expose unrelated code and conflate the
  Git checkout and npm runtime; keeping the root private avoids that.
- Publishing from a workstation would put the live release outside GitHub
  Actions and its recorded checks. An ongoing registry secret would grant more
  authority than the subsequent releases require.
- Triggering on release creation would couple GitHub asset delivery to npm
  rollout. Manual dispatch also supports the already published `tiber-v1.6.0`
  without moving or recreating its tag.

## Revisit when

npm supports bootstrapping this workflow's first version with trusted
publishing alone, or the maintainer wants automatic dispatch or a different
release approval policy.

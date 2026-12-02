# Release Development System for Pi to npm

The [Pi release workflow](https://github.com/jwilger/ai-plugins/actions/workflows/release-development-system-pi.yml)
starts from `main` and an immutable `development-system-vX.Y.Z` native release.
The versioned tag must point to the exact source commit with successful trunk
CI. The workflow verifies native build attestations and smoke-tests the exact
npm tarball on Pi 1.7.0 for Linux x86_64. With `publish` omitted or false, it
uploads the tested tarball and `SHA256SUMS` without writing to npm. Never move
a tag or rebuild a tarball to replace a published version.

Before pushing a new Pi-capable native version, a repository administrator
must confirm that immutable releases are enabled:

```shell
gh api repos/jwilger/ai-plugins/immutable-releases --jq '.enabled' | grep -qx true
```

The settings endpoint requires repository administration access, which the
release workflow's `GITHUB_TOKEN` does not have. The native workflow checks
immutability after publishing; the npm workflow independently rejects a mutable
native release. If immutability was disabled during native publication, enable
it and release a new native version. Do not reuse the mutable release or move
its tag.

## First publication

npm requires the package to exist before enabling Trusted Publishing. Use a
successful **build-only** run and download its `pi-development-system-npm`
artifact. Retain the run ID, source SHA, and tarball digest. Do not add an npm
token to Actions or use a locally built artifact for publication.

```shell
dist=$(mktemp -d)
gh run download "$run_id" --repo jwilger/ai-plugins \
  --name pi-development-system-npm --dir "$dist"
(cd "$dist" && sha256sum --check SHA256SUMS)
npm login --registry=https://registry.npmjs.org
npm stage publish "$dist/pi-development-system-0.1.0.tgz" \
  --registry=https://registry.npmjs.org --access public --tag experimental --ignore-scripts
```

In npm's Staged Packages tab, confirm the staged digest, version, and tag match
what was tested; then approve the staged version with 2FA. The `0.0.0-stage`
placeholder is not publication of the exact install pin. After approval, run
`scripts/development-system/pi-verify-public.sh 0.1.0 <tested-tarball-sha256>` in
the Nix devshell. This verifies the public dist-tag and the downloaded bytes,
then runs the exact-pin install and lifecycle smoke in a fresh Pi profile.
Only after this passes may the user-facing catalog advertise the public pin.

## Subsequent releases

Increment the independently versioned Pi package in the packer, keeping the
native version and marketplace versions synchronized as usual. When ready to
publish, configure GitHub Actions Trusted Publishing on the `pi-development-system`
package: user `jwilger`, repository `ai-plugins`, workflow filename
`release-development-system-pi.yml`, and no environment. Allow `npm publish`
only; leave standalone dist-tag writes disabled. npm expires unvalidated
connections after two days.

Run a build-only dispatch first. Then use `publish=true` with the same versioned
native tag, which again verifies and smokes the candidate before publishing it
under `experimental`. Require the separate public verification job to pass.
Do not enable publishing as a workaround when build verification or trust setup
fails.

# Release Development System for Pi to npm

The [Pi release workflow](https://github.com/jwilger/ai-plugins/actions/workflows/release-development-system-pi.yml)
starts from `main` and an immutable `development-system-vX.Y.Z` native release.
The versioned tag must point to the exact source commit with successful trunk
CI. The workflow verifies native build attestations and smoke-tests the exact
npm tarball on Pi 1.10.0 for Linux x86_64, starting with the 0.3.0 package.
Before either dispatch, verify that `npm view pi-tiber@1.7.0 version` returns
`1.7.0`. Both smoke tests install the public Tiber package.
Older packages require the matching Pi tooling from their tagged checkout.
With `publish` omitted or false, the workflow uploads the tested tarball and
`SHA256SUMS` without writing to npm. Never move a tag or rebuild a tarball to
replace a published version.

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
artifact. Set `run_id` to the verified build-only run and `tested_digest`
to the SHA-256 under **Smoke-tested npm tarball** in the run summary, not the
artifact ZIP checksum. Retain both values and the tagged source SHA.
Do not add an npm token to Actions or
use a locally built artifact for publication.

```shell
dist=$(mktemp -d) &&
  gh run download "$run_id" --repo jwilger/ai-plugins \
    --name pi-development-system-npm --dir "$dist" &&
  (cd "$dist" &&
    printf '%s  %s\n' "$tested_digest" 'pi-development-system-0.1.0.tgz' |
      sha256sum --check --strict) &&
  npm login --registry=https://registry.npmjs.org &&
  npm publish "$dist/pi-development-system-0.1.0.tgz" \
    --registry=https://registry.npmjs.org --access public --tag experimental --ignore-scripts
```

Complete npm's interactive 2FA if prompted. Publish directly; `experimental`
is a public distribution tag, not a staging step. After publication, run
`scripts/development-system/pi-verify-public.sh 0.1.0 <tested-tarball-sha256>` in
the Nix devshell from the corresponding tagged checkout. This verifies the public dist-tag and the downloaded bytes,
then runs the exact-pin install and lifecycle smoke in a fresh Pi profile.
Only after this passes may the user-facing catalog advertise the public pin.

## Subsequent releases

Increment the independently versioned Pi package in the packer, keeping the
native version and marketplace versions synchronized as usual. When ready to
publish, configure GitHub Actions Trusted Publishing on the `pi-development-system`
package: user `jwilger`, repository `ai-plugins`, workflow filename
`release-development-system-pi.yml`, and no environment. Enable **Allow `npm publish`**
and leave standalone dist-tag writes disabled. The workflow publishes directly
and does not invoke npm staging. npm expires
unvalidated connections after two days; set up the connection when an unpublished
version is ready for its first CI publish.

Run a build-only dispatch first. Before publishing a candidate that changes
review or delivery, follow the [packaged delivery fixture instructions](../scripts/development-system/pi-npm-readme.md#artifact-verification)
with that exact tarball. Retain the tarball digest and results for the linked
review-through-closure, `--unlinked`, and `--repair` runs. The ordinary
install/remove smoke alone does not verify delivery.

Then use `publish=true` with the same versioned
native tag, which again verifies and smokes the candidate before publishing it
under `experimental`. For an unpublished version, dispatch from `main`:

```shell
gh workflow run release-development-system-pi.yml --repo jwilger/ai-plugins \
  --ref main -f tag="$native_tag" -F publish=true
```

Require the separate public verification job to pass. For a version already
published manually, verify the public pin instead of dispatching it again.
Do not enable publishing as a workaround when build verification or trust setup
fails.

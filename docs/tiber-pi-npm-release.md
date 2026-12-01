# Release Tiber for Pi to npm

The [Release Tiber for Pi to npm workflow](https://github.com/jwilger/ai-plugins/actions/workflows/release-tiber-npm.yml)
packages an existing public Tiber release from its Git tag. Run it from `main`.
The release must have a matching native archive and checksum and passing
trunk CI at the tagged commit. A build-only run (the default) smoke-tests the
packed artifact with real Pi and uploads it without writing to npm.

## First release (completed for `pi-tiber@1.6.0`)

npm requires the package to exist before Trusted Publishing can be configured.
Create it by staging the tested Actions artifact from an interactive maintainer
session. Do not create an npm token or put npm credentials in GitHub Actions.

1. Use a successful build-only run for the initial release tag. Download the
   `pi-tiber-npm` artifact from that run; do not rebuild it. For `tiber-v1.6.0`,
   the verified run is
   [46740047203](https://github.com/jwilger/ai-plugins/actions/runs/46740047203).
   If the artifact has expired, dispatch a new build-only run for the same tag
   and use its run ID instead.

   ```shell
   dist=$(mktemp -d)
   gh run download 46740047203 --repo jwilger/ai-plugins \
     --name pi-tiber-npm --dir "$dist"
   ```

2. Sign in interactively and stage the exact tarball:

   ```shell
   nix develop -c npm login --registry=https://registry.npmjs.org
   nix develop -c npm stage publish "$dist/pi-tiber-1.6.0.tgz" \
     --registry=https://registry.npmjs.org --access public --ignore-scripts
   ```

3. Review the staged artifact in npm's **Staged Packages** tab and approve it
   with 2FA. A `0.0.0-stage` placeholder does not mean `1.6.0` is available.

See [npm staged publishing](https://docs.npmjs.com/staged-publishing/) and
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

## Subsequent releases

When the first OIDC release is ready, add a GitHub Actions trusted publisher
in the `pi-tiber` package settings on npm: organization/user `jwilger`,
repository `ai-plugins`, workflow filename `release-tiber-npm.yml`, and no
environment name. Enable **Allow npm publish** and leave dist-tag writes
disabled. npm expires a new connection if it is not validated within two
days, so set it up when you're ready to publish a new version.

Manually dispatch from `main` with the requested Tiber release tag and
`publish=true`. With `publish` omitted or false, the workflow only builds and
smoke-tests. Publishing uses GitHub OIDC without an npm secret or a per-release
npm approval. Never move a released tag to republish a version.

After the publish job succeeds, verify the requested version resolves publicly
and smoke-test it from a checkout whose `plugins/tiber/plugin.json` has that
version. For example, to verify the original release:

```shell
npm view pi-tiber@1.6.0 version --registry=https://registry.npmjs.org
python3 scripts/tiber/pi-smoke.py npm:pi-tiber@1.6.0
```

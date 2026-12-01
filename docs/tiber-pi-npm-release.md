# Release Tiber for Pi to npm

The [Release Tiber for Pi to npm workflow](https://github.com/jwilger/ai-plugins/actions/workflows/release-tiber-npm.yml)
packages an existing public Tiber release from its Git tag. Run it from `main`.
The release must have a matching native archive and checksum and passing
trunk CI at the tagged commit. A build-only run (the default) smoke-tests the
packed artifact with real Pi and uploads it without writing to npm.

## First release only

1. In npm account settings, create a short-lived granular token with **Read
   and write (stage only)** access that permits creating the new unscoped
   `pi-tiber` package. npm requires access to **All packages** for a new
   unscoped name. Do not enable bypass 2FA. Store it as the repository
   Actions secret `NPM_BOOTSTRAP_TOKEN`; do not paste it in chat or in the
   workflow dispatch form.
2. Dispatch with `tag=tiber-v1.6.0`, `stage=true`, and `bootstrap=true`:

   ```shell
   gh workflow run release-tiber-npm.yml --ref main \
     -f tag=tiber-v1.6.0 -f stage=true -f bootstrap=true
   ```

3. Review the staged artifact in npm's **Staged Packages** tab and approve it
   with 2FA. A `0.0.0-stage` placeholder does not mean `1.6.0` is available.
4. Revoke the token on npm and delete the GitHub secret. In the `pi-tiber`
   package settings on npm, add a GitHub Actions trusted publisher with
   organization/user `jwilger`, repository `ai-plugins`, workflow filename
   `release-tiber-npm.yml`, and no environment name. Leave direct publish and
   dist-tag writes disabled. Follow npm's current setup instructions for
   verifying the new connection on its first use.

See [npm staged publishing](https://docs.npmjs.com/staged-publishing/) and
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

## Subsequent releases

Dispatch from `main` with the requested Tiber release tag and `stage=true`.
Leave `bootstrap` disabled. GitHub OIDC authenticates the workflow to npm;
there is no npm secret to retain. Review and approve each staged version on
npm with 2FA. Never move a released tag to republish a version.

After approval, verify the requested version resolves publicly and smoke-test
it from a checkout whose `plugins/tiber/plugin.json` has that version. For
example, for the first release:

```shell
npm view pi-tiber@1.6.0 version --registry=https://registry.npmjs.org
python3 scripts/tiber/pi-smoke.py npm:pi-tiber@1.6.0
```

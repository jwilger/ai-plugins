#!/usr/bin/env bash
# Check public artifact identity before a fresh exact-pin Pi install.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
part='(0|[1-9][0-9]*)'
if [ "$#" -ne 2 ] || ! [[ "$1" =~ ^$part\.$part\.$part$ && "$2" =~ ^[a-f0-9]{64}$ ]]; then
    echo 'Usage: pi-verify-public.sh <published-version> <tested-tarball-sha256>' >&2
    exit 2
fi
version=$1 digest=$2
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
registry=https://registry.npmjs.org
package=pi-development-system
# npm rejects assigning both config layers to the same file.
: > "$work/user.npmrc"
: > "$work/global.npmrc"
cert_env=()
for key in SSL_CERT_FILE NODE_EXTRA_CA_CERTS; do
    if [ -n "${!key:-}" ]; then
        cert_env+=("$key=${!key}")
    fi
done
npm_public() {
    env -i PATH="$PATH" HOME="$work" NPM_CONFIG_USERCONFIG="$work/user.npmrc" \
        NPM_CONFIG_GLOBALCONFIG="$work/global.npmrc" NPM_CONFIG_CACHE="$work/cache" \
        "${cert_env[@]}" \
        npm --registry "$registry" --fetch-retries=0 --fetch-timeout=15000 "$@"
}
cd "$work"
published_tag=$(npm_public view "$package" 'dist-tags.experimental')
[ "$published_tag" = "$version" ]
filename=$(npm_public pack --ignore-scripts "$package@$version")
[ "$filename" = "$package-$version.tgz" ]
printf '%s  %s\n' "$digest" "$filename" | sha256sum --check --strict
npm_public install --prefix "$work/pi" --no-audit --no-fund \
    --ignore-scripts @earendil-works/pi-coding-agent@1.10.0
export PATH="$work/pi/node_modules/.bin:$PATH"
python3 "$root/scripts/development-system/pi-smoke.py" --public --version "$version"

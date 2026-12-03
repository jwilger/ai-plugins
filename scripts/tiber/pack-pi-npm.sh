#!/usr/bin/env bash
# Build a standalone Pi tarball from a released Tiber Git snapshot.
set -euo pipefail

if [[ $# != 2 || ! $1 =~ ^tiber-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo 'Usage: pack-pi-npm.sh tiber-v<major.minor.patch> <output-directory>' >&2
  exit 2
fi

tag=$1
version=${tag#tiber-v}
mkdir -p -- "$2"
output=$(cd -- "$2" && pwd -P)
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
snapshot=$(git -C "$root" rev-parse --verify "refs/tags/$tag^{commit}")
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# Only the runtime closure (including license), never the marketplace root.
git -C "$root" archive "$snapshot:plugins/tiber" -- \
  LICENSE plugin.json pi/extension.ts pi/launch-tiber bin/tiber \
  lib/installed-binary.sh lib/source-bundle.sh scripts/install-tiber-binaries.sh |
  tar -xf - -C "$work"

jq -e --arg version "$version" 'select(.name == "tiber" and .version == $version) | {
  name: "pi-tiber",
  version,
  description: "Tiber Git-backed task board and MCP server for Pi",
  license,
  author,
  keywords: ["pi-package", "tiber", "mcp", "tasks"],
  repository: {type: "git", url: "git+https://github.com/jwilger/ai-plugins.git", directory: "plugins/tiber"},
  os: ["linux"],
  cpu: ["x64"],
  pi: {extensions: ["./pi/extension.ts"]}
}' "$work/plugin.json" > "$work/package.json"
git -C "$root" show "$snapshot:scripts/tiber/pi-npm-readme.md" > "$work/README.md"

(cd -- "$work" && npm pack --ignore-scripts --pack-destination "$output")

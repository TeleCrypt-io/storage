#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
test "${1:-}" = prepare || { echo 'Use prepare TAG; publication belongs to release.yml' >&2; exit 2; }
tag="${2:?release tag required}"
test -z "$(git status --porcelain)"
test "$(git cat-file -t "refs/tags/$tag")" = tag
test "$(git rev-parse "$tag^{commit}")" = "$(git rev-parse HEAD)"
case "$tag" in
  storage-web-v*) version="${tag#storage-web-v}"; package=.; asset="storage-web-$version.tar.gz";;
  storage-cli-v*) version="${tag#storage-cli-v}"; package=cli; asset="$tag.tgz";;
  *) echo 'Expected storage-web-vX.Y.Z or storage-cli-vX.Y.Z' >&2; exit 2;;
esac
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
test "$(node --version)" = "v$(cat .node-version)"
directory="$(pwd)/release/$tag"
(
  cd "$package"
  test "$version" = "$(node -p 'require("./package.json").version')"
  test "$version" = "$(node -p 'require("./package-lock.json").packages[""].version')"
  test "$(npm --version)" = "$(node -p 'require("./package.json").packageManager.replace(/^npm@/u, "")')"
  npm ci --ignore-scripts --no-fund --no-audit
  npm run lint
  if [[ "$package" == cli ]]; then npm run test:unit; else npm test; fi
  rm -rf -- dist
  npm run build
)
mkdir -p "$directory"
if [[ "$package" == cli ]]; then
  license_backup="$(mktemp -d)"
  cp cli/LICENSE cli/THIRD-PARTY-LICENSES.txt "$license_backup/"
  trap 'cp "$license_backup/"* cli/; rm -rf -- "$license_backup"' EXIT
  cp LICENSE cli/LICENSE
  (cd cli
   node scripts/generateThirdPartyLicenses.mjs package-lock.json node_modules THIRD-PARTY-LICENSES.txt
   npm pack --ignore-scripts --pack-destination "$directory")
  mv "$directory/telecrypt-io-storage-cli-$version.tgz" "$directory/$asset"
  bash cli/scripts/verify-package.sh "$directory/$asset" "$version"
else
  bash scripts/test-storage-deployment.sh
  tar --sort=name --mtime="@$(git show -s --format=%ct HEAD)" \
    --owner=0 --group=0 --numeric-owner -czf "$directory/$asset" -C dist .
fi
printf 'Prepared %s/%s; publish through release.yml at %s\n' "$directory" "$asset" "$tag"

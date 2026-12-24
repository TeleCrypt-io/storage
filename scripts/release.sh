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
  storage-cli-v*) version="${tag#storage-cli-v}"; package=cli; asset="$tag-linux-x86_64.tar.gz";;
  storage-sdk-v*) version="${tag#storage-sdk-v}"; package=sdk; asset="telecrypt-io-storage-$version.tgz";;
  *) echo 'Expected storage-web-vX.Y.Z, storage-cli-vX.Y.Z, or storage-sdk-vX.Y.Z' >&2; exit 2;;
esac
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
directory="$(pwd)/release/$tag"
if [[ "$package" == cli ]]; then
  export PATH="$HOME/.cargo/bin:$PATH"
  test "$(uname -m)" = x86_64
  test "$(uname -s)" = Linux
  package_id="$(cargo pkgid --manifest-path cli/Cargo.toml --locked)"
  if [[ "${package_id##*@}" != "$version" ]]; then
    echo 'CLI package version does not match the release tag' >&2; exit 1
  fi
  cargo fmt --manifest-path cli/Cargo.toml --check
  cargo clippy --manifest-path cli/Cargo.toml --locked --all-targets -- -D warnings
  cargo test --manifest-path cli/Cargo.toml --locked
  cargo build --manifest-path cli/Cargo.toml --locked --release
  binary="$(pwd)/cli/target/release/telecrypt-io"
  test "$("$binary" --version)" = "telecrypt-io $version"
  "$binary" --help >/dev/null
  mkdir -p "$directory/package"
  ldd "$binary" > "$directory/linked-libraries.txt"
  if grep -Eq 'lib(ssl|crypto|sqlite3|node)[.-]' "$directory/linked-libraries.txt"; then
    echo 'CLI must bundle SQLite and use Rustls without Node or system OpenSSL' >&2; exit 1
  fi
  rm "$directory/linked-libraries.txt"
  cp "$binary" LICENSE cli/README.md cli/CLI.md "$directory/package/"
  cargo about generate --locked --manifest-path cli/Cargo.toml --fail cli/about.hbs \
    --output-file "$directory/package/THIRD-PARTY-NOTICES.txt"
  tar --sort=name --mtime="@$(git show -s --format=%ct HEAD)" \
    --owner=0 --group=0 --numeric-owner -czf "$directory/$asset" -C "$directory/package" .
  rm -r "$directory/package"
  (cd "$directory" && sha256sum "$asset" > "$asset.sha256")
elif [[ "$package" == sdk ]]; then
  test "$(node --version)" = "v$(cat .node-version)"
  test "$version" = "$(node -p 'require("./sdk/package.json").version')"
  test "$version" = "$(node -p 'require("./package-lock.json").packages.sdk.version')"
  test "$(npm --version)" = "$(node -p 'require("./package.json").packageManager.replace(/^npm@/u, "")')"
  npm ci --ignore-scripts --no-fund --no-audit
  rm -rf -- sdk/dist
  npm run build:sdk
  npm run lint:sdk
  npm run test:sdk
  mkdir -p "$directory"
  packed="$(npm pack --workspace sdk --pack-destination "$directory" --ignore-scripts | tail -n 1)"
  test "$packed" = "$asset"
  test -f "$directory/$asset"
else
  test "$(node --version)" = "v$(cat .node-version)"
  (
    test "$version" = "$(node -p 'require("./package.json").version')"
    test "$version" = "$(node -p 'require("./package-lock.json").packages[""].version')"
    test "$(npm --version)" = "$(node -p 'require("./package.json").packageManager.replace(/^npm@/u, "")')"
    npm ci --ignore-scripts --no-fund --no-audit
    npm run build:sdk
    npm run lint:sdk
    npm run test:sdk
    npm run lint
    npm test
    rm -rf -- dist
    npm run build
  )
  mkdir -p "$directory"
  bash scripts/test-storage-deployment.sh
  tar --sort=name --mtime="@$(git show -s --format=%ct HEAD)" \
    --owner=0 --group=0 --numeric-owner -czf "$directory/$asset" -C dist .
fi
printf 'Prepared %s/%s; publish through release.yml at %s\n' "$directory" "$asset" "$tag"

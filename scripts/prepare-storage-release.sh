#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -ne 7 ]]; then
  printf 'usage: prepare-storage-release.sh ENVIRONMENT SOURCE_KIND RELEASE_TAG SOURCE_SHA SOURCE_REF SOURCE_CHECKOUT OUTPUT_DIRECTORY\n' >&2
  exit 2
fi

environment="$1"
source_kind="$2"
release_tag="$3"
expected_sha="$4"
source_ref="$5"
source_checkout="$(cd -- "$6" && pwd -P)"

case "$environment" in
  stage)
    server_name=stage.telecrypt.io
    ;;
  production)
    server_name=telecrypt.io
    ;;
  *) printf 'environment must be stage or production\n' >&2; exit 2;;
esac

[[ "$expected_sha" =~ ^[0-9a-f]{40}$ ]]
source_sha="$(git -C "$source_checkout" rev-parse HEAD)"
test "$source_sha" = "$expected_sha"
case "$source_kind" in
  branch)
    test "$environment" = stage
    test -z "$release_tag"
    test "$source_ref" = stage
    ;;
  release)
    case "$release_tag" in
      storage-web-v*) test "$source_ref" = "$release_tag" ;;
      *) printf 'release source requires a storage-web tag\n' >&2; exit 2;;
    esac
    ;;
  *) printf 'source kind must be branch or release\n' >&2; exit 2;;
esac

output_directory="$7"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
release_dir="$work/release"
dist="$work/dist"

mkdir -- "$dist"
if [[ "$source_kind" == branch ]]; then
  cp -a -- "$source_checkout/dist/." "$dist/"
else
  archive="$release_dir/storage-web-${release_tag#storage-web-v}.tar.gz"
  mkdir -p "$release_dir"
  gh release download "$release_tag" --repo TeleCrypt-io/storage \
    --pattern "$(basename "$archive")" --dir "$release_dir"
  gh attestation verify "$archive" --repo TeleCrypt-io/storage \
    --signer-workflow TeleCrypt-io/storage/.github/workflows/release.yml \
    --source-ref "refs/tags/$release_tag" --source-digest "$source_sha"
  tar -xzf "$archive" -C "$dist"
fi
node "$source_checkout/scripts/render-deployment.mjs" "$dist" "$server_name"

test "$(jq -er '.serverName' "$dist/config.json")" = "$server_name"
for file in index.html config.json; do
  if grep -Eq '__SERVER_NAME__|__TELECRYPT_' "$dist/$file"; then
    printf 'deployment placeholder remains in %s\n' "$file" >&2
    exit 1
  fi
done
public_assets_origin="$(jq -er '.origin' "$source_checkout/public-assets.json")"
grep -Fq "connect-src 'self' https:" "$dist/index.html"
grep -Fq "$public_assets_origin" "$dist/index.html"
grep -Fq 'Content-Security-Policy' "$dist/index.html"

mkdir -p -- "$output_directory"
cp -a -- "$dist/." "$output_directory/"
printf 'Prepared %s for %s\n' "$source_sha" "$environment"

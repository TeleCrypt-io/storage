#!/usr/bin/env bash
set -euo pipefail
if [[ "$#" -ne 4 ]]; then
  printf 'usage: publish-storage-release.sh ENVIRONMENT SOURCE_SHA SOURCE_REF PREPARED_DIRECTORY\n' >&2
  exit 2
fi
environment="$1"
source_sha="$2"
source_ref="$3"
dist="$(cd -- "$4" && pwd -P)"
[[ "$source_sha" =~ ^[0-9a-f]{40}$ ]]
case "$environment" in
  stage) bucket=telecrypt-storage-stage; public_host=storage.stage.telecrypt.io ;;
  production) bucket=telecrypt-storage-prod; public_host=storage.telecrypt.io ;;
  *) printf 'environment must be stage or production\n' >&2; exit 2 ;;
esac
: "${AWS_ACCESS_KEY_ID:?UpCloud access key is required}"
: "${AWS_SECRET_ACCESS_KEY:?UpCloud secret key is required}"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
endpoint=https://1tuq0.upcloudobjects.com
region=europe-2
export AWS_DEFAULT_REGION="$region"
export AWS_EC2_METADATA_DISABLED=true
export AWS_CONFIG_FILE="${AWS_CONFIG_FILE:-$work/upcloud-aws-config}"
if [[ ! -f "$AWS_CONFIG_FILE" ]]; then
  cat >"$AWS_CONFIG_FILE" <<EOF
[default]
region = $region
request_checksum_calculation = when_required
response_checksum_validation = when_required
s3 =
  addressing_style = path
  signature_version = s3v4
EOF
fi
base="s3://$bucket"
public_url="https://$public_host"
metadata="source-commit=$source_sha,source-ref=$source_ref"
immutable_cache='public, max-age=31536000, immutable'
no_cache='no-cache'

files=()
while IFS= read -r -d '' file; do
  files+=("${file#"$dist/"}")
done < <(find "$dist" -type f -print0 | LC_ALL=C sort -z)

hashed_assets=()
other_files=()
for file in "${files[@]}"; do
  case "$file" in
    index.html) continue ;;
  esac
  if [[ "$file" =~ ^assets/.+-[A-Za-z0-9_-]{8,}\.[^/]+$ ]]; then
    hashed_assets+=("$file")
  else
    other_files+=("$file")
  fi
done

upload() {
  local file="$1" cache_control="$2"
  local -a options=(
    --endpoint-url "$endpoint"
    --region "$region"
    --cache-control "$cache_control"
    --no-cli-pager
  )
  if [[ "$file" == index.html ]]; then
    options+=(--content-type text/html --metadata "$metadata")
  elif [[ "$file" == config.json ]]; then
    options+=(--content-type application/json)
  elif [[ "$file" == *.wasm ]]; then
    options+=(--content-type application/wasm)
  fi
  aws s3 cp "$dist/$file" "$base/$file" "${options[@]}"
}

for file in "${hashed_assets[@]}"; do
  upload "$file" "$immutable_cache"
done
for file in "${other_files[@]}"; do
  upload "$file" "$no_cache"
done
upload index.html "$no_cache"

index_metadata="$work/index-metadata.json"
aws s3api head-object \
  --bucket "$bucket" --key index.html \
  --endpoint-url "$endpoint" --region "$region" \
  --no-cli-pager >"$index_metadata"
jq -e --arg sha "$source_sha" --arg ref "$source_ref" \
  '.Metadata["source-commit"]==$sha and .Metadata["source-ref"]==$ref' \
  "$index_metadata" >/dev/null

for file in "${hashed_assets[@]}" "${other_files[@]}" index.html; do
  downloaded="$work/public-object"
  curl --fail --silent --show-error --location \
    --retry 3 --retry-all-errors --connect-timeout 10 --max-time 60 \
    --proto '=https' --proto-redir '=https' \
    "$public_url/$file" --output "$downloaded"
  cmp -- "$dist/$file" "$downloaded"
done

printf 'Published %s from %s to %s (%s)\n' \
  "$source_ref" "$source_sha" "$environment" "$public_url"

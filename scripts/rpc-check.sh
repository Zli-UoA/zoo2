#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
buf format --diff --exit-code
buf lint
if [ "$#" -gt 0 ] && git cat-file -e "$1:buf.yaml" 2>/dev/null; then
  buf breaking --against ".git#ref=$1"
fi
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT
buf generate --output "$output"
for dir in \
    crates/zoo-rpc/src/generated \
    frontend/src/lib/api/generated \
    frontend-compose/androidApp/src/main/proto-generated \
    ios/Sources/RPC/Generated
do
  diff -ru "$dir" "$output/$dir"
done

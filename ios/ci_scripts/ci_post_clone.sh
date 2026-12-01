#!/bin/bash
set -euo pipefail

# 配布元を取り違えたワークフローでは、依存の取得前に止める。
if [[ "${CI_XCODE_CLOUD:-}" != TRUE || "${CI_BRANCH:-}" != release-ios || -n "${CI_PULL_REQUEST_NUMBER:-}" || -n "${CI_TAG:-}" ]]; then
  echo 'TestFlight配布はXcode Cloudのrelease-iosブランチから実行してください。' >&2
  exit 1
fi

root="${CI_PRIMARY_REPOSITORY_PATH:?リポジトリのパスがありません。}"
cd "$root"

# 浅いcloneでもmainまでの履歴を取得し、mainで確認済みのコミットだけを配布する。
fetch_options=(--no-tags)
if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then
  fetch_options+=(--unshallow)
fi
git fetch "${fetch_options[@]}" origin refs/heads/main:refs/remotes/origin/main
if ! git merge-base --is-ancestor HEAD refs/remotes/origin/main; then
  echo 'mainに含まれないコミットのため、TestFlight配布を停止しました。' >&2
  exit 1
fi

bash ios/Scripts/prepare-cloud-build.sh

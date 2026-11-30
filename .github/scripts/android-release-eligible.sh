#!/usr/bin/env bash
set -euo pipefail

latest=$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)
if [ "$latest" != "$GITHUB_SHA" ]; then
  git fetch --quiet origin "$latest"
  git diff --name-only --no-renames -z "$GITHUB_SHA" "$latest" > "$RUNNER_TEMP/android-main-changes"
  changed=$(node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { isAndroidReleaseInput } from "./.github/scripts/android-release-paths.mjs";
    console.log(readFileSync(0, "utf8").split("\0").some(isAndroidReleaseInput));
  ' < "$RUNNER_TEMP/android-main-changes")
  if [ "$changed" = true ]; then
    echo "A newer main commit changes Android; skip this older build." >&2
    echo false
    exit 0
  fi
  echo "Newer main commits do not change Android." >&2
fi
# 過去の実行の再実行などで、公開済みより古い版の更新情報に戻さない。端末は versionCode が
# 現在より大きいときだけ更新するので、戻すと、後から入った変更を取り込めなくなる。
# 公開済みの版を確かめられないとき (通信・権限・サーバーの障害、不正な JSON) は、公開を止める。
# 公開済みがないと分かる場合 (release か update.json がない初回) だけ、0 として公開する。
published=0
previous_manifest="$RUNNER_TEMP/previous-android-update.json"
rm -f "$previous_manifest"
if release=$(gh api "repos/$GITHUB_REPOSITORY/releases/tags/android-main" 2>"$RUNNER_TEMP/gh-release.err"); then
  manifest_count=$(jq '[.assets[] | select(.name == "update.json")] | length' <<< "$release")
  if [ "$manifest_count" -gt 0 ]; then
    gh release download android-main --repo "$GITHUB_REPOSITORY" --pattern update.json --output "$previous_manifest"
    published=$(python3 -c 'import json, sys; data = json.load(sys.stdin); print(int(data.get("release", data)["versionCode"]))' < "$previous_manifest")
  fi
elif grep -q 'HTTP 404' "$RUNNER_TEMP/gh-release.err"; then
  echo "No android-main release yet." >&2
else
  cat "$RUNNER_TEMP/gh-release.err" >&2
  echo "::error::Could not read the published release; stop to avoid replacing a newer update.json." >&2
  exit 1
fi
version_code=$(git rev-list --first-parent --count "$GITHUB_SHA")
if [ "$published" -ge "$version_code" ]; then
  echo "Published versionCode $published is not older than $version_code; skip this build." >&2
  echo false
  exit 0
fi
echo true

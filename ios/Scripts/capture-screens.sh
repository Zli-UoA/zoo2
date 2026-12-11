#!/usr/bin/env bash
# 主要画面をシミュレーターで撮影し、PNG を書き出す（ios/UITests/ScreenCaptureUITests.swift）。
# 使い方（リポジトリのルートから）:
#   nix develop .#ios -c make -C ios generate
#   nix develop .#ios -c bash ios/Scripts/capture-screens.sh [出力先]
# 出力先の既定は ios/.build/screenshots。環境変数 ZOO_IOS_CAPTURE_DIR でも指定できる。
# 出力先では、撮影した画像と同じ名前のファイルだけを置き換える。撮影に失敗したときは出力先を変えない。
# 端末は IOS_CAPTURE_DESTINATION（xcodebuild の -destination の形式。id= か name=、任意で OS=）で指定できる。
# 指定しなければ、利用できる最新の iOS ランタイムの iPhone（Pro を優先）を選ぶ（ios/Scripts/pick-simulator.mjs）。
# 作業用のディレクトリー（ビルド結果と .xcresult）は IOS_CAPTURE_WORK_DIR（既定は ios/.build/capture）。
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
ios="$root/ios"
out="${1:-${ZOO_IOS_CAPTURE_DIR:-$ios/.build/screenshots}}"
work="${IOS_CAPTURE_WORK_DIR:-$ios/.build/capture}"
mkdir -p "$out" "$work"
# 相対パスでも、xcodebuild を実行する ios/ からではなく、呼び出したディレクトリーを基準にする。
out="$(cd "$out" && pwd)"
work="$(cd "$work" && pwd)"
derived="$work/DerivedData"
result="$work/ScreenCapture.xcresult"
# ScreenCaptureUITests が書き出す画像。
names=(01-channels 02-conversation 03-conversation-dark 04-channel-details 05-direct-messages
  06-notifications 07-profile 08-settings)

# Nix のシェルが入れる DEVELOPER_DIR・SDKROOT は macOS 用の SDK なので外し、`xcode-select` の Xcode を使う。
unset DEVELOPER_DIR SDKROOT

udid="$(/usr/bin/xcrun simctl list devices available -j | node "$ios/Scripts/pick-simulator.mjs" "${IOS_CAPTURE_DESTINATION:-}")"

# 撮影のたびに時計や電池の表示が変わらないように、状態バーを固定する。終了時（失敗時を含む）に元へ戻す。
/usr/bin/xcrun simctl boot "$udid" 2>/dev/null || true
/usr/bin/xcrun simctl bootstatus "$udid" -b
trap '/usr/bin/xcrun simctl status_bar "$udid" clear || true' EXIT
/usr/bin/xcrun simctl status_bar "$udid" override --time 9:41 --dataNetwork wifi --wifiMode active --wifiBars 3 \
  --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100

rm -rf "$result"
# 実行ごとの一時保存先。出力先や既存のファイルと重ならないように、作業先の下に新しく作る。
# 撮影に失敗したときは調査のために残す（CI は失敗時の成果物に含める）。
stage="$(mktemp -d "$work/screenshots.XXXXXX")"
status=0
(
  cd "$ios"
  # Nix のシェルの環境変数（CC・LD・NIX_* など）は、xcodebuild にビルド設定として読まれうるので渡さない。
  # TEST_RUNNER_ の接頭辞を付けた環境変数は、接頭辞を外してテストに渡る。
  /usr/bin/env -i HOME="$HOME" USER="${USER:-$(id -un)}" LANG=en_US.UTF-8 PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    TEST_RUNNER_ZOO_IOS_CAPTURE_DIR="$stage" /usr/bin/xcrun xcodebuild -project Zoo.xcodeproj -scheme Zoo -configuration Debug \
    -destination "platform=iOS Simulator,id=$udid" -derivedDataPath "$derived" -resultBundlePath "$result" \
    -only-testing:ZooUITests/ScreenCaptureUITests -parallel-testing-enabled NO -enableCodeCoverage NO \
    -skipPackagePluginValidation -skipMacroValidation \
    test CODE_SIGN_IDENTITY=-
) || status=$?

if [[ "$status" -ne 0 ]]; then
  echo "画面の撮影に失敗しました（xcodebuild の終了コード ${status}）。結果: $result" >&2
  exit "$status"
fi
missing=()
for name in "${names[@]}"; do
  [[ -s "$stage/$name.png" ]] || missing+=("$name.png")
done
count="$(find "$stage" -maxdepth 1 -name '*.png' | wc -l | tr -d ' ')"
if [[ "${#missing[@]}" -ne 0 || "$count" -ne "${#names[@]}" ]]; then
  echo "撮影した画像が想定と違います（$count 枚。不足: ${missing[*]:-なし}）。結果: $result" >&2
  exit 1
fi
# 置き換えを始める前に、画像の名前がディレクトリー（へのリンク）になっていないかを確かめる。
# mv がその中へ移してしまい、画像を開けないまま成功したように見えるため。
for name in "${names[@]}"; do
  if [[ -d "$out/$name.png" ]]; then
    echo "出力先の $out/$name.png がディレクトリーです。名前を変えるか削除してから撮影してください。" >&2
    exit 1
  fi
done
# 新しく作る画像の権限は、実行者の umask に従う。
new_mode="$(printf '%o' $(( 0666 & ~$(umask) )))"
for name in "${names[@]}"; do
  dest="$out/$name.png"
  # 既存の画像（リンクならリンク先）の権限を引き継ぐ。stat は GNU と BSD（macOS）で書式の指定が違う。
  mode="$new_mode"
  if [[ -f "$dest" ]]; then
    mode="$(stat -L -c %a "$dest" 2>/dev/null || stat -L -f %Lp "$dest")"
  fi
  # 同じディレクトリーの一時ファイルにコピーしてから名前を置き換える。
  # 出力先の同名ファイルがシンボリックリンクでも、リンク先は書き換えない。
  tmp="$(mktemp "$out/.$name.XXXXXX")"
  cp "$stage/$name.png" "$tmp"
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$dest"
done
rm -rf "$stage"
echo "撮影した画像: ${#names[@]} 枚（${out}）"

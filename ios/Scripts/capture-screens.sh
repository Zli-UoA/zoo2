#!/usr/bin/env bash
# 主要画面をシミュレーターで撮影し、PNG を書き出す（ios/UITests/ScreenCaptureUITests.swift）。
# 使い方（リポジトリのルートから）:
#   nix develop .#ios -c make -C ios generate
#   nix develop .#ios -c bash ios/Scripts/capture-screens.sh [出力先]
# 出力先の既定は ios/.build/screenshots。環境変数 ZOO_IOS_CAPTURE_DIR でも指定できる。
# 端末は IOS_CAPTURE_DESTINATION（xcodebuild の -destination の形式）で指定できる。
# 指定しなければ、利用できる最新の iOS ランタイムの iPhone（Pro を優先）を選ぶ。
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
ios="$root/ios"
out="${1:-${ZOO_IOS_CAPTURE_DIR:-$ios/.build/screenshots}}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
work="${IOS_CAPTURE_WORK_DIR:-$ios/.build/capture}"
derived="$work/DerivedData"
result="$work/ScreenCapture.xcresult"
# ScreenCaptureUITests が書き出す画像の数。
expected=8

# Nix のシェルが入れる DEVELOPER_DIR・SDKROOT は macOS 用の SDK なので外し、`xcode-select` の Xcode を使う。
unset DEVELOPER_DIR SDKROOT

if [[ -n "${IOS_CAPTURE_DESTINATION:-}" ]]; then
  destination="$IOS_CAPTURE_DESTINATION"
  udid=""
else
  # shellcheck disable=SC2016 # JavaScript のテンプレート文字列で、シェルでは展開しない。
  udid="$(/usr/bin/xcrun simctl list devices available -j | node -e '
    const { devices } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const version = key => (key.match(/SimRuntime\.iOS-([\d-]+)$/)?.[1] ?? "").split("-").map(Number);
    const newer = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (b[i] ?? 0) - (a[i] ?? 0); return 0; };
    const runtimes = Object.keys(devices).filter(key => version(key)[0] >= 26).sort((a, b) => newer(version(a), version(b)));
    for (const runtime of runtimes) {
      const phones = devices[runtime].filter(device => /^iPhone \d+/.test(device.name));
      const phone = phones.find(device => /^iPhone \d+ Pro$/.test(device.name)) ?? phones[0];
      if (phone) { console.error(`撮影する端末: ${phone.name}（${runtime}）`); console.log(phone.udid); process.exit(0); }
    }
    console.error("iOS 26 以降の iPhone シミュレーターがありません。");
    process.exit(1);
  ')"
  destination="platform=iOS Simulator,id=$udid"
fi

if [[ -n "$udid" ]]; then
  # 撮影のたびに時計や電池の表示が変わらないように、状態バーを固定する。
  /usr/bin/xcrun simctl boot "$udid" 2>/dev/null || true
  /usr/bin/xcrun simctl bootstatus "$udid" -b
  /usr/bin/xcrun simctl status_bar "$udid" override --time 9:41 --dataNetwork wifi --wifiMode active --wifiBars 3 \
    --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100
fi

mkdir -p "$work"
rm -rf "$result"
find "$out" -maxdepth 1 -name '*.png' -delete
status=0
(
  cd "$ios"
  # Nix のシェルの環境変数（CC・LD・NIX_* など）は、xcodebuild にビルド設定として読まれうるので渡さない。
  # TEST_RUNNER_ の接頭辞を付けた環境変数は、接頭辞を外してテストに渡る。
  /usr/bin/env -i HOME="$HOME" USER="${USER:-$(id -un)}" LANG=en_US.UTF-8 PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    TEST_RUNNER_ZOO_IOS_CAPTURE_DIR="$out" /usr/bin/xcrun xcodebuild -project Zoo.xcodeproj -scheme Zoo -configuration Debug \
    -destination "$destination" -derivedDataPath "$derived" -resultBundlePath "$result" \
    -only-testing:ZooUITests/ScreenCaptureUITests -parallel-testing-enabled NO -enableCodeCoverage NO \
    -skipPackagePluginValidation -skipMacroValidation \
    test CODE_SIGN_IDENTITY=-
) || status=$?

count="$(find "$out" -maxdepth 1 -name '*.png' | wc -l | tr -d ' ')"
echo "撮影した画像: $count 枚（$out）"
if [[ "$status" -ne 0 ]]; then
  echo "画面の撮影に失敗しました（xcodebuild の終了コード $status）。結果: $result" >&2
  exit "$status"
fi
if [[ "$count" -ne "$expected" ]]; then
  echo "画像が $expected 枚ではありません（$count 枚）。" >&2
  exit 1
fi

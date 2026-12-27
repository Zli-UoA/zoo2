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
# 出力先はリンクを解決した実パスにする。途中のリンクが消されても（結果バンドル内のリンクなど）、確かめた場所に保存する。
out="$(cd "$out" && pwd -P)"
work="$(cd "$work" && pwd)"
derived="$work/DerivedData"
result="$work/ScreenCapture.xcresult"
# 前回の結果バンドルは撮影の前に消す。出力先がその中にあると既存の画像も消えるので、出力先から親をたどり、
# 結果バンドルと同じディレクトリー（-ef。大文字・小文字を区別しないボリュームでの別の綴りも含む）があれば止める。
# 結果バンドルがリンクなら、rm -rf はリンクだけを消し、リンク先は残るので照合しない。
if [[ -d "$result" && ! -L "$result" ]]; then
  dir="$out"
  while :; do
    if [[ "$dir" -ef "$result" ]]; then
      echo "出力先 $out が結果バンドル $result の中にあります。結果バンドルは撮影のたびに消すため、別の出力先を指定してください。" >&2
      exit 1
    fi
    [[ "$dir" == / ]] && break
    dir="$(dirname "$dir")"
  done
fi
names=()
# Nix のシェルが入れる DEVELOPER_DIR・SDKROOT は macOS 用の SDK なので外し、`xcode-select` の Xcode を使う。
unset DEVELOPER_DIR SDKROOT

udid="$(/usr/bin/xcrun simctl list devices available -j | node "$ios/Scripts/pick-simulator.mjs" "${IOS_CAPTURE_DESTINATION:-}")"

# bootstatus が成功しても、初回のデータ移行直後に端末が Shutdown に戻ることがある。
# 時計や電池の表示を固定できるところまでを起動準備とし、失敗時は同じ端末で一度だけやり直す。
prepare_simulator() {
  /usr/bin/xcrun simctl bootstatus "$udid" -b || return $?
  /usr/bin/xcrun simctl status_bar "$udid" override --time 9:41 --dataNetwork wifi --wifiMode active --wifiBars 3 \
    --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100
}
status_bar_set=0
# 出力先の置き換えの段階（prepare: 画像を用意中、replace: 置き換え中、committed: 完了）と、その一時ディレクトリー。
phase=""
fresh=""
backup=""
# 置き換え中に止まったら、ファイルの状態から戻す（配列への記録に頼らないので、mv の直後に止まっても戻せる）。
# fresh から消えた画像は出力先へ置いたものなので消し、backup にある元の画像を出力先へ戻す。
restore_output() {
  local name failed=0
  for name in "${names[@]}"; do
    if [[ ! -e "$fresh/$name.png" ]]; then
      rm -f "$out/$name.png" || failed=1
    fi
    if [[ -e "$backup/$name.png" || -L "$backup/$name.png" ]]; then
      mv -f "$backup/$name.png" "$out/$name.png" || failed=1
    fi
  done
  rm -rf "$fresh"
  if [[ "$failed" -eq 0 ]]; then
    rm -rf "$backup"
    echo "出力先の画像の置き換えを完了できなかったため、元の画像に戻しました。" >&2
  else
    echo "出力先の画像を元に戻すことに失敗しました。元の画像: $backup" >&2
  fi
}
# 終了時（失敗・中断を含む）の後片付け。片付けの途中では、さらに中断されないようにシグナルを無視する。
on_exit() {
  local rc=$?
  trap '' INT TERM HUP
  case "$phase" in
    prepare) rm -rf "$fresh" "$backup" ;;
    replace) restore_output ;;
  esac
  # simctl は既存の固定を読み出して戻せないため、撮影前に別の固定をしていた場合も、その固定ごと解除する。
  if [[ "$status_bar_set" -eq 1 ]]; then
    /usr/bin/xcrun simctl status_bar "$udid" clear || true
  fi
  exit "$rc"
}
trap on_exit EXIT
# Ctrl-C・kill による中断でも、EXIT のトラップを通して片付ける。
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
# ビルド（パッケージ解決・コンパイル）と並行してシミュレーターを先に起動し、初回起動待ちを隠す。
/usr/bin/xcrun simctl boot "$udid" >/dev/null 2>&1 &
boot_pid=$!

rm -rf "$result"
# 実行ごとの一時保存先。出力先や既存のファイルと重ならないように、作業先の下に新しく作る。
# 撮影に失敗したときは調査のために残す（CI は失敗時の成果物に含める）。
stage="$(mktemp -d "$work/screenshots.XXXXXX")"
status=0
(
  cd "$ios"
  # Nix のシェルの環境変数（CC・LD・NIX_* など）は、xcodebuild にビルド設定として読まれうるので渡さない。
  /usr/bin/env -i HOME="$HOME" USER="${USER:-$(id -un)}" LANG=en_US.UTF-8 PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    /usr/bin/xcrun xcodebuild -project Zoo.xcodeproj -scheme Zoo -configuration Debug \
    -destination "platform=iOS Simulator,id=$udid" -derivedDataPath "$derived" \
    -only-testing:ZooUITests/ScreenCaptureUITests -enableCodeCoverage NO \
    -skipPackagePluginValidation -skipMacroValidation \
    build-for-testing CODE_SIGN_IDENTITY=-
) || status=$?

wait "$boot_pid" 2>/dev/null || true

if [[ "$status" -ne 0 ]]; then
  echo "画面撮影用のビルドに失敗しました（xcodebuild の終了コード ${status}）。" >&2
  exit "$status"
fi

if ! prepare_simulator; then
  echo "シミュレーターの起動準備に失敗しました。もう一度起動します（${udid}）。" >&2
  prepare_simulator
fi
status_bar_set=1

(
  cd "$ios"
  # TEST_RUNNER_ の接頭辞を付けた環境変数は、接頭辞を外してテストに渡る。
  /usr/bin/env -i HOME="$HOME" USER="${USER:-$(id -un)}" LANG=en_US.UTF-8 PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    TEST_RUNNER_ZOO_IOS_CAPTURE_DIR="$stage" /usr/bin/xcrun xcodebuild -project Zoo.xcodeproj -scheme Zoo -configuration Debug \
    -destination "platform=iOS Simulator,id=$udid" -derivedDataPath "$derived" -resultBundlePath "$result" \
    -only-testing:ZooUITests/ScreenCaptureUITests -parallel-testing-enabled NO -enableCodeCoverage NO \
    -skipPackagePluginValidation -skipMacroValidation \
    test-without-building CODE_SIGN_IDENTITY=-
) || status=$?

if [[ "$status" -ne 0 ]]; then
  echo "画面の撮影に失敗しました（xcodebuild の終了コード ${status}）。結果: $result" >&2
  exit "$status"
fi
# テストが全画面の撮影を終えたときだけ一覧を書き出す。
while IFS= read -r name; do
  [[ "$name" =~ ^[a-z0-9][a-z0-9-]{0,119}$ ]] || exit 1
  names+=("$name")
done < "$stage/screens.txt"
[[ ${#names[@]} -gt 0 ]] || exit 1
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
# 置き換えは 2 段階で行う。まず全画像を出力先の一時ディレクトリーへコピーし、権限を整える。
# ここで失敗・中断しても、出力先の画像は変わらない。
# 次に、既存の画像（リンクならリンクそのもの）を退避ディレクトリーへ移してから新しい画像を置く。
# 途中で失敗・中断したら（変更禁止のフラグ、Ctrl-C など）、終了時に restore_output で失敗前の一式に戻す。
# どちらも出力先と同じディレクトリーの下に作るので、移動は名前の置き換えで済み、リンク先は書き換えない。
phase=prepare
fresh="$(mktemp -d "$out/.capture-new.XXXXXX")"
backup="$(mktemp -d "$out/.capture-old.XXXXXX")"
# 新しく作る画像の権限は、実行者の umask に従う。
new_mode="$(printf '%o' $(( 0666 & ~$(umask) )))"
for name in "${names[@]}"; do
  dest="$out/$name.png"
  # 既存の画像（リンクならリンク先）の権限を引き継ぐ。stat は GNU と BSD（macOS）で書式の指定が違う。
  mode="$new_mode"
  if [[ -f "$dest" ]]; then
    mode="$(stat -L -c %a "$dest" 2>/dev/null || stat -L -f %Lp "$dest")" || mode=""
  fi
  if [[ -z "$mode" ]] || ! cp "$stage/$name.png" "$fresh/$name.png" || ! chmod "$mode" "$fresh/$name.png"; then
    echo "出力先に画像を用意できませんでした（${name}.png）。出力先は変えていません。" >&2
    exit 1
  fi
done

phase=replace
for name in "${names[@]}"; do
  dest="$out/$name.png"
  if [[ -e "$dest" || -L "$dest" ]]; then
    if ! mv "$dest" "$backup/$name.png"; then
      echo "出力先の画像を退避できませんでした（${name}.png）。" >&2
      exit 1
    fi
  fi
  if ! mv "$fresh/$name.png" "$dest"; then
    echo "出力先に画像を置けませんでした（${name}.png）。" >&2
    exit 1
  fi
done
phase=committed
rm -rf "$fresh" "$backup"
rm -rf "$stage"
echo "撮影した画像: ${#names[@]} 枚（${out}）"

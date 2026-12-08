#!/bin/sh
# 通話の AI ノイズ除去（高品質、DeepFilterNet3）の配信物を作る。
#
#   crates/zoo-deepfilter-wasm/build.sh [出力先]   （既定: frontend/public/denoise/dfn）
#
# 出力先には manifest.json と <版>/ の下のファイル（worklet、wasm、モデル、ライセンス）を置く。
# 版はファイルの中身のハッシュから決めるので、中身が変わらなければ同じ版になる。
# Web と Android は manifest.json を読んでから <版>/ のファイルを取る（docs/calls.md の「マイクの音声処理」）。
#
# 上流（Rikorose/DeepFilterNet）は 100MB を超えるので丸ごとは取らず、upstream.sha256 のファイルだけを
# 固定した版から取ってハッシュを照合する。必要なのは wasm32-unknown-unknown の Rust、Cargo.toml の
# wasm-bindgen と同じ版の wasm-bindgen-cli、curl（nix develop の dev shell に入っている）。
set -eu
cd "$(dirname "$0")"
crate="$(pwd)"
out="${1:-../../frontend/public/denoise/dfn}"

# 上流の版（DeepFilterNet の main、2024-12 時点の最新）
rev="7b14b895fe7fc42cab72b4a4c1e49c982bd6404b"

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

if ! (cd upstream 2>/dev/null && sha256 -c ../upstream.sha256 >/dev/null 2>&1); then
  rm -rf upstream.tmp
  while read -r _ path; do
    mkdir -p "upstream.tmp/$(dirname "$path")"
    curl -fsSL --retry 3 -o "upstream.tmp/$path" \
      "https://raw.githubusercontent.com/Rikorose/DeepFilterNet/$rev/$path"
  done < upstream.sha256
  (cd upstream.tmp && sha256 -c ../upstream.sha256 >/dev/null) || {
    echo "上流のファイルのハッシュが upstream.sha256 と合いません" >&2
    exit 1
  }
  rm -rf upstream
  mv upstream.tmp upstream
fi

expected="$(sed -n 's/^wasm-bindgen = "=\(.*\)"$/\1/p' Cargo.toml)"
actual="$(wasm-bindgen --version | sed -n 's/^wasm-bindgen //p')"
if [ "$expected" != "$actual" ]; then
  echo "wasm-bindgen-cli の版 ($actual) が Cargo.toml の wasm-bindgen ($expected) と違います" >&2
  exit 1
fi

cargo build --locked --release --target wasm32-unknown-unknown
rm -rf dist
mkdir -p dist/files
wasm-bindgen --target web --out-dir dist/files \
  target/wasm32-unknown-unknown/release/zoo_deepfilter_wasm.wasm
rm -f dist/files/*.d.ts
cp worklet/deepfilter-worklet.js worklet/text-decoder.js dist/files/
# 拡張子を .gz にすると、配信側が Content-Encoding: gzip を付けてブラウザが展開してしまい、ハッシュが合わなくなる
cp upstream/models/DeepFilterNet3_onnx.tar.gz dist/files/model.bin
cp upstream/libDF/LICENSE-MIT dist/files/LICENSE-MIT
cp upstream/libDF/LICENSE-APACHE dist/files/LICENSE-APACHE

version="$(cd dist/files && sha256 -- * | sha256 | cut -c1-16)"
{
  printf '{\n  "version": "%s",\n  "files": [\n' "$version"
  first=1
  for path in dist/files/*; do
    name="$(basename "$path")"
    hash="$(sha256 "$path" | cut -d' ' -f1)"
    size="$(wc -c < "$path" | tr -d ' ')"
    [ "$first" = 1 ] || printf ',\n'
    first=0
    printf '    { "name": "%s", "sha256": "%s", "size": %s }' "$name" "$hash" "$size"
  done
  printf '\n  ]\n}\n'
} > dist/manifest.json

mkdir -p "$out"
out="$(cd "$out" && pwd)"
rm -rf "${out:?}/$version"
cp -R dist/files "$out/$version"
cp dist/manifest.json "$out/manifest.json"
echo "$out/$version ($(du -sh "$out/$version" | cut -f1))"

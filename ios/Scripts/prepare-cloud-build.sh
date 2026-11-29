#!/bin/bash
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"

# Xcode Cloudはsudoを使えないため、Nixの代わりにHomebrewのrustupで同じRustを用意する。
export HOMEBREW_NO_AUTO_UPDATE=1
export HOMEBREW_NO_INSTALL_CLEANUP=1
brew list --formula rustup >/dev/null 2>&1 || brew install rustup
export PATH="$(brew --prefix rustup)/bin:$PATH"
rust_version="$(sed -n 's/^channel = "\([^"]*\)"$/\1/p' rust-toolchain.toml)"
if [[ ! "$rust_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo 'rust-toolchain.tomlのRustバージョンを読み取れません。' >&2
  exit 1
fi

rustup toolchain install "$rust_version" --profile minimal --target aarch64-apple-ios,aarch64-apple-ios-sim
rustup run "$rust_version" bash ios/Scripts/build-crypto-xcframework.sh

echo 'TestFlight配布用の暗号ライブラリを生成しました。'

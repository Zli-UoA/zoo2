import { pathMatcher } from './merge-queue-changes.mjs';
import { usesSelectiveTests } from './test-selection-diff.mjs';

// ci-ios.yaml の check（開発シェル、暗号ライブラリの生成、公開準備の検査）を動かす入力。
export const isIosToolInput = pathMatcher([
  'proto/**',
  'ios/Sources/RPC/**',
  'ios/Sources/Data/Networking/Transport.swift',
  'flake.nix',
  'flake.lock',
  'rust-toolchain.toml',
  '.cargo/**',
  'ios/Scripts/build-crypto-xcframework.sh',
  'ios/Scripts/prepare-cloud-build.sh',
  'ios/Scripts/cloud-release.test.mjs',
  'ios/Scripts/app-store.test.mjs',
  'ios/Sources/Resources/PrivacyInfo.xcprivacy',
  'ios/ci_scripts/**',
  'crates/zoo-crypto/**',
  'crates/zoo-crypto-ffi/**',
  '.github/workflows/ci-ios.yaml',
  '.github/scripts/ios-test-selection.mjs',
  '.github/workflows/select-tests.yaml',
  '.github/scripts/test-selection.mjs',
]);

// ci-ios.yaml の capture（シミュレーターでの画面撮影）を動かす入力。macOS は高いので、
// アプリのビルドに入らない説明・画像・App Store の文言では動かさない。
export const isIosCaptureInput = pathMatcher([
  'proto/**',
  'ios/**',
  '!ios/**/*.md',
  '!ios/docs/**',
  '!ios/artifacts/**',
  '!ios/app-store/**',
  '!ios/ci_scripts/**',
  '!ios/Scripts/cloud-release.test.mjs',
  '!ios/Scripts/app-store.test.mjs',
  '!ios/Scripts/prepare-cloud-build.sh',
  '!ios/Scripts/GenerateIcon.swift',
  '!ios/Scripts/BrowserIcon.png',
  'flake.nix',
  'flake.lock',
  'rust-toolchain.toml',
  '.cargo/**',
  'crates/zoo-crypto/**',
  'crates/zoo-crypto-ffi/**',
  '.github/workflows/ci-ios.yaml',
  '.github/scripts/ios-test-selection.mjs',
  '.github/workflows/select-tests.yaml',
  '.github/scripts/test-selection.mjs',
]);

export function selectIos(eventName, changes) {
  // main への push も、差分を取れたときは同じ選別にする。比較元の撮影が不要な実行で macOS を使わない。
  if (!(usesSelectiveTests(eventName) || eventName === 'push') || !changes?.length) return { check: true, capture: true };
  return {
    check: changes.some(({ path }) => isIosToolInput(path)),
    capture: changes.some(({ path }) => isIosCaptureInput(path)),
  };
}

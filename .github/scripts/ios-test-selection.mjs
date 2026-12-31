import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hasKnownChanges, pathMatcher } from './ci-changes.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const isIosSelectionInput = pathMatcher([
  '.github/workflows/ci-ios.yaml',
  '.github/workflows/select-apple-tests.yaml',
  '.github/workflows/merge-queue.yaml',
  '.github/scripts/apple-test-selection.mjs',
  '.github/scripts/ci-changes.mjs',
  '.github/scripts/ios-test-selection.mjs',
  '.github/scripts/merge-queue-changes.mjs',
  '.github/scripts/workflow-test-selection.mjs',
]);
const isIosUnitTestInput = pathMatcher([
  'ios/Tests/**',
  'ios/Reflex/**',
  'ios/Sources/**',
  'ios/Shared/**',
  'ios/WatchShared/**',
  'ios/CallActivityShared/**',
  'ios/project.yml',
  'proto/**',
  'crates/zoo-crypto/**',
  'crates/zoo-crypto-ffi/**',
  '.github/actions/ios-crypto-xcframework/**',
  '!**/*.md',
]);

// ci-ios.yaml の check（開発シェル、暗号ライブラリの生成、公開準備の検査）を動かす入力。
const isIosToolInput = pathMatcher([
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
]);

// 画面や撮影に関わる入力。RPC、FFI 境界、iOS のランタイム設定も含む。
const isIosCaptureInput = pathMatcher([
  'proto/**',
  'ios/**',
  '!ios/**/*.md',
  '!ios/docs/**',
  '!ios/artifacts/**',
  '!ios/app-store/**',
  '!ios/Tests/**',
  '!ios/Reflex/Tests/**',
  '!ios/Reflex/Sources/ZooIntrospection/**',
  '!ios/Reflex/Sources/ZooReflexCLI/**',
  '!ios/ci_scripts/**',
  '!ios/Scripts/cloud-release.test.mjs',
  '!ios/Scripts/app-store.test.mjs',
  '!ios/Scripts/prepare-cloud-build.sh',
  '!ios/Scripts/GenerateIcon.swift',
  '!ios/Scripts/BrowserIcon.png',
  'flake.nix',
  'flake.lock',
  'crates/zoo-crypto-ffi/**',
  '.github/actions/ios-crypto-xcframework/**',
]);

function readSwiftSource(ref, path) {
  const blob = execFileSync('git', ['show', `${ref}:${path}`], { cwd: root, timeout: 10000, stdio: 'pipe' });
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(blob);
}

function isLeadingSwiftCommentEdit({ path, status }, base, read) {
  if (status !== 'M' || !/^ios\/(?:Sources|Shared|WatchShared|CallActivityShared)\/.+\.swift$/.test(path) ||
      !/^[a-f0-9]{40}$/.test(base ?? '')) return false;
  try {
    const before = read(base, path).split('\n');
    const after = read('HEAD', path).split('\n');
    if (before.length !== after.length) return false;
    // ソースの先頭から、空行・単独の // コメント・単純な import だけをたどる。
    // それ以降は複数行文字列、ブロックコメント、条件コンパイルなどを解釈しない。
    const comment = /^[ \t]*\/\/[^\u0000-\u001f\u007f\u0085\u2028\u2029]*$/u;
    const blankOrImport = /^[ \t]*(?:import[ \t]+[A-Za-z_][\w.]*)?[ \t]*$/;
    let index = 0;
    for (; index < before.length; index++) {
      if (comment.test(before[index]) && comment.test(after[index])) continue;
      if (before[index] !== after[index] || !blankOrImport.test(before[index])) break;
    }
    return before.slice(index).every((line, offset) => line === after[index + offset]);
  } catch {
    return false;
  }
}

export function selectIos(eventName, changes, { base, read = readSwiftSource, unchangedFlake = false } = {}) {
  const standaloneUnit = changes?.some(({ path }) => path === '.github/workflows/ci-ios.yaml') ?? false;
  if (!hasKnownChanges(eventName, changes) || changes.some(({ path }) => isIosSelectionInput(path))) {
    return { check: true, capture: true, unit: true, standaloneUnit };
  }
  const inputs = changes.filter(change => !(unchangedFlake && change.status === 'M' && change.path === 'flake.nix') &&
    !isLeadingSwiftCommentEdit(change, base, read));
  return {
    check: inputs.some(({ path }) => isIosToolInput(path)),
    capture: inputs.some(({ path }) => isIosCaptureInput(path)),
    unit: inputs.some(({ path }) => isIosUnitTestInput(path)),
    standaloneUnit,
  };
}

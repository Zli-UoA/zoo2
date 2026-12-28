// pull_request のマージ結果と第1親を比較する。PR の内容はログに埋め込まない。
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

// CI が PNG を収録するモジュールだけを、撮影テストを追加した証拠として扱う。
const modules = JSON.parse(readFileSync(new URL('../../frontend-compose/gradle/modules.json', import.meta.url), 'utf8'));
const androidCaptures = Object.entries(modules).filter(([, spec]) => spec.captures)
  .map(([name]) => 'frontend-compose/' + name.replaceAll(':', '/') + '/src/test/**/*.kt');

const checks = [
  ['iOS', ['ios/Sources/Features/**/*.swift'], /struct \w+View\s*:\s*View\b/,
    ['ios/UITests/ScreenCaptureUITests.swift'], /\("[-\w]+",/, 'ScreenCaptureUITests'],
  ['Android', ['frontend-compose/**/src/main/**/*.kt', 'frontend-compose/**/src/*Main/**/*.kt'],
    /fun\s+\w+(Screen|Dialog|Sheet)\s*\(/,
    androidCaptures,
    /capture\w*\(|reports\/(android-ui|ui)|uiScreenshotDir/i, 'modules.json の captures が有効なモジュールの撮影テスト'],
  ['Web', ['frontend/src/**/*.tsx', ':!*.stories.tsx', ':!*.test.tsx'],
    /(?:function|const) \w+(Screen|Page|Dialog|Home)\b/,
    ['frontend/src/**/*.stories.tsx'], /title\s*:\s*["']Pages\/|tags\s*:\s*\[.*["']capture["']/, 'Pages の Story'],
];

function added(paths, pattern) {
  if (!paths.length) return false;
  const patch = execFileSync('git', ['diff', '--no-ext-diff', '-U0', 'HEAD^1', 'HEAD', '--', ...paths],
    {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
  return patch.split('\n').some(line => line.startsWith('+') && !line.startsWith('+++') && pattern.test(line));
}

for (const [client, source, screen, tests, capture, target] of checks) {
  if (added(source, screen) && !added(tests, capture)) {
    console.log(`::warning::${client} の新しい画面を ${target} に追加したか確認してください（docs/pr-images.md）。`);
  }
}

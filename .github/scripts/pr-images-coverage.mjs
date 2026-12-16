// pull_request のマージ結果と第1親を比較する。PR の内容はログに埋め込まない。
import {execFileSync} from 'node:child_process';

const checks = [
  ['iOS', ['ios/Sources/Features/**/*.swift'], /struct \w+View\s*:\s*View\b/,
    ['ios/UITests/ScreenCaptureUITests.swift'], /\("[-\w]+",/, 'ScreenCaptureUITests'],
  ['Android', ['frontend-compose/*/src/main/**/*.kt', 'frontend-compose/src/*Main/**/*.kt'],
    /fun\s+\w+(Screen|Dialog|Sheet)\s*\(/,
    ['frontend-compose/ui-preview/src/test', 'frontend-compose/androidApp/src/test'],
    /capture\w*\(|reports\/(android-ui|ui)|uiScreenshotDir/i, 'ui-preview または androidApp の撮影テスト'],
  ['Web', ['frontend/src/**/*.tsx', ':!*.stories.tsx', ':!*.test.tsx'],
    /(?:function|const) \w+(Screen|Page|Dialog|Home)\b/,
    ['frontend/src/**/*.stories.tsx'], /title\s*:\s*["']Pages\/|tags\s*:\s*\[.*["']capture["']/, 'Pages の Story'],
];

function added(paths, pattern) {
  const patch = execFileSync('git', ['diff', '--no-ext-diff', '-U0', 'HEAD^1', 'HEAD', '--', ...paths],
    {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
  return patch.split('\n').some(line => line.startsWith('+') && !line.startsWith('+++') && pattern.test(line));
}

for (const [client, source, screen, tests, capture, target] of checks) {
  if (added(source, screen) && !added(tests, capture)) {
    console.log(`::warning::${client} の新しい画面を ${target} に追加したか確認してください（docs/pr-images.md）。`);
  }
}

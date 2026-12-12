import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

function plist(file, key) {
  // アーカイブの作成日は JSON に変換できないので、配布情報の辞書だけを取り出す。
  const args = key ? ['-extract', key, 'json'] : ['-convert', 'json'];
  return JSON.parse(execFileSync('plutil', [...args, '-o', '-', '--', file], { encoding: 'utf8' }));
}

const manifest = plist(fileURLToPath(new URL('../Sources/Resources/PrivacyInfo.xcprivacy', import.meta.url)));

test('アプリが使う API の利用理由を本体で申告する', () => {
  const reasons = manifest.NSPrivacyAccessedAPITypes;
  for (const [category, reason] of [['SystemBootTime', '35F9.1'], ['FileTimestamp', 'C617.1'], ['UserDefaults', 'CA92.1']]) {
    const entry = reasons.find(item => item.NSPrivacyAccessedAPIType === 'NSPrivacyAccessedAPICategory' + category);
    const values = entry?.NSPrivacyAccessedAPITypeReasons;
    assert.ok(Array.isArray(values) && values.every(value => typeof value === 'string'), category + ' の利用理由は文字列の配列で指定してください');
    assert.ok(values.includes(reason), category + ' の利用理由が不足しています');
  }
});

test('アカウントに結び付く情報と通話の診断情報を分け、収集目的を確認する', () => {
  const linked = ['UserID', 'Name', 'EmailAddress', 'DeviceID', 'Contacts', 'EmailsOrTextMessages', 'PhotosorVideos',
    'AudioData', 'OtherUserContent', 'SearchHistory', 'ProductInteraction'];
  const diagnostics = ['PerformanceData', 'OtherDiagnosticData'];
  const types = manifest.NSPrivacyCollectedDataTypes;
  assert.equal(manifest.NSPrivacyTracking, false);
  assert.deepEqual(manifest.NSPrivacyTrackingDomains ?? [], []);
  assert.equal(types.length, linked.length + diagnostics.length);
  for (const name of [...linked, ...diagnostics]) {
    const entry = types.find(item => item.NSPrivacyCollectedDataType === 'NSPrivacyCollectedDataType' + name);
    assert.ok(entry, name + ' の申告がありません');
    assert.equal(entry.NSPrivacyCollectedDataTypeLinked, linked.includes(name), name);
    assert.equal(entry.NSPrivacyCollectedDataTypeTracking, false, name);
    assert.deepEqual(entry.NSPrivacyCollectedDataTypePurposes, ['NSPrivacyCollectedDataTypePurposeAppFunctionality'], name);
  }
});

const { ZOO_IOS_ARCHIVE: archive, ZOO_IOS_BUILD_NUMBER: build } = process.env;
test('公開候補のバージョン・署名・同梱マニフェストを確認する', {
  skip: archive === undefined && build === undefined && '公開候補のアーカイブを指定していません',
}, t => {
  assert.ok(archive && build, 'ZOO_IOS_ARCHIVE と ZOO_IOS_BUILD_NUMBER の両方を指定してください');
  const info = plist(resolve(archive, 'Info.plist'), 'ApplicationProperties');
  assert.equal(info.ApplicationPath, 'Applications/Zoo.app');
  const app = resolve(archive, 'Products', info.ApplicationPath);
  function checkVersion(bundle, identifier) {
    assert.equal(bundle.CFBundleIdentifier, identifier);
    assert.equal(bundle.CFBundleShortVersionString, '1.0', identifier + ' のバージョン');
    assert.equal(bundle.CFBundleVersion, build, identifier + ' のビルド番号');
  }
  checkVersion(info, 'works.zli.zoo');
  const main = plist(join(app, 'Info.plist'));
  checkVersion(main, info.CFBundleIdentifier);
  checkVersion(plist(join(app, 'PlugIns/ZooNotificationService.appex/Info.plist')), 'works.zli.zoo.notification-service');
  checkVersion(plist(join(app, 'PlugIns/ZooCallActivity.appex/Info.plist')), 'works.zli.zoo.call-activity');
  checkVersion(plist(join(app, 'Watch/ZooWatch.app/Info.plist')), 'works.zli.zoo.watchkitapp');
  assert.equal(main.APNSEnvironment, 'production');
  assert.equal(main.ITSAppUsesNonExemptEncryption, false);
  assert.deepEqual(plist(join(app, 'PrivacyInfo.xcprivacy')), manifest, '本体のプライバシー申告がソースと異なります');
  const webRTC = plist(join(app, 'Frameworks/WebRTC.framework/PrivacyInfo.xcprivacy'));
  assert.equal(webRTC.NSPrivacyTracking, false);
  assert.deepEqual(webRTC.NSPrivacyTrackingDomains ?? [], []);
  assert.deepEqual(webRTC.NSPrivacyCollectedDataTypes, [], 'WebRTC の収集項目を確認し、申告案を見直してください');
  execFileSync('codesign', ['--verify', '--strict', '--deep', app]);
  const entitlements = execFileSync('codesign', ['--display', '--entitlements', '-', '--xml', app], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const aps = execFileSync('plutil', ['-extract', 'aps-environment', 'raw', '-o', '-', '--', '-'], {
    input: entitlements, encoding: 'utf8',
  }).trim();
  assert.ok(['development', 'production'].includes(aps), '署名の aps-environment が不正です');
  t.diagnostic(aps === 'production' ? '署名の通知環境は本番用です' : '署名の通知環境は開発用です。配布署名後に本番用か確認してください');
});

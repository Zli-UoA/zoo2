import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

function plist(source, key) {
  // アーカイブの作成日は JSON に変換できないので、配布情報の辞書だけを取り出す。
  const args = key ? ['-extract', key, 'json'] : ['-convert', 'json'];
  const input = Buffer.isBuffer(source) ? source : undefined;
  return JSON.parse(execFileSync('plutil', [...args, '-o', '-', '--', input ? '-' : source], { input, encoding: 'utf8' }));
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

const { ZOO_IOS_ARCHIVE: archive, ZOO_IOS_IPA: ipa, ZOO_IOS_BUILD_NUMBER: build } = process.env;
const team = 'F82XB5KFX2';
const appID = 'works.zli.zoo';
const bundles = [
  ['', appID],
  ['PlugIns/ZooNotificationService.appex', appID + '.notification-service'],
  ['PlugIns/ZooCallActivity.appex', appID + '.call-activity'],
  ['Watch/ZooWatch.app', appID + '.watchkitapp'],
];

function checkVersion(bundle, identifier) {
  assert.equal(bundle.CFBundleIdentifier, identifier);
  assert.equal(bundle.CFBundleShortVersionString, '1.0', identifier + ' のバージョン');
  assert.equal(bundle.CFBundleVersion, build, identifier + ' のビルド番号');
}

function signedEntitlements(bundle) {
  return plist(execFileSync('codesign', ['--display', '--entitlements', '-', '--xml', bundle], {
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

function checkDistributionEntitlements(entitlements, identifier) {
  assert.equal(entitlements['application-identifier'], team + '.' + identifier, identifier + ' の署名のアプリID');
  assert.equal(entitlements['com.apple.developer.team-identifier'], team, identifier + ' の署名チーム');
  assert.ok([undefined, false].includes(entitlements['get-task-allow']), identifier + ' のデバッグが許可されています');
  if (identifier === appID) {
    assert.equal(entitlements['aps-environment'], 'production', '配布署名の通知環境は production が必要です');
    assert.equal(entitlements['beta-reports-active'], true, 'App Store向けの配布署名を確認してください');
  }
}

test('配布用の署名では開発用の権限や通知環境、別アプリのIDを受け付けない', () => {
  const valid = {
    'application-identifier': team + '.' + appID,
    'com.apple.developer.team-identifier': team,
    'get-task-allow': false,
    'aps-environment': 'production',
    'beta-reports-active': true,
  };
  checkDistributionEntitlements(valid, appID);
  const watchID = appID + '.watchkitapp';
  checkDistributionEntitlements({
    'application-identifier': team + '.' + watchID,
    'com.apple.developer.team-identifier': team,
  }, watchID);
  for (const change of [
    { 'get-task-allow': true }, { 'aps-environment': 'development' }, { 'aps-environment': undefined },
    { 'beta-reports-active': undefined }, { 'com.apple.developer.team-identifier': '別のチーム' },
    { 'application-identifier': team + '.' + watchID },
  ]) {
    assert.throws(() => checkDistributionEntitlements({ ...valid, ...change }, appID), assert.AssertionError);
  }
});

function checkApp(app) {
  for (const [path, identifier] of bundles) {
    const info = plist(join(app, path, 'Info.plist'));
    checkVersion(info, identifier);
    if (identifier === appID) {
      assert.equal(info.APNSEnvironment, 'production');
      assert.equal(info.ITSAppUsesNonExemptEncryption, false);
    }
  }
  assert.deepEqual(plist(join(app, 'PrivacyInfo.xcprivacy')), manifest, '本体のプライバシー申告がソースと異なります');
  const webRTC = plist(join(app, 'Frameworks/WebRTC.framework/PrivacyInfo.xcprivacy'));
  assert.equal(webRTC.NSPrivacyTracking, false);
  assert.deepEqual(webRTC.NSPrivacyTrackingDomains ?? [], []);
  assert.deepEqual(webRTC.NSPrivacyCollectedDataTypes, [], 'WebRTC の収集項目を確認し、申告案を見直してください');
  execFileSync('codesign', ['--verify', '--strict', '--deep', app]);
}

// ビルド番号だけを指定したときに両方の検査がスキップされるのを防ぐ。
const buildOnly = build !== undefined && archive === undefined && ipa === undefined;
test('公開候補のアーカイブのバージョン・署名・同梱マニフェストを確認する', {
  skip: archive === undefined && !buildOnly && 'アーカイブを指定していません',
}, t => {
  assert.ok(archive && build, 'ZOO_IOS_ARCHIVE または ZOO_IOS_IPA と ZOO_IOS_BUILD_NUMBER を指定してください');
  const info = plist(resolve(archive, 'Info.plist'), 'ApplicationProperties');
  assert.equal(info.ApplicationPath, 'Applications/Zoo.app');
  checkVersion(info, appID);
  const app = resolve(archive, 'Products', info.ApplicationPath);
  checkApp(app);
  const aps = signedEntitlements(app)['aps-environment'];
  assert.ok(['development', 'production'].includes(aps), '署名の aps-environment が不正です');
  t.diagnostic(aps === 'production' ? '署名の通知環境は本番用です' : '署名の通知環境は開発用です。配布署名後に本番用か確認してください');
});

test('書き出したIPAの本体・拡張・Watchアプリの配布署名と本体の通知環境を確認する', {
  skip: ipa === undefined && '配布用のIPAを指定していません',
}, t => {
  assert.ok(ipa && build, 'ZOO_IOS_IPA と ZOO_IOS_BUILD_NUMBER の両方を指定してください');
  const dir = mkdtempSync(join(tmpdir(), 'zoo-ipa-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('ditto', ['-x', '-k', resolve(ipa), dir]);
  const payload = join(dir, 'Payload');
  assert.deepEqual(readdirSync(payload).filter(name => name.endsWith('.app')), ['Zoo.app']);
  const app = join(payload, 'Zoo.app');
  checkApp(app);
  // アーカイブの開発署名も整合性検査には通るため、書き出し後は署名者と権限を別に照合する。
  const requirement = 'anchor apple generic and certificate leaf[subject.OU] = "' + team + '"'
    + ' and (certificate leaf[subject.CN] = "Apple Distribution: "* or certificate leaf[subject.CN] = "iPhone Distribution: "*)';
  for (const [path, identifier] of bundles) {
    const bundle = join(app, path);
    checkDistributionEntitlements(signedEntitlements(bundle), identifier);
    execFileSync('codesign', ['--verify', '--strict', '-R=' + requirement, bundle]);
  }
});

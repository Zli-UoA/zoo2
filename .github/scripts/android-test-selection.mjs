import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { usesSelectiveTests } from './test-selection-diff.mjs';

const root = new URL('../../frontend-compose/', import.meta.url);
const modules = JSON.parse(readFileSync(new URL('gradle/modules.json', root), 'utf8'));
const names = Object.keys(modules);
const directory = name => name.replaceAll(':', '/');

// 画面間の操作は shell のコールバックを通る。片方を変更したら、もう片方のテストも実行する。
// ここには Gradle の依存を追加しない。別の操作にまで連鎖させず、操作ごとにまとめる。
const journeys = [
  ['feature:conversation:state', 'feature:conversation'],
  ['feature:channels', 'feature:conversation', 'feature:encryption'],
  ['feature:conversation', 'feature:search', 'feature:media'],
  ['feature:search', 'feature:home', 'feature:channels'],
  ['feature:conversation', 'feature:share', 'feature:home'],
  ['feature:home', 'feature:media', 'feature:zap'],
  ['feature:startup', 'feature:auth', 'data:auth', 'platform:update'],
  ['feature:startup', 'feature:home', 'feature:channels', 'feature:share'],
  ['feature:startup', 'platform:notifications', 'feature:notifications', 'feature:conversation'],
  ['feature:notifications', 'feature:home', 'feature:channels'],
  ['feature:calls', 'platform:phone', 'platform:notifications', 'feature:settings'],
  ['feature:calls', 'feature:admin'],
  ['feature:settings', 'data:auth', 'feature:notifications', 'platform:notifications'],
  ['feature:settings', 'platform:update'],
  ['feature:settings', 'feature:conversation'],
  ['feature:encryption', 'data:crypto'],
  ['feature:admin', 'feature:settings', 'feature:encryption'],
];
const required = [
  'androidApp', 'feature:startup', 'feature:auth', 'data:auth', 'platform:notifications', 'feature:notifications',
  ...names.filter(name => modules[name].captures),
];

// 他画面の変更でもコールド起動から通知を受け取り、既読と返信を扱えるか確認する。
// 撮影するモジュールは新しい撮影ケースも含めて全件を実行する。
const smokeTests = {
  'platform:notifications': ['AndroidPushTest.cold*', 'NotificationActionsTest', 'NotificationReplyTest'],
};
const journeyTests = {
  // 検索や投稿から開いた後の権限変更、画面を離れた後の遅延応答。
  'feature:media': ['MediaPreviewAccessTest', 'DocumentPreviewStoreTest'],
};

function plan(full, reason, changed = [], affected = [], related = [], testUsers = []) {
  const complete = new Set([...changed, ...affected, ...testUsers]);
  const selected = new Set([...complete, ...related, ...required]);
  // 撮影待ちで一方のワーカーが空かないよう、時間のかかるテストから開始する。
  const ordered = new Set(['ui-preview', 'shell', 'androidApp', ...names]);
  const tests = full ? names : [...ordered].filter(name => selected.has(name));
  const tasks = [':androidApp:assembleDebug'];
  for (const name of names) {
    if (['androidTest', 'androidInstrumentedTest'].some(source =>
      existsSync(new URL(directory(name) + '/src/' + source, root)))) {
      tasks.push(':' + name + ':assembleDebugAndroidTest');
    }
  }
  if (full) {
    // 無指定の Gradle タスクは新しいモジュールも含めて全件を実行する。
    tasks.push('testDebugUnitTest', 'jvmTest', 'lintDebug');
  } else {
    for (const name of tests) {
      tasks.push(':' + name + (modules[name].kind === 'jvm' ? ':jvmTest' : ':testDebugUnitTest'));
      if (complete.has(name) || modules[name].captures) continue;
      const filters = related.has(name) ? journeyTests[name] : smokeTests[name];
      for (const filter of filters ?? []) tasks.push('--tests', 'zoo.android.' + filter);
    }
    for (const name of new Set(['core:ui', ...tests])) {
      if (modules[name].kind !== 'jvm') tasks.push(':' + name + ':lintDebug');
    }
  }
  return {
    full, reason, changed: [...changed], affected: [...affected], related: [...related], tests, tasks,
    captureModules: names.filter(name => modules[name].captures && !['app', 'preview'].includes(modules[name].kind)).map(directory),
  };
}

export function selectAndroid(eventName, changes) {
  if (!usesSelectiveTests(eventName)) return plan(true, 'Full Android verification on main and manual runs');
  if (!changes?.length) return plan(true, 'Diff unavailable or empty');
  const changed = new Set();
  const affected = new Set();
  for (const { path, status } of changes) {
    const match = /^frontend-compose\/([\w/-]+)\/src\/(main|test|commonMain|jvmTest)\/kotlin\/.+\.kt$/.exec(path);
    if (!['A', 'M'].includes(status) || !match) return plan(true, 'Shared, deleted or unclassified input');
    const [, directory, source] = match;
    const name = directory.replaceAll('/', ':');
    if (!Object.hasOwn(modules, name) || /^(core:|testing:|electric4k$)/.test(name)) {
      return plan(true, 'Shared or unknown module');
    }
    const jvm = modules[name].kind === 'jvm';
    if (!(jvm ? ['commonMain', 'jvmTest'] : ['main', 'test']).includes(source)) {
      return plan(true, 'Unknown source set');
    }
    changed.add(name);
    if (source === 'test' || source === 'jvmTest') continue;
    if (['androidApp', 'shell', 'shell:state', 'data:sync', 'data:platform'].includes(name)) {
      return plan(true, 'Shared application wiring, navigation or session data');
    }
    affected.add(name);
  }

  // Set の反復中に追加した利用側もたどる。テスト専用の参照はそのテストで止める。
  const related = new Set();
  const testUsers = new Set();
  for (const input of affected) {
    for (const name of names) {
      const { api, implementation, test } = modules[name];
      if (api?.includes(input) || implementation?.includes(input)) affected.add(name);
      if (test?.includes(input)) {
        related.add(name);
        testUsers.add(name);
      }
    }
    for (const journey of journeys) {
      if (journey.includes(input)) journey.forEach(name => related.add(name));
    }
  }
  affected.forEach(name => related.delete(name));
  return plan(false, 'Android module dependencies, UI journeys and smoke tests', changed, affected, related, testUsers);
}

// 引数はリポジトリからの相対パス。削除や移動を含む場合はパスを渡さず全件を実行する。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = process.argv[2] === '--run';
  const changes = process.argv.slice(run ? 3 : 2).map(path => ({ path, status: existsSync(path) ? 'M' : 'D' }));
  const selection = selectAndroid('pull_request', changes);
  console.log(JSON.stringify(selection, null, 2));
  if (run) {
    const result = spawnSync('./gradlew', [
      '--no-daemon', '--parallel', '-Pzoo.android=true', '-Pzoo.uiPreview=true', ...selection.tasks,
    ], { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}

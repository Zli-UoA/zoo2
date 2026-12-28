import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { isAndroidReleaseInput } from './android-release-paths.mjs';
import { selectWorkflowPlan, shouldVerifySelector } from './test-selection.mjs';

const change = (path, status = 'M') => ({ status, path: 'frontend-compose/' + path });
const select = (changes, event = 'pull_request') => selectWorkflowPlan(event, 'ci-android', changes).android;
const conversation = change('feature/conversation/state/src/commonMain/kotlin/zoo/Conversation.kt', 'A');
const media = change('feature/media/src/main/kotlin/zoo/android/MediaWindow.kt');

test('a state change runs its JVM tests, transitive Android consumers and connected screens', () => {
  for (const event of ['pull_request', 'merge_group']) {
    const { full, tasks } = select([conversation], event);
    assert.equal(full, false);
    for (const task of [
      ':feature:conversation:state:jvmTest', ':feature:conversation:testDebugUnitTest',
      ':shell:testDebugUnitTest', ':androidApp:testDebugUnitTest', ':ui-preview:testDebugUnitTest',
      ':feature:channels:testDebugUnitTest', ':feature:search:testDebugUnitTest',
      ':feature:share:testDebugUnitTest', ':feature:media:testDebugUnitTest',
      ':feature:conversation:lintDebug', ':shell:lintDebug', ':androidApp:lintDebug',
      ':data:platform:testDebugUnitTest', ':data:platform:lintDebug',
    ]) assert.ok(tasks.includes(task), task);
    assert.ok(!tasks.includes(':feature:calls:testDebugUnitTest'));
  }
});

test('test-only inputs retain APKs, captures and smoke tests without propagating to other features', () => {
  const { tasks, captureModules } = select([change('feature/search/src/test/kotlin/zoo/android/SearchTest.kt')]);
  for (const module of [
    'feature:search', 'feature:startup', 'feature:notifications', 'platform:notifications', 'data:auth', 'feature:auth',
    'ui-preview', 'androidApp', ...captureModules.map(path => path.replaceAll('/', ':')),
  ]) assert.ok(tasks.includes(':' + module + ':testDebugUnitTest'), module);
  for (const directory of captureModules) {
    const index = tasks.indexOf(':' + directory.replaceAll('/', ':') + ':testDebugUnitTest');
    assert.notEqual(tasks[index + 1], '--tests', directory);
  }
  assert.ok(tasks.includes(':androidApp:assembleDebug') && tasks.includes(':androidApp:assembleDebugAndroidTest'));
  assert.ok(!tasks.includes(':feature:conversation:testDebugUnitTest'));
});

test('combine independent changes and follow test dependencies without chaining between unrelated screens', () => {
  const { tests, affected, related, tasks } = select([media, change('feature/calls/src/main/kotlin/zoo/android/Call.kt')]);
  assert.ok(affected.includes('platform:phone') && related.includes('ui-preview'));
  assert.ok(tests.includes('feature:search') && tests.includes('feature:settings'));
  assert.ok(!tests.includes('feature:channels'));
  const gradle = tasks.filter(task => task.startsWith(':'));
  assert.equal(gradle.length, new Set(gradle).size);
  assert.ok(!tasks.includes('zoo.android.MediaPreviewAccessTest'));
  const search = select([change('feature/search/src/main/kotlin/zoo/android/SearchWindow.kt')]);
  assert.ok(search.tasks.includes('zoo.android.MediaPreviewAccessTest'));
  for (const name of ['feature:conversation', 'feature:home', 'feature:channels']) {
    assert.ok(search.tasks.includes(':' + name + ':testDebugUnitTest'), name);
  }
  assert.ok(!search.tests.includes('feature:share'));
  const crypto = select([change('data/crypto/src/main/kotlin/zoo/crypto/Message.kt')]);
  assert.ok(crypto.affected.includes('platform:notifications') && crypto.related.includes('feature:media'));
  assert.ok(!crypto.affected.includes('feature:media'));
  assert.ok(!crypto.tasks.includes('zoo.android.MediaPreviewAccessTest'));
  const startup = select([change('feature/startup/src/main/kotlin/zoo/android/StartupWindow.kt')]);
  for (const name of ['feature:channels', 'feature:home', 'feature:share', 'platform:notifications']) {
    assert.ok(startup.related.includes(name), name);
  }
});

test('settings reach the updater and change translation in conversations', () => {
  const settings = change('feature/settings/src/main/kotlin/zoo/android/SettingsBinding.kt');
  for (const event of ['pull_request', 'merge_group']) {
    const { tasks } = select([settings], event);
    for (const name of ['feature:settings', 'platform:update', 'feature:conversation', 'shell']) {
      assert.ok(tasks.includes(':' + name + ':testDebugUnitTest'), name);
    }
    assert.ok(!tasks.includes(':feature:search:testDebugUnitTest'));
    const testOnly = select([change('feature/settings/src/test/kotlin/zoo/android/SettingsTest.kt')], event);
    assert.ok(!testOnly.tests.includes('feature:conversation') && !testOnly.tests.includes('platform:update'));
  }
});

test('keyword preferences share session RPC, inbox and device notification coverage', () => {
  for (const file of [
    'feature/settings/src/main/kotlin/zoo/android/KeywordEditor.kt',
    'feature/notifications/src/main/kotlin/zoo/android/ui/NotificationPage.kt',
    'data/auth/src/main/kotlin/zoo/android/SessionHttpEngine.kt',
  ]) {
    const { tasks } = select([change(file)]);
    for (const name of ['feature:settings', 'data:auth', 'feature:notifications', 'platform:notifications', 'shell']) {
      const index = tasks.indexOf(':' + name + ':testDebugUnitTest');
      assert.ok(index >= 0 && tasks[index + 1] !== '--tests', file + ' -> ' + name);
    }
  }
});

test('shared and ambiguous inputs, main and manual jobs use the complete build', () => {
  const config = change('gradle/modules.json');
  assert.ok(shouldVerifySelector('pull_request', [config]));
  for (const changes of [
    undefined, [], [config], [media, { ...media, status: 'D' }], [media, { status: 'M', path: 'other/input' }],
    [change('core/ui/src/main/kotlin/zoo/android/ui/AndroidDesign.kt')],
    [change('feature/missing/src/main/kotlin/zoo/android/Foo.kt')], [change('shell/build.gradle.kts')],
    [change('feature/search/src/main/AndroidManifest.xml')], [change('androidApp/src/main/kotlin/zoo/android/MainActivity.kt')],
  ]) assert.equal(select(changes).full, true, JSON.stringify(changes));
  for (const event of ['push', 'workflow_dispatch']) {
    const { tasks } = select([media], event);
    for (const task of ['testDebugUnitTest', 'jvmTest', 'lintDebug']) assert.ok(tasks.includes(task), task);
  }
});

test('all tracked Android source sets belong to a module and only packaged code triggers signing', () => {
  const { tests } = select([]);
  const paths = execFileSync('git', ['ls-files', '-z', '--', 'frontend-compose/'],
    { cwd: new URL('../../', import.meta.url), encoding: 'utf8' }).split('\0');
  for (const path of paths) {
    const match = /^frontend-compose\/(.+)\/src\/([^/]+)\/.+\.kt$/.exec(path);
    if (!match) continue;
    const [, directory, source] = match;
    assert.ok(tests.includes(directory.replaceAll('/', ':')), path);
    const packaged = !/^(testing\/|ui-preview$)/.test(directory) && ['main', 'commonMain', 'androidMain'].includes(source);
    assert.equal(isAndroidReleaseInput(path), packaged, path);
  }
});

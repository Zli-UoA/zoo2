import assert from 'node:assert/strict';
import { classifyTranslationChanges, hasVerifiedPushBase, translationKeyOwner, validateTranslationDictionaries } from './test-selection-diff.mjs';
import { test } from 'node:test';
import { readdirSync } from 'node:fs';
import { selectPrPlans, selectWorkflowPlan, selectSuites, shouldVerifySelector } from './test-selection.mjs';
import { cargoCommands, routeTestTargets, rustCaseFilters, slackTests } from './backend-e2e-selection.mjs';
import { selectOtherJobs } from './test-selection-jobs.mjs';
import { selectIos } from './ios-test-selection.mjs';
import { selectAppleTests } from './apple-test-selection.mjs';

const change = path => ({ status: 'M', path });
const locale = change('frontend/src/lib/i18n/locales/ko-KP.json');
const classifyLocale = (before, after) => classifyTranslationChanges('a'.repeat(40), [locale], {
  git: () => before, read: () => after,
});
const dictionary = messages => JSON.stringify(messages, null, 2) + '\n';

test('VRT selection matches the tsx-only include; vrt.test.ts belongs to unit', () => {
  for (const status of ['A', 'M']) {
    for (const [extension, expected] of [['ts', 'unit'], ['tsx', 'vrt']]) {
      const plan = selectSuites('pull_request', [{ status, path: `frontend/src/lib/palette.vrt.test.${extension}` }]);
      assert.deepEqual(Object.keys(plan.frontend).filter(k => plan.frontend[k]), [expected]);
    }
  }
});

test('independent frontend tests only select the owning suite', () => {
  for (const [path, expected] of [
    ['frontend/src/lib/time.test.ts', 'unit'],
    ['frontend/src/components/Button.browser.test.tsx', 'browser'],
    ['frontend/src/test/vrt/catalog.vrt.test.tsx', 'vrt'],
    ['frontend/e2e/i18n.spec.ts', 'i18n'], ['frontend/e2e/layout.spec.ts', 'layout'],
    ['frontend/e2e/frontend-selection.spec.ts', 'frontend-selection'],
    ['frontend/e2e/csp.spec.ts', 'container'], ['frontend/e2e/oidc.spec.ts', 'auth'],
    ['frontend/e2e/e2ee.spec.ts', 'e2ee'], ['frontend/scripts/pwa.test.mjs', 'pwa'],
    ['frontend/scripts/avatar-cache.test.mjs', 'avatar'],
    ['frontend/scripts/offline-csp.test.mjs', 'offline'],
  ]) {
    const plan = selectSuites('pull_request', [change(path)]);
    assert.deepEqual(Object.keys(plan.frontend).filter(k => plan.frontend[k]), [expected], path);
    assert.equal(plan.backend.run, false);
  }
});

test('multiple test edits select their union, including backend partitions', () => {
  const plan = selectSuites('pull_request', [
    change('frontend/e2e/oidc.spec.ts'), change('frontend/src/lib/time.test.ts'),
    change('backend/tests/slack_link_test.rs'), change('backend/tests/threads_test.rs'),
    change('backend/tests/slack_link_test.rs'),
  ]);
  assert.equal(plan.frontend.auth, true);
  assert.equal(plan.frontend.unit, true);
  assert.equal(plan.frontend.e2ee, false);
  assert.deepEqual(plan.backend.targets, ['slack_link_test', 'threads_test']);
  assert.deepEqual(plan.backend.legs, ['slack', 'slack-replay', 'timeline']);
  assert.equal(plan.backend.full, false);
});

test('merge groups select the union across queued changes', () => {
  const changes = [
    change('frontend/e2e/layout.spec.ts'),
    change('backend/tests/threads_test.rs'),
  ];
  const plan = selectSuites('merge_group', changes);
  assert.deepEqual(Object.keys(plan.frontend).filter(suite => plan.frontend[suite]), ['layout']);
  assert.deepEqual(plan.backend.targets, ['threads_test']);
  assert.deepEqual(plan.backend.legs, ['timeline']);
  assert.equal(plan.backend.full, false);
  assert.deepEqual(selectOtherJobs('merge_group', changes).clients, { tui: false });
  assert.equal(selectSuites('merge_group', [...changes, change('infra/db/schema.sql')]).backend.full, true);
});

test('isolated Rust edits retain their dedicated replay, queue and emoji checks', () => {
  for (const [name, legs] of [
    ['threads_test', ['timeline']],
    ['slack_link_test', ['slack', 'slack-replay']],
    ['forwards_test', ['slack-replay', 'timeline']],
    ['integrations_status_test', ['collab', 'roles']],
    ['emoji_service_test', ['timeline']],
  ]) {
    const plan = selectSuites('pull_request', [change(`backend/tests/${name}.rs`)]);
    assert.deepEqual(plan.backend.legs, legs);
    assert.equal(plan.backend.emoji, name === 'emoji_service_test');
    assert.ok(Object.values(plan.frontend).every(v => !v));
    assert.deepEqual(legs.flatMap(leg => cargoCommands(plan.backend, leg, [])), [['test', '--test', name]]);
  }
});

test('mixed inputs select the union of their suites without widening unrelated jobs', () => {
  const plan = selectSuites('pull_request', [
    change('frontend/src/components/Button.tsx'),
    change('frontend/src/lib/e2ee/setupController.ts'),
    change('frontend/e2e/layout.spec.ts'),
    change('infra/proxy/stg.conf'),
    change('backend/src/routes/typing.rs'),
    change('backend/tests/threads_test.rs'),
  ]);
  assert.deepEqual(Object.keys(plan.frontend).filter(key => plan.frontend[key]),
    ['unit', 'browser', 'vrt', 'storybook', 'layout', 'proxy']);
  assert.deepEqual(plan.backend.targets, ['app_event_sources_test', 'threads_test', 'typing_test']);
  assert.equal(plan.backend.full, false);
  assert.equal(plan.backend.check, true);
  assert.equal(plan.backend.source, true);
});

test('shared changes broaden only the affected test scope', () => {
  const fixtures = selectSuites('pull_request', [
    change('backend/tests/support/thread_db.rs'),
    change('frontend/src/components/Button.tsx'),
  ]);
  assert.equal(fixtures.backend.full, true);
  assert.equal(fixtures.frontend.browser, true);
  assert.equal(fixtures.frontend.container, false);
  const database = selectSuites('pull_request', [change('infra/db/schema.sql')]);
  assert.equal(database.backend.full, true);
  assert.ok(Object.values(database.frontend).every(value => !value));
  const playwright = selectSuites('pull_request', [change('frontend/e2e/mock-idp.ts')]);
  assert.equal(playwright.frontend.auth, true);
  assert.equal(playwright.frontend.vrt, false);
  const selector = selectSuites('pull_request', [change('.github/scripts/test-selection.mjs')]);
  assert.equal(selector.backend.full, true);
  assert.ok(Object.values(selector.frontend).every(Boolean));
});

test('proxy-only edits do not compile the frontend or Wasm; nginx-only edits select container and offline CSP', () => {
  const proxy = selectSuites('pull_request', [change('infra/proxy/stg.conf')]);
  assert.deepEqual(Object.keys(proxy.frontend).filter(k => proxy.frontend[k]), ['proxy']);
  assert.deepEqual(proxy.frontendBuild, { check: false, build: false, wasm: false });
  const nginx = selectSuites('pull_request', [change('infra/frontend-nginx.conf')]);
  assert.deepEqual(Object.keys(nginx.frontend).filter(k => nginx.frontend[k]), ['offline', 'container']);
  assert.equal(nginx.frontendBuild.wasm, true);
  assert.equal(selectSuites('pull_request', [change('frontend/src/lib/time.test.ts')]).frontendBuild.build, false);
});

test('React edits do not run TUI', () => {
  const plan = selectOtherJobs('pull_request', [change('frontend/src/components/Example.tsx')]);
  assert.deepEqual(plan.clients, { tui: false });
  for (const path of ['frontend/src/styles.css', 'frontend/src/lib/i18n/locales/ja.json']) {
    assert.deepEqual(selectOtherJobs('pull_request', [change(path)]).clients, { tui: false });
  }
  assert.deepEqual(selectOtherJobs('pull_request', [change('frontend/src/example.browser.test.tsx')]).clients, { tui: false });
});

test('Rust clients follow package path dependencies and Bot changes do not trigger SDK crypto', () => {
  assert.deepEqual(selectOtherJobs('pull_request', [change('tui/src/main.rs')]).clients, { tui: true });
  assert.deepEqual(selectOtherJobs('pull_request', [change('client-core/src/lib.rs')]).clients, { tui: true });
  assert.deepEqual(selectOtherJobs('pull_request', [change('apps/github-bot/src/cards.ts')]).bots, { bot: true, sdk: false, image: true });
  assert.deepEqual(selectOtherJobs('pull_request', [change('sdk/src/e2ee.ts')]).bots, { bot: false, sdk: true, image: false });
  assert.deepEqual(selectOtherJobs('pull_request', [change('sdk/src/index.ts')]).bots, { bot: true, sdk: true, image: true });
  assert.deepEqual(selectOtherJobs('pull_request', [change('apps/github-bot/test/cards.test.ts')]).bots, { bot: true, sdk: false, image: false });
});

test('Rust RPC bindings alone verify TUI and client-core', () => {
  const changes = [change('crates/zoo-rpc/src/generated/messages/zoo.session.v1.session.rs')];
  assert.deepEqual(selectPrPlans(changes)['ci-tui'].clients, {
    tui: true, core: true, types: false, components: false,
  });
  assert.equal(selectWorkflowPlan('merge_group', 'ci-tui', changes).clients.core, true);
});

test('shared component schema versions verify TUI', () => {
  const changes = [change('crates/zoo-components/src/lib.rs')];
  assert.deepEqual(selectOtherJobs('pull_request', changes).clients, { tui: true });
  assert.deepEqual(selectOtherJobs('merge_group', changes).clients, { tui: true });
});

test('main, unknown configuration, deletions and missing diffs retain all cross-package jobs', () => {
  for (const [event, changes] of [['push', [change('tui/src/main.rs')]], ['pull_request', undefined], ['pull_request', [{ status: 'D', path: 'tui/src/main.rs' }]], ['pull_request', [change('.github/scripts/test-selection-jobs.mjs')]]]) {
    const plan = selectOtherJobs(event, changes);
    assert.deepEqual(plan.clients, { tui: true });
    assert.deepEqual(plan.bots, { bot: true, sdk: true, image: true });
  }
});

test('push, manual, deletions and missing diff always run all suites', () => {
  for (const name of ['push', 'workflow_dispatch', undefined]) {
    assert.equal(selectSuites(name, [change('frontend/e2e/oidc.spec.ts')]).backend.full, true);
  }
  for (const changes of [undefined, [], [{ status: 'D', path: 'backend/tests/threads_test.rs' }], [{ status: 'R100', path: 'backend/tests/threads_test.rs' }]]) {
    for (const name of ['pull_request', 'merge_group']) {
      const { backend } = selectSuites(name, changes);
      assert.equal(backend.full, true);
      assert.deepEqual(backend.legs, selectSuites('push').backend.legs);
    }
  }
});

test('full Rust partitions cover every current test once and retain ignored ActivityPub and ZAP checks', () => {
  const files = readdirSync(new URL('../../backend/tests/', import.meta.url));
  for (const name of [...slackTests, ...Object.values(routeTestTargets).flat()]) {
    assert.ok(files.includes(`${name}.rs`), name);
  }
  const { backend } = selectWorkflowPlan('push', 'ci-backend');
  assert.deepEqual(backend.legs, ['timeline', 'access', 'collab', 'slack', 'slack-budget', 'slack-replay', 'roles']);
  const commands = backend.legs.flatMap(leg => cargoCommands(backend, leg, files));
  const targets = commands.flatMap(args => args.filter((_, i) => args[i - 1] === '--test'));
  assert.deepEqual(targets.sort(), files.filter(f => f.endsWith('.rs')).map(f => f.slice(0, -3)).sort());
  assert.deepEqual(commands.filter(args => args.includes('--lib')), [
    ['test', '--locked', '-p', 'backend', '--lib', 'activitypub::', '--', '--ignored', '--test-threads=1'],
    ['test', '--locked', '-p', 'backend', '--lib', 'apps::zap::', '--', '--ignored', '--test-threads=1'],
  ]);
  assert.ok(cargoCommands({ ...backend, check: false }, 'roles', files)[0].includes('--include-ignored'));
});

test('empty selected Rust partitions never invoke a bare cargo test, invalid targets fail', () => {
  assert.deepEqual(cargoCommands({ full: false, targets: ['threads_test'] }, 'slack', []), []);
  assert.throws(() => cargoCommands({ full: true }, 'timeline', []));
  assert.throws(() => cargoCommands({ full: false, targets: ['--help'] }, 'timeline', []));
  assert.throws(() => cargoCommands({ full: false, targets: [] }, 'wrong', []));
});

test('ordinary React modules use related projects on PRs and full coverage in the queue', () => {
  const changes = [change('frontend/src/components/Button.tsx')];
  const pr = selectSuites('pull_request', changes);
  assert.deepEqual(Object.keys(pr.frontend).filter(key => pr.frontend[key]), ['unit', 'browser', 'vrt', 'storybook']);
  assert.equal(pr.backend.check, false);
  const withTest = [...changes, change('frontend/src/components/Button.browser.test.tsx')];
  assert.deepEqual(selectSuites('pull_request', withTest).frontend, pr.frontend);
  assert.equal(selectSuites('merge_group', changes).frontend.catalog, true);
  assert.equal(selectSuites('pull_request', [...changes, change('frontend/vite.config.ts')]).frontend.catalog, true);
});

test('classified backend routes select dedicated targets and independently edited tests', () => {
  const changes = [
    change('backend/src/routes/apns.rs'),
    change('backend/src/routes/typing.rs'),
    change('backend/tests/channel_pins_test.rs'),
  ];
  const { backend } = selectSuites('pull_request', changes);
  assert.equal(backend.source, true);
  assert.equal(backend.full, false);
  assert.deepEqual(backend.legs, ['access', 'roles', 'slack', 'timeline']);
  assert.deepEqual(backend.targets, ['apns_kind_test', 'apns_test', 'app_event_sources_test', 'channel_pins_test', 'typing_test']);
  assert.equal(selectSuites('merge_group', changes).backend.full, true);
  const shared = selectSuites('pull_request', [...changes, change('backend/src/routes/mod.rs')]);
  assert.equal(shared.backend.full, true);
});

test('Android source and the frontend README do not select web application tests', () => {
  const android = change('frontend-compose/androidApp/src/main/kotlin/zoo/android/Settings.kt');
  const readme = change('frontend/README.md');
  for (const changes of [[readme, android], [readme]]) {
    const plan = selectSuites('pull_request', changes);
    assert.ok(Object.values(plan.frontend).every(value => !value));
    assert.ok(Object.values(plan.frontendBuild).every(value => !value));
    assert.equal(plan.backend.check, false);
  }
});

test('ordinary web source and test edits do not select the broad Playwright or container suites', () => {
  const selection = selectSuites('pull_request', [
    change('frontend/src/components/Button.tsx'),
    change('frontend/src/components/Button.browser.test.tsx'),
    change('frontend-compose/androidApp/src/main/kotlin/zoo/android/Settings.kt'),
  ]);
  assert.deepEqual(Object.keys(selection.frontend).filter(key => selection.frontend[key]), ['unit', 'browser', 'vrt', 'storybook']);
  assert.equal(selection.backend.check, false);
  assert.equal(selection.frontend.catalog, false);
  assert.equal(selectSuites('merge_group', [change('frontend/src/components/Button.tsx')]).frontend.catalog, true);
});

test('resources consumed outside the Vitest import graph keep their direct checks', () => {
  const worker = selectSuites('pull_request', [change('frontend/public/sw.js')]);
  for (const suite of ['pwa', 'offline', 'avatar', 'container']) assert.equal(worker.frontend[suite], true, suite);
  assert.equal(worker.frontend.catalog, false);
  const story = selectSuites('pull_request', [change('frontend/.storybook/fixtures.ts')]);
  assert.equal(story.frontend.vrt, true);
  assert.equal(story.frontend.catalog, true);
  assert.equal(story.frontend.container, false);
  const compose = selectSuites('pull_request', [change('infra/compose.stack.yaml')]);
  assert.ok(compose.frontend.container && compose.frontend.proxy && compose.backend.deploy);
  assert.ok(!compose.frontend.storybook && !compose.backend.full && !compose.backend.run);
});

test('Rust case filters run exact names and fall back independently per binary', () => {
  const selection = { full: false, targets: ['threads_test', 'typing_test'] };
  const changes = [change('backend/tests/threads_test.rs'), change('backend/tests/typing_test.rs')];
  const input = {
    selection, leg: 'timeline', base: 'a'.repeat(40), changes,
    git: (command, args) => args[1].split(':')[1],
    run: (command, args, options) => ({
      status: 0,
      stdout: options.input.includes('threads_test') ? 'first\nsecond\n' : '',
    }),
    log() {},
  };
  const filters = rustCaseFilters(input);
  assert.deepEqual(cargoCommands(selection, 'timeline', [], filters), [
    ['test', '--test', 'typing_test'],
    ['test', '--test', 'threads_test', '--', '--exact', 'first', 'second'],
  ]);
  assert.deepEqual(rustCaseFilters({ ...input, changes: [...changes, change('backend/src/routes/typing.rs')] }), {});
  assert.deepEqual(rustCaseFilters({ ...input, run: () => ({ status: 1 }) }), {});
});

test('Playwright fixture and config ownership does not widen unrelated specs', () => {
  const plan = selectSuites('pull_request', [
    change('frontend/e2e/fixtures/layout.tsx'), change('frontend/playwright.i18n.config.ts'),
  ]);
  assert.deepEqual(Object.keys(plan.frontend).filter(key => plan.frontend[key]), ['i18n', 'layout']);
  for (const path of ['shell.tsx', 'public-profile-fixtures.ts', 'mock-api.ts']) {
    assert.equal(selectSuites('pull_request', [change(`frontend/.storybook/${path}`)]).frontend.browser, true);
  }
  const module = selectSuites('pull_request', [change('frontend/src/components/chat/messages/MessageList.tsx')]);
  assert.equal(module.frontend.layout, true);
  assert.equal(module.frontend.container, false);
});

test('shared fixtures and distribution resources select their direct consumers', () => {
  const plan = selectSuites('pull_request', [
    change('frontend/.storybook/fixtures/sample.eml'),
    change('frontend/.storybook/fixtures.ts'),
    change('frontend/e2e/mock-idp.ts'),
    change('frontend/public/manifest.webmanifest'),
    change('frontend/src/styles.css'),
  ]);
  for (const suite of ['unit', 'browser', 'vrt', 'auth', 'e2ee', 'pwa', 'layout']) {
    assert.equal(plan.frontend[suite], true, suite);
  }
  assert.equal(selectSuites('pull_request', [change('frontend/playwright.layout.config.ts')]).frontendBuild.check, true);
  assert.equal(selectSuites('pull_request', [change('frontend/e2e/layout.spec.ts')]).frontendBuild.check, true);
});

test('lightweight translations reject missing keys, changed placeholders, and empty strings', () => {
  const reference = { 'ja.json': '{"label":"{{count}} 件"}' };
  for (const en of ['{}', '{"label":""}', '{"label":"{{total}} items"}', '{"label":"{{count}} items","other":"Extra"}']) {
    assert.throws(() => validateTranslationDictionaries({ ...reference, 'en.json': en }));
  }
  assert.throws(() => validateTranslationDictionaries({ ...reference, 'en.json': '{"label":"{{ count }} items"}' }), /invalid interpolation/);
  assert.doesNotThrow(() => validateTranslationDictionaries({ ...reference, 'en.json': '{"label":"{{count}} items"}' }));
});

test('lightweight translations use the same English-copy exceptions as the app tests', () => {
  assert.throws(() => validateTranslationDictionaries({
    'ja.json': '{"welcome":{"title":"Welcome to Zoo"}}',
    'en.json': '{"welcome":{"title":"Welcome to Zoo"}}',
  }), /untranslated English copy/);
  assert.doesNotThrow(() => validateTranslationDictionaries({
    'ja.json': '{"home":{"title":"Home"}}',
    'en.json': '{"home":{"title":"Home"}}',
  }));
});

test('changes to the shared translation policy validate the CI selection rules', () => {
  assert.equal(shouldVerifySelector('pull_request', [change('frontend/src/lib/i18n/translation-policy.ts')]), true);
  assert.equal(shouldVerifySelector('pull_request', [change('frontend/src/lib/i18n/locales/ja.json')]), false);
});

test('a dictionary copy edit keeps text-sensitive checks and APK assets on PR, queue and main', () => {
  // The only change in b945775a0.
  const changes = classifyLocale(dictionary({ settings: { appAdmin: '앱 게시 설정과 승인' } }),
    dictionary({ settings: { appAdmin: 'App 게시 설정과 승인' } }));
  for (const event of ['pull_request', 'merge_group', 'push']) {
    const plan = selectWorkflowPlan(event, 'ci-frontend', changes, undefined, { verifiedPushBase: true });
    assert.deepEqual(Object.keys(plan.frontend).filter(suite => plan.frontend[suite]),
      ['unit', 'browser', 'vrt', 'storybook', 'i18n', 'layout']);
    assert.deepEqual(plan.frontendBuild, { check: true, build: false, wasm: true });
    const android = selectWorkflowPlan(event, 'ci-android', changes, undefined, { verifiedPushBase: true });
    assert.ok(android.androidBuild && android.androidMedia && !android.androidPhone);
    assert.equal(android.androidRelease, event === 'push');
  }
  assert.ok(selectPrPlans(changes)['ci-frontend']);
});

test('key additions, deletions and renames retain both packages and select UI tests by owner', () => {
  const base = 'a'.repeat(40);
  const sourceLookup = (_git, args) => {
    if (['androidTabs.', 'a11y.'].includes(args[4])) return;
    throw Object.assign(new Error('no match'), { status: 1 });
  };
  for (const [namespace, owner] of [['androidTabs', 'android'], ['a11y', 'web']]) {
    for (const [before, after] of [[{}, { newer: '新規' }], [{ old: '旧' }, {}], [{ old: '旧' }, { newer: '新規' }]]) {
      const changes = classifyLocale(dictionary({ [namespace]: before }), dictionary({ [namespace]: after }));
      const keyOwner = translationKeyOwner(base, changes, sourceLookup);
      assert.equal(keyOwner, owner);
      const options = { keyOwner, verifiedPushBase: true };
      const web = selectWorkflowPlan('push', 'ci-frontend', changes, undefined, options);
      const android = selectWorkflowPlan('push', 'ci-android', changes, undefined, options);
      assert.ok(web.frontendBuild.check && web.frontendBuild.build && android.androidBuild && android.androidRelease);
      assert.equal(web.frontend.i18n, owner === 'web');
      assert.equal(android.androidTranslationAssetsOnly, owner === 'web');
    }
  }
});

test('shared, mixed or ambiguous key changes keep broad coverage', () => {
  const base = 'a'.repeat(40);
  const pure = classifyLocale(dictionary({ androidTabs: { old: '旧' } }), dictionary({ androidTabs: {} }));
  const mixed = classifyLocale(dictionary({ androidTabs: { old: '旧' } }), dictionary({ a11y: { newer: '新規' } }));
  for (const changes of [mixed, [...pure, change('frontend/src/App.tsx')],
    classifyLocale(dictionary({ common: { close: '閉じる' } }), dictionary({ common: {} })),
    classifyLocale(dictionary({ unknown: {} }), dictionary({ unknown: { new: '新規' } })),
    [...pure, { ...locale, status: 'D' }]]) {
    assert.equal(translationKeyOwner(base, changes, () => {}), undefined);
  }
  // An alias in the old tree, or a reference from the other UI in the new
  // tree, is enough to retain that UI's tests.
  for (const [pattern, revision] of [['$t(', base], ['androidTabs', 'HEAD']]) {
    const git = (_command, args) => {
      if ((args[4] === pattern && args[5] === revision) || args[4] === 'androidTabs.') return;
      throw Object.assign(new Error('no match'), { status: 1 });
    };
    assert.equal(translationKeyOwner(base, pure, git), undefined);
  }
});

test('main narrows a translation push only after a successful run for the exact preceding tree', async () => {
  const base = 'a'.repeat(40);
  const previous = { head_sha: base, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success' };
  const changes = classifyLocale(dictionary({ label: '一覧' }), dictionary({ label: '全部' }));
  for (const runs of [[previous], [{ ...previous, conclusion: 'cancelled' }], [],
    [{ ...previous, head_sha: 'b'.repeat(40) }], null]) {
    const verifiedPushBase = await hasVerifiedPushBase(base, 'ci-frontend', {
      repository: 'Zli-UoA/zoo2', ref: 'refs/heads/main',
      request: async url => {
        assert.equal(url.searchParams.get('head_sha'), base);
        if (!runs) throw new Error('unavailable');
        return { ok: true, json: async () => ({ workflow_runs: runs }) };
      },
    });
    assert.equal(verifiedPushBase, runs?.[0] === previous);
    const plan = input => selectWorkflowPlan('push', 'ci-frontend', input, undefined, { verifiedPushBase });
    assert.equal(plan(changes).frontend.proxy, !verifiedPushBase);
    assert.equal(plan([...changes, change('infra/proxy/routes.yaml')]).frontend.proxy, true);
  }
});

test('Slack event documentation embedded in the backend selects deploy validation', () => {
  assert.equal(selectSuites('pull_request', [change('docs/slack-event-coverage.json')]).backend.deploy, true);
});

test('dictionary structure, message syntax and unverified diffs use the broad checks', () => {
  const before = dictionary({ label: '앱 게시', count_other: '{{count}} items' });
  for (const after of [
    dictionary({ label: '앱 게시', count_other: '{{count}} items', count_zero: 'No items' }),
    dictionary({ label: '앱 게시' }),
    dictionary({ label: '앱 게시', count_other: '{{total}} items' }),
    dictionary({ label: '<0>App</0> 게시', count_other: '{{count}} items' }),
    '{',
  ]) {
    const changes = classifyLocale(before, after);
    const pr = selectPrPlans(changes)['ci-frontend'];
    assert.ok(pr.frontendBuild.build && pr.frontend.i18n);
    for (const event of ['merge_group', 'push']) {
      assert.ok(selectWorkflowPlan(event, 'ci-frontend', changes).frontend.container);
      assert.ok(selectWorkflowPlan(event, 'ci-android', changes).androidPhone);
    }
  }
});

test('file additions, removals, mixed code and build rules retain the normal plan', () => {
  const changes = classifyLocale(dictionary({ label: '一覧' }), dictionary({ label: '全部' }));
  const added = { path: 'frontend/src/lib/i18n/locales/other.json', status: 'A' };
  for (const rest of [
    [added],
    [{ ...locale, status: 'D' }, added], // Both sides of a rename.
    [change('frontend/src/components/Button.tsx')],
    [change('frontend/x18n.config.ts')],
    [change('frontend/vite.config.ts')],
    [change('frontend-compose/androidApp/build.gradle.kts')],
  ]) {
    const mixed = [...changes, ...rest];
    for (const event of ['merge_group', 'push']) {
      assert.ok(selectWorkflowPlan(event, 'ci-frontend', mixed).frontendBuild.build);
      assert.ok(selectWorkflowPlan(event, 'ci-android', mixed).androidPhone);
    }
  }
});

test('the Android reauthentication callback validates its production container', () => {
  assert.equal(selectSuites('pull_request', [change('frontend/public/android/reauth-callback.html')]).frontend.container, true);
});

test('lightweight translations enforce Munhwaŏ policy on ko-KP additions', () => {
  const base = {
    'ja.json': '{"server":{"label":"サーバー"}}',
    'en.json': '{"server":{"label":"Server"}}',
  };
  assert.throws(
    () => validateTranslationDictionaries({ ...base, 'ko-KP.json': '{"server":{"label":"서버"}}' }),
    /Munhwaŏ policy violations/,
  );
  assert.throws(
    () => validateTranslationDictionaries({ ...base, 'ko-KP.json': '{"server":{"label":"화면을 열 수 없습니다"}}' }),
    /Munhwaŏ policy violations/,
  );
  assert.doesNotThrow(() =>
    validateTranslationDictionaries({ ...base, 'ko-KP.json': '{"server":{"label":"봉사기 (첨부화일 수 제한)"}}' }),
  );
});

test('Android push runs viewer verification without publishing an unchanged APK', () => {
  const viewer = change('frontend/vite.media-preview.config.ts');
  const apk = change('frontend-compose/androidApp/src/main/AndroidManifest.xml');
  const plan = (event, changes) => selectWorkflowPlan(event, 'ci-android', changes);

  assert.equal(plan('push', [change('ios/Sources/Resources/zap-bridge.js')]).androidRelease, true);
  assert.equal(plan('push', [change('frontend-compose/electric4k/src/commonMain/kotlin/electric4k/Delivery.kt')]).androidRelease, true);
  for (const event of ['pull_request', 'merge_group', 'push']) {
    const media = plan(event, [viewer, { path: 'frontend/media-preview.html', status: 'A' }]);
    assert.ok(media.androidMedia && !media.androidBuild && !media.androidPhone && !media.androidFfi && !media.androidRelease);
    for (const changes of [
      undefined,
      [],
      [viewer, change('unknown/shared-input')],
      [viewer, change('frontend/pnpm-lock.yaml')],
      [{ ...viewer, status: 'D' }],
      // git diff --no-renames reports a rename as a deletion plus an addition.
      [viewer, { ...viewer, path: 'frontend/old-media-preview.html', status: 'D' }],
    ]) {
      assert.equal(plan(event, changes).androidBuild, true, JSON.stringify(changes));
    }
  }
  for (const event of ['pull_request', 'merge_group']) {
    const download = change('frontend/src/components/desktop/PreviewDownloadButton.tsx');
    for (const input of [viewer, download, change('frontend/src/hooks/useDesktopSave.ts')]) {
      const media = plan(event, [input]);
      assert.ok(media.androidMedia && !media.androidPhone && !media.androidFfi, input.path);
      if (input !== viewer) assert.equal(media.androidBuild, true, input.path);
    }
    const both = plan(event, [download, change('frontend/src/android-phone/engine.ts')]);
    assert.ok(both.androidMedia && both.androidPhone && !both.androidFfi);
    const mixed = plan(event, [viewer, change('crates/zoo-crypto-ffi/src/lib.rs')]);
    assert.ok(mixed.androidMedia && mixed.androidPhone && mixed.androidFfi);
  }
  assert.equal(plan('push', [viewer]).androidMedia, true);
  assert.equal(plan('push', [viewer]).androidRelease, false);
  const release = plan('push', [viewer, apk]);
  assert.ok(release.androidBuild && release.androidRelease);
  for (const path of ['core/ui/build.gradle.kts', 'core/ui/src/main/kotlin/zoo/android/ui/AndroidDesign.kt']) {
    const ui = change(`frontend-compose/${path}`);
    assert.equal(plan('pull_request', [ui]).androidBuild, true);
    assert.equal(plan('push', [ui]).androidRelease, true);
  }
  assert.equal(plan('push', [change('frontend-compose/core/ui/src/test/kotlin/ExampleTest.kt')]).androidRelease, false);
  assert.equal(plan('push', [change('frontend-compose/androidApp/proguard-rules.pro')]).androidRelease, true);
  assert.equal(plan('push', [change('frontend/src/lib/i18n/locales/ja.json')]).androidRelease, true);
  assert.equal(plan('push', [change('frontend-compose/androidApp/src/test/kotlin/ExampleTest.kt')]).androidRelease, false);
  assert.equal(plan('pull_request', [apk]).androidRelease, false);
  const manual = plan('workflow_dispatch', [viewer]);
  assert.ok(manual.androidBuild && manual.androidRelease);
});

test('The Android call test config does not select viewer verification or APK publishing', () => {
  const config = change('frontend/vite.android-phone.test.config.ts');
  for (const event of ['pull_request', 'push']) {
    const plan = selectWorkflowPlan(event, 'ci-android', [config]);
    assert.equal(plan.androidMedia, false);
    assert.equal(plan.androidRelease, false);
  }
});

test('Only Android call implementation changes trigger an APK update', () => {
  const plan = path => selectWorkflowPlan('push', 'ci-android', [change(path)]);

  for (const path of [
    'frontend/src/lib/call/audio-media.browser.test.ts',
    'frontend/src/lib/sip/driver.browser.test.ts',
    'frontend/src/lib/call/sfu/sfu.test.ts',
    'frontend/src/lib/call/sfu/livekit-adapter.ts',
    'frontend/src/lib/call/denoise/assets.ts',
    'frontend/src/lib/call/call-context.tsx',
    'frontend-compose/androidApp/src/test/kotlin/zoo/android/phone/TelecomIntegrationTest.kt',
    'frontend/scripts/android-phone-smoke.mjs',
  ]) {
    assert.equal(plan(path).androidRelease, false, path);
  }

  for (const path of [
    'frontend-compose/feature/calls/src/main/kotlin/zoo/android/phone/PhoneWebView.kt',
    'frontend/src/android-phone/engine.ts',
    'frontend/src/lib/call/denoise/assets.android.ts',
    'frontend/src/lib/call/denoise/pipeline.ts',
    'frontend/src/lib/call/video-settings.ts',
    'frontend/src/lib/call/rtc-audio.ts',
  ]) {
    assert.equal(plan(path).androidRelease, true, path);
  }
});

test('the shared translation corpus runs the Android detector and the web corpus suites', () => {
  const changes = [{ status: 'M', path: 'client-types/fixtures/translation-detect-corpus.json' }];
  for (const event of ['pull_request', 'merge_group']) {
    const plan = selectWorkflowPlan(event, 'ci-android', changes);
    assert.ok(plan.androidBuild && !plan.androidTranslationAssetsOnly);
    assert.ok(plan.android.tests.includes('feature:conversation'));
  }
  const corpus = selectWorkflowPlan('pull_request', 'ci-frontend', changes);
  const testFile = selectWorkflowPlan('pull_request', 'ci-frontend', [
    { status: 'M', path: 'frontend/src/lib/translationDetect.corpus.test.ts' },
    { status: 'M', path: 'frontend/src/lib/translationDetect.corpus.browser.test.ts' },
  ]);
  assert.deepEqual(corpus, testFile);
  // The suite runs in both the unit (Node) and browser projects.
  assert.equal(corpus.frontend.unit, true);
  assert.equal(corpus.frontend.browser, true);
  for (const suite of ['container', 'catalog', 'storybook']) assert.equal(corpus.frontend[suite], false, suite);
  assert.equal(corpus.clients.tui, false);
});

test('iOS selects the toolchain, capture and unit tests by their inputs', () => {
  for (const event of ['pull_request', 'merge_group', 'push']) {
    for (const [path, expected] of [
      ['frontend-compose/androidApp/src/main/AndroidManifest.xml', []],
      ['frontend/src/lib/i18n/locales/ko-KP.json', []],
      ['docs/architecture.md', []],
      ['ios/README.md', []],
      ['ios/app-store/1.0/description.txt', []],
      ['ios/artifacts/previous.png', []],
      ['crates/zoo-crypto/src/backup.rs', ['check', 'unit']],
      ['rust-toolchain.toml', ['check']],
      ['ios/ci_scripts/ci_post_clone.sh', ['check']],
      ['ios/Scripts/app-store.test.mjs', ['check']],
      ['ios/Tests/HomeTests.swift', ['unit']],
      ['ios/Reflex/Package.swift', ['capture', 'unit']],
      ['ios/Reflex/Sources/ZooCore/DirectoryChannel.swift', ['capture', 'unit']],
      ['ios/Reflex/Sources/ZooFixtures/SearchFixture.swift', ['capture', 'unit']],
      ['ios/Reflex/Sources/ZooIntrospection/ChatHarness.swift', ['unit']],
      ['ios/Reflex/Sources/ZooReflexCLI/CLI.swift', ['unit']],
      ['ios/Reflex/Tests/ZooCoreTests/Journeys/encrypted-chat.json', ['unit']],
      ['ios/Sources/Features/Home/HomeView.swift', ['capture', 'unit']],
      ['ios/Shared/Shared.swift', ['capture', 'unit']],
      ['ios/WatchShared/Watch.swift', ['capture', 'unit']],
      ['ios/CallActivityShared/CallActivity.swift', ['capture', 'unit']],
      ['ios/Sources/Preview/PreviewHome.swift', ['capture', 'unit']],
      ['ios/Sources/Resources/zap-bridge.js', ['capture', 'unit']],
      ['ios/Sources/README.md', []],
      ['ios/NotificationService.entitlements', ['capture']],
      ['ios/project.yml', ['capture', 'unit']],
      ['ios/Sources/Domain/HomePost.swift', ['capture', 'unit']],
      ['ios/UITests/ScreenCaptureUITests.swift', ['capture']],
      ['ios/Scripts/capture-screens.sh', ['capture']],
      ['ios/Sources/Resources/PrivacyInfo.xcprivacy', ['check', 'capture', 'unit']],
      ['proto/zoo/session/v1/session.proto', ['check', 'capture', 'unit']],
      ['crates/zoo-crypto-ffi/src/lib.rs', ['check', 'capture', 'unit']],
      ['flake.lock', ['check', 'capture']],
      ['.github/scripts/ios-test-selection.mjs', ['check', 'capture', 'unit']],
      ['.github/scripts/ci-changes.mjs', ['check', 'capture', 'unit']],
      ['.github/workflows/select-apple-tests.yaml', ['check', 'capture', 'unit']],
      ['.github/workflows/ci-ios.yaml', ['check', 'capture', 'unit', 'standaloneUnit']],
    ]) {
      const chosen = selectAppleTests('ci-ios', event, [change(path)]);
      assert.deepEqual(Object.keys(chosen).filter(job => chosen[job]), expected, `${event} ${path}`);
    }
    const mixed = ['ios/Tests/HomeTests.swift', 'ios/Info.plist', 'crates/zoo-crypto/src/backup.rs'].map(change);
    assert.deepEqual(selectAppleTests('ci-ios', event, mixed), { check: true, capture: true, unit: true, standaloneUnit: false });
  }
});

test('iOS omits only verified replacements of leading Swift comments', () => {
  const input = [change('ios/Sources/Features/Home/HomeView.swift')];
  const base = 'a'.repeat(40);
  const commentEdit = (before, after) => selectIos('pull_request', input, {
    base, read: ref => ref === base ? before : after,
  });
  const source = 'import SwiftUI\n\n/// Old\nenum HomeVisibilityPreference {}\n';
  assert.deepEqual(commentEdit(source, source.replace('Old', 'New')), { check: false, capture: false, unit: false, standaloneUnit: false });
  for (const [before, after] of [
    [source, source.replace('Old', 'New').replace('enum', 'struct')],
    [source, source.replace('/// Old\n', '')],
    ['let text = #"""\n// Old\n"""#\n', 'let text = #"""\n// New\n"""#\n'],
    ['/*\n// Old\n*/\n', '/*\n// */ let active = true\n/* */\n'],
    ['#if DEBUG\n// Old\n#endif\n', '#if RELEASE\n// New\n#endif\n'],
  ]) {
    assert.ok(commentEdit(before, after).capture, before);
  }
  assert.ok(selectIos('push', input, { base, read: () => { throw new Error('Missing blob'); } }).capture);
});

test('iOS keeps every check when the diff is missing, empty or has an unknown status', () => {
  const full = { check: true, capture: true, unit: true, standaloneUnit: false };
  for (const event of ['pull_request', 'merge_group', 'push']) {
    for (const changes of [undefined, [], [{ status: 'X', path: 'README.md' }]]) {
      assert.deepEqual(selectAppleTests('ci-ios', event, changes), full);
    }
  }
  assert.deepEqual(selectAppleTests('ci-ios', 'workflow_dispatch'), full);
});

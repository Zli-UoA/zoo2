import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readChanges, runTests, selectTests, testArguments } from './frontend-test-selection.mjs';
import { classifyTranslationChanges, testBaseSha } from './test-selection-diff.mjs';
import { selectPrPlans } from './test-selection.mjs';

const base = 'a'.repeat(40);
const event = { pull_request: { base: { sha: base }, head: { sha: 'b'.repeat(40) } } };
const changes = [{ status: 'M', path: 'frontend/src/lib/time.ts' }];

test('a new message alongside Web code preserves import-based selection and build checks', () => {
  const code = { status: 'M', path: 'frontend/src/components/Button.tsx' };
  const locale = { status: 'M', path: 'frontend/src/lib/i18n/locales/ja.json' };
  const dictionary = values => JSON.stringify(values, null, 2) + '\n';
  const before = dictionary({ label: '前', count_other: '{{count}} 件' });
  const after = dictionary({ label: '前', count_other: '{{count}} 件', newLabel: '追加' });
  const classify = source => classifyTranslationChanges(base, [code, locale], {
    git: () => before, read: () => source,
  });
  assert.deepEqual(selectTests('pull_request', event, classify(after), 'browser').files, ['src/components/Button.tsx']);
  assert.deepEqual(selectPrPlans(classify(after)), selectPrPlans([code]));
  assert.ok(selectPrPlans(classify(after))['ci-frontend'].frontendBuild.check);
  // A change to an existing message or plural family can affect old callers.
  const changed = classify(dictionary({ label: '前', count_other: '{{count}} 件', count_zero: 'なし' }));
  assert.equal(selectTests('pull_request', event, changed, 'browser').mode, 'full');
  assert.ok(selectPrPlans(changed)['ci-frontend'].frontend.i18n);
});

test('source and test additions or edits select tests through imports', () => {
  for (const path of ['frontend/src/lib/time.ts', 'frontend/src/lib/time.test.ts', 'frontend/src/components/Button.tsx', 'frontend/src/test/vrt/catalog.vrt.test.tsx']) {
    for (const status of ['A', 'M']) {
      assert.equal(selectTests('pull_request', event, [{ status, path }]).mode, 'related');
    }
  }
});

test('an edit to the translation detection corpus selects the corpus tests', () => {
  const selection = selectTests('pull_request', event, [{ status: 'M', path: 'client-types/fixtures/translation-detect-corpus.json' }]);
  assert.equal(selection.mode, 'related');
  assert.deepEqual(selection.files, ['src/lib/translationDetect.corpus.test.ts', 'src/lib/translationDetect.corpus.browser.test.ts']);
});

test('push and manual runs always run the complete suite', () => {
  for (const name of ['push', 'workflow_dispatch', undefined]) {
    assert.equal(selectTests(name, event, changes).mode, 'full');
  }
});

test('configuration, shared setup and resources fall back to full', () => {
  for (const path of [
    'frontend/package.json', 'frontend/pnpm-lock.yaml', 'frontend/vite.config.ts',
    'frontend/tsconfig.json', 'frontend/.storybook/preview.ts',
    'frontend/src/test/browser-setup.ts', 'frontend/src/routes/index.tsx',
    'frontend/src/test/palette.vrt.test.ts',
    'frontend/src/sw/push.ts', 'frontend/src/lib/i18n/locale.ts',
    'frontend/src/lib/pwa/push.ts', 'frontend/src/lib/e2ee/worker.ts',
    'frontend/src/lib/oidc/auth-worker.ts', 'frontend/src/routeTree.gen.ts',
    'frontend/src/router.tsx', 'frontend/src/main.tsx', 'frontend/src/vite-env.d.ts',
    'frontend/src/locales/ja.json', 'frontend/src/styles.css', 'crates/zoo-crypto/src/lib.rs',
    '.github/scripts/frontend-test-selection.mjs',
  ]) {
    assert.equal(selectTests('pull_request', event, [...changes, { status: 'M', path }]).mode, 'full', path);
  }
});

test('missing diff, invalid base and deletions never skip tests', () => {
  for (const changed of [undefined, [], [{ ...changes[0], status: 'D' }], [{ ...changes[0], status: 'R100' }]]) {
    assert.equal(selectTests('pull_request', event, changed).mode, 'full');
  }
  for (const payload of [undefined, {}, { pull_request: { base: { sha: '--help' } } }]) {
    assert.equal(selectTests('pull_request', payload, changes).mode, 'full');
  }
});

test('a regenerated PR merge excludes intervening main changes and rejects a different PR head', () => {
  const parent = 'c'.repeat(40);
  const git = (_, args) => {
    if (args[1] === 'commit') return `parent ${parent}\nparent ${event.pull_request.head.sha}\n\nparent ${base}\n`;
    if (args[0] === 'diff') return (args.includes(parent) ? '' : 'M\0backend/src/lib.rs\0M\0tui/src/main.rs\0') +
      'D\0frontend-compose/src/Test.kt\0M\0ios/Tests/Test.swift\0';
    return '';
  };
  const selected = head => {
    const sha = testBaseSha('pull_request', { pull_request: { ...event.pull_request, head } }, git);
    return selectPrPlans(sha && readChanges(sha, git), sha);
  };
  assert.deepEqual(selected(event.pull_request.head), {});
  const unknown = selected({ sha: 'd'.repeat(40) });
  assert.ok(unknown['ci-tui'] && unknown['ci-backend'].backend.full && unknown['ci-home-query-budget']);
});

test('diff includes the complete PR and preserves paths without shell interpolation', () => {
  const calls = [];
  const changed = readChanges(base, (command, args, options) => {
    calls.push({ command, args, options });
    if (args[0] === 'cat-file') throw new Error('base not in shallow checkout');
    return args[0] === 'diff' ? 'M\0frontend/src/lib/a b.ts\0D\0frontend/src/lib/old.ts\0' : '';
  });
  assert.deepEqual(changed, [{ status: 'M', path: 'frontend/src/lib/a b.ts' }, { status: 'D', path: 'frontend/src/lib/old.ts' }]);
  assert.deepEqual(calls.map(c => c.args), [
    ['cat-file', '-e', `${base}^{commit}`],
    ['fetch', '--no-tags', '--depth=1', 'origin', base],
    ['diff', '--no-renames', '--name-status', '-z', base, 'HEAD'],
  ]);
  assert.throws(() => readChanges('--help'));
  assert.throws(() => readChanges(base, () => 'malformed'));
});

test('only selected runs may succeed when no related tests exist', () => {
  const selection = selectTests('pull_request', event, changes);
  for (const project of ['unit', 'browser', 'vrt']) {
    assert.deepEqual(testArguments(project, selection), ['exec', 'vp', 'test', 'related', 'src/lib/time.ts', '--project', project, '--run', '--passWithNoTests']);
    assert.deepEqual(testArguments(project, { mode: 'full' }), ['exec', 'vp', 'test', '--project', project, '--run']);
  }
  assert.deepEqual(testArguments('storybook', selection), ['exec', 'vp', 'test', 'related', 'src/lib/time.ts', '--project', 'storybook', '--run', '--passWithNoTests', '--maxWorkers=1', '--fileParallelism=false']);
  assert.throws(() => testArguments('unknown', selection));
});

test('fetch failure runs all tests, and test failures or signals remain failures', () => {
  for (const status of [0, 1, null]) {
    let count = 0;
    const code = runTests({
      project: 'unit', eventName: 'pull_request', event,
      git() { throw new Error('fetch failed'); }, log() {},
      run(command, args) {
        count++;
        assert.equal(command, 'pnpm');
        assert.ok(!args.includes('related'));
        return { status };
      },
    });
    assert.equal(count, 1);
    assert.equal(code, status ?? 1);
  }
});

test('main does not fetch history and a selected test failure is not retried', () => {
  for (const [eventName, payload] of [
    ['push', event],
    ['pull_request', event],
    ['merge_group', { merge_group: { base_sha: base } }],
    ['merge_group', event],
  ]) {
    const selective = eventName === 'pull_request' || !!payload.merge_group;
    let runs = 0;
    const code = runTests({
      project: 'browser', eventName, event: payload, log() {},
      git(command, args) {
        assert.ok(selective);
        if (args[1] === 'commit') return `parent ${base}\nparent ${event.pull_request.head.sha}\n`;
        assert.ok(args.some(arg => arg === base || arg === `${base}^{commit}`));
        return args[0] === 'diff' ? 'M\0frontend/src/lib/time.ts\0' : '';
      },
      run(command, args) {
        runs++;
        assert.equal(args.includes('related'), selective);
        return { status: 1 };
      },
    });
    assert.equal(code, 1);
    assert.equal(runs, 1);
  }
});

test('unrelated Android and README changes do not widen Vitest dependency selection', () => {
  const selected = selectTests('pull_request', event, [
    ...changes,
    { status: 'M', path: 'frontend-compose/androidApp/src/main/kotlin/zoo/android/Settings.kt' },
    { status: 'M', path: 'frontend/README.md' },
  ]);
  assert.equal(selected.mode, 'related');
  assert.deepEqual(selected.files, ['src/lib/time.ts']);
});

test('Web changes retain related Vitest selection alongside standalone Playwright and proxy inputs', () => {
  const selected = selectTests('pull_request', event, [
    ...changes,
    { status: 'M', path: 'frontend/src/lib/e2ee/setupController.ts' },
    { status: 'M', path: 'frontend/e2e/layout.spec.ts' },
    { status: 'M', path: 'infra/proxy/routes.yaml' },
  ]);
  assert.equal(selected.mode, 'related');
  assert.deepEqual(selected.files, ['src/lib/time.ts', 'src/lib/e2ee/setupController.ts']);
});

test('Storybook settings broaden VRT and Storybook without expanding unit or browser', () => {
  const mixed = [...changes, { status: 'M', path: 'frontend/.storybook/vitest.setup.ts' }];
  for (const project of ['unit', 'browser']) {
    assert.equal(selectTests('pull_request', event, mixed, project).mode, 'related');
  }
  for (const project of ['vrt', 'storybook']) {
    assert.equal(selectTests('pull_request', event, mixed, project).mode, 'full');
  }
});

test('shared fixtures remain inputs to Vitest even outside src', () => {
  for (const [project, path] of [
    ['unit', 'frontend/.storybook/fixtures/sample.eml'],
    ['unit', 'frontend/.storybook/fixtures.ts'],
    ['browser', 'frontend/.storybook/fixtures.ts'],
    ['browser', 'frontend/.storybook/fixtures/sample.eml'],
    ['unit', 'frontend/e2e/mock-idp.ts'],
  ]) {
    assert.equal(selectTests('pull_request', event, [...changes, { status: 'M', path }], project).mode, 'full');
  }
});

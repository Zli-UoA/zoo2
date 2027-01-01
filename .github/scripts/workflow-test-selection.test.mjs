import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { test } from 'node:test';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUDGET_WORKFLOWS, pathMatcher, pullRequestPaths, PR_WORKFLOWS, selectMergeQueue, selectWorkflows, WORKFLOWS } from './merge-queue-changes.mjs';
import { selectAppleTests, unchangedFlakeExpression } from './apple-test-selection.mjs';
import { aggregateChecks, expectedWorkflows } from './automerge-gate.mjs';
import { cargoCommands } from './backend-e2e-selection.mjs';
import { selectPrPlans, selectWorkflowPlan } from './test-selection.mjs';
import { workflowChanges } from './test-selection-diff.mjs';
import { changedSections, jobClosure, workflowJobs, restrictWorkflow } from './workflow-test-selection.mjs';

const source = `name: CI
on:
  pull_request:
jobs:
  runner:
    uses: ./runner.yaml
  test-selection:
    uses: ./selection.yaml
  check:
    needs: [runner, test-selection]
    runs-on: ubuntu-latest
    env:
      DEBUG: full
  deploy-image:
    needs: [runner, test-selection]
    runs-on: ubuntu-latest
  e2e:
    needs: [runner, test-selection]
    runs-on: ubuntu-latest
`;

test('a changed consumer selects prerequisites without selecting unrelated consumers', () => {
  const after = source.replace('DEBUG: full', 'DEBUG: line-tables-only');
  const line = source.split('\n').findIndex(s => s.includes('DEBUG:')) + 1;
  const changed = changedSections(source, after, `@@ -${line} +${line} @@`);
  assert.deepEqual([...changed], ['check']);
  assert.deepEqual([...jobClosure(after, changed)].sort(), ['check', 'runner', 'test-selection']);
  assert.deepEqual([...jobClosure(source, new Set(['runner']))].sort(), ['check', 'deploy-image', 'e2e', 'runner', 'test-selection']);
});

test('global settings, structural job changes and unknown diffs retain all jobs', () => {
  assert.equal(changedSections(source, source.replace('name: CI', 'name: New'), '@@ -1 +1 @@'), null);
  assert.equal(changedSections(source, source.replace('  check:', '  renamed:'), '@@ -9 +9 @@'), null);
  assert.equal(changedSections(source, source + 'env:\n  X: 1\n', '@@ -19,0 +20,2 @@'), null);
  assert.equal(changedSections(source, source + '# root comment\n', 'binary diff'), null);
  assert.equal(jobClosure(source, new Set(['missing'])), null);
});

test('removed backend/proxy cache sections do not select an unchanged frontend cache', () => {
  const before = 'services:\n  backend:\n    build: backend\n  proxy:\n    build: proxy\n  frontend:\n    build: frontend\n';
  const after = 'services:\n  frontend:\n    build: frontend\n';
  assert.deepEqual([...changedSections(before, after, '@@ -2,4 +1,0 @@', 'services')], ['backend', 'proxy']);
});

test('CI-only changes are narrowed per workflow; application changes never use this shortcut', () => {
  const path = '.github/workflows/ci-backend.yaml';
  const after = source.replace('DEBUG: full', 'DEBUG: line-tables-only');
  const line = source.split('\n').findIndex(s => s.includes('DEBUG:')) + 1;
  const git = (command, args) => args[0] === 'show' ? (args[1].startsWith('HEAD:') ? after : source) : `@@ -${line} +${line} @@`;
  const jobs = workflowJobs('ci-backend', [{ status: 'M', path }], { base: 'a'.repeat(40), git });
  assert.deepEqual([...jobs].sort(), ['check', 'runner', 'test-selection']);
  const selected = restrictWorkflow({ backend: {} }, 'ci-backend', jobs);
  assert.equal(selected.backend.check, true);
  assert.equal(selected.backend.deploy, false);
  assert.equal(selected.backend.run, false);
  assert.equal(workflowJobs('ci-backend', [{ status: 'M', path: 'backend/src/lib.rs' }]), null);
  assert.equal(workflowJobs('ci-backend', [{ status: 'D', path }]), null);
});

test('frontend proxy-only edits need no Wasm', () => {
  const plan = restrictWorkflow({ frontend: {} }, 'ci-frontend', new Set(['proxy', 'runner', 'test-selection']));
  assert.equal(plan.frontend.proxy, true);
  assert.equal(plan.frontend.browser, false);
  assert.equal(plan.frontend.storybook, false);
  assert.deepEqual(plan.frontendBuild, { check: false, build: false, wasm: false });
  const storybookOnly = restrictWorkflow({ frontend: {} }, 'ci-frontend', new Set(['storybook-test', 'crypto-wasm', 'test-selection']));
  assert.equal(storybookOnly.frontend.storybook, true);
  assert.equal(storybookOnly.frontend.catalog, true);
  assert.equal(storybookOnly.frontend.browser, false);
  assert.equal(storybookOnly.frontend.offline, false);
  const migrationsOnly = restrictWorkflow({ backend: {} }, 'ci-backend', new Set(['validate-migrations', 'runner', 'test-selection']));
  assert.equal(migrationsOnly.backend.migrations, true);
  assert.equal(migrationsOnly.backend.run, false);
  assert.equal(migrationsOnly.backend.check, false);
});

test('needs parses its entire multiline block, including comments and later entries', () => {
  const multiline = source.replaceAll('needs: [runner, test-selection]', 'needs:\n      - runner\n      # selection output\n      - test-selection');
  assert.deepEqual([...jobClosure(multiline, new Set(['test-selection']))].sort(), ['check', 'deploy-image', 'e2e', 'runner', 'test-selection']);
  assert.equal(jobClosure(multiline.replace('      - test-selection', '      unexpected: test-selection'), new Set(['runner'])), null);
  assert.equal(jobClosure(multiline.replace('      - test-selection', '      - *unknown'), new Set(['runner'])), null);
});

test('expensive checks run on PRs and remain wired into the merge queue gate', () => {
  const readWorkflow = name => readFileSync(new URL(`../workflows/${name}.yaml`, import.meta.url), 'utf8');
  const queue = readWorkflow('merge-queue');
  const deferred = {
    'ci-backend': ['deploy-image'],
    'ci-frontend-auth-e2e': ['crypto-wasm'],
    'ci-frontend-e2ee-e2e': ['crypto-wasm'],
    'ci-android': ['android'],
    'ci-sfu-bridge': ['test'],
    'ci-desktop-tauri': ['check', 'macos', 'windows'],
    'ci-rpc': ['schema'],
    'ci-ios': ['check', 'capture', 'unit'],
    'ci-home-query-budget': ['query-budget'],
    'ci-components-query-budget': ['query-budget'],
    'ci-phone-query-budget': ['query-budget'],
    'ci-search-query-budget': ['query-budget'],
    'ci-read-state-worker-budget': ['query-budget'],
  };
  for (const [workflow, jobs] of Object.entries(deferred)) {
    const source = readWorkflow(workflow);
    const selected = selectWorkflows([`.github/workflows/${workflow}.yaml`], readWorkflow);
    assert.equal(selected[workflow], true, workflow);
    assert.ok(queue.includes(`uses: ./.github/workflows/${workflow}.yaml`), workflow);
    assert.ok(queue.split('  all-passed:\n')[1].includes(`      - ${workflow}\n`), workflow);

    const blocks = source.split(/^jobs:\n/m)[1].split(/^  (?=[\w-]+:)/m);
    for (const job of jobs) {
      const block = blocks.find(block => block.startsWith(`${job}:\n`));
      assert.ok(block, `${workflow}/${job}`);
      assert.doesNotMatch(block.match(/^    if: [^\n]*(?:\n {6}[^\n]*)*/m)?.[0] ?? '', /github\.event_name != 'pull_request'/);
    }
  }
});

test('a shared ZAP Bridge edit alone triggers Android on PR and push', () => {
  const source = readFileSync(new URL('../workflows/ci-android.yaml', import.meta.url), 'utf8');
  for (const event of ['pull_request', 'push']) {
    const paths = pullRequestPaths(source, event);
    assert.ok(paths.length > 0);
    assert.ok(pathMatcher(paths)('ios/Sources/Resources/zap-bridge.js'));
  }
});

test('iOS PR, merge queue and main triggers include every selected macOS job input', () => {
  const readWorkflow = name => readFileSync(new URL(`../workflows/${name}.yaml`, import.meta.url), 'utf8');
  const source = readWorkflow('ci-ios');
  const definition = [{ path: 'ci-ios.yaml', source }];
  const mainTrigger = pathMatcher(pullRequestPaths(source, 'push'));
  assert.deepEqual(pullRequestPaths(source), [], 'PR image refresh runs on Android-only updates too');
  for (const path of ['crates/zoo-crypto/src/backup.rs', 'ios/Tests/HomeTests.swift', 'ios/Info.plist',
    'ios/UITests/ScreenCaptureUITests.swift', '.github/scripts/ci-changes.mjs',
    '.github/scripts/workflow-test-selection.mjs', '.github/workflows/select-apple-tests.yaml']) {
    assert.deepEqual(expectedWorkflows([path], definition), ['ci-ios.yaml'], path);
    assert.equal(selectWorkflows([path], readWorkflow)['ci-ios'], true, path);
    assert.ok(mainTrigger(path), path);
  }
  const unit = source.split('\n  unit:\n')[1];
  assert.match(unit, /\.unit && \(!fromJSON\(needs\.test-selection\.outputs\.plan\)\.capture \|\| fromJSON\(needs\.test-selection\.outputs\.plan\)\.standaloneUnit\)/);
  assert.match(source, /\.unit && !fromJSON\(needs\.test-selection\.outputs\.plan\)\.standaloneUnit \}\}\n +run: &simulator-unit \|\n[^]*?-only-testing:ZooTests\s/);
  assert.match(unit, /run: \*simulator-unit/);
  assert.doesNotMatch(unit, /ScreenCaptureUITests|upload-artifact/);
  const marker = source.split('\n  capture-skipped:\n')[1].split('\n  check:\n')[0];
  assert.match(marker, /if: github\.event_name == 'pull_request' && !fromJSON\(needs\.test-selection\.outputs\.plan\)\.capture/);
  assert.match(marker, /name: zoo-ios-captures-skipped-\$\{\{ github\.run_attempt \}\}/);
});

test('PR gate and merge queue respect platform ownership and the iOS PR refresh', () => {
  const readWorkflow = name => readFileSync(new URL(`../workflows/${name}.yaml`, import.meta.url), 'utf8');
  const definitions = [...WORKFLOWS, 'pr-ci'].map(name => ({ path: `${name}.yaml`, source: readWorkflow(name) }));
  const scenarios = [
    ['frontend-compose/androidApp/src/main/App.kt', ['ci-android']],
    ['crates/zoo-crypto-ffi/src/lib.rs', ['ci-android', 'ci-ios']],
    ['ios/Sources/Resources/zap-bridge.js', ['ci-android', 'ci-ios']],
    ['ios/Sources/App/ZooApp.swift', ['ci-ios']],
    ['ios/README.md', []],
    ['frontend/src/media-preview-entry.tsx', ['ci-android']],
    ['frontend/src/lib/call/sfu/sfu.test.ts', ['ci-android', 'ci-frontend']],
    ['frontend/src/components/desktop/PreviewDownloadButton.tsx', ['ci-android', 'ci-frontend', 'ci-frontend-auth-e2e']],
    ['frontend/src/android-phone/video.browser.test.ts', ['ci-android']],
    ['frontend/src/components/ui/Button.stories.tsx', ['ci-frontend']],
    ['frontend/src/components/ui/Button.browser.test.tsx', ['ci-frontend']],
    ['frontend/.storybook/coverage.json', ['ci-frontend']],
    ['frontend/src/components/ui/Button.tsx', ['ci-android', 'ci-frontend', 'ci-frontend-auth-e2e']],
    ['frontend/scripts/media-preview-bundle.test.mjs', ['ci-android']],
    ['frontend/e2e/oidc.spec.ts', ['ci-frontend-auth-e2e']],
    ['frontend/e2e/e2ee.spec.ts', ['ci-frontend-e2ee-e2e']],
    ['backend/tests/apns_test.rs', ['ci-backend']],
    ['backend/tests/home_scale_test.rs', ['ci-backend', 'ci-home-query-budget']],
    ['infra/db/erd.sh', ['ci-db-erd']],
    ['infra/db/compare-phone-work.py', ['ci-phone-query-budget']],
    ['infra/db/compare-search-work.py', ['ci-search-query-budget']],
    ['sdk/src/e2ee.ts', ['ci-github-bot']],
    ['sdk/src/index.ts', ['ci-frontend-auth-e2e', 'ci-github-bot', 'ci-mcp']],
    ['sfu-bridge/go.mod', ['ci-sfu-bridge']],
    ['docs/app-events.schema.json', ['ci-backend', 'ci-zoo-app-sdk']],
    ['client-types/src/mfm.rs', ['ci-backend', 'ci-desktop-tauri', 'ci-nsh', 'ci-tui']],
    ['nsh/src/updater.ts', ['ci-nsh']],
    ['nsh/nsh.json', ['ci-nsh']],
    ['apps/mcp/src/http.ts', ['ci-frontend-auth-e2e', 'ci-mcp']],
  ];
  for (const [path, expected] of scenarios) {
    const actual = Object.entries(selectWorkflows([path], readWorkflow)).filter(([, selected]) => selected).map(([name]) => name);
    assert.deepEqual(actual.sort(), expected, path);
    assert.deepEqual(expectedWorkflows([path], definitions).sort(),
      [...expected.filter(name => ![...PR_WORKFLOWS, ...BUDGET_WORKFLOWS].includes(name)).map(name => `${name}.yaml`),
        'pr-ci.yaml'].sort(), path);
  }
  const cargo = selectWorkflows(['.cargo/config.toml'], readWorkflow);
  for (const key of ['ci-android', 'ci-ios', 'ci-tui', 'ci-desktop-tauri', 'ci-crypto', 'ci-frontend',
    'ci-frontend-auth-e2e', 'ci-frontend-e2ee-e2e', 'ci-backend', 'ci-zoobot', 'ci-zoo-app-sdk', 'ci-github-bot']) {
    assert.ok(cargo[key], key);
  }
  for (const status of ['A', 'M']) {
    const changes = [{ status, path: '.cargo/config.toml' }];
    const pr = selectPrPlans(changes);
    assert.deepEqual(pr['ci-github-bot'].bots, { bot: false, image: false, sdk: true });
    assert.equal(pr['ci-tui']?.clients.tui, true);
    assert.equal(selectWorkflowPlan('merge_group', 'ci-tui', changes).clients.tui, true);
  }
  const schema = selectPrPlans([{ status: 'M', path: 'docs/app-events.schema.json' }]);
  assert.deepEqual(schema['ci-backend'].backend.targets, ['app_event_sources_test']);
  const selected = selectWorkflows(['frontend/src/lib/sip/controller.ts', 'frontend/src/lib/call/audio-media.browser.test.ts'], readWorkflow);
  assert.equal(selected['ci-frontend'], true);
  assert.equal(selected['ci-android'], false);
  assert.equal(selectWorkflows(['infra/db/schema.sql'], readWorkflow)['ci-components-query-budget'], true);
});

test('Zoobot exercises the live backend readiness, setup and message routes on PR, queue and main', () => {
  const read = name => readFileSync(new URL('../workflows/' + name + '.yaml', import.meta.url), 'utf8');
  const source = read('ci-zoobot');
  for (const route of ['users', 'channels', 'messages', 'health']) {
    const path = `backend/src/routes/${route}.rs`;
    for (const event of ['pull_request', 'push']) {
      assert.ok(pathMatcher(pullRequestPaths(source, event))(path), `${event}: ${path}`);
    }
    assert.ok(selectWorkflows([path], read)['ci-zoobot'], path);
  }
});

test('MCP validation is required in the merge queue when MCP or its SDK changes', () => {
  const workflow = readFileSync(new URL('../workflows/ci-mcp.yaml', import.meta.url), 'utf8');
  const queue = readFileSync(new URL('../workflows/merge-queue.yaml', import.meta.url), 'utf8');
  const runner = '.github/workflows/select-runner.yaml';
  assert.ok(pathMatcher(pullRequestPaths(workflow, 'pull_request'))(runner));
  assert.equal(pathMatcher(pullRequestPaths(workflow, 'push'))(runner), false);
  assert.match(workflow, /^  workflow_call:$/m);
  assert.match(queue, /ci-mcp: \$\{\{ steps\.match\.outputs\.ci-mcp \}\}/);
  const call = queue.split('  ci-mcp:\n')[1].split(/^  [\w-]+:\s*$/m)[0];
  assert.match(call, /if: needs\.changes\.outputs\.ci-mcp == 'true'/);
  assert.match(call, /uses: \.\/\.github\/workflows\/ci-mcp.yaml/);
  assert.match(queue.split('  all-passed:\n')[1], /^      - ci-mcp$/m);
});

test('a mixed platform diff retains only relevant files for per-workflow selection', () => {
  const web = { status: 'M', path: 'frontend/src/components/Button.tsx' };
  const android = { status: 'D', path: 'frontend/src/media-preview-entry.tsx' };
  assert.deepEqual(workflowChanges('ci-frontend', [android, web]), [web]);
  assert.deepEqual(workflowChanges('ci-android', [android, web]), [android]);
});

test('ordered path exclusions support nested and top-level matches and re-inclusion', () => {
  const matches = pathMatcher(['frontend/**', '!frontend/**/*.test.ts', 'frontend/keep.test.ts']);
  assert.equal(matches('frontend/unit.test.ts'), false);
  assert.equal(matches('frontend/src/unit.test.ts'), false);
  assert.equal(matches('frontend/keep.test.ts'), true);
  assert.equal(matches('frontend/src/unit.ts'), true);
});

test('one PR plan covers all required callers, including when the diff cannot be read', () => {
  const workflow = name => readFileSync(new URL(`../workflows/${name}.yaml`, import.meta.url), 'utf8');
  const orchestrator = workflow('pr-ci');
  for (const name of PR_WORKFLOWS) {
    assert.ok(orchestrator.includes(`uses: ./.github/workflows/${name}.yaml`), name);
    assert.ok(orchestrator.includes(`test-plan: \${{ toJSON(fromJSON(needs.plan.outputs.plan)['${name}']) }}`), name);
    assert.match(workflow(name), /test-selection:\n    if: inputs.test-plan == ''/, name);
  }
  const change = path => ({ status: 'M', path });
  const mixed = selectPrPlans([change('frontend/src/components/Button.tsx'), change('backend/tests/apns_test.rs')]);
  assert.deepEqual(Object.keys(mixed), ['ci-backend', 'ci-frontend']);
  assert.deepEqual(mixed['ci-backend'].backend.targets, ['apns_test']);
  assert.equal(mixed['ci-frontend'].frontend.container, false);
  assert.ok(mixed['ci-frontend'].frontend.browser);
  assert.deepEqual(selectPrPlans([change('frontend/README.md'), change('frontend-compose/androidApp/App.kt')]), {});
  assert.deepEqual(Object.keys(selectPrPlans(undefined)), [...PR_WORKFLOWS, ...BUDGET_WORKFLOWS]);
});

test('a test cleanup with the Storybook inventory keeps the owning suite and catalog audit', () => {
  const inventory = { status: 'M', path: 'frontend/.storybook/coverage.json' };
  for (const [path, suite] of [
    ['frontend/src/lib/i18n/locale.test.ts', 'unit'],
    ['frontend/src/components/ui/image-preview.browser.test.tsx', 'browser'],
  ]) {
    const changes = [inventory, { status: 'D', path }];
    const plans = selectPrPlans(changes);
    assert.deepEqual(Object.keys(plans), ['ci-frontend']);
    const { frontend, frontendBuild } = plans['ci-frontend'];
    assert.deepEqual(Object.keys(frontend).filter(key => frontend[key]), [suite]);
    assert.ok(frontendBuild.check && frontendBuild.wasm && !frontendBuild.build);
    const mixed = [...changes, { status: 'A', path: 'frontend/src/components/ui/Button.stories.tsx' }];
    assert.ok(selectPrPlans(mixed)['ci-frontend'].frontend.storybook);
  }
});

test('the existing merge gate subscription receives the required PR workflow result', () => {
  const workflow = name => readFileSync(new URL(`../workflows/${name}.yaml`, import.meta.url), 'utf8');
  const source = workflow('pr-ci');
  const workflowName = source.match(/^name: (.*)$/m)[1];
  assert.match(workflow('automerge-gate'), new RegExp(`      - "${workflowName}"`));
  const expected = expectedWorkflows([], [{ path: 'pr-ci.yaml', source }]);
  assert.deepEqual(expected, ['pr-ci.yaml']);
  assert.equal(aggregateChecks([], [], expected).state, 'pending');
  const run = { id: 1, event: 'pull_request', path: '.github/workflows/pr-ci.yaml', status: 'completed', check_suite_id: 1 };
  assert.equal(aggregateChecks([], [{ ...run, conclusion: 'failure' }], expected).state, 'failure');
  assert.equal(aggregateChecks([], [{ ...run, conclusion: 'success' }], expected).state, 'success');
});

test('dedicated OIDC and E2EE specs still get the Web type check on PRs', () => {
  for (const path of ['e2e/oidc.spec.ts', 'e2e/e2ee.spec.ts', 'playwright.oidc.config.ts', 'playwright.e2ee.config.ts']) {
    const change = { status: 'M', path: `frontend/${path}` };
    assert.equal(selectPrPlans([change])['ci-frontend'].frontendBuild.check, true);
    assert.deepEqual(workflowChanges('ci-frontend', [change], 'merge_group'), []);
  }
});

test('PR runs the shared Rust and cross-stack regression checks without a merge queue', () => {
  const changed = path => ({ status: 'M', path });
  const backend = selectPrPlans([changed('backend/src/db.rs')])['ci-backend'].backend;
  assert.ok(backend.full && backend.run && backend.deploy);
  assert.ok(selectWorkflowPlan('pull_request', 'ci-frontend-auth-e2e', [changed('backend/src/db.rs')]).frontend.auth);
  assert.ok(selectWorkflowPlan('pull_request', 'ci-frontend-e2ee-e2e', [changed('frontend/src/lib/e2ee/setupController.ts')]).frontend.e2ee);
});

test('visible translation changes reach dedicated E2E jobs before merge', () => {
  const change = { status: 'M', path: 'frontend/src/lib/i18n/locales/ja.json', plainTranslation: true };
  assert.equal(selectWorkflowPlan('pull_request', 'ci-frontend-auth-e2e', [change]).frontend.auth, true);
  assert.equal(selectWorkflowPlan('pull_request', 'ci-frontend-e2ee-e2e', [change]).frontend.e2ee, true);
  assert.deepEqual(workflowChanges('ci-frontend-e2ee-e2e', [change], 'merge_group'), []);
  const readWorkflow = name => readFileSync(new URL(`../workflows/${name}.yaml`, import.meta.url), 'utf8');
  assert.equal(selectWorkflows([change.path], readWorkflow)['ci-frontend-e2ee-e2e'], false);
});

test('isolated Web harnesses skip OIDC and keep their owning projects in the queue', () => {
  for (const [path, projects] of [
    ['frontend/e2e/fixtures/layout.tsx', ['layout']],
    ['frontend/.storybook/main.ts', ['vrt', 'storybook', 'catalog']],
  ]) {
    const changes = [{ status: 'M', path }];
    for (const event of ['pull_request', 'merge_group']) {
      assert.deepEqual(workflowChanges('ci-frontend-auth-e2e', changes, event), []);
      const { frontend } = selectWorkflowPlan(event, 'ci-frontend', changes);
      assert.deepEqual(Object.keys(frontend).filter(key => frontend[key]), projects);
    }
  }
});

test('client checks follow native and script consumers across both plan entry points', () => {
  const shared = selectPrPlans([{ status: 'M', path: 'client-types/src/mfm.rs' }]);
  assert.deepEqual(shared['ci-backend'].backend.targets, ['apps_test']);
  assert.ok(shared['ci-tui'].clients.types && shared['ci-tui'].clients.core);
  const core = [{ status: 'M', path: 'client-core/src/lib.rs' }];
  const script = [{ status: 'M', path: 'desktop-tauri/scripts/build-macos.test.mjs' }];
  for (const clients of [selectPrPlans(core)['ci-tui'].clients, selectWorkflowPlan('merge_group', 'ci-tui', core).clients]) {
    assert.deepEqual(clients, { tui: true, components: false, types: false, core: true });
  }
  for (const event of ['pull_request', 'merge_group', 'push']) {
    const desktop = changes => selectAppleTests('ci-desktop-tauri', event, changes);
    assert.deepEqual(desktop(script), { check: true, macos: false, windows: false });
    assert.deepEqual(desktop([...core, ...script]), { check: true, macos: true, windows: true });
  }
});

test('Tauri narrows a Linux job edit mixed with backend code and keeps all OSes for shared code', () => {
  const path = '.github/workflows/ci-desktop-tauri.yaml';
  const before = readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
  const setting = '      CARGO_PROFILE_DEV_DEBUG: line-tables-only';
  const line = before.split('\n').indexOf(setting) + 1;
  assert.ok(line > 0);
  const after = before.replace(setting, '      CARGO_PROFILE_DEV_DEBUG: full');
  const git = (_, args) => args[0] === 'show' ? (args[1].startsWith('HEAD:') ? after : before) : `@@ -${line} +${line} @@`;
  const options = { base: 'a'.repeat(40), git };
  for (const event of ['pull_request', 'merge_group', 'push']) {
    const select = file => selectAppleTests('ci-desktop-tauri', event,
      [path, file].map(path => ({ status: 'M', path })), options);
    assert.deepEqual(select('backend/src/lib.rs'), { check: true, macos: false, windows: false });
    assert.deepEqual(select('client-core/src/lib.rs'), { check: true, macos: true, windows: true });
  }
});

test('Android module changes from #1283 and launch changes from #1284 allocate no Apple runners', () => {
  const read = name => readFileSync(new URL(`../workflows/${name}.yaml`, import.meta.url), 'utf8');
  const paths1283 = [
    '.github/scripts/android-test-selection.mjs', '.github/scripts/test-selection.mjs',
    '.github/scripts/test-selection.test.mjs', '.github/workflows/ci-android.yaml',
    '.github/workflows/ci-rpc.yaml', '.github/workflows/select-tests.yaml', 'flake.nix',
    'buf.gen.yaml', 'scripts/rpc-check.sh',
    'frontend-compose/data/auth/src/main/proto-generated/jp/zli/zoo/rpc/session/v1/SessionServiceClient.kt',
  ];
  const paths1284 = [
    'frontend-compose/androidApp/src/main/kotlin/zoo/android/StartupInputStore.kt',
    'frontend-compose/src/commonMain/kotlin/zoo/Repository.kt',
    'frontend/src/lib/i18n/locales/ja.json',
  ];
  const before = '  # crates/zoo-crypto-ffi の ANDROID_TARGETS（frontend-compose/build.gradle.kts）と同じ。\n';
  const after = '  # frontend-compose/core/crypto/build.gradle.kts の cryptoAbis に対応する Rust ターゲット。\n';
  const unchangedFlake = unchangedFlakeExpression({ before, after }, () => '{}');
  assert.equal(unchangedFlake, true);
  const definitions = ['ci-ios', 'ci-desktop-tauri', 'ci-rpc', 'ci-android'].map(name =>
    ({ path: `${name}.yaml`, source: read(name) }));
  assert.deepEqual(expectedWorkflows(paths1283, definitions), ['ci-ios.yaml', 'ci-rpc.yaml', 'ci-android.yaml']);
  assert.deepEqual(expectedWorkflows(paths1284, definitions), ['ci-android.yaml']);
  for (const event of ['pull_request', 'merge_group', 'push']) {
    for (const paths of [paths1283, paths1284]) {
      const changes = paths.map(path => ({ status: 'M', path }));
      assert.deepEqual(selectAppleTests('ci-ios', event, changes, { unchangedFlake }),
        { check: false, capture: false, unit: false, standaloneUnit: false });
      assert.deepEqual(selectAppleTests('ci-desktop-tauri', event, changes),
        { check: false, macos: false, windows: false });
    }
  }
});

test('a change to the shared git diff reader selects its CI consumers', () => {
  const read = name => readFileSync(new URL(`../workflows/${name}.yaml`, import.meta.url), 'utf8');
  const path = '.github/scripts/ci-changes.mjs';
  const plan = selectPrPlans([{ status: 'M', path }]);
  assert.equal(plan['ci-backend']?.backend.full, true);
  assert.equal(plan['ci-frontend']?.frontendBuild.build, true);
  assert.equal(plan['ci-tui']?.clients.tui, true);
  assert.equal(plan['ci-github-bot']?.bots.bot, true);
  for (const workflow of BUDGET_WORKFLOWS) assert.equal(plan[workflow], true, workflow);
  for (const workflow of ['ci-android', 'ci-frontend-auth-e2e', 'ci-frontend-e2ee-e2e']) {
    assert.ok(pathMatcher(pullRequestPaths(read(workflow)))(path), workflow);
    assert.ok(pathMatcher(pullRequestPaths(read(workflow), 'push'))(path), workflow);
  }
});

test('changing any tracked RPC binding directory alone runs schema verification', () => {
  const read = name => readFileSync(new URL(`../workflows/${name}.yaml`, import.meta.url), 'utf8');
  const config = readFileSync(new URL('../../buf.gen.yaml', import.meta.url), 'utf8');
  const check = readFileSync(new URL('../../scripts/rpc-check.sh', import.meta.url), 'utf8');
  const generated = new Set([...config.matchAll(/^    out: (\S+)$/gm)].map(([, dir]) =>
    dir.replace(/\/(?:messages|services)$/, '')));
  const compared = new Set([...check.matchAll(/^    (\S+)(?: \\)?$/gm)].map(([, dir]) => dir));
  assert.ok(generated.size > 0);
  assert.deepEqual(compared, generated);
  for (const dir of generated) {
    const path = `${dir}/generated.txt`;
    assert.deepEqual(expectedWorkflows([path], [{ path: 'ci-rpc.yaml', source: read('ci-rpc') }]), ['ci-rpc.yaml'], dir);
    assert.equal(selectWorkflows([path], read)['ci-rpc'], true, dir);
  }
});

test('unknown Apple inputs keep jobs, including Nix strings that resemble comments', () => {
  const before = "{ x = ''\n  # old\n''; }";
  const after = before.replace('old', 'new');
  const flake = { before, after };
  assert.equal(unchangedFlakeExpression(flake, source => source), false);
  assert.equal(unchangedFlakeExpression(flake, () => { throw new Error('Nix unavailable'); }), false);
  const change = [{ status: 'M', path: 'flake.nix' }];
  assert.deepEqual(selectAppleTests('ci-ios', 'push', change, { unchangedFlake: false }),
    { check: true, capture: true, unit: false, standaloneUnit: false });
  const full = { check: true, macos: true, windows: true };
  assert.deepEqual(selectAppleTests('ci-desktop-tauri', 'merge_group', undefined), full);
  assert.deepEqual(selectAppleTests('ci-desktop-tauri', 'pull_request', [{ status: 'X', path: 'README.md' }]), full);
  assert.deepEqual(selectAppleTests('ci-desktop-tauri', 'workflow_dispatch', change), full);
});

test('merge queue keeps every workflow on a failed, empty or unrecognized diff', () => {
  const read = name => readFileSync(new URL(`../workflows/${name}.yaml`, import.meta.url), 'utf8');
  const base = 'a'.repeat(40);
  for (const failure of ['fetch', 'diff', 'empty', 'unknown']) {
    const git = (_, [command]) => {
      if (command === 'cat-file' || command === failure) throw new Error(command);
      if (command === 'fetch') return '';
      return failure === 'unknown' ? 'X\0README.md\0' : '';
    };
    assert.deepEqual(selectMergeQueue(base, read, git), Object.fromEntries(WORKFLOWS.map(name => [name, true])));
  }
  const git = (_, [command]) => command === 'diff' ? 'M\0backend/src/activitypub/mod.rs\0' : '';
  assert.deepEqual(selectMergeQueue(base, read, git), selectWorkflows(['backend/src/activitypub/mod.rs'], read));
  assert.throws(() => selectMergeQueue(base, () => { throw new Error('invalid workflow'); }, git), /invalid workflow/);
});

// Probe the interpreter independently: a broken selector must not skip its own test.
const hasTomllib = childProcess.spawnSync('python3', ['-c', 'import tomllib'], {
  timeout: 5000, stdio: 'ignore',
}).status === 0;

test('Media source edits retain shared integration checks, and moves retain all packages', () => {
  const media = { status: 'M', path: 'backend/domains/media/src/storage/format.rs' };
  const read = name => readFileSync(new URL('../workflows/' + name + '.yaml', import.meta.url), 'utf8');
  for (const changes of [
    [media],
    [{ status: 'M', path: 'backend/domains/media/src/new_operation.rs' }],
    [{ status: 'D', path: 'backend/src/storage/format.rs' }, { ...media, status: 'A' }],
  ]) {
    const pr = selectPrPlans(changes);
    const queue = selectMergeQueue('a'.repeat(40), read,
      () => changes.map(c => c.status + '\0' + c.path + '\0').join(''));
    assert.ok(queue['ci-backend']);
    for (const plan of [pr, queue]) assert.ok(BUDGET_WORKFLOWS.every(name => plan[name]));
    for (const backend of [pr['ci-backend'].backend, selectWorkflowPlan('merge_group', 'ci-backend', changes).backend]) {
      assert.ok(backend.full && backend.run && backend.emoji);
      if (changes[0] !== media) assert.equal(backend.packages, undefined);
      else if (backend.graph) assert.deepEqual(backend.packages, ['backend', 'citadel-media']);
    }
  }
});

test('a Calls edit retains shared builds and all special DB checks in PRs and the merge queue', () => {
  const path = 'backend/domains/calls/src/sfu_sessions.rs';
  const changes = [{ status: 'M', path }];
  const pr = selectPrPlans(changes);
  const queue = selectMergeQueue('a'.repeat(40),
    name => readFileSync(new URL('../workflows/' + name + '.yaml', import.meta.url), 'utf8'),
    () => 'M\0' + path + '\0');
  const graph = pr['ci-backend'].backend.graph;
  const narrow = hasTomllib && graph && Object.keys(graph).length === 9;
  for (const plan of [pr, queue]) {
    assert.deepEqual(BUDGET_WORKFLOWS.filter(key => plan[key]), narrow ? ['ci-phone-query-budget'] : BUDGET_WORKFLOWS);
  }
  for (const backend of [pr['ci-backend'].backend, selectWorkflowPlan('merge_group', 'ci-backend', changes).backend]) {
    assert.deepEqual(backend.packages, narrow ? ['backend', 'citadel-calls'] : undefined);
    assert.ok(backend.check && backend.deploy && backend.run && backend.emoji);
    assert.equal(backend.full, !narrow);
    if (narrow) {
      const commands = backend.legs.flatMap(leg => cargoCommands(backend, leg, [])).flat();
      for (const target of ['calls_test', 'call_turn_test', 'call_sfu_test', 'activitypub::', 'apps::zap::']) {
        assert.ok(commands.includes(target), target);
      }
    }
    assert.deepEqual(backend.legs, narrow
      ? ['access', 'collab', 'slack-budget', 'slack-replay', 'roles']
      : ['timeline', 'access', 'collab', 'slack', 'slack-budget', 'slack-replay', 'roles']);
  }
  assert.equal(selectWorkflowPlan('push', 'ci-backend', changes).backend.packages, undefined);
});

test('Calls edits union with route and Notify coverage, and unknown files or moves run all checks', t => {
  if (!hasTomllib) return t.skip('Requires tomllib');
  const calls = { status: 'M', path: 'backend/domains/calls/src/phone_sessions.rs' };
  const notify = { status: 'M', path: 'backend/domains/notify/src/notifications.rs' };
  const route = { status: 'M', path: 'backend/src/routes/typing.rs' };
  const read = name => readFileSync(new URL('../workflows/' + name + '.yaml', import.meta.url), 'utf8');
  const queue = changes => selectMergeQueue('a'.repeat(40), read,
    () => changes.map(({ status, path }) => status + '\0' + path + '\0').join(''));
  const changes = [calls, notify, route];
  const pr = selectPrPlans(changes);
  for (const selection of [pr['ci-backend'], selectWorkflowPlan('merge_group', 'ci-backend', changes)]) {
    assert.equal(selection.backend.full, false);
    for (const target of ['sip_test', 'phone_query_budget_test', 'notification_context_test', 'typing_test']) {
      assert.ok(selection.backend.targets.includes(target), target);
    }
  }
  for (const selection of [pr, queue(changes)]) {
    assert.ok(selection['ci-phone-query-budget']);
    assert.ok(selection['ci-read-state-worker-budget']);
  }

  for (const extra of [
    [{ status: 'A', path: 'backend/domains/calls/src/new_operation.rs' }],
    [{ status: 'D', path: 'backend/src/phone_gateway.rs' },
      { status: 'A', path: 'backend/domains/calls/src/phone_gateway.rs' }],
  ]) {
    const mixed = [...changes, ...extra];
    const plan = selectPrPlans(mixed);
    assert.ok(plan['ci-backend'].backend.full);
    assert.equal(plan['ci-backend'].backend.packages, undefined);
    for (const selection of [plan, queue(mixed)]) assert.ok(BUDGET_WORKFLOWS.every(key => selection[key]));
  }
});

test('inbox plans run for fixture and SQL changes on PRs and in the merge queue', t => {
  if (!hasTomllib) return t.skip('Requires tomllib');
  const read = name => readFileSync(new URL('../workflows/' + name + '.yaml', import.meta.url), 'utf8');
  for (const path of [
    'backend/tests/fixtures/inbox_delivery_plans.py',
    'backend/tests/fixtures/read_history.sql',
    'backend/tests/fixtures/read_plans.py',
    'backend/domains/notify/src/insert_channel_notifications.sql',
    'backend/domains/notify/src/push/insert_jobs.sql',
    'backend/domains/notify/src/read_locked.sql',
  ]) {
    const pr = selectPrPlans([{ status: 'M', path }]);
    const queue = selectMergeQueue('a'.repeat(40), read, () => 'M\0' + path + '\0');
    for (const selection of [pr, queue]) assert.ok(selection['ci-read-state-worker-budget'], path);
  }
});

test('transitive consumers contribute packages and their DB budgets', async t => {
  if (!hasTomllib) return t.skip('Requires python3 with tomllib to parse fixture manifests');
  const changes = [{ status: 'M', path: 'backend/domains/calls/src/lib.rs' }];
  const root = mkdtempSync(join(tmpdir(), 'backend-selection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.github/scripts'), { recursive: true });
  for (const file of ['backend-test-selection.mjs', 'backend-test-selection.py']) {
    copyFileSync(new URL(file, import.meta.url), join(root, '.github/scripts', file));
  }
  const domains = ['apps', 'calls', 'core', 'federation', 'media', 'notify', 'slack', 'zap'];
  for (const name of domains) {
    const dir = join(root, 'backend/domains', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Cargo.toml'), `[package]\nname = "citadel-${name}"\n`);
  }
  const manifest = join(root, 'backend/Cargo.toml');
  const layout = members => writeFileSync(manifest, `[workspace]\nmembers = ${JSON.stringify(members)}\n[package]\nname = "backend"\n[dependencies.citadel-calls]\npath = "domains/calls"\n`);
  layout(['domains/*']);
  const add = (name, declaration) => appendFileSync(join(root, 'backend/domains', name, 'Cargo.toml'), '\n' + declaration + '\n');
  add('notify', '[dependencies.citadel-calls]\npath = "../calls"\noptional = true');
  add('apps', '[target.\'cfg(windows)\'.build-dependencies]\nalerts = { package = "citadel-notify", path = "../notify" }');
  const { backendPackages, domainBudgets } = await import(pathToFileURL(join(root, '.github/scripts/backend-test-selection.mjs')));
  const selected = backendPackages(changes);
  assert.deepEqual(selected, ['backend', 'citadel-apps', 'citadel-calls', 'citadel-notify']);
  assert.deepEqual(domainBudgets(changes, selected), new Set([
    'ci-components-query-budget', 'ci-phone-query-budget', 'ci-read-state-worker-budget',
  ]));
  layout(domains.map(name => 'domains/' + name));
  assert.equal(backendPackages(changes), undefined);
  layout(['domains/*']);
  add('core', '[dev-dependencies]\ncitadel-apps = { path = "../apps" }');
  assert.equal(backendPackages(changes), undefined);
});

test('unavailable metadata keeps every domain budget and workspace package', t => {
  t.mock.method(childProcess, 'execFileSync', () => { throw new Error('python unavailable'); });
  const pr = selectPrPlans([{ status: 'M', path: 'backend/domains/calls/src/lib.rs' }]);
  const plan = pr['ci-backend'].backend;
  assert.equal(plan.packages, undefined);
  assert.deepEqual(BUDGET_WORKFLOWS.filter(key => pr[key]), BUDGET_WORKFLOWS);
  const check = childProcess.spawnSync(process.execPath, ['backend-test-selection.mjs'], {
    cwd: import.meta.dirname, env: { BACKEND_PLAN: JSON.stringify(plan), PATH: '' },
  });
  assert.equal(check.status, 0, check.stderr.toString());
});

test('domain inputs union HTTP, fixture and SQL consumers without guessing new module coverage', t => {
  if (!hasTomllib) return t.skip('Requires tomllib');
  const plan = (...paths) => selectPrPlans(paths.map(path => ({ status: 'A', path: 'backend/domains/' + path })));
  const mixed = plan('notify/src/missed_calls.rs', 'calls/tests/fixtures/apns.rs', 'federation/src/queue_due.sql');
  assert.deepEqual(mixed['ci-backend'].backend.packages, ['backend', 'citadel-calls', 'citadel-federation', 'citadel-notify']);
  for (const name of ['calls_test', 'apns_test', 'integrations_status_test', 'worker_claim_test']) {
    assert.ok(mixed['ci-backend'].backend.targets.includes(name), name);
  }
  assert.deepEqual(BUDGET_WORKFLOWS.filter(key => mixed[key]), BUDGET_WORKFLOWS.slice(0, 3));
  const shared = plan('media/src/import.sql', 'slack/src/import.sql', 'apps/src/new/handler.rs');
  assert.equal(shared['ci-backend'].backend.packages, undefined);
  assert.ok(shared['ci-backend'].backend.full);
  assert.ok(BUDGET_WORKFLOWS.every(key => shared[key]));
});

test('Notify and a classified HTTP route retain both sets of integration tests', t => {
  if (!hasTomllib) return t.skip('Requires tomllib');
  const inputs = [
    { status: 'M', path: 'backend/domains/notify/src/notifications.rs' },
    { status: 'M', path: 'backend/src/routes/typing.rs' },
  ];
  const { backend } = selectPrPlans(inputs)['ci-backend'];
  assert.equal(backend.full, false);
  for (const target of ['e2ee_channels_test', 'e2ee_plaintext_features_test', 'typing_test', 'app_event_sources_test']) {
    assert.ok(backend.targets.includes(target), target);
  }
  assert.ok(selectPrPlans([...inputs, { status: 'M', path: 'backend/src/routes/mod.rs' }])['ci-backend'].backend.full);
});

test('Notify worker edits select the roles leg and unknown or renamed files keep all suites', t => {
  if (!hasTomllib) return t.skip('Requires tomllib');
  const worker = { status: 'M', path: 'backend/domains/notify/src/push/worker.rs' };
  const selected = selectPrPlans([worker]);
  const { backend } = selected['ci-backend'];
  assert.deepEqual(backend.packages, ['backend', 'citadel-notify']);
  assert.ok(backend.legs.includes('roles'));
  assert.ok(backend.targets.includes('push_test'));
  assert.ok(selected['ci-phone-query-budget']);
  assert.ok(selected['ci-read-state-worker-budget']);

  for (const change of [
    { ...worker, status: 'D' },
    { status: 'A', path: 'backend/domains/notify/src/push/unknown.rs' },
  ]) {
    const plan = selectPrPlans([worker, change]);
    assert.ok(plan['ci-backend'].backend.full);
    assert.equal(plan['ci-backend'].backend.packages, undefined);
    assert.ok(BUDGET_WORKFLOWS.every(key => plan[key]));
  }
});

test('shared inputs and uncertain ownership cancel domain narrowing', () => {
  const calls = { status: 'M', path: 'backend/domains/calls/src/lib.rs' };
  for (const change of [
    { ...calls, status: 'D' },
    ...['backend/domains/core/src/lib.rs', 'backend/domains/new/src/lib.rs', 'backend/domains/slack/src/unknown.sql',
      'backend/Cargo.toml', 'backend/Cargo.lock', 'backend/build.rs', 'infra/db/schema.sql', 'backend/src/lib.rs',
    ].map(path => ({ status: 'M', path })),
  ]) {
    const pr = selectPrPlans([calls, change]);
    assert.equal(pr['ci-backend'].backend.packages, undefined, change.path);
    assert.deepEqual(BUDGET_WORKFLOWS.filter(key => pr[key]), BUDGET_WORKFLOWS, change.path);
  }
});

test('budget jobs use the same full diff in PR CI and the merge queue', () => {
  const read = name => readFileSync(new URL(`../workflows/${name}.yaml`, import.meta.url), 'utf8');
  const definitions = ['pr-ci', ...BUDGET_WORKFLOWS].map(name => ({ path: `${name}.yaml`, source: read(name) }));
  for (const name of BUDGET_WORKFLOWS) {
    const call = read('pr-ci').split(`  ${name}:\n`)[1].split('\n\n')[0];
    assert.ok(call.includes(`fromJSON(needs.plan.outputs.plan)['${name}'] == true`));
    assert.ok(call.includes(`uses: ./.github/workflows/${name}.yaml`));
    for (const [, target] of read(name).matchAll(/--test (\w+) --no-run/g)) {
      assert.ok(selectPrPlans([{ status: 'M', path: `backend/tests/${target}.rs` }])[name], target);
    }
  }
  const [home, worker, phone, search, components] = BUDGET_WORKFLOWS;
  for (const [files, expected] of [
    [['backend/src/routes/typing.rs'], []],
    [['backend/src/routes/home_page.sql'], [home]],
    [['backend/src/activitypub/mod.rs'], [home]],
    [['backend/domains/federation/src/activitypub/quotes.rs'], BUDGET_WORKFLOWS],
    [['backend/src/apps/events.rs'], BUDGET_WORKFLOWS],
    [['backend/tests/support/spread.rs'], [worker]],
    [['backend/tests/support/apns_kind_budget.rs'], []],
    [['backend/src/routes/threads.rs'], [worker]],
    [['backend/domains/slack/src/claim.sql'], BUDGET_WORKFLOWS],
    [['infra/db/compare-thread-participants-work.py'], [worker]],
    [['backend/src/routes/pbx.rs', 'backend/src/routes/search.rs'], [phone, search]],
    [['backend/src/apps/ui.rs'], [components]],
    [['backend/domains/slack/src/link.rs'], BUDGET_WORKFLOWS],
    [['backend/src/db.rs'], BUDGET_WORKFLOWS],
    [['backend/check_domains.py'], BUDGET_WORKFLOWS],
    [['backend/src/media/emoji_service.rs'], BUDGET_WORKFLOWS],
    [['infra/db/schema.sql'], BUDGET_WORKFLOWS],
    [[...Array.from({ length: 301 }, (_, i) => `docs/${i}.md`), 'infra/db/migrations/new.sql'], BUDGET_WORKFLOWS],
  ]) {
    const queue = selectWorkflows(files, read);
    const pr = selectPrPlans(files.map(path => ({ status: 'D', path })));
    for (const plan of [pr, queue]) assert.deepEqual(BUDGET_WORKFLOWS.filter(key => plan[key]), expected, files.at(-1));
    assert.deepEqual(expectedWorkflows(files, definitions), ['pr-ci.yaml']);
  }
});

test('ERD site inputs require only the combined check on PRs', () => {
  const definitions = ['ci-db-erd.yaml', 'cd-db-erd.yaml'].map(path =>
    ({ path, source: readFileSync(new URL(`../workflows/${path}`, import.meta.url), 'utf8') }));
  for (const file of ['infra/db/schema.sql', 'docs/erd/build.sh', '.github/scripts/erd-publish.test.mjs', '.github/workflows/cd-db-erd.yaml']) {
    assert.deepEqual(expectedWorkflows([file], definitions), ['ci-db-erd.yaml']);
    assert.ok(pathMatcher(pullRequestPaths(definitions[1].source, 'push'))(file));
  }
  assert.match(definitions[0].source, /infra\/db\/erd.sh --check[\s\S]*npm run build/);
});

test('backend route changes outside login and encryption skip both dedicated browser workflows', () => {
  for (const workflow of ['ci-frontend-auth-e2e', 'ci-frontend-e2ee-e2e']) {
    const changes = ['backend/src/routes/pbx.rs', 'backend/src/routes/home_page.sql', 'backend/src/auth.rs']
      .map(path => ({ status: 'M', path }));
    for (const event of ['pull_request', 'merge_group']) {
      assert.deepEqual(workflowChanges(workflow, changes, event), changes.slice(-1));
    }
  }
});

test('Federation edits keep protocol, Home and role checks with a full fallback for uncertain paths', t => {
  if (!hasTomllib) return t.skip('Requires tomllib');
  const file = 'backend/domains/federation/src/activitypub/inbox.rs';
  const read = name => readFileSync(new URL('../workflows/' + name + '.yaml', import.meta.url), 'utf8');
  const select = changes => [
    selectPrPlans(changes),
    {
      ...selectMergeQueue('a'.repeat(40), read,
      () => changes.map(({ status, path }) => status + '\0' + path + '\0').join('')),
      'ci-backend': selectWorkflowPlan('merge_group', 'ci-backend', changes),
    },
  ];
  for (const path of [file, 'backend/domains/federation/src/activitypub/home_local_audience.sql']) {
    for (const plan of select([{ status: 'M', path }])) {
      assert.ok(plan['ci-home-query-budget'], path);
      assert.deepEqual(plan['ci-backend'].backend.packages, ['backend', 'citadel-federation']);
      assert.ok(plan['ci-backend'].backend.legs.includes('roles'), path);
      for (const target of ['activitypub_test', 'home_query_test']) {
        assert.ok(plan['ci-backend'].backend.targets.includes(target), `${path}: ${target}`);
      }
    }
  }
  for (const changes of [
    [{ status: 'A', path: 'backend/domains/federation/src/activitypub/unclassified.rs' }],
    [{ status: 'D', path: 'backend/src/activitypub/inbox.rs' }, { status: 'A', path: file }],
  ]) {
    for (const plan of select(changes)) {
      assert.ok(plan['ci-backend'].backend.full);
      assert.equal(plan['ci-backend'].backend.packages, undefined);
      assert.ok(BUDGET_WORKFLOWS.every(key => plan[key]));
    }
  }
});

test('standalone Federation notification changes select bulk-read storage coverage', t => {
  if (!hasTomllib) return t.skip('Requires tomllib');
  for (const file of ['interactions.rs', 'notification_page.sql']) {
    const path = `backend/domains/federation/src/activitypub/${file}`;
    const changes = [{ status: 'M', path }];
    for (const { backend } of [selectPrPlans(changes)['ci-backend'], selectWorkflowPlan('merge_group', 'ci-backend', changes)]) {
      assert.equal(backend.full, false, path);
      assert.ok(backend.targets.includes('notification_storage_test'), path);
    }
  }
});

test('ZAP selects its consumers and keeps full coverage for unknown and shared inputs', t => {
  if (!hasTomllib) return t.skip('Requires tomllib');
  const zap = { status: 'M', path: 'backend/domains/zap/src/outbound.rs' };
  const read = name => readFileSync(new URL('../workflows/' + name + '.yaml', import.meta.url), 'utf8');
  const queue = changes => selectMergeQueue('a'.repeat(40), read,
    () => changes.map(({ status, path }) => status + '\0' + path + '\0').join(''));
  const select = changes => [selectPrPlans(changes), {
    ...queue(changes),
    'ci-backend': selectWorkflowPlan('merge_group', 'ci-backend', changes),
  }];
  for (const plan of select([zap])) {
    const { backend } = plan['ci-backend'];
    assert.deepEqual(backend.packages, ['backend', 'citadel-zap']);
    assert.ok(backend.legs.includes('roles'));
    assert.ok(backend.targets.includes('apps_test'));
    assert.ok(backend.targets.includes('standard_apps_test'));
    assert.ok(plan['ci-components-query-budget']);
    assert.ok(!plan['ci-home-query-budget']);
  }
  for (const plan of select([zap, { status: 'M', path: 'backend/src/routes/apns.rs' }])) {
    assert.ok(plan['ci-backend'].backend.targets.includes('apns_test'));
    assert.ok(plan['ci-backend'].backend.targets.includes('apps_test'));
    assert.ok(BUDGET_WORKFLOWS.every(key => plan[key]));
  }
  for (const changes of [
    [zap, { status: 'A', path: 'backend/domains/zap/src/unclassified.rs' }],
    [zap, { status: 'M', path: 'backend/src/outbound_http.rs' }],
    [{ ...zap, status: 'A' }, { status: 'D', path: 'backend/domains/zap/src/old_outbound.rs' }],
  ]) {
    for (const plan of select(changes)) {
      assert.ok(plan['ci-backend'].backend.full);
      assert.equal(plan['ci-backend'].backend.packages, undefined);
      assert.ok(BUDGET_WORKFLOWS.every(key => plan[key]));
    }
  }
});

test('both call invite paths select missed-call notification tests', t => {
  if (!hasTomllib) return t.skip('Requires tomllib');
  for (const path of ['backend/src/routes/call_invites.rs', 'backend/domains/calls/src/call_invites.rs']) {
    const { backend } = selectPrPlans([{ status: 'M', path }])['ci-backend'];
    assert.equal(backend.full, false);
    assert.ok(backend.targets.includes('notifications_test'), path);
  }
});

test('migrated Calls phone paths stay outside frontend authentication CI', () => {
  const workflow = readFileSync(new URL('../workflows/ci-frontend-auth-e2e.yaml', import.meta.url), 'utf8');
  for (const event of ['pull_request', 'push']) {
    const matches = pathMatcher(pullRequestPaths(workflow, event));
    for (const module of ['phone_sessions', 'pbx', 'sip', 'phone_gateway']) {
      assert.equal(matches(`backend/domains/calls/src/${module}.rs`), false, event);
    }
    assert.ok(matches('backend/src/auth.rs'));
  }
});

test('moved Apps modules select their consumers and preserve conservative fallbacks', t => {
  if (!hasTomllib) return t.skip('Requires tomllib');
  const apps = { status: 'M', path: 'backend/domains/apps/src/delivery.rs' };
  const calls = { status: 'M', path: 'backend/domains/calls/src/lib.rs' };
  const read = name => readFileSync(new URL('../workflows/' + name + '.yaml', import.meta.url), 'utf8');
  const queue = changes => selectMergeQueue('a'.repeat(40), read,
    () => changes.map(({ status, path }) => status + '\0' + path + '\0').join(''));
  for (const plan of [selectPrPlans([apps, calls]), queue([apps, calls])]) {
    assert.ok(plan['ci-components-query-budget']);
    assert.ok(plan['ci-phone-query-budget']);
    assert.ok(plan['ci-home-query-budget']);
  }
  const { backend } = selectPrPlans([apps, calls])['ci-backend'];
  assert.deepEqual(backend.packages, ['backend', 'citadel-apps', 'citadel-calls']);
  const isolated = selectPrPlans([apps])['ci-backend'].backend;
  assert.ok(isolated.legs.includes('roles'));
  for (const target of ['activitypub_test', 'standard_apps_test', 'app_event_sources_test', 'dispatcher_api_test']) {
    assert.ok(isolated.targets.includes(target), target);
    assert.ok(backend.targets.includes(target), target);
  }
  assert.ok(backend.targets.includes('calls_test'));
  for (const change of [
    { status: 'A', path: 'backend/domains/apps/src/unclassified.rs' },
    { status: 'D', path: 'backend/src/apps/delivery.rs' },
  ]) {
    const plan = selectPrPlans([apps, change]);
    assert.ok(plan['ci-backend'].backend.full);
    assert.equal(plan['ci-backend'].backend.packages, undefined);
    assert.ok(BUDGET_WORKFLOWS.every(name => plan[name] && queue([apps, change])[name]));
  }
});

test('Slack format conversion selects the channel webhook integration test', t => {
  if (!hasTomllib) return t.skip('Requires tomllib');
  const { backend } = selectPrPlans([
    { status: 'M', path: 'backend/domains/slack/src/convert.rs' },
  ])['ci-backend'];
  assert.equal(backend.full, false);
  assert.ok(backend.targets.includes('channel_webhooks_test'));
});

test("Slack claim SQL and mixed domains select replay and the union of consumers", t => {
  if (!hasTomllib) return t.skip("Requires tomllib");
  const claim = { status: "M", path: "backend/domains/slack/src/claim.sql" };
  const calls = { status: "M", path: "backend/domains/calls/src/phone_sessions.rs" };
  const backend = selectPrPlans([claim, calls])["ci-backend"].backend;
  assert.deepEqual(backend.packages, ["backend", "citadel-calls", "citadel-slack"]);
  assert.equal(backend.full, false);
  for (const name of ["worker_claim_test", "slack_sync_test"]) {
    assert.ok(backend.targets.includes(name), name);
  }
  assert.ok(backend.targets.includes("calls_test"));
  assert.ok(backend.legs.includes("slack-budget"));
  assert.ok(backend.legs.includes("slack-replay"));
  for (const change of [
    { status: "A", path: "backend/domains/slack/src/unclassified.rs" },
    { status: "R100", path: claim.path, oldPath: "backend/src/slack/claim.sql" },
  ]) {
    const plan = selectPrPlans([claim, change]);
    assert.ok(plan["ci-backend"].backend.full);
    assert.equal(plan["ci-backend"].backend.packages, undefined);
    assert.ok(BUDGET_WORKFLOWS.every(name => plan[name]));
  }
});

import { selectAndroid } from './android-test-selection.mjs';
import { isAndroidReleaseInput } from './android-release-paths.mjs';
import { selectIos } from './ios-test-selection.mjs';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { classifyTranslationChanges, hasVerifiedPushBase, isFrontendLocale, isFrontendTestInput, isLightweightChange, isPlainTranslationDiff, readChanges, testBaseSha, translationKeyOwner, usesSelectiveTests, validateChangedTranslations, withoutAdditiveTranslations, workflowChanges } from './test-selection-diff.mjs';
import { e2eLegs, routeTestTargets } from './backend-e2e-selection.mjs';
import { backendPackages, domainBudgets, domainTargets, workspaceGraph } from './backend-test-selection.mjs';
import { isVitestInput } from './frontend-test-selection.mjs';
import { fixtureTestChanges, isStorybookVitestInput } from './frontend-test-selection-paths.mjs';
import { playwrightOwners } from './playwright-test-selection.mjs';
import { BUDGET_WORKFLOWS, pathMatcher, PR_WORKFLOWS } from './merge-queue-changes.mjs';
import { selectOtherJobs } from './test-selection-jobs.mjs';
import { workflowJobs, restrictWorkflow } from './workflow-test-selection.mjs';

// Only the viewer's own entry points and smoke test can bypass the APK build.
const standaloneViewerInputs = new Set([
  'frontend/src/media-preview-entry.tsx',
  'frontend/media-preview.html',
  'frontend/vite.media-preview.config.ts',
  'frontend/scripts/media-preview-bundle.test.mjs',
]);

// Among ci-android's Web inputs, these feed the standalone viewer only.
// Keep the phone checks for shared build inputs and unknown paths.
const viewerOnly = pathMatcher([
  'frontend/src/components/ui/**', 'frontend/src/components/i18n/**',
  'frontend/src/components/desktop/PreviewDownloadButton.tsx',
  'frontend/src/components/desktop/DownloadProgressButton.tsx',
  'frontend/src/hooks/useDesktopSave.ts', 'frontend/src/lib/documents/**',
  'frontend/src/lib/attachments.ts', 'frontend/src/lib/api/attachments.ts',
  'frontend/src/lib/abortable.ts', 'frontend/src/lib/config.ts',
  'frontend/src/lib/desktop.ts', 'frontend/src/lib/desktopDownloads.ts',
  'frontend/src/lib/electric/rowTypes.ts', 'frontend/src/lib/electric/schema.ts',
  'frontend/src/lib/emoji/catalogStore.ts', 'frontend/src/lib/imageMetadata.ts',
  'frontend/src/lib/offline/identity.ts', 'frontend/src/lib/offline/readPositions.ts',
  'frontend/src/lib/offline/readStatesCache.ts', 'frontend/src/lib/preview.ts',
  'frontend/src/lib/storage.ts', 'frontend/src/styles.css',
  ...standaloneViewerInputs,
  'frontend/.storybook/fixtures/**',
]);

const suites = ['unit', 'browser', 'vrt', 'storybook', 'pwa', 'avatar', 'offline',
  'i18n', 'layout', 'frontend-selection', 'container', 'proxy', 'auth', 'e2ee', 'catalog'];
const specs = {
  'frontend/e2e/i18n.spec.ts': 'i18n', 'frontend/e2e/layout.spec.ts': 'layout',
  'frontend/e2e/frontend-selection.spec.ts': 'frontend-selection',
  'frontend/e2e/csp.spec.ts': 'container', 'frontend/e2e/oidc.spec.ts': 'auth',
  'frontend/e2e/e2ee.spec.ts': 'e2ee',
  'frontend/scripts/pwa.test.mjs': 'pwa',
  'frontend/scripts/avatar-cache.test.mjs': 'avatar',
  'frontend/scripts/offline-csp.test.mjs': 'offline',
};

export function selectSuites(eventName, changes, plainTranslationDiff = false) {
  const full = reason => ({
    reason, frontend: Object.fromEntries(suites.map(s => [s, true])),
    frontendBuild: { check: true, build: true, wasm: true },
    backend: { full: true, targets: [], legs: e2eLegs({ full: true }), run: true, emoji: true },
  });
  if (plainTranslationDiff && changes?.length) {
    return { ...selectByInput(changes, full), reason: 'only plain text changed in existing translation dictionaries' };
  }
  if (!usesSelectiveTests(eventName)) return full('push and manual runs use all suites by default');
  if (!changes?.length) return full('diff unavailable or empty');
  // Keep the queue's broad application checks. Isolated test harnesses
  // have the same consumers on a candidate commit as on a PR.
  if (eventName === 'pull_request' || changes.every(({ status, path }) =>
    ['A', 'M'].includes(status) && (path.startsWith('frontend/.storybook/') ||
      /^frontend\/src\/.+\.stories\.tsx$/.test(path) ||
      (/^frontend\/(e2e\/|playwright\.)/.test(path) && playwrightOwners(path))))) {
    return selectByInput(changes, full);
  }
  // The proxy test uses mock Node servers, not the application or its Wasm.
  if (changes.every(c => ['A', 'M'].includes(c.status) && /^(infra\/proxy\/|infra\/Dockerfile-proxy-deploy)/.test(c.path))) {
    return {
      reason: 'only proxy build/test dependencies changed',
      frontend: Object.fromEntries(suites.map(s => [s, s === 'proxy'])),
      frontendBuild: { check: false, build: false, wasm: false },
      backend: { full: false, targets: [], legs: [], run: false, emoji: false },
    };
  }
  if (changes.every(c => ['A', 'M'].includes(c.status) && /^(infra\/frontend-(nginx\.conf|entrypoint\.sh)|infra\/csp-hashes\.mjs|infra\/Dockerfile-frontend-deploy[^/]*)$/.test(c.path))) {
    return {
      reason: 'only frontend container dependencies changed',
      frontend: Object.fromEntries(suites.map(s => [s, s === 'container'])),
      frontendBuild: { check: false, build: false, wasm: false },
      backend: { full: false, targets: [], legs: [], run: false, emoji: false },
    };
  }
  const frontend = Object.fromEntries(suites.map(s => [s, false]));
  const targets = [];
  for (const { status, path } of changes) {
    if (!['A', 'M'].includes(status)) return full('deletion, rename or unknown status');
    const backend = /^backend\/tests\/([a-zA-Z0-9_]+_test)\.rs$/.exec(path);
    if (backend) { targets.push(backend[1]); continue; }
    if (specs[path]) { frontend[specs[path]] = true; continue; }
    if (/^frontend\/src\/.+\.vrt\.test\.tsx$/.test(path)) { frontend.vrt = true; continue; }
    if (/^frontend\/src\/.+\.browser\.test\.tsx?$/.test(path)) { frontend.browser = true; continue; }
    if (/^frontend\/src\/.+\.test\.ts$/.test(path)) { frontend.unit = true; continue; }
    // Source, fixtures, shared test helpers and configuration can affect any suite.
    const plan = full('application, shared resources or unrecognized test changed');
    if (changes.every(c => ['A', 'M'].includes(c.status) && c.path.startsWith('backend/tests/'))) {
      plan.frontend = Object.fromEntries(suites.map(s => [s, false]));
      plan.frontendBuild = { check: false, build: false, wasm: false };
    }
    // Ordinary frontend source has no dependency on the proxy's mock servers.
    if (changes.every(c => ['A', 'M'].includes(c.status) && c.path.startsWith('frontend/'))) plan.frontend.proxy = false;
    return plan;
  }
  const unique = [...new Set(targets)].sort();
  return {
    reason: 'only independent test files changed', frontend,
    frontendBuild: { check: true, build: false, wasm: true },
    backend: {
      full: false, targets: unique, run: unique.length > 0,
      legs: e2eLegs({ targets: unique }), emoji: unique.includes('emoji_service_test'),
    },
  };
}

function selectByInput(changes, full) {
  const frontend = Object.fromEntries(suites.map(suite => [suite, false]));
  const frontendBuild = { check: false, build: false, wasm: false };
  const backend = { check: false, deploy: false, full: false, source: false, targets: [], legs: [], run: false, emoji: false };
  const targets = new Set();
  const affected = new Map();
  function enable(path, ...selected) {
    for (const suite of selected) frontend[suite] = true;
    affected.set(path, selected.join(', '));
  }

  for (const change of changes) {
    const { path, status } = change;
    if (isLightweightChange(change) || !isFrontendTestInput(path)) continue;
    const edit = ['A', 'M'].includes(status);
    if (path.startsWith('backend/') || /^(infra\/db\/|crates\/zoo-components\/|docs\/slack-event-coverage\.json$)/.test(path) ||
        path === 'frontend/src/lib/emoji/emoji-kitchen.json') {
      backend.check = true;
      if (!path.startsWith('backend/tests/')) backend.deploy = true;
      const test = /^backend\/tests\/([a-zA-Z0-9_]+_test)\.rs$/.exec(path);
      if (edit && test) targets.add(test[1]);
      else if (edit && Object.hasOwn(routeTestTargets, path)) {
        backend.source = true;
        for (const target of routeTestTargets[path]) targets.add(target);
      } else backend.full = true;
      affected.set(path, backend.full ? 'backend shared inputs' : 'backend integration targets');
      if (path !== 'frontend/src/lib/emoji/emoji-kitchen.json') continue;
    }

    if (/^infra\/(Dockerfile-(backend|migrate)-deploy[^/]*|compose\.stack[^/]*\.yaml)$/.test(path)) {
      backend.deploy = true;
      if (!path.startsWith('infra/compose.stack')) continue;
    }
    if (/^infra\/(proxy\/|Dockerfile-proxy-deploy)/.test(path)) {
      enable(path, 'proxy');
    } else if (/^infra\/(frontend-(nginx\.conf|entrypoint\.sh)|csp-hashes\.mjs|Dockerfile-frontend-deploy[^/]*|compose\.stack[^/]*\.yaml)$/.test(path)) {
      const selected = ['container'];
      if (path.startsWith('infra/compose.stack')) selected.push('proxy');
      if (path === 'infra/frontend-nginx.conf') selected.push('offline');
      enable(path, ...selected);
    } else if (isFrontendLocale(path) && change.plainTranslation) {
      enable(path, 'unit', 'browser', 'vrt', 'storybook', 'i18n', 'layout');
    } else if (Object.hasOwn(specs, path)) {
      if (/\.tsx?$/.test(path)) frontendBuild.check = true;
      enable(path, specs[path]);
    } else if (/^frontend\/playwright[^/]*\.config\.ts$|^frontend\/e2e\//.test(path)) {
      if (/\.tsx?$/.test(path)) frontendBuild.check = true;
      if (path === 'frontend/e2e/mock-idp.ts') frontend.unit = true;
      const owners = playwrightOwners(path) ?? ['i18n', 'layout', 'frontend-selection', 'csp', 'oidc', 'e2ee'];
      enable(path, ...owners.map(suite => suite === 'csp' ? 'container' : suite === 'oidc' ? 'auth' : suite));
    } else if (path.startsWith('frontend/')) {
      // Vitest owns these entry points by suffix. A deleted test runs its
      // entire project (readChanges emits both sides of a rename).
      const test = ['A', 'M', 'D'].includes(status) && path.startsWith('frontend/src/');
      if (test && /\.vrt\.test\.tsx$/.test(path)) enable(path, 'vrt');
      else if (test && /\.browser\.test\.tsx?$/.test(path)) enable(path, 'browser');
      else if (test && /\.test\.ts$/.test(path)) enable(path, 'unit');
      else if (path === 'frontend/.storybook/coverage.json') {
        // The inventory is read by check:storybook, not by the Storybook runtime.
        frontendBuild.check = true;
      } else if (path.startsWith('frontend/.storybook/')) {
        const selected = ['vrt', 'storybook', 'catalog'];
        for (const project of ['unit', 'browser']) {
          if (isStorybookVitestInput(path, project)) selected.push(project);
        }
        enable(path, ...selected);
      } else if (/\.stories\.[^/]+$/.test(path)) {
        enable(path, 'vrt', 'storybook', 'catalog');
      } else {
        frontendBuild.build = true;
        const selected = ['unit', 'browser', 'vrt', 'storybook'];
        if (path.startsWith('frontend/src/lib/i18n/')) selected.push('i18n', 'layout');
        if (path === 'frontend/src/styles.css') selected.push('layout');
        selected.push(...(playwrightOwners(path) ?? []));
        if (/^frontend\/(public\/sw(?:-push)?\.js$|src\/(sw\/|lib\/pwa\/))/.test(path)) {
          selected.push('pwa', 'offline', 'container');
        }
        if (/^frontend\/(public\/(sw(?:-push)?\.js|icons\/(favicon-32|badge-96)\.png)$|src\/lib\/pwa\/(avatar|attachment-image)-cache\.ts$)/.test(path)) {
          selected.push('avatar');
        }
        if (path === 'frontend/public/manifest.webmanifest' || path.startsWith('frontend/public/icons/')) selected.push('pwa');
        if (path.startsWith('frontend/src/lib/offline/')) selected.push('offline');
        if (path === 'frontend/public/android/reauth-callback.html') selected.push('container');
        if (!isVitestInput(path) || /^frontend\/(package\.json|pnpm-lock\.yaml|vite\.config\.)/.test(path)) {
          selected.push('pwa', 'avatar', 'offline', 'i18n', 'layout', 'frontend-selection', 'container', 'catalog');
        }
        enable(path, ...new Set(selected));
      }
    } else {
      return full(`unclassified shared input: ${path}`);
    }
  }

  frontendBuild.check ||= frontendBuild.build || frontend.unit || frontend.browser || frontend.vrt || frontend.storybook;
  frontendBuild.wasm = frontendBuild.check || ['pwa', 'avatar', 'offline', 'i18n', 'layout', 'frontend-selection', 'catalog'].some(suite => frontend[suite]);
  backend.targets = backend.full ? [] : [...targets].sort();
  backend.legs = e2eLegs(backend);
  backend.run = backend.legs.length > 0;
  backend.emoji = backend.full || targets.has('emoji_service_test');
  return { reason: 'Suites selected by input', affected: Object.fromEntries(affected), frontend, frontendBuild, backend };
}

export function selectWorkflowPlan(eventName, workflow, changes, base, { keyOwner, verifiedPushBase } = {}) {
  // Resolve external test inputs only for their consuming workflow. TUI
  // and Tauri still see the original client-types paths.
  const relevant = workflowChanges(workflow, changes, eventName)?.flatMap(change => {
    if (workflow === 'ci-frontend') return fixtureTestChanges(change);
    if (workflow === 'ci-backend' && ['M', 'A'].includes(change.status)) {
      // The event contract is included as text. The display MFM parser is
      // a dev-dependency used only by the App mention compatibility test.
      if (change.path === 'docs/app-events.schema.json') return [{ ...change, path: 'backend/tests/app_event_sources_test.rs' }];
      if (change.path.startsWith('client-types/src/')) return [{ ...change, path: 'backend/tests/apps_test.rs' }];
    }
    return [change];
  });
  const otherChanges = eventName === 'pull_request' && relevant?.length
    ? relevant.filter(change => !isLightweightChange(change) && isFrontendTestInput(change.path))
    : relevant;
  const otherJobs = otherChanges?.length === 0 && relevant?.length
    ? { clients: { tui: false }, bots: { bot: false, sdk: false, image: false } }
    : selectOtherJobs(eventName, otherChanges);
  // Use the complete diff: a workflow's path filters may hide a mixed input.
  const canNarrowTranslations = usesSelectiveTests(eventName) || (eventName === 'push' && verifiedPushBase);
  if (!canNarrowTranslations) keyOwner = undefined;
  const plainTranslationDiff = canNarrowTranslations && isPlainTranslationDiff(changes);
  const inputs = eventName === 'pull_request' && workflow === 'ci-frontend' ? withoutAdditiveTranslations(relevant) : relevant;
  let selection = { ...selectSuites(eventName, inputs, workflow === 'ci-frontend' && plainTranslationDiff), ...otherJobs };
  selection.ios = selectIos(eventName, workflow === 'ci-ios' ? changes : relevant, { base });
  // iOS simulator jobs share YAML steps. A job-local edit can affect both jobs.
  if (base && changes && workflow !== 'ci-ios') {
    const jobs = workflowJobs(workflow, changes, { base });
    if (jobs) console.log(`Changed workflow job closure (${workflow}): ${[...jobs].join(', ') || 'no application jobs'}`);
    selection = restrictWorkflow(selection, workflow, jobs);
  }
  selection.androidMedia = !relevant?.length || relevant.some(({ path }) =>
    path.startsWith('.github/') || /^frontend-compose\/(?:[^/]+\.gradle\.kts|androidApp\/build\.gradle\.kts)$/.test(path) ||
    (path.startsWith('frontend/') && !/^(?:frontend\/src\/(?:android-phone|lib\/(?:sip|call))\/|frontend\/vite\.android-phone\.(?:test\.)?config\.ts$|frontend\/scripts\/android-phone-smoke\.mjs$)/.test(path)));
  if (workflow === 'ci-android') {
    // Use the unfiltered diff so unknown paths and both sides of a rename
    // keep the Gradle build, even if workflow path filters drop them.
    const standaloneViewerChange = (usesSelectiveTests(eventName) || eventName === 'push') &&
      changes?.length > 0 && changes.every(({ path, status }) =>
        ['A', 'M'].includes(status) && standaloneViewerInputs.has(path));
    const webOnly = usesSelectiveTests(eventName) && relevant?.length &&
      relevant.every(c => ['A', 'M'].includes(c.status) && c.path.startsWith('frontend/'));
    selection.androidRelease = eventName === 'workflow_dispatch' ||
      (eventName === 'push' && Boolean(changes?.some(({ path }) => isAndroidReleaseInput(path))));
    selection.android = selectAndroid(eventName, changes);
    selection.androidBuild = selection.androidRelease || !standaloneViewerChange;
    selection.androidFfi = selection.androidBuild && !webOnly;
    // The APK still builds and smoke-checks its bundled phone engine in Gradle.
    selection.androidPhone = selection.androidBuild && !plainTranslationDiff &&
      (!webOnly || relevant.some(({ path }) => !viewerOnly(path)));
  }
  // The two release script tests run on Linux. Windows also invokes the
  // updater verifier. Native sources and shared crates keep all three OSes.
  if (workflow === 'ci-desktop-tauri' && usesSelectiveTests(eventName) && relevant?.length &&
      relevant.every(({ path, status }) => ['A', 'M'].includes(status) &&
        /^desktop-tauri\/scripts\/(build-macos\.sh|build-macos\.test\.mjs|verify-tauri-updater(?:\.test)?\.mjs)$/.test(path))) {
    selection.desktopTauri = { check: true, macos: false,
      windows: relevant.some(c => c.path === 'desktop-tauri/scripts/verify-tauri-updater.mjs') };
  }
  selection.desktopTauri ??= { check: true, macos: true, windows: true };
  if (workflow === 'ci-tui' && usesSelectiveTests(eventName) && relevant?.length &&
      relevant.every(({ status, path }) => ['A', 'M'].includes(status) &&
        /^(tui|client-core|client-types|crates\/zoo-components|crates\/zoo-crypto|crates\/zoo-rpc)\//.test(path))) {
    // Ordered by reverse dependency. zoo-crypto feeds TUI directly.
    selection.clients.components = relevant.some(c => c.path.startsWith('crates/zoo-components/'));
    selection.clients.types = selection.clients.components || relevant.some(c => c.path.startsWith('client-types/'));
    selection.clients.core = selection.clients.types || relevant.some(c => /^(client-core|crates\/zoo-rpc)\//.test(c.path));
  }
  if (eventName === 'pull_request' && relevant?.length &&
      ['ci-frontend-auth-e2e', 'ci-frontend-e2ee-e2e'].includes(workflow)) {
    const suite = workflow === 'ci-frontend-auth-e2e' ? 'auth' : 'e2ee';
    // Dedicated E2E tests also use translated accessible names.
    const hasInput = relevant.some(change => {
      if (isLightweightChange(change)) return false;
      if (!/^frontend\/(?:e2e\/|playwright\.)/.test(change.path)) return true;
      const owners = playwrightOwners(change.path);
      return !owners || owners.includes(suite === 'auth' ? 'oidc' : 'e2ee');
    });
    // Mixed unowned fixture changes can make the generic plan select every
    // Playwright suite. Dedicated workflows must apply their own ownership.
    selection.frontend[suite] = hasInput;

  }
  if (keyOwner === 'android') {
    if (workflow === 'ci-frontend') {
      selection.frontend = Object.fromEntries(suites.map(suite => [suite, false]));
      selection.frontendBuild = { check: true, build: true, wasm: true };
      selection.reason = 'Android translation keys; verify and build the shared Web dictionary';
    }
    if (workflow === 'ci-frontend-auth-e2e') selection.frontend.auth = false;
    if (workflow === 'ci-frontend-e2ee-e2e') selection.frontend.e2ee = false;
  }
  if (workflow === 'ci-android' && keyOwner) {
    selection.androidPhone = false;
    selection.androidTranslationAssetsOnly = keyOwner === 'web';
  }
  if (relevant?.some(({ path }) => path.startsWith('.github/scripts/rust-test-selection/'))) {
    selection.backend.verifyCaseSelector = true;
    selection.backend.check = true;
  }
  selection.backend.check ??= true;
  selection.backend.deploy ??= selection.backend.full;
  if (workflow === 'ci-backend' && selection.backend.check) {
    selection.backend.graph = workspaceGraph();
    const packages = usesSelectiveTests(eventName) && backendPackages(changes, selection.backend.graph, routeTestTargets);
    if (packages) {
      selection.backend.packages = packages;
      const targets = domainTargets(changes, packages, routeTestTargets);
      if (targets) {
        Object.assign(selection.backend, { full: false, source: true, targets, domainChecks: true });
        selection.backend.legs = e2eLegs(selection.backend);
        selection.reason = 'Audited domain consumers and special DB checks';
      }
    }
  }
  return selection;
}

export function selectPrPlans(changes, base, keyOwner) {
  const plans = {};
  for (const workflow of PR_WORKFLOWS) {
    if (changes?.length && !workflowChanges(workflow, changes, 'pull_request').length) continue;
    const selection = selectWorkflowPlan('pull_request', workflow, changes, base, { keyOwner });
    const { backend, frontend, frontendBuild, clients, bots } = selection;
    if (workflow === 'ci-backend' && (backend.check || backend.deploy || backend.run || backend.emoji)) plans[workflow] = { backend };
    if (workflow === 'ci-frontend' && (
      Object.values(frontendBuild).some(Boolean) ||
      Object.entries(frontend).some(([key, enabled]) => !['auth', 'e2ee'].includes(key) && enabled)
    )) plans[workflow] = { frontend, frontendBuild };
    if (workflow === 'ci-tui' && clients.tui) plans[workflow] = { clients };
    if (workflow === 'ci-github-bot' && (bots.bot || bots.sdk)) plans[workflow] = { bots };
  }
  const budgets = domainBudgets(changes, plans['ci-backend']?.backend.packages);
  for (const workflow of BUDGET_WORKFLOWS) {
    if (budgets && !budgets.has(workflow)) continue;
    if (!changes?.length || workflowChanges(workflow, changes, 'pull_request').length) plans[workflow] = true;
  }
  return plans;
}

export function shouldVerifySelector(eventName, changes) {
  return eventName !== 'pull_request' || !changes?.length || changes.some(({ path }) =>
    path.startsWith('.github/') || [
      'desktop/scripts/collect-lucide-icons.mjs',
      'frontend-compose/gradle/modules.json',
      'frontend/src/lib/i18n/translation-policy.ts',
    ].includes(path));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const eventName = process.env.GITHUB_EVENT_NAME;
  const workflow = process.env.TEST_WORKFLOW;
  let changes;
  let base;
  try {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    base = testBaseSha(eventName, event);
    if (base) changes = readChanges(base);
  } catch {
    console.log('Test Selection: diff unavailable; running all suites');
  }
  if (workflow === 'ci-android' && eventName === 'push' && !changes) {
    throw new Error('Cannot determine Android release inputs for this push');
  }
  if (changes) {
    if (eventName === 'pull_request') validateChangedTranslations(changes);
    // Other events need classification only for the workflows that can use
    // the plan for edits to plain text.
    if (eventName === 'pull_request' || ['ci-frontend', 'ci-android', 'ci-frontend-auth-e2e', 'ci-frontend-e2ee-e2e'].includes(workflow)) {
      changes = classifyTranslationChanges(base, changes);
    }
  }
  const sharedPlan = process.env.TEST_PR_BATCH === 'true';
  const keyOwner = usesSelectiveTests(eventName) || eventName === 'push' ? translationKeyOwner(base, changes) : undefined;
  let verifiedPushBase;
  if (eventName === 'push' && (keyOwner || isPlainTranslationDiff(changes))) {
    verifiedPushBase = await hasVerifiedPushBase(base, workflow);
    if (!verifiedPushBase) console.log('Test Selection: preceding main CI success unavailable; using the normal push plan');
  }
  const selection = sharedPlan ? selectPrPlans(changes, base, keyOwner)
    : selectWorkflowPlan(eventName, workflow, changes, base, { keyOwner, verifiedPushBase });
  const verify = shouldVerifySelector(eventName, changes);
  const output = process.env.GITHUB_OUTPUT;
  appendFileSync(output, `plan=${JSON.stringify(Object.fromEntries(Object.entries(selection).filter(([key]) => key !== 'affected')))}\nverify=${verify}\n`);
  console.log(JSON.stringify(selection, null, 2));
  if (!sharedPlan) {
    for (const key of ['frontend', 'frontendBuild', 'backend', 'clients', 'bots', 'desktopTauri', 'androidMedia', 'ios']) {
      appendFileSync(output, `${key}=${JSON.stringify(selection[key])}\n`);
    }
  }
}

const androidOnly = new Set([
  'frontend/vite.android-phone.config.ts',
  'frontend/vite.android-phone.test.config.ts',
  'frontend/scripts/android-phone-smoke.mjs',
  'frontend/src/media-preview-entry.tsx',
  'frontend/media-preview.html',
  'frontend/vite.media-preview.config.ts',
  'frontend/scripts/media-preview-bundle.test.mjs',
]);

export const isAndroidFrontendOnly = path => androidOnly.has(path) || path.startsWith('frontend/src/android-phone/');

export function isStorybookVitestInput(path, project) {
  if (path === 'frontend/.storybook/fixtures.ts' || path.startsWith('frontend/.storybook/fixtures/')) return true;
  // Browser tests also mount the Storybook shell, decorators and profile fixtures.
  return project === 'browser' && path.startsWith('frontend/.storybook/') &&
    !/^frontend\/\.storybook\/(main\.ts|preview\.tsx|vitest\.setup\.ts|vite\.config\.ts|coverage\.json)$/.test(path);
}

export const isDedicatedPlaywrightTypecheckInput = path =>
  /^frontend\/(?:e2e\/(?:oidc|e2ee)\.spec\.ts|playwright\.(?:oidc|e2ee)\.config\.ts)$/.test(path);

// Data files outside the consuming project are invisible to its module graph,
// so an edit to one is treated as an edit to the tests that read it, for both job and test selection.
// The translation detection corpus runs in both the unit (Node) and browser projects.
const fixtureTests = new Map([
  ['docs/app-events.schema.json', ['backend/tests/app_event_sources_test.rs']],
  ['client-types/fixtures/translation-detect-corpus.json', [
    'frontend/src/lib/translationDetect.corpus.test.ts',
    'frontend/src/lib/translationDetect.corpus.browser.test.ts',
  ]],
]);

export const fixtureTestChanges = change => fixtureTests.has(change.path) && change.status === 'M'
  ? fixtureTests.get(change.path).map(path => ({ ...change, path }))
  : [change];

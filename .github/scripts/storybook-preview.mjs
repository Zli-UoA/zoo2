import { isAndroidFrontendOnly } from './frontend-test-selection-paths.mjs';

const buildInputs = new Set([
  'frontend/.npmrc',
  'frontend/package.json',
  'frontend/pnpm-lock.yaml',
  'frontend/pnpm-workspace.yaml',
  'frontend/tsconfig.json',
]);

function isStorybookInput(path) {
  if (isAndroidFrontendOnly(path) || path === 'frontend/.storybook/coverage.json' ||
      path === 'frontend/.storybook/vitest.setup.ts' ||
      path.startsWith('frontend/src/test/') || /\.(test|spec)\.tsx?$/.test(path)) return false;
  return /^frontend\/(?:\.storybook|build|public|src)\//.test(path) || buildInputs.has(path);
}

export function wantsStorybookPreview(files) {
  return files.length >= 3000 || files.some(({filename, previous_filename}) =>
    isStorybookInput(filename) || (previous_filename && isStorybookInput(previous_filename)));
}

// A missing or truncated comparison cannot establish that the previous head
// was ineligible. Do not let a synchronize event undo a manual opt-out.
export function hadStorybookPreviewChanges(files) {
  return !files || files.length >= 300 || wantsStorybookPreview(files);
}

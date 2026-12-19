import { isAndroidFrontendOnly } from './frontend-test-selection-paths.mjs';
import { usesSelectiveTests } from './test-selection-diff.mjs';

// Preview consumes the same files on additions and removals. An unrelated
// deletion can still require full checks within its own client.
function previewInput({ path, status }) {
  if (!['A', 'M', 'D'].includes(status)) return true;
  if (path.startsWith('frontend/')) {
    return !isAndroidFrontendOnly(path) && path !== 'frontend/.storybook/coverage.json' &&
      !/\.(test|spec)\.tsx?$/.test(path) && !path.startsWith('frontend/src/test/') && !path.startsWith('frontend/e2e/');
  }
  if (/^(backend|infra|docs|ios|frontend-compose|tui|client-core|client-types|desktop-tauri)\//.test(path)) return false;
  if (/^(apps\/(github-bot|mcp|zoobot)|sdk|examples\/e2ee-echo-bot|crates\/zoo-(components|app-sdk|crypto-ffi))\//.test(path)) return false;
  return !/\.(md|txt)$/.test(path);
}

// Package path dependencies, rather than running every Rust client for every React edit.
export function selectOtherJobs(eventName, changes) {
  const storybookPreview = !usesSelectiveTests(eventName) || !changes?.length || changes.some(previewInput);
  const full = () => ({ clients: { tui: true }, bots: { bot: true, sdk: true, image: true }, storybookPreview });
  if (!usesSelectiveTests(eventName) || !changes?.length || changes.some(c => !['A', 'M'].includes(c.status))) return full();
  const result = { clients: { tui: false }, bots: { bot: false, sdk: false }, storybookPreview };
  for (const { path } of changes) {
    if (path.startsWith('.github/') || path === 'rust-toolchain.toml' || path === 'flake.nix') return full();
    if (/^(client-core|client-types|crates\/zoo-(?:components|rpc))\//.test(path) || path.startsWith('tui/')) result.clients.tui = true;
    else if (path.startsWith('crates/zoo-crypto/') || path.startsWith('.cargo/')) {
      result.clients.tui = true;
      result.bots.sdk = true;
    }
    else if (path.startsWith('crates/zoo-crypto-wasm/')) result.bots.sdk = true;
    else if (path.startsWith('apps/github-bot/')) {
      result.bots.bot = true;
      // sdk-e2ee installs its TypeScript parser from the Bot lockfile.
      if (/^apps\/github-bot\/package(?:-lock)?\.json$/.test(path)) result.bots.sdk = true;
    }
    else if (path.startsWith('examples/e2ee-echo-bot/')) result.bots.sdk = true;
    else if (path.startsWith('sdk/')) {
      if (path === 'sdk/src/index.test.ts') result.bots.bot = true;
      else if (/^sdk\/src\/(e2ee|testing)(\.|\/)/.test(path)) result.bots.sdk = true;
      else result.bots = { bot: true, sdk: true };
    } else if (!/^(frontend|backend|infra|docs|crates|ios)\//.test(path) && !/\.(md|txt)$/.test(path)) return full();
  }
  result.bots.image = result.bots.bot && changes.some(c => !c.path.startsWith('apps/github-bot/test/') && !/\.test\.ts$/.test(c.path));
  return result;
}

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

// The backend crate wires all domains together. These are DB budget consumers,
// not Cargo edges. Media and Slack embed import SQL, so keep every budget.
const budgets = {
  'citadel-apps': ['ci-components-query-budget'],
  'citadel-calls': ['ci-phone-query-budget'],
  'citadel-federation': ['ci-home-query-budget'],
  'citadel-notify': ['ci-read-state-worker-budget'],
  'citadel-zap': ['ci-components-query-budget'],
  'citadel-media': null,
  'citadel-slack': null,
  'citadel-core': null,
};

function metadata() {
  return JSON.parse(execFileSync('cargo', [
    'metadata', '--format-version=1', '--locked', '--offline', '--no-deps',
  ], { cwd: new URL('../../backend/', import.meta.url), encoding: 'utf8', timeout: 30000 }));
}

export function backendPackages(changes, read = metadata) {
  if (!changes?.length) return;
  const affected = new Set();
  for (const { status, path } of changes) {
    if (status !== 'M') return;
    const domain = /^backend\/domains\/([a-z]+)\/src\/lib\.rs$/.exec(path);
    if (domain) {
      const name = 'citadel-' + domain[1];
      if (!Object.hasOwn(budgets, name) || name === 'citadel-core') return;
      affected.add(name);
    } else if (/^backend\/src\/(?:apps\/circuit|slack\/mod|activitypub\/transport|storage\/format|call_turn|apns|routes\/(?:calls|push|apns|sip|phone_sessions))\.rs$/.test(path)) {
      // No sub-crate inference: lint and test the entire binary-owning package.
      affected.add('backend');
    } else return;
  }

  try {
    const { packages, workspace_root: root } = read();
    const manifests = new Map([['backend', join(root, 'Cargo.toml')]]);
    for (const name of Object.keys(budgets)) {
      manifests.set(name, join(root, 'domains', name.slice('citadel-'.length), 'Cargo.toml'));
    }
    if (packages.length !== manifests.size) return;
    const consumers = new Map(packages.map(p => [p.name, []]));
    for (const pkg of packages) {
      if (!manifests.has(pkg.name) || manifests.get(pkg.name) !== pkg.manifest_path) return;
      manifests.delete(pkg.name);
      for (const dep of pkg.dependencies) {
        // Include optional, build, dev, renamed and target-specific dependencies.
        if (consumers.has(dep.name)) consumers.get(dep.name).push(pkg.name);
        else if (pkg.name !== 'backend' && dep.path) return;
      }
    }
    // Set iteration visits newly discovered consumers too.
    for (const name of affected) for (const consumer of consumers.get(name)) affected.add(consumer);
    if (!affected.has('backend') || affected.has('citadel-core')) return;
    return [...affected].sort();
  } catch {
    console.warn('Backend workspace metadata unavailable; keeping all checks');
  }
}

// Only replace the blanket domains/** match for isolated, audited edits.
// Mixed diffs keep the original path rules, including any shared inputs.
export function domainBudgets(changes, packages) {
  if (!packages || changes.some(c => !c.path.startsWith('backend/domains/'))) return;
  const selected = new Set();
  for (const name of packages) {
    if (name === 'backend') continue;
    if (!budgets[name]) return;
    for (const workflow of budgets[name]) selected.add(workflow);
  }
  return selected.size ? selected : undefined;
}

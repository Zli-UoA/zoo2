import childProcess from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

function workspaceGraph() {
  const script = fileURLToPath(new URL('./backend-test-selection.py', import.meta.url));
  return JSON.parse(childProcess.execFileSync('python3', [script], { encoding: 'utf8', timeout: 5000 }));
}

export function backendPackages(changes) {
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
    const graph = workspaceGraph();
    const consumers = new Map(['backend', ...Object.keys(budgets)].map(name => [name, []]));
    if (Object.keys(graph).length !== consumers.size) return;
    for (const [name, dependencies] of Object.entries(graph)) {
      if (!consumers.has(name) || !Array.isArray(dependencies)) return;
      for (const dependency of dependencies) consumers.get(dependency).push(name);
    }
    // Set iteration visits newly discovered consumers too.
    for (const name of affected) for (const consumer of consumers.get(name)) affected.add(consumer);
    if (!affected.has('backend') || affected.has('citadel-core')) return;
    const packages = [...affected].sort();
    console.log(`Backend packages: ${packages.join(', ')}`);
    return packages;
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

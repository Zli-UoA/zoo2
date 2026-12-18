import childProcess from 'node:child_process';
import { deepStrictEqual } from 'node:assert';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

export function workspaceGraph() {
  const script = fileURLToPath(new URL('./backend-test-selection.py', import.meta.url));
  try {
    return JSON.parse(childProcess.execFileSync('python3', [script], { encoding: 'utf8', timeout: 5000, stdio: 'pipe' }));
  } catch {
    console.warn('Backend workspace unavailable; keeping all packages and budgets');
    return null;
  }
}

export function backendPackages(changes, graph) {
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

  if (graph === undefined) graph = workspaceGraph();
  if (!graph) return;
  const consumers = new Map(['backend', ...Object.keys(budgets)].map(name => [name, []]));
  if (Object.keys(graph).length !== consumers.size) return;
  for (const [name, dependencies] of Object.entries(graph)) {
    if (!consumers.has(name) || !Array.isArray(dependencies)) return;
    for (const dependency of dependencies) {
      if (!consumers.has(dependency)) return;
      consumers.get(dependency).push(name);
    }
  }
  // Set iteration visits newly discovered consumers too.
  for (const name of affected) for (const consumer of consumers.get(name)) affected.add(consumer);
  if (!affected.has('backend') || affected.has('citadel-core')) return;
  const packages = [...affected].sort();
  console.log(`Backend packages: ${packages.join(', ')}`);
  return packages;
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

// Check the exact graph used on the hosted selector. Heavy runners have Node
// and pinned Cargo here, but do not guarantee Python with tomllib.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { graph, packages } = JSON.parse(process.env.BACKEND_PLAN);
  if (!graph) {
    if (packages?.length) throw new Error('Missing dependency graph for a partial backend check');
    console.log('No workspace graph; keeping the full backend check');
  } else {
    const metadata = JSON.parse(childProcess.execFileSync('cargo', [
      'metadata', '--locked', '--offline', '--no-deps', '--format-version=1',
    ], { cwd: new URL('../../backend/', import.meta.url), encoding: 'utf8' }));
    const names = new Map(metadata.packages.map(p => [dirname(p.manifest_path), p.name]));
    const actual = {};
    for (const pkg of metadata.packages) {
      const deps = pkg.dependencies.filter(dep => names.has(dep.path)).map(dep => names.get(dep.path));
      actual[pkg.name] = [...new Set(deps)].sort();
    }
    deepStrictEqual(actual, graph, 'Selector dependencies differ from pinned Cargo');
  }
}

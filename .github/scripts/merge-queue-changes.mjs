// マージキューで実行する CI を選ぶ。各 workflow の対象パスを読み、
// キューの base からの差分に当てはまるものを true として GITHUB_OUTPUT に書く。
// 予算検査は PR とキューで下の一覧を共有し、ほかは各 workflow の paths を読む。
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { pathMatcher, pullRequestPaths, readChanges } from './ci-changes.mjs';
export { pathMatcher, pullRequestPaths } from './ci-changes.mjs';
import { backendPackages, domainBudgets } from './backend-test-selection.mjs';

// Budget workflows are called from pr-ci and merge-queue. Use the full git
// diff for both, so a migration beyond the PR event's path limit still runs.
const budgetInputs = {
  'ci-home-query-budget': [
    'backend/src/routes/home*', 'backend/src/routes/home/**',
    'backend/src/activitypub/**', 'backend/domains/federation/src/activitypub/**',
    'backend/tests/home_scale_test.rs', 'infra/db/compare-home-plan-work.py',
    'infra/db/test-migrate-recovery.py',
  ],
  'ci-read-state-worker-budget': [
    'backend/src/routes/read_states*', 'backend/src/display_refresh*', 'backend/src/slack/**', 'backend/src/integrations/slack.rs',
    'backend/src/routes/threads*', 'backend/src/notifications.rs', 'backend/domains/notify/src/notifications.rs',
    'backend/domains/notify/src/keywords.rs', 'backend/domains/notify/src/keywords/**',
    'backend/tests/notify/**', 'backend/tests/support/spread.rs',
    'backend/tests/thread_participants_scale_test.rs', 'infra/db/compare-thread-participants-work.py',
    'backend/tests/read_state_worker_scale_test.rs', 'backend/tests/fixtures/legacy_slack_claim.sql',
    'backend/tests/fixtures/inbox_delivery_plans.py', 'backend/tests/fixtures/read_history.sql',
    'backend/tests/fixtures/read_plans.py', 'backend/domains/notify/src/insert_channel_notifications.sql',
    'backend/domains/notify/src/read_*.sql',
    'infra/db/compare-read-state-worker-work.py', 'infra/db/test-read-state-worker-work.py',
  ],
  'ci-phone-query-budget': [
    'backend/src/routes/phone*', 'backend/src/routes/pbx*', 'backend/src/routes/sip*',
    'backend/domains/calls/src/phone*', 'backend/domains/calls/src/pbx.rs',
    'backend/domains/calls/src/sip.rs', 'backend/tests/phone_query_budget_test.rs',
    'infra/db/compare-phone-work.py', 'infra/db/test-phone-work.py',
  ],
  'ci-search-query-budget': [
    'backend/src/routes/search*', 'backend/tests/search_query_budget_test.rs',
    'infra/db/compare-search-work.py', 'infra/db/test-search-work.py',
  ],
  'ci-components-query-budget': [
    'backend/src/apps/**', 'backend/domains/apps/src/ui.rs', 'backend/src/components/**',
    'crates/zoo-components/**', 'backend/tests/components_query_budget_test.rs',
    'infra/db/compare-components-work.py', 'infra/db/test-components-work.py',
  ],
};
export const BUDGET_WORKFLOWS = Object.keys(budgetInputs);
const sharedBudgetInputs = [
  'infra/db/**', '!infra/db/erd.sh', '!infra/db/compare-*.py', '!infra/db/test-*.py',
  'rust-toolchain.toml', '.cargo/**', 'backend/.cargo/**', 'backend/Cargo.*', 'backend/build.rs', 'backend/domains/**',
  'backend/check_domains.py', 'backend/test_check_domains.py', 'backend/legacy-writes.json',
  'backend/src/media/**',
  'backend/src/outbound_http.rs', 'backend/src/outbound_http/**', 'backend/federation_budget.py',
  '.github/scripts/backend-test-selection.mjs', '.github/scripts/backend-test-selection.py',
  'backend/sql/**', 'backend/src/auth/**', 'backend/src/apps/events.rs',
  'backend/src/auth.rs', 'backend/src/config.rs', 'backend/src/db.rs', 'backend/src/db/**', 'backend/src/lib.rs',
  'backend/src/error.rs', 'backend/src/state.rs', 'backend/src/metrics.rs',
  'backend/src/models/**', 'backend/src/apps/mod.rs', 'backend/src/routes/mod.rs',
  'backend/src/routes/response.rs', '.github/scripts/merge-queue-changes.mjs',
  '.github/scripts/ci-changes.mjs',
];

export const WORKFLOWS = ['ci-rpc', 'ci-backend', ...BUDGET_WORKFLOWS, 'ci-frontend', 'ci-frontend-auth-e2e', 'ci-frontend-e2ee-e2e', 'ci-tui', 'ci-desktop-tauri', 'ci-nsh', 'ci-crypto', 'ci-zoo-app-sdk', 'ci-zoobot', 'ci-sfu-bridge', 'ci-ios', 'ci-github-bot', 'ci-mcp', 'ci-flux-status', 'ci-db-erd', 'terraform-r2', 'ci-android'];

// These workflows are called by PR CI and use the same paths as main.
export const PR_WORKFLOWS = ['ci-backend', 'ci-frontend', 'ci-tui', 'ci-github-bot'];

export function testWorkflowPaths(workflow, source, eventName) {
  if (BUDGET_WORKFLOWS.includes(workflow)) {
    return [...sharedBudgetInputs, ...budgetInputs[workflow], `.github/workflows/${workflow}.yaml`];
  }
  const usePush = PR_WORKFLOWS.includes(workflow) ||
    (['ci-frontend-e2ee-e2e', 'ci-ios'].includes(workflow) && eventName !== 'pull_request');
  const paths = pullRequestPaths(source, usePush ? 'push' : 'pull_request');
  // The Bot's main push also publishes its image. Cargo config only affects
  // the SDK Wasm test, so add it to PR and queue plans without a new publish.
  if (workflow === 'ci-github-bot' && paths.length) paths.push('.cargo/**');
  return paths;
}

export function selectWorkflows(changed, readWorkflow) {
  // merge-queue 自体の変更では呼び出し方が変わるので、すべて実行する。
  const self = ['.github/workflows/merge-queue.yaml', '.github/scripts/merge-queue-changes.mjs', '.github/scripts/ci-changes.mjs'];
  return Object.fromEntries(WORKFLOWS.map(workflow => {
    const matches = pathMatcher(testWorkflowPaths(workflow, readWorkflow(workflow)));
    return [workflow, changed.some(file => self.includes(file) || matches(file))];
  }));
}

export function selectMergeQueue(base, readWorkflow, git = execFileSync) {
  let changes;
  try {
    changes = readChanges(base, git);
  } catch {
    console.warn('::warning::Merge queue diff unavailable; running all workflows');
    return Object.fromEntries(WORKFLOWS.map(workflow => [workflow, true]));
  }
  if (!changes.length) return Object.fromEntries(WORKFLOWS.map(workflow => [workflow, true]));
  const changed = changes.map(c => c.path);
  console.log(`changed:\n${changed.join('\n')}`);
  const selected = selectWorkflows(changed, readWorkflow);
  const budgets = domainBudgets(changes, backendPackages(changes));
  if (budgets) for (const workflow of BUDGET_WORKFLOWS) selected[workflow] = budgets.has(workflow);
  return selected;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const selected = selectMergeQueue(process.env.BASE_SHA, workflow => readFileSync(`.github/workflows/${workflow}.yaml`, 'utf8'));
  for (const [workflow, run] of Object.entries(selected)) {
    console.log(`${workflow}=${run}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${workflow}=${run}\n`);
  }
}

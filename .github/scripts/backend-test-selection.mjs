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

// Rust modules belong to their crate even when their HTTP/SQL consumers
// are unknown. Only audited inputs may reduce the integration/budget suites.
const calls = ['calls_test', 'call_turn_test', 'call_sfu_test', 'sip_test', 'phone_query_budget_test'];
const apns = ['apns_test', 'apns_kind_test', 'push_test', 'calls_test'];
const queue = ['integrations_status_test', 'integrations_worker_modes_test', 'worker_claim_test'];
const federation = [...queue, 'activitypub_test', 'home_test', 'home_query_test',
  'emoji_service_test', 'reactions_test', 'notification_visibility_test', 'notifications_test'];
const inbox = ['notifications_test', 'notification_visibility_test', 'notification_context_test',
  'notification_storage_test', 'notification_settings_test', 'thread_reply_gate_test', 'push_test',
  'e2ee_channels_test', 'e2ee_plaintext_features_test'];
const appPlatform = ['apps_test', 'app_event_sources_test', 'app_console_test', 'apps_migration_test',
  'standard_apps_test', 'dispatcher_api_test', 'channel_webhooks_test', 'components_query_budget_test',
  'message_components_test', 'e2ee_bot_devices_test', 'e2ee_channels_test', 'e2ee_convert_test',
  'e2ee_plaintext_features_test', 'e2ee_to_device_test', 'slack_link_test'];
const zap = ['apps_test', 'app_console_test', 'standard_apps_test', 'message_components_test'];
const notifyDelivery = [...apns, ...inbox, 'e2ee_to_device_test'];
// These are the full set of Slack integration consumers, including the host
// contracts exercised by forwarding, E2EE, worker policy, and event delivery.
const slack = [...queue, "slack_api_import_test", "slack_events_test", "slack_files_test",
  "slack_hints_test", "slack_import_test", "slack_link_test", "slack_loop_test",
  "slack_recheck_test", "slack_reformat_test", "slack_sync_test", "forwards_test",
  "e2ee_convert_test", "e2ee_channels_test", "message_components_test", "app_event_sources_test"];
const integrations = new Map([
  ...[
    'call_sfu/cloudflare.rs', 'call_sfu/config.rs',
    'call_sfu/livekit.rs', 'call_sfu/mod.rs', 'call_turn.rs', 'calls.rs', 'error.rs',
    'lib.rs', 'pbx.rs', 'phone_gateway.rs', 'phone_sessions.rs', 'rows.rs',
    'sfu_sessions.rs', 'sip.rs',
  ].map(file => ['calls/src/' + file, [...calls, ...apns]]),
  ['calls/src/call_invites.rs', [...calls, ...apns, 'notifications_test']],
  ['calls/tests/fixtures/apns.rs', apns],
  ['calls/tests/fixtures/apns_call_budget.rs', apns],
  ['calls/tests/fixtures/notify_worker.rs', ['calls_test', 'push_test']],
  ['notify/tests/fixtures/apns_call_budget.rs', apns],
  ['notify/src/apns_registration.rs', apns],
  ['notify/src/apns.rs', notifyDelivery],
  ['notify/src/apns/calls.rs', notifyDelivery],
  ['notify/src/apns/call_payload.sql', notifyDelivery],
  ['notify/src/apns/preview.rs', notifyDelivery],
  ['notify/src/apns/registration.rs', apns],
  ['notify/src/channel_events.rs', inbox],
  ['notify/src/context.rs', notifyDelivery],
  ['notify/src/federated.rs', ['activitypub_test', ...inbox]],
  ['notify/src/notifications.rs', inbox],
  ['notify/src/notifications/preview.rs', ['notification_context_test']],
  ['notify/src/push.rs', notifyDelivery],
  ['notify/src/push/fcm.rs', notifyDelivery],
  ['notify/src/push/subscriptions.rs', ['push_test']],
  ['notify/src/push/insert_jobs.sql', notifyDelivery],
  ['notify/src/push/worker.rs', notifyDelivery],
  ['notify/src/settings.rs', ['notification_settings_test', ...inbox]],
  ['notify/tests/fixtures/authorization.rs', notifyDelivery],
  ['notify/src/missed_calls.rs', [...apns, 'notifications_test', 'notification_visibility_test',
    'notification_context_test', 'notification_storage_test', 'notification_settings_test']],
  ['apps/src/delivery.rs', [...appPlatform, ...federation, ...zap]],
  ...['dispatch_metrics.rs', 'files.rs', 'grants.rs', 'management.rs', 'mcp_oauth.rs',
    'oauth.rs', 'ui.rs'].map(file => ['apps/src/' + file, appPlatform]),
  ['apps/src/component_backfill.rs', ['components_query_budget_test', 'message_components_test',
    'apps_test', 'app_event_sources_test', 'slack_link_test']],
  ['apps/src/notification_webhooks.rs', ['channel_webhooks_test', 'apps_migration_test',
    'e2ee_convert_test', 'e2ee_plaintext_features_test', 'app_console_test', 'apps_test', 'app_event_sources_test', 'notification_settings_test']],
  ['federation/src/queue_due.sql', queue],
  ...[
    'actors.rs', 'channel_reactions.rs', 'delivery_repository.rs', 'documents.rs',
    'emoji.rs', 'emoji_cache.rs', 'home_local_audience.sql', 'inbox.rs', 'instance_colors.rs',
    'kitchen.rs', 'mod.rs', 'note_identity.rs',
    'outbox.rs', 'ports.rs', 'profile.rs',
    'public_profile.rs', 'quotes.rs', 'remote_counts.rs', 'remote_quote.sql',
    'reposts.rs', 'rows.rs', 'transport.rs',
  ].map(file => ['federation/src/activitypub/' + file, federation]),
  ...['interactions.rs', 'notification_page.sql'].map(file => [
    'federation/src/activitypub/' + file, [...federation, 'notification_storage_test'],
  ]),
  ['slack/src/queue_due.sql', queue],
  ['slack/src/convert.rs', [...slack, 'channel_webhooks_test']],
  ...[
    "api_import.rs", "backfill_forwards.rs", "batch.rs", "cards.rs",
    "crypto.rs", "events.rs", "export.rs", "hints.rs", "import.rs", "legacy_card.rs",
    "link.rs", "local.rs", "migration_notice.rs", "owner.rs", "recheck.rs",
    "reformat.rs", "sync.rs", "worker.rs", "claim.sql", "claim_job.sql",
    "claim_cleanup.sql", "claim_file.sql", "check_file_storage.sql", "check_storage.sql",
    "check_zip_lease.sql", "file_batch.sql", "increment_files.sql", "late_put.sql",
    "late_zip.sql", "reap_files.sql", "recover_upload.sql", "reset_files.sql",
    "restart_files.sql", "retired_uploads.sql", "retry_zip.sql",
  ].map(file => ["slack/src/" + file, slack]),

  ...['lib.rs', 'error.rs', 'outbound.rs', 'rows.rs'].map(file => [
    'zap/src/' + file, zap,
  ]),
]);
const domainPrefix = 'backend/domains/';
// Catalog and storage modules can serve several HTTP routes and worker processes.
const mediaRust = new Set([
  'media/src/attachment_upload.rs', 'media/src/attachments.rs', 'media/src/emoji_accounts.rs',
  'media/src/emoji_service.rs', 'media/src/emoji_shortcodes.rs', 'media/src/error.rs',
  'media/src/home_images.rs', 'media/src/import.rs', 'media/src/lib.rs',
  'media/src/resource_rows.rs', 'media/src/workspace_emoji.rs', 'media/src/workspace_emoji/images.rs',
  'media/src/storage/client.rs', 'media/src/storage/delete.rs', 'media/src/storage/format.rs',
  'media/src/storage/image_dimensions.rs', 'media/src/storage/mod.rs',
  'media/src/storage/presign.rs', 'media/src/storage/verify.rs',
  'media/tests/support/fixtures.rs',
]);
const knownSql = new Set([
  'media/src/import.sql', 'slack/src/import.sql',
  'media/src/delete_unattached_channel_uploads.sql', 'media/src/mark_channel_attachments_sensitive.sql',
]);

export function domainTargets(changes, packages, routeTestTargets = {}) {
  // A further reverse dependency can expose additional routes through backend.
  const owners = new Set(['backend']);
  // Special DB checks are selected independently of integration binaries.
  const targets = new Set();
  for (const { status, path } of changes) {
    if (!['A', 'M'].includes(status)) return;
    if (Object.hasOwn(routeTestTargets, path)) {
      for (const name of routeTestTargets[path]) targets.add(name);
      continue;
    }
    if (!path.startsWith(domainPrefix)) return;
    const file = path.slice(domainPrefix.length);
    if (!integrations.has(file)) return;
    owners.add('citadel-' + file.split('/')[0]);
    for (const name of integrations.get(file)) targets.add(name);
  }
  if (owners.size === 1 || packages.some(name => !owners.has(name))) return;
  return [...targets].sort();
}

export function workspaceGraph() {
  const script = fileURLToPath(new URL('./backend-test-selection.py', import.meta.url));
  try {
    return JSON.parse(childProcess.execFileSync('python3', [script], { encoding: 'utf8', timeout: 5000, stdio: 'pipe' }));
  } catch {
    console.warn('Backend workspace unavailable; keeping all packages and budgets');
    return null;
  }
}

export function backendPackages(changes, graph, routeTestTargets = {}) {
  if (!changes?.length) return;
  const affected = new Set();
  for (const { status, path } of changes) {
    if (!['A', 'M'].includes(status)) return;
    const domain = /^backend\/domains\/([a-z]+)\/(src|tests)\/(?:[\w-]+\/)*[\w-]+\.(rs|sql)$/.exec(path);
    if (domain) {
      const name = 'citadel-' + domain[1];
      if (!Object.hasOwn(budgets, name) || name === 'citadel-core') return;
      const file = path.slice(domainPrefix.length);
      if (domain[3] === 'sql' && !knownSql.has(file) && !integrations.has(file)) return;
      if (['citadel-apps', 'citadel-calls', 'citadel-notify', 'citadel-federation', 'citadel-zap', 'citadel-slack'].includes(name) && !integrations.has(file) &&
          !['slack/src/lib.rs', 'federation/src/lib.rs', 'federation/src/repository.rs', 'federation/src/post_delivery.rs', 'federation/src/error.rs'].includes(file)) return;
      if (name === 'citadel-media' && domain[3] === 'rs' && !mediaRust.has(file)) return;
      affected.add(name);
    } else if (Object.hasOwn(routeTestTargets, path) || (status === 'M' && /^backend\/src\/(?:apps\/circuit|slack\/mod|apns|routes\/(?:push|apns))\.rs$/.test(path))) {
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
  // Newly split modules may implement shared queries. The package name
  // alone is insufficient evidence to drop a budget for an unknown path.
  for (const { path } of changes) {
    const file = path.slice(domainPrefix.length);
    if (!integrations.has(file) && !/^[a-z]+\/src\/lib\.rs$/.test(file) &&
        !['federation/src/repository.rs', 'federation/src/post_delivery.rs'].includes(file)) return;
  }
  const selected = new Set();
  for (const name of packages) {
    if (name === 'backend') continue;
    if (!budgets[name]) return;
    for (const workflow of budgets[name]) selected.add(workflow);
  }
  if (changes.some(({ path }) => path.startsWith('backend/domains/notify/'))) {
    selected.add('ci-phone-query-budget');
    if (changes.some(({ path }) => path.endsWith('/notify/src/federated.rs'))) {
      selected.add('ci-home-query-budget');
    }
  }
  if (changes.some(({ path }) => path === 'backend/domains/apps/src/delivery.rs')) {
    selected.add('ci-home-query-budget');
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

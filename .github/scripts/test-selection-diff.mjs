import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { englishCopyKeys, koKpPolicyViolations, translationVariables } from "../../frontend/src/lib/i18n/translation-policy.ts";
import { isAndroidFrontendOnly, isDedicatedPlaywrightTypecheckInput } from './frontend-test-selection-paths.mjs';
import { parseChanges, pathMatcher, testWorkflowPaths } from './merge-queue-changes.mjs';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../../', import.meta.url));
const shaPattern = /^[a-f0-9]{40}$/;

export function usesSelectiveTests(eventName) {
  return eventName === 'pull_request' || eventName === 'merge_group';
}

export function eventBaseSha(eventName, event) {
  const sha = {
    pull_request: event?.pull_request?.base?.sha,
    merge_group: event?.merge_group?.base_sha,
    push: event?.before,
  }[eventName];
  return typeof sha === 'string' && shaPattern.test(sha) ? sha : undefined;
}

// A newer main run can replace a pending run. Narrow only if this exact
// workflow completed for the preceding tree; an older success is insufficient.
export async function hasVerifiedPushBase(base, workflow, {
  repository = process.env.GITHUB_REPOSITORY, ref = process.env.GITHUB_REF, request = fetch,
} = {}) {
  if (ref !== 'refs/heads/main' || !shaPattern.test(base ?? '') ||
      !/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !/^[\w-]+$/.test(workflow ?? '')) return false;
  const url = new URL(`https://api.github.com/repos/${repository}/actions/workflows/${workflow}.yaml/runs`);
  url.search = new URLSearchParams({ branch: 'main', event: 'push', head_sha: base, per_page: '10' });
  try {
    const response = await request(url, {
      headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return false;
    const { workflow_runs: runs } = await response.json();
    return runs.some(run => run.head_sha === base && run.head_branch === 'main' &&
      run.event === 'push' && run.status === 'completed' && run.conclusion === 'success');
  } catch {
    return false;
  }
}

export function testBaseSha(eventName, event, git = execFileSync) {
  const base = eventBaseSha(eventName, event);
  if (eventName !== 'pull_request' || !base) return base;
  // Actions can regenerate refs/pull/N/merge on a newer base than the event.
  // Read raw headers even at depth 1. Never trust a parent of an arbitrary head.
  const head = event.pull_request.head?.sha;
  if (!shaPattern.test(head ?? '')) return;
  const commit = git('git', ['cat-file', 'commit', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  const parents = commit.split('\n\n', 1)[0].split('\n').filter(line => line.startsWith('parent ')).map(line => line.slice(7));
  if (parents.length !== 2 || parents[1] !== head || !shaPattern.test(parents[0])) return;
  if (parents[0] !== base) console.log(`PR merge base parent ${parents[0]} (event base ${base}, head ${head})`);
  return parents[0];
}

export function workflowChanges(workflow, changes, eventName) {
  if (!changes || !/^[\w-]+$/.test(workflow ?? '')) return changes;
  const source = readFileSync(new URL(`../workflows/${workflow}.yaml`, import.meta.url), 'utf8');
  const matches = pathMatcher(testWorkflowPaths(workflow, source, eventName));
  return changes.filter(({ path }) => matches(path) ||
    (eventName === 'pull_request' && workflow === 'ci-frontend' && isDedicatedPlaywrightTypecheckInput(path)));
}

export const isFrontendLocale = path => /^frontend\/src\/lib\/i18n\/locales\/[^/]+\.json$/.test(path);

export function isLightweightChange({ path }) {
  return path === 'frontend/README.md';
}

export function isPlainTranslationDiff(changes) {
  return changes?.length > 0 && changes.every(({ path, status, plainTranslation }) =>
    status === 'M' && isFrontendLocale(path) && plainTranslation === true);
}

const localePath = 'frontend/src/lib/i18n/locales';
// These namespaces have a single UI owner. Android also passes keys through
// Kotlin values and callbacks, so the absence of a literal call is not proof.
const translationNamespaces = new Map([
  ['a11y', 'web'],
  ['androidTabs', 'android'],
  ['androidPhone', 'android'],
]);

function containsInTree(git, revision, pattern, paths) {
  try {
    git('git', ['grep', '-q', '-F', '-e', pattern, revision, '--', ...paths],
      { cwd: root, stdio: 'pipe', timeout: 30000 });
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

// Only a complete dictionary-only diff with one proven owner can omit the
// other UI's tests. Package selection remains independent of this result.
export function translationKeyOwner(base, changes, git = execFileSync) {
  if (!changes?.length || !changes.every(({ status, path, changedKeys }) =>
    status === 'M' && isFrontendLocale(path) && changedKeys)) return;
  const namespaces = new Set(changes.flatMap(({ changedKeys }) => changedKeys.map(key => key.split('.')[0])));
  const owners = new Set([...namespaces].map(namespace => translationNamespaces.get(namespace)));
  if (owners.size !== 1 || owners.has(undefined)) return;
  const [owner] = owners;
  // Web i18next nesting can give a key another consumer. Check whole
  // dictionaries, including unchanged locales and removed aliases.
  const ownerPaths = owner === 'web' ? ['frontend/src'] : ['frontend-compose'];
  const otherPaths = ['.', ':!.agents', ':!.github', ':!docs', ':!*.md', `:!${localePath}`,
    owner === 'web' ? ':!frontend' : ':!frontend-compose'];
  try {
    for (const revision of [base, 'HEAD']) {
      if (containsInTree(git, revision, '$t(', [localePath])) return;
      for (const namespace of namespaces) if (containsInTree(git, revision, namespace, otherPaths)) return;
    }
    for (const namespace of namespaces) {
      if (![base, 'HEAD'].some(revision =>
        containsInTree(git, revision, `${namespace}.`, [...ownerPaths, `:!${localePath}`]))) return;
    }
    return owner;
  } catch {
    return;
  }
}

export function isFrontendTestInput(path) {
  return !isAndroidFrontendOnly(path) &&
    !/^(frontend-compose\/|docs\/images\/|docs\/.+\.md$|\.agents\/|\.github\/workflows\/ci-android\.yaml$)/.test(path);
}

// A PR that introduces messages alongside Web code can select tests via the
// code's imports. The PR planner validates the dictionaries before filtering.
export function withoutAdditiveTranslations(changes) {
  if (!changes?.some(({ path, status }) =>
    ['A', 'M'].includes(status) && isFrontendTestInput(path) &&
    /^frontend\/src\/.+\.tsx?$/.test(path) && !/\.(?:test|spec|stories|d)\.tsx?$/.test(path))) return changes;
  return changes.filter(change => !change.additiveTranslation);
}

export function readChanges(base, git = execFileSync) {
  if (!shaPattern.test(base ?? '')) throw new Error('Invalid base SHA');
  const options = { cwd: root, encoding: 'utf8', timeout: 30000 };
  try {
    git('git', ['cat-file', '-e', `${base}^{commit}`], { ...options, stdio: 'pipe' });
  } catch {
    git('git', ['fetch', '--no-tags', '--depth=1', 'origin', base], { ...options, stdio: 'pipe' });
  }
  // Disable rename detection so a rename includes a deletion and triggers a full run.
  return parseChanges(git('git', ['diff', '--no-renames', '--name-status', '-z', base, 'HEAD'], options));
}

function translationEntries(value, file, key = '', entries = new Map()) {
  if (typeof value === 'string' && key) {
    if (!value.trim()) throw new Error(`${file}: empty translation for ${key}`);
    const variables = translationVariables(value);
    if (!variables) throw new Error(`${file}: invalid interpolation in ${key}`);
    if (entries.has(key)) throw new Error(`${file}: ambiguous translation key ${key}`);
    entries.set(key, { value, variables: variables.join(',') });
    return entries;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${file}: expected translation strings or nested objects at ${key || 'root'}`);
  }
  for (const [name, child] of Object.entries(value)) {
    translationEntries(child, file, key ? `${key}.${name}` : name, entries);
  }
  return entries;
}

export function validateTranslationDictionaries(dictionaries) {
  const parsed = Object.fromEntries(Object.entries(dictionaries).map(([file, source]) =>
    [file, translationEntries(JSON.parse(source), file)]));
  const reference = parsed['ja.json'];
  const english = parsed['en.json'];
  if (!reference || !english) throw new Error('Missing Japanese or English translation dictionary');
  const text = entries => Object.fromEntries([...entries].map(([key, { value }]) => [key, value]));
  const englishText = text(english);
  for (const [file, entries] of Object.entries(parsed)) {
    for (const key of entries.keys()) {
      if (!reference.has(key)) throw new Error(`${file}: unexpected translation key ${key}`);
    }
    for (const [key, { variables }] of reference) {
      if (entries.get(key)?.variables !== variables) throw new Error(`${file}: missing key or mismatched interpolation for ${key}`);
    }
    const copied = file === 'en.json' ? [] : englishCopyKeys(englishText, text(entries));
    if (copied.length) throw new Error(`${file}: untranslated English copy at ${copied.join(', ')}`);
    if (file === 'ko-KP.json') {
      const violations = koKpPolicyViolations(text(entries));
      if (violations.length) throw new Error(`${file}: Munhwaŏ policy violations: ${violations.join('; ')}`);
    }
  }
}

export function validateChangedTranslations(changes) {
  if (!changes.some(({ path }) => isFrontendLocale(path))) return;
  const directory = resolve(root, 'frontend/src/lib/i18n/locales');
  const files = readdirSync(directory).filter(name => name.endsWith('.json'));
  validateTranslationDictionaries(Object.fromEntries(files.map(file => [file, readFileSync(resolve(directory, file), 'utf8')])));
}

function retainsTranslations(before, after) {
  if (typeof before === 'string') return before === after;
  return after && typeof after === 'object' && Object.entries(before).every(([key, value]) =>
    Object.hasOwn(after, key) && retainsTranslations(value, after[key]));
}

export function classifyTranslationChanges(base, changes, { git = execFileSync, read = readFileSync } = {}) {
  return changes.map(change => {
    if (!isFrontendLocale(change.path) || change.status !== 'M') return change;
    try {
      const before = git('git', ['show', `${base}:${change.path}`], { cwd: root, encoding: 'utf8', timeout: 30000 });
      const after = read(resolve(root, change.path), 'utf8');
      const oldDictionary = JSON.parse(before);
      const newDictionary = JSON.parse(after);
      const oldEntries = translationEntries(oldDictionary, change.path);
      const newEntries = translationEntries(newDictionary, change.path);
      // The checked-in dictionaries use canonical JSON. Require it here so
      // duplicate keys and other syntax changes hidden by JSON.parse stay broad.
      const canonical = dictionary => JSON.stringify(dictionary, null, 2) + '\n';
      if (before !== canonical(oldDictionary) || after !== canonical(newDictionary)) return change;
      const removed = [...oldEntries.keys()].filter(key => !newEntries.has(key));
      const added = [...newEntries.keys()].filter(key => !oldEntries.has(key));
      const changedKeys = [...removed, ...added];
      if (changedKeys.length && [...oldEntries].every(([key, { value }]) =>
        !newEntries.has(key) || value === newEntries.get(key).value)) {
        const variants = /_(?:zero|one|two|few|many|other|ordinal_(?:zero|one|two|few|many|other))$/;
        const existingMessages = new Set([...oldEntries.keys()].map(key => key.replace(variants, '')));
        const addsVariant = added.some(key => existingMessages.has(key.replace(variants, '')));
        return { ...change, changedKeys,
          additiveTranslation: !removed.length && !addsVariant && retainsTranslations(oldDictionary, newDictionary) };
      }
      const shape = dictionary => JSON.stringify(dictionary, (_, value) => typeof value === 'string' ? null : value);
      if (shape(oldDictionary) !== shape(newDictionary)) return change;
      const copyEdits = [...oldEntries].filter(([key, { value }]) => value !== newEntries.get(key).value);
      if (!copyEdits.length) return change;
      // Leave formatted messages, markup, nesting and interpolation on the
      // broad plan. A plain-copy edit can still change layout and test labels.
      const plain = /^[\p{L}\p{M}\p{N}\p{Zs}.,!?、。！？'"’“”‘…:;()（）-]+$/u;
      return copyEdits.every(([key, { value }]) => plain.test(value) && plain.test(newEntries.get(key).value))
        ? { ...change, plainTranslation: true } : change;
    } catch {
      // The selector cannot prove what changed. Keep the broad checks.
      return change;
    }
  });
}

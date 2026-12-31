import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const shaPattern = /^[a-f0-9]{40}$/;

export function usesSelectiveTests(eventName) {
  return eventName === 'pull_request' || eventName === 'merge_group';
}

function isKnownChange(status, path) {
  return Boolean(path) && ['A', 'M', 'D', 'T'].includes(status);
}

export function hasKnownChanges(eventName, changes) {
  return (usesSelectiveTests(eventName) || eventName === 'push') &&
    changes?.length > 0 && changes.every(({ status, path }) => isKnownChange(status, path));
}

export function eventBaseSha(eventName, event) {
  const sha = {
    pull_request: event?.pull_request?.base?.sha,
    merge_group: event?.merge_group?.base_sha,
    push: event?.before,
  }[eventName];
  return typeof sha === 'string' && shaPattern.test(sha) ? sha : undefined;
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

// 指定した on イベントの paths を読む。既定は pull_request。
export function pullRequestPaths(yaml, event = 'pull_request') {
  const on = yaml.split(/^on:\s*$/m)[1]?.split(/^\S/m)[0] ?? '';
  const eventBlock = on.split(new RegExp(`^  ${event}:\\s*$`, 'm'))[1]?.split(/^  \S/m)[0] ?? '';
  const paths = eventBlock.split(/^    paths:\s*$/m)[1]?.split(/^    \S/m)[0] ?? '';
  return [...paths.matchAll(/^      - ["']?([^"'\n]+?)["']?\s*$/gm)].map(m => m[1]);
}

// GitHub evaluates matching patterns in order, with ! excluding a path.
export function pathMatcher(patterns) {
  const rules = patterns.map(pattern => {
    const exclude = pattern.startsWith('!');
    const glob = exclude ? pattern.slice(1) : pattern;
    const source = glob.split(/(\*\*\/|\*\*|\*)/).map(part => {
      if (part === '**/') return '(?:.*/)?';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }).join('');
    return { exclude, regex: new RegExp(`^${source}$`) };
  });
  return path => rules.reduce((included, { exclude, regex }) =>
    regex.test(path) ? !exclude : included, rules.length === 0);
}

export function parseChanges(diff) {
  const fields = diff.split('\0');
  if (fields.pop() !== '' || fields.length % 2) throw new Error('Invalid git diff');
  const changes = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [status, path] = [fields[i], fields[i + 1]];
    if (!isKnownChange(status, path)) throw new Error('Unrecognized git diff entry');
    changes.push({ status, path });
  }
  return changes;
}

export function parseHunks(diff) {
  return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(m => ({
    before: { start: Number(m[1]), count: m[2] === undefined ? 1 : Number(m[2]) },
    after: { start: Number(m[3]), count: m[4] === undefined ? 1 : Number(m[4]) },
  }));
}

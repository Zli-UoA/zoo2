import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasKnownChanges, pathMatcher, pullRequestPaths, readChanges, testBaseSha } from './ci-changes.mjs';
import { selectIos } from './ios-test-selection.mjs';
import { workflowJobs } from './workflow-test-selection.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tauriWorkflow = 'ci-desktop-tauri';

function selectTauri(eventName, changes, { base, git } = {}) {
  const full = { check: true, macos: true, windows: true };
  if (!hasKnownChanges(eventName, changes)) return full;

  const tauriSource = readFileSync(new URL(`../workflows/${tauriWorkflow}.yaml`, import.meta.url), 'utf8');
  const matches = pathMatcher(pullRequestPaths(tauriSource, eventName === 'push' ? 'push' : 'pull_request'));
  const inputs = changes.filter(({ path }) => matches(path));
  if (!inputs.length) return { check: false, macos: false, windows: false };
  const jobs = workflowJobs(tauriWorkflow, inputs, { base, git });
  if (jobs) return { check: jobs.has('check'), macos: jobs.has('macos'), windows: jobs.has('windows') };

  // Linux runs these script tests. Windows also uses the updater verifier.
  if (inputs.every(({ path, status }) => ['A', 'M'].includes(status) &&
      /^desktop-tauri\/scripts\/(build-macos\.sh|build-macos\.test\.mjs|verify-tauri-updater(?:\.test)?\.mjs)$/.test(path))) {
    return { check: true, macos: false,
      windows: inputs.some(({ path }) => path === 'desktop-tauri/scripts/verify-tauri-updater.mjs') };
  }
  return full;
}

export function selectAppleTests(workflow, eventName, changes, options) {
  if (workflow === 'ci-ios') return selectIos(eventName, changes, options);
  if (workflow === tauriWorkflow) return selectTauri(eventName, changes, options);
  throw new Error(`Unknown Apple CI workflow: ${workflow}`);
}

// A '#' line inside a Nix string can be data. Use Nix's parser to confirm
// the expression is identical, and preserve line positions for __curPos.
export function flakeCommentReplacement(before, after) {
  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  const comment = /^[ \t]*#[^\r\n]*$/;
  return before !== after && oldLines.length === newLines.length && oldLines.every((line, index) =>
    line === newLines[index] || (comment.test(line) && comment.test(newLines[index])));
}

export function unchangedFlakeExpression({ before, after }, parse = parseNix) {
  if (!flakeCommentReplacement(before, after)) return false;
  try {
    return parse(before) === parse(after);
  } catch {
    console.warn('::warning::Could not compare flake.nix expressions; keeping the iOS checks');
    return false;
  }
}

function parseNix(input) {
  return execFileSync('nix-instantiate', ['--parse', '-'], { cwd: root, input, encoding: 'utf8', timeout: 15000 });
}

function readAppleInputs(eventName, workflow) {
  let base, changes, flake;
  try {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    base = testBaseSha(eventName, event);
    if (base) changes = readChanges(base);
  } catch {
    console.warn('::warning::Apple CI diff unavailable; keeping all jobs');
  }
  if (workflow === 'ci-ios' && changes?.some(({ path, status }) => path === 'flake.nix' && status === 'M')) {
    try {
      const show = ref => execFileSync('git', ['show', `${ref}:flake.nix`], { cwd: root, encoding: 'utf8', timeout: 15000 });
      const before = show(base);
      const after = show('HEAD');
      if (flakeCommentReplacement(before, after)) flake = { before, after };
    } catch {
      console.warn('::warning::Could not read both versions of flake.nix; keeping the iOS checks');
    }
  }
  return { base, changes, flake };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, inputFile] = process.argv.slice(2);
  const { GITHUB_EVENT_NAME: eventName, GITHUB_OUTPUT: output, TEST_WORKFLOW: workflow } = process.env;
  if (mode === 'read') {
    const inputs = readAppleInputs(eventName, workflow);
    writeFileSync(inputFile, JSON.stringify(inputs));
    appendFileSync(output, `compare-flake=${Boolean(inputs.flake)}\n`);
  } else if (mode === 'select') {
    const { base, changes, flake } = JSON.parse(readFileSync(inputFile, 'utf8'));
    const unchangedFlake = Boolean(flake) && unchangedFlakeExpression(flake);
    const plan = selectAppleTests(workflow, eventName, changes, { base, unchangedFlake });
    console.log(JSON.stringify(plan, null, 2));
    appendFileSync(output, `plan=${JSON.stringify(plan)}\n`);
  } else {
    throw new Error(`Unknown Apple CI selection mode: ${mode}`);
  }
}

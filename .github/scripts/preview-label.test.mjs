import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';

const workflow = readFileSync(new URL('../workflows/cd-preview-label.yaml', import.meta.url), 'utf8');
const source = workflow.split('          script: |\n')[1].split('\n').map(line => line.slice(12)).join('\n');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const run = new AsyncFunction('github', 'context', 'core', 'process', source);
const processEnv = {env: {GITHUB_WORKSPACE: fileURLToPath(new URL('../../', import.meta.url))}};

function fixture({author = 'human', labeled = false, draft = false, history = [], previousFiles = [{filename: 'frontend/pnpm-lock.yaml'}]} = {}) {
  const calls = [];
  const pr = {
    number: 42, state: 'open', draft, user: {login: author},
    base: {sha: '0'.repeat(40)}, head: {sha: 'b'.repeat(40), repo: {full_name: 'Zli-UoA/zoo2'}},
    labels: labeled ? [{name: 'preview'}] : [],
  };
  const listFiles = () => ({data: [{filename: 'frontend/pnpm-lock.yaml'}]});
  const github = {
    paginate: async (list, params, map = response => response.data) => map(await list(params)),
    rest: {
      pulls: {get: async () => ({data: pr}), listFiles},
      repos: {
        compareCommitsWithBasehead: ({basehead}) => {
          assert.equal(basehead, `${'0'.repeat(40)}...${'a'.repeat(40)}`);
          return {data: {files: previousFiles, commits: []}};
        },
      },
      issues: {
        listEvents: () => ({data: history}),
        addLabels: async ({labels}) => {
          calls.push(['add', labels]);
          pr.labels = [{name: 'preview'}];
        },
        removeLabel: async ({name}) => calls.push(['remove', name]),
      },
      actions: {createWorkflowDispatch: async ({workflow_id, ref, inputs}) => calls.push([workflow_id, ref, inputs])},
    },
  };
  const invoke = (action, attempt = 1) => run(github, {
    repo: {owner: 'Zli-UoA', repo: 'zoo2'},
    payload: {action, repository: {default_branch: 'main'}, before: 'a'.repeat(40),
      pull_request: {number: pr.number, labels: labeled ? [{name: 'preview'}] : [],
        head: {sha: action === 'opened' ? 'a'.repeat(40) : pr.head.sha}}},
  }, {notice() {}}, {env: {...processEnv.env, GITHUB_RUN_ATTEMPT: String(attempt)}});
  return {calls, github, invoke, pr};
}

const dispatch = ['cd-images.yaml', 'main', {preview_pr: '42', preview_sha: 'b'.repeat(40)}];

test('only the default-branch target workflow has label write access', () => {
  assert.match(workflow, /^  pull_request_target:/m);
  assert.doesNotMatch(workflow, /^  workflow_call:/m);
  assert.match(workflow, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.match(workflow, /^ {6}pull-requests: write$/m);
  assert.doesNotMatch(workflow, /^\s+issues: write$/m);
  const images = readFileSync(new URL('../workflows/cd-images.yaml', import.meta.url), 'utf8');
  assert.doesNotMatch(images, /issues: write|pull-requests: write|cd-preview-label.yaml/);
});

test('the first frontend change on synchronize adds the label and dispatches unless it was manually removed', async () => {
  const previousFiles = [{filename: 'docs/example.md'}];
  const fresh = fixture({previousFiles});
  await fresh.invoke('synchronize');
  assert.deepEqual(fresh.calls, [['add', ['preview']], dispatch]);

  const removed = fixture({previousFiles, history: [{event: 'unlabeled', label: {name: 'preview'}}]});
  await removed.invoke('synchronize', 3);
  assert.deepEqual(removed.calls, []);
});

test('a delayed opened event after synchronize dispatches the newest head once', async () => {
  const f = fixture();
  await f.invoke('synchronize');
  assert.deepEqual(f.calls, []);
  await f.invoke('opened');
  assert.deepEqual(f.calls, [['add', ['preview']], dispatch]);
});

test('retry recovers failed auto-labeling but respects an intervening removal', async () => {
  const f = fixture();
  const add = f.github.rest.issues.addLabels;
  f.github.rest.issues.addLabels = async () => { throw new Error('503'); };
  await assert.rejects(f.invoke('opened'), /503/);
  f.github.rest.issues.addLabels = add;
  await f.invoke('opened', 2);
  assert.deepEqual(f.calls, [['add', ['preview']], dispatch]);
  const removed = fixture({history: [{event: 'unlabeled', label: {name: 'preview'}}]});
  await removed.invoke('opened', 2);
  assert.deepEqual(removed.calls, []);
});

test('manual labels and labeled updates dispatch without rewriting labels', async () => {
  for (const action of ['labeled', 'synchronize']) {
    const f = fixture({labeled: true});
    await f.invoke(action);
    assert.deepEqual(f.calls, [dispatch]);
  }
});

test('draft and Dependabot labels are removed and forks are ignored', async () => {
  for (const options of [{draft: true}, {author: 'dependabot[bot]'}]) {
    const f = fixture({...options, labeled: true});
    await f.invoke('labeled');
    assert.deepEqual(f.calls, [['remove', 'preview']]);
  }
  const fork = fixture({labeled: true});
  fork.pr.head.repo.full_name = 'fork/zoo2';
  await fork.invoke('labeled');
  assert.deepEqual(fork.calls, []);
});

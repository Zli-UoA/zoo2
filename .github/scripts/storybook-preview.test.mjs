import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {hadStorybookPreviewChanges, wantsStorybookPreview} from './storybook-preview.mjs';

const readWorkflow = name => readFileSync(new URL('../workflows/' + name + '.yaml', import.meta.url), 'utf8');
const labelWorkflow = readWorkflow('cd-storybook-label');
const previewWorkflow = readWorkflow('cd-storybook');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const workspace = fileURLToPath(new URL('../../', import.meta.url));

function workflowScripts(workflow) {
  return [...workflow.matchAll(/^          script: \|\n((?:^ {12}[^\n]*\n|^\n)*)/gm)].map(([, body]) =>
    new AsyncFunction('github', 'context', 'core', 'process', body.replace(/^ {12}/gm, '')));
}

const [label] = workflowScripts(labelWorkflow);
const [check, deploy] = workflowScripts(previewWorkflow);
const repo = {owner: 'Zli-UoA', repo: 'zoo2'};
const head = 'b'.repeat(40);
const oldHead = 'a'.repeat(40);
const source = {filename: 'frontend/src/components/Button.stories.tsx'};
const backend = {filename: 'backend/src/main.rs'};
const storybook = {name: 'storybook'};
const dispatch = ['cd-storybook.yaml', 'main', {preview_pr: '42', preview_sha: head}];

function fixture({files = [source], previous = [backend], history = [], labels = [], beforePrRead, ...overrides} = {}) {
  const pr = {
    number: 42, state: 'open', draft: false, user: {login: 'human'}, labels,
    base: {sha: '0'.repeat(40)}, head: {sha: head, repo: {full_name: 'Zli-UoA/zoo2'}},
    ...overrides,
  };
  const writes = [];
  const output = {};
  let prReads = 0;
  const github = {
    paginate: async (list, options, map) => {
      const response = await list(options);
      if (!map) return response;
      let finished = false;
      const done = () => { finished = true; };
      const result = [].concat(map(response, done));
      // GitHub omits files from later pages of commits.
      return finished ? result : result.concat(map({data: {}}, done));
    },
    rest: {
      pulls: {
        get: async () => {
          beforePrRead?.(pr, ++prReads);
          return {data: structuredClone(pr)};
        },
        listFiles: () => files,
      },
      repos: {compareCommitsWithBasehead: async () => {
        if (previous instanceof Error) throw previous;
        return {data: {files: previous}};
      }},
      issues: {
        listEvents: () => history,
        addLabels: async ({labels}) => {
          pr.labels = labels.map(name => ({name}));
          writes.push(['add', labels]);
        },
        removeLabel: async ({name}) => {
          pr.labels = pr.labels.filter(label => label.name !== name);
          writes.push(['remove', name]);
        },
      },
      actions: {createWorkflowDispatch: async ({workflow_id, ref, inputs}) => writes.push([workflow_id, ref, inputs])},
    },
  };
  const run = (script, payload) => script(github, {repo, payload}, {
    setOutput: (key, value) => { output[key] = value; },
    setFailed: (message) => { throw new Error(message); },
    notice() {},
  }, {env: {GITHUB_WORKSPACE: workspace}});
  const labelEvent = (action, eventLabels = labels) => run(label, {
    action, pull_request: {number: pr.number, labels: eventLabels},
    before: oldHead, repository: {default_branch: 'main'},
  });
  const publishEvent = (script, inputs = dispatch[2]) => run(script, {inputs});
  return {pr, writes, output, labelEvent, publishEvent};
}

test('only Storybook build inputs qualify, including deletions and renames away from the frontend', () => {
  const excluded = [
    backend.filename, 'crates/zoo-crypto-wasm/src/lib.rs', 'frontend/README.md', 'frontend/.storybook/coverage.json',
    'frontend/src/media-preview-entry.tsx', 'frontend/src/android-phone/App.tsx', 'frontend/e2e/helpers.ts',
    'frontend/src/test/setup.ts', 'frontend/src/Widget.test.tsx', 'frontend/src/network.spec.ts',
    'frontend/playwright.oidc.config.ts', 'frontend/scripts/storybook-audit.mjs', 'frontend/.storybook/vitest.setup.ts',
  ];
  assert.equal(wantsStorybookPreview(excluded.map(filename => ({filename, status: 'removed'}))), false);
  for (const filename of [
    source.filename, 'frontend/.storybook/preview.tsx', 'frontend/src/styles.css', 'frontend/package.json',
    'frontend/pnpm-lock.yaml', 'frontend/build/pdf-assets.ts', 'frontend/public/mockServiceWorker.js',
  ]) assert.equal(wantsStorybookPreview([{filename}]), true, filename);
  assert.equal(wantsStorybookPreview([{...backend, previous_filename: source.filename}]), true);
  assert.equal(wantsStorybookPreview([{...source, status: 'removed'}]), true);
});

test('the PR file limit opts in and the Compare API limit prevents synchronize from opting back in', () => {
  for (const [limit, predicate] of [[3000, wantsStorybookPreview], [300, hadStorybookPreviewChanges]]) {
    assert.equal(predicate(Array(limit - 1).fill(backend)), false);
    assert.equal(predicate(Array(limit).fill(backend)), true);
  }
  assert.equal(hadStorybookPreviewChanges(undefined), true);
});

test('only matching changes auto-label, including the first qualifying push', async () => {
  for (const action of ['opened', 'synchronize']) {
    const matching = fixture();
    await matching.labelEvent(action);
    assert.deepEqual(matching.writes, [['add', ['storybook']], dispatch]);
  }
  const unrelated = fixture({files: [backend]});
  await unrelated.labelEvent('opened');
  assert.deepEqual(unrelated.writes, []);
});

test('the first qualifying push rechecks the PR diff when another push arrives', async () => {
  const newerHead = 'c'.repeat(40);
  for (const keepsStory of [true, false]) {
    const files = [source];
    const f = fixture({
      files,
      beforePrRead(pr, read) {
        if (read !== 2) return;
        pr.head.sha = newerHead;
        if (!keepsStory) files.splice(0, files.length, backend);
      },
    });
    await f.labelEvent('synchronize');
    const newerDispatch = [dispatch[0], dispatch[1], {...dispatch[2], preview_sha: newerHead}];
    assert.deepEqual(f.writes, keepsStory ? [['add', ['storybook']], newerDispatch] : []);
  }
});

test('synchronize respects manual removal and incomplete comparisons, while reopen and ready can opt back in', async () => {
  const removed = {event: 'unlabeled', label: storybook};
  for (const options of [
    {previous: [backend, source]}, {previous: Array(300).fill(backend)}, {previous: null},
    {previous: Object.assign(new Error('Previous head missing'), {status: 404})},
    {history: [removed]},
  ]) {
    const f = fixture(options);
    await f.labelEvent('synchronize');
    assert.deepEqual(f.writes, []);
  }
  const delayed = fixture();
  await delayed.labelEvent('synchronize', [storybook]);
  assert.deepEqual(delayed.writes, []);
  for (const action of ['reopened', 'ready_for_review']) {
    const f = fixture({history: [removed, {event: action}]});
    await f.labelEvent(action);
    assert.deepEqual(f.writes, [['add', ['storybook']], dispatch]);
  }
});

test('a manual label removal during the latest PR read prevents auto-labeling', async () => {
  const history = [];
  const f = fixture({
    history,
    beforePrRead(_pr, read) {
      if (read === 2) history.push({event: 'labeled', label: storybook}, {event: 'unlabeled', label: storybook});
    },
  });
  await f.labelEvent('synchronize');
  assert.deepEqual(f.writes, []);
});

test('manual opt-in dispatches without build inputs, and drafts and Dependabot lose the label', async () => {
  const manual = fixture({files: [backend], labels: [storybook]});
  for (const action of ['labeled', 'synchronize']) await manual.labelEvent(action);
  assert.deepEqual(manual.writes, [dispatch, dispatch]);
  for (const options of [{draft: true}, {user: {login: 'dependabot[bot]'}}]) {
    const f = fixture({labels: [storybook], ...options});
    await f.labelEvent('labeled');
    assert.deepEqual(f.writes, [['remove', 'storybook']]);
  }
  const fork = fixture({labels: [storybook]});
  fork.pr.head.repo.full_name = 'fork/zoo2';
  await fork.labelEvent('labeled');
  assert.deepEqual(fork.writes, []);
});

test('the label is kept when a draft becomes ready before removal, and is not added when a PR becomes a draft', async () => {
  const ready = fixture({
    draft: true, labels: [storybook],
    beforePrRead(pr, read) { if (read === 2) pr.draft = false; },
  });
  await ready.labelEvent('converted_to_draft');
  assert.deepEqual(ready.writes, []);
  const draft = fixture({
    beforePrRead(pr, read) { if (read === 2) pr.draft = true; },
  });
  await draft.labelEvent('opened');
  assert.deepEqual(draft.writes, []);
});

test('a ready event restores an automatically removed label and respects a later human removal', async () => {
  const automaticRemoval = {event: 'unlabeled', label: storybook, actor: {login: 'github-actions[bot]'}};
  const ready = {event: 'ready_for_review'};
  const restored = fixture({history: [ready, automaticRemoval]});
  await restored.labelEvent('ready_for_review', [storybook]);
  assert.deepEqual(restored.writes, [['add', ['storybook']], dispatch]);
  const humanRemoval = {...automaticRemoval, actor: {login: 'maintainer'}};
  const stopped = fixture({history: [ready, humanRemoval, automaticRemoval]});
  await stopped.labelEvent('ready_for_review', [storybook]);
  assert.deepEqual(stopped.writes, []);
});

test('the default-branch dispatch build disables dependency caching in both setup actions', () => {
  const buildJob = previewWorkflow.split(/^  build:$/m)[1].split(/^  deploy:$/m)[0];
  const [pnpm, node] = buildJob.split(/uses: (?:pnpm\/action-setup|actions\/setup-node)@/).slice(1);
  assert.match(pnpm, /^          cache: false$/m);
  assert.match(node, /^          package-manager-cache: false$/m);
  assert.doesNotMatch(node, /^\s+cache:/m);
});

test('the label handler uses trusted code and deploy consumes static artifacts without checking out the PR', () => {
  assert.match(labelWorkflow, /^  pull_request_target:$/m);
  assert.match(labelWorkflow, /^          ref: \$\{\{ github\.event\.repository\.default_branch \}\}$/m);
  assert.match(labelWorkflow, /^ {6}pull-requests: write$/m);
  assert.doesNotMatch(labelWorkflow, /^\s+issues: write$/m);
  assert.match(previewWorkflow, /^  workflow_dispatch:$/m);
  assert.doesNotMatch(previewWorkflow, /pull_request_target|select-tests\.yaml/);
  const [buildJob, deployJob] = previewWorkflow.split(/^  deploy:$/m);
  assert.match(buildJob, /^    needs: check$/m);
  assert.doesNotMatch(buildJob, /secrets\./);
  assert.match(deployJob, /download-artifact/);
  assert.doesNotMatch(deployJob, /actions\/checkout/);
  for (const name of ['_worker.js', '_headers', '_redirects', '_routes.json']) {
    assert.ok(deployJob.includes('storybook-static/' + name), name);
  }
  assert.match(deployJob, /group: storybook-preview-deploy-\$\{\{ inputs.preview_pr \}\}\n +cancel-in-progress: false\n +queue: max/);
  assert.match(deployJob, /if: steps.current.outputs.publish == 'true'\n +id: deploy/);
});

test('dispatch checks eligibility before building and checks the current head and label again before deploying', async () => {
  const f = fixture({labels: [storybook]});
  await f.publishEvent(check);
  await f.publishEvent(deploy);
  assert.deepEqual(f.output, {build: 'true', publish: 'true'});
  f.pr.head.sha = oldHead;
  await f.publishEvent(deploy);
  assert.equal(f.output.publish, 'false');
  f.pr.head.sha = head;
  f.pr.labels = [];
  await f.publishEvent(deploy);
  assert.equal(f.output.publish, 'false');
  for (const invalid of [
    {draft: true}, {state: 'closed'}, {user: {login: 'dependabot[bot]'}},
    {head: {sha: head, repo: {full_name: 'fork/zoo2'}}},
  ]) {
    const f = fixture({labels: [storybook], ...invalid});
    await f.publishEvent(check);
    assert.equal(f.output.build, 'false');
  }
  await assert.rejects(f.publishEvent(check, {...dispatch[2], preview_sha: 'main'}), /full commit SHA/);
});

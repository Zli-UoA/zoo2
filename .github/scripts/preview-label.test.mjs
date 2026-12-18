import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';

const workflow = readFileSync(new URL('../workflows/cd-preview-label.yaml', import.meta.url), 'utf8');
const source = workflow.split('          script: |\n')[1].split('\n').map(line => line.slice(12)).join('\n');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const run = new AsyncFunction('github', 'context', 'core', 'process', source);
const processEnv = {env: {GITHUB_WORKSPACE: fileURLToPath(new URL('../../', import.meta.url))}};

async function labelChanges({author, actor = author, labeled = false, action = 'ready_for_review',
  eventLabeled = labeled, draft = false, eventName = 'pull_request'}) {
  const calls = [];
  const pr = {
    number: 42,
    head: {repo: {full_name: "Zli-UoA/zoo2"}},
    state: 'open',
    draft,
    user: {login: author},
    labels: labeled ? [{name: 'preview'}] : [],
  };
  const listFiles = () => [{filename: 'frontend/pnpm-lock.yaml'}];
  const github = {
    paginate: async (list) => list(),
    rest: {
      pulls: {get: async () => ({data: pr}), listFiles},
      issues: {
        addLabels: async ({labels}) => calls.push(['add', labels]),
        removeLabel: async ({name}) => calls.push(['remove', name]),
      },
    },
  };
  const context = {
    actor,
    eventName,
    repo: {owner: 'Zli-UoA', repo: 'zoo2'},
    payload: {action, pull_request: {number: pr.number, labels: eventLabeled ? [{name: 'preview'}] : []}},
  };
  await run(github, context, {notice() {}, setOutput: (name, value) => calls.push([name, value])}, processEnv);
  return calls;
}

test('does not assign a preview to a Dependabot PR even when a maintainer triggers the event', async () => {
  assert.deepEqual(await labelChanges({author: 'dependabot[bot]', actor: 'maintainer'}), []);
});

test('removes an existing preview label from a Dependabot PR', async () => {
  assert.deepEqual(await labelChanges({author: 'dependabot[bot]', labeled: true}), [['remove', 'preview']]);
});

test('still assigns a preview to a ready human-authored frontend PR', async () => {
  assert.deepEqual(await labelChanges({author: 'contributor'}), [['add', ['preview']], ['eligible', 'true']]);
});

test("manual labeling and subsequent updates continue without another label write", async () => {
  for (const action of ["labeled", "synchronize"]) {
    assert.deepEqual(await labelChanges({author: "human", action, labeled: true}), [["eligible", "true"]]);
  }
});

test("removal while queued and draft conversion cannot authorize publishing", async () => {
  assert.deepEqual(await labelChanges({author: "human", eventLabeled: true, action: "synchronize"}), []);
  assert.deepEqual(await labelChanges({author: "human", draft: true, labeled: true, eventName: "pull_request_target"}),
    [["remove", "preview"]]);
});

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {crc32, deflateRawSync, deflateSync} from 'node:zlib';
import {
  LINK_END, LINK_START, MARKER, cleanup, composeComment, composePrBodyLink, diffImages, extractImages, imageName, loadConfig, noteSection,
  planCleanup, planImages, publish, readZip, updateBranch, validateConfig,
} from './pr-images.mjs';

const config = loadConfig();
const android = config.sources.find(s => s.key === 'android');
const repo = {owner: 'Zli-UoA', repo: 'zoo2'};
const png = text => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(text)]);
const shot = name => `ui-preview/build/reports/android-ui/${name}`;

// 最小の zip を作る。size を偽ると、central directory の大きさと中身が食い違う zip になる。
function zip(files, {store = false} = {}) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const {name, data, size = data.length} of files) {
    const body = store ? data : deflateRawSync(data);
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(size, 22); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(store ? 0 : 8, 10);
    central.writeUInt32LE(body.length, 20); central.writeUInt32LE(size, 24); central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, body);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test('config lists the workflow_run subscriptions and stays valid', () => {
  assert.equal(android.artifact, 'zoo-android-test-reports');
  const workflow = readFileSync(new URL('../workflows/pr-images.yaml', import.meta.url), 'utf8');
  const subscribed = workflow.split('  workflow_run:\n')[1].split('    types:')[0]
    .split('\n').flatMap(line => line.match(/^\s+- "(.+)"$/)?.[1] ?? []);
  assert.deepEqual(subscribed.sort(), [...new Set(config.sources.map(s => s.workflow))].sort());
  assert.throws(() => validateConfig({...config, branch: 'main'}), /branch/);
  assert.throws(() => validateConfig({...config, sources: [{...android, paths: ['../x/']}]}), /paths/);
  assert.throws(() => validateConfig({...config, sources: [android, android]}), /key/);
  assert.throws(() => validateConfig({...config, sources: [{...android, baselineWorkflow: '../x'}]}), /baselineWorkflow/);
  assert.doesNotThrow(() => validateConfig({...config, sources: [{...android, paths: ['']}]}));
});

test('privileged jobs run only default-branch code and keep the token minimal', () => {
  const workflow = readFileSync(new URL('../workflows/pr-images.yaml', import.meta.url), 'utf8');
  assert.match(workflow, /^permissions: \{\}$/m);
  const jobs = workflow.split(/^  (?=[\w-]+:\n)/m);
  for (const name of ['publish', 'cleanup']) {
    const job = jobs.find(j => j.startsWith(`${name}:`));
    assert.match(job, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/, name);
    assert.match(job, /persist-credentials: false/, name);
    assert.match(job, /group: pr-images-branch\n\s+queue: max/, name);
    assert.doesNotMatch(job, /head_sha|head\.sha|head_ref|pull_request\.head\.ref|run:/, name);
  }
  const publishJob = jobs.find(j => j.startsWith('publish:'));
  assert.match(publishJob, /head_repository\.full_name == github\.repository/);
  assert.match(publishJob, /workflow_run\.event == 'pull_request'/);
});

test('zip reader extracts only safe PNG names and enforces limits', () => {
  const archive = zip([
    {name: shot('home-light.png'), data: png('home')},
    {name: shot('stored.png'), data: png('stored')},
    {name: shot('../escape.png'), data: png('x')},
    {name: shot('bad name.png'), data: png('x')},
    {name: shot('not-png.png'), data: Buffer.from('<svg/>')},
    {name: 'build/reports/tests/index.html', data: Buffer.from('<html>')},
  ]);
  const {images, skipped} = extractImages(archive, android, config);
  assert.deepEqual([...images.keys()].sort(), ['home-light.png', 'stored.png']);
  assert.deepEqual(skipped, ['not-png.png']);
  assert.equal(imageName(shot('nested/dir/a.png'), android), 'nested/dir/a.png');
  assert.equal(imageName(shot('.hidden.png'), android), null);
  assert.equal(imageName('other/a.png', android), null);

  const stored = readZip(zip([{name: 'a.png', data: png('a')}], {store: true}), {accept: () => true, maxEntryBytes: 100, maxTotalBytes: 100});
  assert.deepEqual(stored.entries[0].data, png('a'));
  const big = readZip(zip([{name: 'a.png', data: png('a'.repeat(200))}]), {accept: () => true, maxEntryBytes: 100, maxTotalBytes: 1000});
  assert.deepEqual(big.skipped, ['a.png']);
  assert.throws(() => readZip(zip([{name: 'a.png', data: png('a'), size: 9}, {name: 'b.png', data: png('b'), size: 9}]), {accept: () => true, maxEntryBytes: 100, maxTotalBytes: 10}), /size limit/);
  // 宣言より大きく展開される zip bomb は inflate の上限で止める。
  assert.throws(() => readZip(zip([{name: 'a.png', data: Buffer.alloc(1 << 20), size: 10}]), {accept: () => true, maxEntryBytes: 100, maxTotalBytes: 100}));
  assert.throws(() => readZip(Buffer.from('not a zip'), {accept: () => true, maxEntryBytes: 1, maxTotalBytes: 1}), /central directory/);
});

const images = entries => new Map(Object.entries(entries).map(([name, text]) => [name, {data: png(text), hash: createHash('sha256').update(png(text)).digest('hex')}]));

test('diff and plan prefer changed images and respect the image limit', () => {
  const diff = diffImages(images({a: '1', b: '2', c: 'new', d: 'new'}), images({a: '1', b: 'old', e: 'gone'}));
  assert.deepEqual(diff, {changed: ['b'], added: ['c', 'd'], removed: ['e'], unchanged: 1, removedUnknown: false});
  assert.deepEqual(planImages(diff, 2), {changed: ['b'], added: ['c'], omitted: 1});
  assert.deepEqual(diffImages(images({a: '1'}), null), {changed: [], added: ['a'], removed: [], unchanged: 0, removedUnknown: false});
  // 比較対象外の名前は、どの区分にも入れない。撮影の完了を確かめられない実行では、削除を判定しない。
  const excluded = diffImages(images({a: '1', big: 'x'}), images({a: '2', big: 'y', huge: 'z'}), {excluded: new Set(['big', 'huge'])});
  assert.deepEqual(excluded, {changed: ['a'], added: [], removed: [], unchanged: 0, removedUnknown: false});
  const partial = diffImages(images({a: '2'}), images({a: '1', b: '1'}), {judgeRemoved: false});
  assert.deepEqual(partial, {changed: ['a'], added: [], removed: [], unchanged: 0, removedUnknown: true});
});

test('comment sections are replaced in place and other sources are kept', () => {
  const ios = {key: 'ios', label: 'iOS'};
  const first = composeComment(null, 'android', noteSection(android, 'one'), config, repo);
  assert.ok(first.startsWith(MARKER));
  const both = composeComment(first, 'ios', noteSection(ios, 'ios'), config, repo);
  const updated = composeComment(both, 'android', noteSection(android, 'two'), config, repo);
  assert.match(updated, /two/);
  assert.doesNotMatch(updated, /one/);
  assert.match(updated, /ios/);
  assert.equal(updated.match(/pr-images:android:start/g).length, 1);
});

// GitHub API の最小の偽物。ブランチは path → blob SHA の Map で持つ。
function fakeGitHub({pr = {}, comments = [], branch = null, artifacts = {}, zips = {}, baselineRuns = [{id: 900, run_number: 9, html_url: 'https://github.com/x/actions/runs/900'}], failUpdate = 0, forbid = false} = {}) {
  const state = {branch, commits: [], comments: [...comments], blobs: new Map(), trees: new Map(), calls: []};
  let next = 0;
  const id = prefix => `${prefix}${++next}`;
  const pull = {number: 7, state: 'open', body: '', head: {sha: 'a'.repeat(40), repo: {full_name: 'Zli-UoA/zoo2'}}, ...pr};
  state.pull = pull;
  const github = {
    paginate: async (fn, params) => {
      const {data} = await fn(params);
      return data.artifacts ?? data;
    },
    rest: {
      pulls: {
        get: async ({pull_number}) => ({headers: {etag: '"v1"'}, data: {...pull, number: pull_number, state: pull_number === pull.number ? pull.state : 'closed'}}),
        list: async () => ({data: [pull]}),
        update: async ({body}) => { if (forbid) throw Object.assign(new Error('Resource not accessible'), {status: 403}); pull.body = body; },
      },
      actions: {
        listWorkflowRunArtifacts: async ({run_id, name}) => ({data: {artifacts: (artifacts[run_id] ?? []).filter(a => name === undefined || a.name === name)}}),
        downloadArtifact: async ({artifact_id}) => ({data: zips[artifact_id]}),
        listWorkflowRuns: async ({page = 1, per_page}) => ({
          data: {workflow_runs: baselineRuns.slice((page - 1) * per_page, page * per_page)},
        }),
      },
      issues: {
        listComments: async () => ({data: state.comments}),
        createComment: async ({body}) => { if (forbid) throw Object.assign(new Error('Resource not accessible'), {status: 403}); state.comments.push({id: 1, body, user: {login: 'github-actions[bot]'}}); return {data: {html_url: 'https://github.com/Zli-UoA/zoo2/pull/7#issuecomment-1'}}; },
        updateComment: async ({comment_id, body}) => { state.comments.find(c => c.id === comment_id).body = body; return {data: {html_url: 'https://github.com/Zli-UoA/zoo2/pull/7#issuecomment-1'}}; },
      },
      git: {
        getRef: async () => { if (!state.branch) throw Object.assign(new Error('Not Found'), {status: 404}); return {data: {object: {sha: state.branch.sha}}}; },
        getCommit: async () => ({data: {tree: {sha: state.branch.tree}, parents: state.branch.parents}}),
        getTree: async () => ({data: {truncated: false, tree: [...state.branch.files].map(([path, sha]) => ({path, sha, type: 'blob'}))}}),
        createBlob: async ({content}) => {
          if (forbid) throw Object.assign(new Error('Resource not accessible'), {status: 403});
          const sha = id('blob'); state.blobs.set(sha, Buffer.from(content, 'base64')); return {data: {sha}};
        },
        createTree: async ({tree}) => { const sha = id('tree'); state.trees.set(sha, new Map(tree.map(e => [e.path, e.sha]))); return {data: {sha}}; },
        createCommit: async ({tree, parents, message}) => { const sha = id('commit'); state.commits.push({sha, tree, parents, message}); return {data: {sha}}; },
        createRef: async ({sha}) => { const c = state.commits.find(x => x.sha === sha); state.branch = {sha, tree: c.tree, parents: [], files: state.trees.get(c.tree)}; },
        updateRef: async ({sha, force}) => {
          state.calls.push({force});
          if (failUpdate-- > 0) throw Object.assign(new Error('Update is not a fast forward'), {status: 422});
          const c = state.commits.find(x => x.sha === sha);
          state.branch = {sha, tree: c.tree, parents: c.parents, files: state.trees.get(c.tree)};
        },
      },
    },
  };
  github.paginate.iterator = async function* (fn, params) {
    for (let page = 1; ; page++) {
      const {data} = await fn({...params, page});
      yield {data: data.workflow_runs};
      if (data.workflow_runs.length < params.per_page) break;
    }
  };
  return {github, state};
}

const core = () => { const log = []; return {log, notice: m => log.push(m), info: m => log.push(m), warning: m => log.push(`warning: ${m}`)}; };
const runPayload = (extra = {}) => ({
  id: 100, run_attempt: 1, run_number: 12, name: 'CI Android', event: 'pull_request', conclusion: 'success',
  workflow_id: 55, head_sha: 'a'.repeat(40), head_branch: 'feature', html_url: 'https://github.com/Zli-UoA/zoo2/actions/runs/100',
  head_repository: {full_name: 'Zli-UoA/zoo2'}, pull_requests: [{number: 7}], ...extra,
});
const context = run => ({repo, eventName: 'workflow_run', payload: {workflow_run: run, repository: {default_branch: 'main'}}});
const artifact = (id, name = 'zoo-android-test-reports') => ({id, name, expired: false, size_in_bytes: 1000});
const androidZip = files => zip(Object.entries(files).map(([name, text]) => ({name: shot(name), data: png(text)})));

test('publish uploads changed images to the branch and posts one comment', async () => {
  const {github, state} = fakeGitHub({
    artifacts: {100: [artifact(1)], 900: [artifact(2)]},
    zips: {1: androidZip({'home.png': 'new', 'same.png': 's', 'added.png': 'x'}), 2: androidZip({'home.png': 'old', 'same.png': 's', 'gone.png': 'g'})},
  });
  const result = await publish({github, context: context(runPayload()), core: core(), config, now: new Date('2026-12-11T23:59:00Z')});
  assert.equal(result.posted, 7);
  const files = [...state.branch.files.keys()].sort();
  assert.deepEqual(files, [
    'README.md',
    'pr/7/android/2026-12-12-100-1/after/added.png',
    'pr/7/android/2026-12-12-100-1/after/home.png',
    'pr/7/android/2026-12-12-100-1/before/home.png',
  ]);
  assert.deepEqual(state.blobs.get(state.branch.files.get('pr/7/android/2026-12-12-100-1/before/home.png')), png('old'));
  assert.equal(state.comments.length, 1);
  const body = state.comments[0].body;
  assert.match(body, /変更 1・追加 1・削除 1・変更なし 1/);
  assert.match(body, /https:\/\/github\.com\/Zli-UoA\/zoo2\/blob\/ci-pr-images\/pr\/7\/android\/2026-12-12-100-1\/after\/home\.png\?raw=true/);
  assert.match(body, /`gone\.png`/);

});

test('a later run replaces the earlier images and updates the same comment', async () => {
  const zips = {1: androidZip({'home.png': 'new'}), 2: androidZip({'home.png': 'old'}), 3: androidZip({'home.png': 'old'})};
  const {github, state} = fakeGitHub({artifacts: {100: [artifact(1)], 101: [artifact(3)], 900: [artifact(2)]}, zips});
  await publish({github, context: context(runPayload()), core: core(), config, now: new Date('2026-12-12T00:00:00Z')});
  await publish({github, context: context(runPayload({id: 101})), core: core(), config, now: new Date('2026-12-13T00:00:00Z')});
  assert.equal(state.comments.length, 1);
  assert.match(state.comments[0].body, /main との差分はありません/);
  assert.deepEqual([...state.branch.files.keys()], ['README.md']);
});

test('a viewer-only run replaces the previous Android images and keeps the iOS section', async () => {
  const ios = {key: 'ios', label: 'iOS'};
  const head = runPayload().head_sha;
  const pr = {head: {sha: head, repo: {full_name: 'Zli-UoA/zoo2'}}};
  const {github, state} = fakeGitHub({
    pr,
    artifacts: {100: [artifact(1)], 101: [artifact(3, 'zoo-android-captures-skipped-2')], 900: [artifact(2)]},
    zips: {1: androidZip({'home.png': 'new'}), 2: androidZip({'home.png': 'old'})},
  });
  await publish({github, context: context(runPayload()), core: core(), config});
  state.comments[0].body = composeComment(state.comments[0].body, ios.key, noteSection(ios, 'iOS images'), config, repo);
  pr.head.sha = 'b'.repeat(40);
  await publish({github, context: context(runPayload({id: 101, run_attempt: 2, head_sha: pr.head.sha})), core: core(), config});
  assert.equal(state.comments.length, 1);
  assert.match(state.comments[0].body, /変更内容に応じて Android の画面撮影を省略しました/);
  assert.match(state.comments[0].body, /iOS images/);
  assert.doesNotMatch(state.comments[0].body, /home\.png/);
  assert.deepEqual([...state.branch.files.keys()], ['README.md']);
});

test('iOS removes the previous images only for a capture-skip marker from the current attempt', async () => {
  const name = 'iOSビルド環境の検証';
  const pr = {head: {sha: runPayload().head_sha, repo: {full_name: 'Zli-UoA/zoo2'}}};
  const {github, state} = fakeGitHub({
    pr,
    artifacts: {100: [artifact(1, 'zoo-ios-screenshots')],
      101: [artifact(2, 'zoo-ios-captures-skipped-1'), artifact(3, 'zoo-ios-captures-skipped-3')]},
    zips: {1: zip([{name: 'home.png', data: png('original')}])},
    baselineRuns: [],
  });
  await publish({github, context: context(runPayload({name})), core: core(), config});
  pr.head.sha = 'b'.repeat(40);
  const next = runPayload({name, id: 101, head_sha: pr.head.sha});
  await publish({github, context: context({...next, run_attempt: 2, conclusion: 'failure'}), core: core(), config});
  assert.match(state.comments[0].body, /home\.png/);
  await publish({github, context: context({...next, run_attempt: 3}), core: core(), config});
  assert.equal(state.comments.length, 1);
  assert.match(state.comments[0].body, /iOS の画面撮影を省略しました/);
  assert.doesNotMatch(state.comments[0].body, /home\.png/);
  assert.deepEqual([...state.branch.files.keys()], ['README.md']);
});

test('publish does nothing for forks, stale heads, missing artifacts or no differences', async () => {
  for (const [run, options, reason] of [
    [runPayload({head_repository: {full_name: 'someone/zoo2'}}), {}, /fork/],
    [runPayload({event: 'push'}), {}, /not a pull_request/],
    [runPayload({conclusion: 'cancelled'}), {}, /cancelled/],
    [runPayload({name: 'CI Frontend'}), {}, /no source/],
    [runPayload(), {pr: {head: {sha: 'b'.repeat(40), repo: {full_name: 'Zli-UoA/zoo2'}}}}, /no open pull request/],
    [runPayload(), {pr: {state: 'closed'}}, /no open pull request/],
    [runPayload(), {artifacts: {}}, /no zoo-android-test-reports artifact/],
    [runPayload(), {artifacts: {100: [artifact(3, 'zoo-android-captures-skipped-1')]}}, /no earlier Android images/],
    [runPayload(), {artifacts: {100: [artifact(1)], 900: [artifact(2)]}, zips: {1: androidZip({'a.png': '1'}), 2: androidZip({'a.png': '1'})}}, /no image differences/],
  ]) {
    const {github, state} = fakeGitHub(options);
    const result = await publish({github, context: context(run), core: core(), config});
    assert.match(result.skipped, reason);
    assert.equal(state.branch, null);
    assert.equal(state.comments.length, 0);
  }
});

test('publish without write permission warns and does not fail', async () => {
  const {github, state} = fakeGitHub({forbid: true, artifacts: {100: [artifact(1)]}, zips: {1: androidZip({'a.png': '1'})}, baselineRuns: []});
  const log = core();
  const result = await publish({github, context: context(runPayload()), core: log, config});
  assert.equal(result.skipped, 'no permission');
  assert.equal(state.comments.length, 0);
  assert.ok(log.log.some(m => m.startsWith('warning:')));
});

test('without a baseline, images are shown as added up to the limit', async () => {
  const many = Object.fromEntries(Array.from({length: config.maxImages + 3}, (_, i) => [`s${String(i).padStart(2, '0')}.png`, String(i)]));
  const {github, state} = fakeGitHub({artifacts: {100: [artifact(1)]}, zips: {1: androidZip(many)}, baselineRuns: []});
  await publish({github, context: context(runPayload()), core: core(), config});
  assert.equal([...state.branch.files.keys()].filter(p => p.endsWith('.png')).length, config.maxImages);
  assert.match(state.comments[0].body, /比較元の成果物が見つからない/);
  assert.match(state.comments[0].body, /省きました/);
});

test('the baseline comes from the latest successful main run with captures across pages', async () => {
  const baselineRuns = Array.from({length: 13}, (_, i) => ({
    id: 900 - i, run_number: 90 - i, html_url: `https://github.com/x/actions/runs/${900 - i}`,
  }));
  const {github, state} = fakeGitHub({
    baselineRuns,
    artifacts: {100: [artifact(1)], 900: [artifact(5, 'zoo-android-dictionary-test-reports')],
      891: [artifact(6)], 890: [{...artifact(2), expired: true}], 889: [artifact(3)], 888: [artifact(4)]},
    zips: {1: androidZip({'home.png': 'new'}), 3: androidZip({'home.png': 'old'}), 4: androidZip({'home.png': 'older'}),
      6: zip([{name: 'androidApp/build/reports/tests/index.html', data: Buffer.from('translation tests')}])},
  });
  const list = github.rest.actions.listWorkflowRuns;
  github.rest.actions.listWorkflowRuns = params => {
    assert.equal(params.status, 'success');
    return list(params);
  };
  await publish({github, context: context(runPayload()), core: core(), config});
  assert.match(state.comments[0].body, /\/actions\/runs\/889/);
  assert.match(state.comments[0].body, /変更 1・追加 0/);
});

test('baseline lookup stops after five pages and reports images as added', async () => {
  const baselineRuns = Array.from({length: 51}, (_, i) => ({id: 900 - i}));
  const {github, state} = fakeGitHub({
    baselineRuns,
    artifacts: {100: [artifact(1)], 850: [artifact(2)]},
    zips: {1: androidZip({'home.png': 'new'}), 2: androidZip({'home.png': 'old'})},
  });
  const listRuns = github.rest.actions.listWorkflowRuns;
  const pages = [];
  github.rest.actions.listWorkflowRuns = params => {
    pages.push(params.page);
    return listRuns(params);
  };
  await publish({github, context: context(runPayload()), core: core(), config});
  assert.deepEqual(pages, [1, 2, 3, 4, 5]);
  assert.match(state.comments[0].body, /比較元の成果物が見つからない/);
  assert.match(state.comments[0].body, /変更 0・追加 1/);
});

test('branch updates retry fast-forward conflicts', async () => {
  const {github, state} = fakeGitHub({branch: {sha: 'c0', tree: 't0', parents: [], files: new Map([['README.md', 'r']])}, failUpdate: 1});
  const sha = await updateBranch({github, repo, branch: 'ci-pr-images', message: 'm', change: files => files.set('x.png', {content: png('x')})});
  assert.ok(sha);
  assert.equal(state.calls.length, 2);
  assert.ok(state.calls.every(c => c.force === false));
  assert.match(Buffer.from(state.blobs.get(state.branch.files.get('README.md'))).toString(), /保存期間を過ぎたときに消し/, 'an old README is rewritten');
});

const slot = readFileSync(new URL('../pull_request_template.md', import.meta.url), 'utf8').split('## CI の画像').at(-1);
const templateSlot = '## CI の画像' + slot;
const linkedSlot = url => templateSlot.replace(/<!-- pr-images-link:start -->[^]*?<!-- pr-images-link:end -->/, `${LINK_START}\n[CI の画像](${url})\n${LINK_END}`);

test('composePrBodyLink ignores marker examples inside text and skips ambiguous sections', () => {
  const url = 'https://example.test/c';
  const example = `説明: \`${LINK_START}\` と \`${LINK_END}\` の間を置き換えます。\n\n`;
  assert.equal(composePrBodyLink(example + templateSlot, url), example + linkedSlot(url));
  assert.equal(composePrBodyLink(`<pre>\n${templateSlot}\n</pre>`, url), null);
  const twice = `${LINK_START}\na\n${LINK_END}\n${LINK_START}\nb\n${LINK_END}\n`;
  assert.equal(composePrBodyLink(twice, url), null);
  assert.equal(composePrBodyLink(`${LINK_END}\n${LINK_START}\n`, url), null);
});

test('cleanup plan removes only images past the retention period, whether or not the pull request is closed', () => {
  const paths = ['README.md', 'pr/1/android/2026-11-20-1-1/after/a.png', 'pr/2/android/2026-12-11-2-1/after/a.png', 'pr/3/android/2026-11-01-3-1/after/a.png', 'pr/3/android/2026-12-11-4-1/after/b.png'];
  const now = new Date('2026-12-12T00:00:00Z');
  assert.deepEqual(planCleanup(paths, {retentionDays: 14, now}).map(r => [r.number, r.reason]), [[1, 'expired'], [3, 'expired']]);
  assert.deepEqual(planCleanup(paths, {retentionDays: 14, now: new Date('2026-12-30T00:00:00Z')}).map(r => r.number), [1, 2, 3, 3]);
  // 貼った時刻は分からないので、その日の終わりから数える。12-01 に貼ったものは 12-16 0 時までは残る。
  const one = ['pr/9/android/2026-12-01-1-1/after/a.png'];
  assert.deepEqual(planCleanup(one, {retentionDays: 14, now: new Date('2026-12-15T18:41:00Z')}), []);
  assert.equal(planCleanup(one, {retentionDays: 14, now: new Date('2026-12-16T00:00:00Z')}).length, 1);
});

test('cleanup squashes the branch and notes removed images in the comment', async () => {
  const files = new Map([['README.md', 'r'], ['pr/7/android/2026-12-01-1-1/after/a.png', 'b1'], ['pr/7/android/2026-12-12-2-1/after/a.png', 'b2']]);
  const section = noteSection(android, '<img src="https://github.com/Zli-UoA/zoo2/blob/ci-pr-images/pr/7/android/2026-12-01-1-1/after/a.png?raw=true">');
  const comments = [{id: 5, body: composeComment(null, 'android', section, config, repo), user: {login: 'github-actions[bot]'}}];
  const {github, state} = fakeGitHub({pr: {number: 8, state: 'closed'}, branch: {sha: 'c0', tree: 't0', parents: [{sha: 'p'}], files}, comments});
  const event = {repo, eventName: 'schedule'};
  const now = new Date('2026-12-20T00:00:00Z');
  const dry = await cleanup({github, context: event, core: core(), config, dryRun: true, now});
  assert.deepEqual(dry.removals.map(r => r.prefix), ['pr/7/android/2026-12-01-1-1/']);
  assert.equal(state.branch.sha, 'c0');
  await cleanup({github, context: event, core: core(), config, now});
  assert.deepEqual([...state.branch.files.keys()].sort(), ['README.md', 'pr/7/android/2026-12-12-2-1/after/a.png']);
  assert.deepEqual(state.branch.parents, []);
  assert.deepEqual(state.calls.at(-1), {force: true});
  assert.match(state.comments[0].body, /保存期間（14 日）を過ぎたため/);
  assert.doesNotMatch(state.comments[0].body, /<img/);
});

test('failed runs post changed images but do not report removals', async () => {
  const {github, state} = fakeGitHub({
    artifacts: {100: [artifact(1)], 900: [artifact(2)]},
    zips: {1: androidZip({'home.png': 'new'}), 2: androidZip({'home.png': 'old', 'later.png': 'x'})},
  });
  await publish({github, context: context(runPayload({conclusion: 'failure'})), core: core(), config});
  const body = state.comments[0].body;
  assert.match(body, /変更 1・追加 0・削除 未判定/);
  assert.match(body, /削除は判定していません/);
  assert.doesNotMatch(body, /main との差分はありません/);
  assert.doesNotMatch(body, /later\.png/);
});

test('rate limits fail the job instead of being treated as missing permission', async () => {
  const {github} = fakeGitHub({artifacts: {100: [artifact(1)]}, zips: {1: androidZip({'a.png': '1'})}, baselineRuns: []});
  github.rest.git.createBlob = async () => { throw Object.assign(new Error('API rate limit exceeded'), {status: 403, response: {headers: {'x-ratelimit-remaining': '0'}}}); };
  await assert.rejects(publish({github, context: context(runPayload()), core: core(), config}), /rate limit/);
});

test('a failed comment update keeps the images the comment still shows', async () => {
  const zips = {1: androidZip({'home.png': 'new'}), 2: androidZip({'home.png': 'old'}), 3: androidZip({'home.png': 'newer'})};
  const {github, state} = fakeGitHub({artifacts: {100: [artifact(1)], 101: [artifact(3)], 900: [artifact(2)]}, zips});
  await publish({github, context: context(runPayload()), core: core(), config, now: new Date('2026-12-12T00:00:00Z')});
  github.rest.issues.updateComment = async () => { throw Object.assign(new Error('Server Error'), {status: 500}); };
  await assert.rejects(publish({github, context: context(runPayload({id: 101})), core: core(), config, now: new Date('2026-12-13T00:00:00Z')}), /Server Error/);
  const files = [...state.branch.files.keys()];
  assert.ok(files.some(p => p.startsWith('pr/7/android/2026-12-12-100-1/')), 'images referenced by the comment remain');
  assert.ok(files.some(p => p.startsWith('pr/7/android/2026-12-13-101-1/')));
});

test('cleanup keeps images whose comment could not be updated and fails for a retry', async () => {
  const files = new Map([['README.md', 'r'], ['pr/7/android/2026-12-01-1-1/after/a.png', 'b1']]);
  const comments = [{id: 5, body: composeComment(null, 'android', noteSection(android, '<img src="https://github.com/Zli-UoA/zoo2/blob/ci-pr-images/pr/7/android/2026-12-01-1-1/after/a.png?raw=true">'), config, repo), user: {login: 'github-actions[bot]'}}];
  const {github, state} = fakeGitHub({pr: {number: 8}, branch: {sha: 'c0', tree: 't0', parents: [], files}, comments});
  github.rest.issues.updateComment = async () => { throw Object.assign(new Error('Server Error'), {status: 500}); };
  const event = {repo, eventName: 'schedule'};
  await assert.rejects(cleanup({github, context: event, core: core(), config, now: new Date('2026-12-20T00:00:00Z')}), /re-run/);
  assert.ok(state.branch.sha === 'c0' || state.branch.files.has('pr/7/android/2026-12-01-1-1/after/a.png'));
});

test('a failed run with no visible changes does not claim there is no difference', async () => {
  const {github, state} = fakeGitHub({
    artifacts: {100: [artifact(1)], 101: [artifact(3)], 900: [artifact(2)]},
    zips: {1: androidZip({'home.png': 'new'}), 2: androidZip({'home.png': 'old', 'b.png': 'b'}), 3: androidZip({'home.png': 'old'})},
  });
  await publish({github, context: context(runPayload()), core: core(), config});
  await publish({github, context: context(runPayload({id: 101, conclusion: 'failure'})), core: core(), config});
  const body = state.comments[0].body;
  assert.match(body, /撮影できた画像に、main からの変更・追加はありません/);
  assert.doesNotMatch(body, /main との差分はありません/);
});

test('images excluded on either side are reported by name, even when nothing else changed', async () => {
  const small = {...config, maxImageBytes: 40};
  const {github, state} = fakeGitHub({
    artifacts: {100: [artifact(1)], 900: [artifact(2)]},
    zips: {1: androidZip({'home.png': 'h', 'same.png': 's'}), 2: androidZip({'home.png': 'x'.repeat(64), 'same.png': 's'})},
  });
  const result = await publish({github, context: context(runPayload()), core: core(), config: small});
  assert.equal(result.posted, 7);
  const body = state.comments[0].body;
  assert.match(body, /比較対象外（1）/);
  assert.match(body, /`home\.png`/);
  assert.match(body, /変更 0・追加 0・削除 0・変更なし 1/);
  assert.match(body, /比較できた画像に、main との差分はありません/);
  assert.doesNotMatch(body, /\nmain との差分はありません/);
});

test('iOS uses the newest usable capture within a main run after a partial or full rerun', async () => {
  const iosArtifact = 'zoo-ios-screenshots';
  for (const [attempt, conclusion, captures, expected] of [
    [3, 'success', [{...artifact(4, `${iosArtifact}-2`), expired: true}], 'first capture'],
    [2, 'failure', [artifact(3, `${iosArtifact}-2`)], 'second capture'],
  ]) {
    const {github, state} = fakeGitHub({
      baselineRuns: [[905, 'success', 2], [904, 'cancelled', 2], [903, conclusion, attempt], [902, 'success', 1]]
        .map(([id, conclusion, run_attempt]) => ({id, run_number: id, conclusion, run_attempt, html_url: `https://github.com/x/actions/runs/${id}`})),
      artifacts: {100: [artifact(1, iosArtifact)], 905: [artifact(4, 'zoo-ios-captures-skipped-2'), artifact(4, iosArtifact)],
        904: [artifact(4, `${iosArtifact}-2`)], 903: [artifact(2, `${iosArtifact}-1`), ...captures],
        902: [artifact(4, iosArtifact)]},
      zips: Object.fromEntries(['new', 'first capture', 'second capture', 'wrong run'].map((label, index) =>
        [index + 1, zip([{name: 'home.png', data: png(label)}])])),
    });
    const list = github.rest.actions.listWorkflowRuns;
    github.rest.actions.listWorkflowRuns = params => {
      assert.equal(params.status, 'completed');
      return list(params);
    };
    const result = await publish({github, context: context(runPayload({name: 'iOSビルド環境の検証'})), core: core(), config});
    assert.equal(result.posted, 7);
    assert.match(state.comments[0].body, /\/actions\/runs\/903/);
    const before = [...state.branch.files].find(([path]) => path.endsWith('/before/home.png'))?.[1];
    assert.deepEqual(state.blobs.get(before), png(expected));
  }
});

test('iOS and Web read PNGs at the artifact root and Web compares with ci-frontend', () => {
  const ios = config.sources.find(s => s.key === 'ios');
  const web = config.sources.find(s => s.key === 'web');
  assert.deepEqual([ios.artifact, ios.paths], ['zoo-ios-screenshots', ['']]);
  assert.deepEqual([web.workflow, web.baselineWorkflow, web.artifact], ['CI', 'ci-frontend.yaml', 'zoo-web-screenshots']);
  assert.equal(imageName('01-channels.png', ios), '01-channels.png');
  assert.equal(imageName('nested/../x.png', ios), null);
  assert.equal(imageName('readme.txt', web), null);
  const {images} = extractImages(zip([{name: '01-home.png', data: png('a')}, {name: 'log.txt', data: Buffer.from('x')}]), web, config);
  assert.deepEqual([...images.keys()], ['01-home.png']);
});

test('PNG comparison ignores encoding and less than 0.1% changed pixels', () => {
  function chunk(type, body) {
    const bytes = Buffer.alloc(body.length + 12);
    bytes.writeUInt32BE(body.length);
    bytes.write(type, 4);
    body.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  }
  function frame(count, filter = 0, width = 2000, extra = 0) {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(1, 4);
    header.set([8, 6], 8);
    const row = Buffer.alloc(8001 + extra);
    row[0] = filter;
    row.fill(255, 1, count * 4 + 1);
    const data = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
      chunk('IDAT', deflateSync(row)), chunk('IEND', Buffer.alloc(0))]);
    return new Map([['a', {data, hash: createHash('sha256').update(data).digest('hex')}]]);
  }
  const baseline = frame(0);
  for (const filter of [1, 2, 3, 4]) assert.equal(diffImages(frame(0, filter), baseline).unchanged, 1);
  assert.equal(diffImages(frame(1), baseline).unchanged, 1);
  for (const other of [frame(2), frame(0, 5), frame(0, 0, 9000), frame(0, 0, 2000, 1)]) {
    assert.deepEqual(diffImages(other, baseline).changed, ['a']);
  }
});

test('Android collects app captures alongside ui-preview samples', () => {
  assert.equal(imageName('androidApp/build/reports/ui/zap.png', android), 'zap.png');
  assert.equal(imageName('androidApp/build/reports/tests/zap.png', android), null);
});

test('PR body link section is replaced only when the template section exists', () => {
  const url = 'https://github.com/Zli-UoA/zoo2/pull/7#issuecomment-1';
  const body = `説明\n\n${templateSlot}`;
  const next = composePrBodyLink(body, url);
  assert.equal(next, `説明\n\n${linkedSlot(url)}`);
  assert.equal(composePrBodyLink(next, url), null);
  assert.equal(composePrBodyLink(next.replaceAll('\n', '\r\n'), url), null);
  assert.equal(composePrBodyLink(`${LINK_START}\n説明\n~~~md\n${LINK_END}\n~~~`, url), null);
  const sample = ['```', '    ```', body, '   ```', '', '    ~~~', '', ''].join('\n');
  assert.equal(composePrBodyLink(sample + body, url), sample + next);
  assert.equal(composePrBodyLink('説明だけ', url), null);
  assert.equal(composePrBodyLink(`${LINK_START}\n未完`, url), null);
  assert.equal(composePrBodyLink(body, undefined), null);
});

test('publish links the comment from the PR body and leaves other bodies alone', async () => {
  const zips = {1: androidZip({'home.png': 'new'}), 2: androidZip({'home.png': 'old'})};
  const artifacts = {100: [artifact(1)], 900: [artifact(2)]};
  const withSection = fakeGitHub({pr: {body: `説明\n${templateSlot}`}, artifacts, zips});
  await publish({github: withSection.github, context: context(runPayload()), core: core(), config, now: new Date('2026-12-12T00:00:00Z')});
  assert.match(withSection.state.pull.body, /\[CI の画像\]\(https:\/\/github\.com\/Zli-UoA\/zoo2\/pull\/7#issuecomment-1\)/);
  const without = fakeGitHub({pr: {body: '説明だけ'}, artifacts, zips});
  await publish({github: without.github, context: context(runPayload()), core: core(), config, now: new Date('2026-12-12T00:00:00Z')});
  assert.equal(without.state.pull.body, '説明だけ');
});

test('a failed PR body update warns and keeps the posted comment', async () => {
  const warnings = [];
  const {github, state} = fakeGitHub({
    pr: {body: `${templateSlot}`},
    artifacts: {100: [artifact(1)], 900: [artifact(2)]},
    zips: {1: androidZip({'home.png': 'new'}), 2: androidZip({'home.png': 'old'})},
  });
  github.rest.pulls.update = async () => { throw Object.assign(new Error('Server Error'), {status: 500}); };
  const c = core(); c.warning = m => warnings.push(m);
  const result = await publish({github, context: context(runPayload()), core: c, config, now: new Date('2026-12-12T00:00:00Z')});
  assert.equal(result.posted, 7);
  assert.equal(state.comments.length, 1);
  assert.ok(warnings.some(m => /could not link the comment/.test(m)));
});

test('an edit while linking leaves the author text and posted comment intact', async () => {
  const {github, state} = fakeGitHub({
    pr: {body: `${templateSlot}`},
    artifacts: {100: [artifact(1)], 900: [artifact(2)]},
    zips: {1: androidZip({'home.png': 'new'}), 2: androidZip({'home.png': 'old'})},
  });
  const get = github.rest.pulls.get;
  github.rest.pulls.get = async params => {
    const result = await get(params);
    if (state.comments.length) state.pull.body = '著者の編集';
    return result;
  };
  await publish({github, context: context(runPayload()), core: core(), config});
  assert.equal(state.pull.body, '著者の編集');
  assert.equal(state.comments.length, 1);
});

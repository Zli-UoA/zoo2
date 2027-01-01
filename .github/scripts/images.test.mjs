import {test} from 'node:test';
import assert from 'node:assert/strict';
import {changedComponents, promotionAliases, isReleaseTag} from './image-plan.mjs';
import {productionRegistry, candidates, referencedDigests, ignoreMissing} from './image-cleanup.mjs';
const sha = n => n.toString(16).padStart(40, '0');
const version = (id, tags, age = id) => ({id, name: `sha256:${sha(id)}`, created_at: new Date(Date.now() - age * 86400000).toISOString(), metadata: {container: {tags}}});
test('component filters and common inputs', () => {
  for (const c of ['frontend', 'backend', 'migrate', 'sfu-bridge', 'zoobot']) {
    assert.deepEqual(changedComponents([`infra/Dockerfile-${c}-deploy.dockerignore`]), [c]);
  }
  assert.deepEqual(changedComponents(['frontend/src/a.ts']), ['frontend']);
  assert.deepEqual(changedComponents(['frontend-compose/src/commonMain/kotlin/zoo/App.kt']), []);
  assert.deepEqual(changedComponents(['backend/Cargo.lock']), ['backend']);
  assert.deepEqual(changedComponents(['docs/slack-event-coverage.json']), ['backend']);
  assert.deepEqual(changedComponents(['frontend/src/lib/emoji/emoji-kitchen.json']), ['frontend', 'backend']);
  // backend は E2EE の署名の検証に crates/zoo-crypto を path で依存する。
  assert.deepEqual(changedComponents(['crates/zoo-crypto/src/lib.rs']), ['frontend', 'backend']);
  assert.deepEqual(changedComponents(['crates/zoo-crypto-wasm/src/lib.rs']), ['frontend']);
  // 通話の AI ノイズ除去（高品質）の配信物は frontend のイメージで作る。
  assert.deepEqual(changedComponents(['crates/zoo-deepfilter-wasm/worklet/deepfilter-worklet.js']), ['frontend']);
  assert.deepEqual(changedComponents(['rust-toolchain.toml']), ['frontend']);
  assert.deepEqual(changedComponents(['.github/scripts/test-selection.mjs', '.github/actions/crypto-wasm/action.yaml']), []);
  assert.deepEqual(changedComponents(['.github/workflows/ci-backend.yaml', '.github/workflows/ci-frontend.yaml', '.github/workflows/ci-desktop-tauri.yaml', 'infra/compose.ci-cache.yaml', 'infra/compose.ci-cache-write.yaml']), []);
  assert.deepEqual(changedComponents(['infra/db/migrations/a.sql']), ['migrate']);
  assert.deepEqual(changedComponents(['sfu-bridge/main.go']), ['sfu-bridge']);
  // zoobot は apps/zoobot/ と、パス依存の SDK・部品の crate から作る。テストと統合テスト用の compose はイメージに入らない。
  assert.deepEqual(changedComponents(['apps/zoobot/src/main.rs', 'apps/zoobot/migrations/1_a.sql']), ['zoobot']);
  assert.deepEqual(changedComponents(['crates/zoo-app-sdk/src/client.rs']), ['zoobot']);
  assert.deepEqual(changedComponents(['crates/zoo-components/src/lib.rs']), ['frontend', 'backend', 'zoobot']);
  // NSH Web は既存 frontend イメージに同梱する。
  assert.deepEqual(changedComponents(['nsh/App.tsx']), ['frontend']);
  assert.deepEqual(changedComponents(['client-types/src/mfm.rs']), ['frontend']);
  assert.deepEqual(changedComponents(['apps/zoobot/tests/store.rs', 'apps/zoobot/compose.test.yaml', 'crates/zoo-app-sdk/tests/client.rs']), []);
  assert.deepEqual(changedComponents(['apps/github-bot/src/server.ts']), []);
  assert.equal(changedComponents(['.github/scripts/image-plan.mjs']).length, 5);
  assert.deepEqual(changedComponents(['README.md']), []);
});
test('retain 15 main and preview versions, two open PR generations', () => {
  const versions = Array.from({length: 17}, (_, i) => version(i + 1, [sha(i + 1)]));
  assert.deepEqual(candidates(versions, new Map()).map(v => v.id), [16, 17]);
  assert.deepEqual(candidates(versions.map(v => version(v.id, [`preview-${sha(v.id)}`])), new Map()).map(v => v.id), [16, 17]);
  // main を発行済みの古いコミットに戻した場合は、15世代より古くてもそのイメージを残す。
  assert.deepEqual(candidates(versions, new Map(), {mainHead: sha(17)}).map(v => v.id), [16]);
  assert.deepEqual(candidates(versions.map(v => version(v.id, [`preview-${sha(v.id)}`])), new Map(), {mainHead: sha(16)}).map(v => v.id), [17]);
  assert.deepEqual(candidates([1, 2, 3].map(i => version(i, [`pr-7-${sha(i)}`])), new Map([[7, sha(99)]])).map(v => v.id), [3]);
  // 古い SHA へ force-push で戻した場合は、2世代より古くても head のイメージを残す。
  assert.deepEqual(candidates([1, 2, 3].map(i => version(i, [`pr-7-${sha(i)}`])), new Map([[7, sha(3)]])), []);
});
test('closed PR, exact PR boundary, protected and unknown tags', () => {
  const versions = [version(1, [`pr-7-${sha(1)}`]), version(2, [`pr-70-${sha(2)}`]), version(3, [`pr-7-${sha(3)}`, 'latest']), version(4, ['custom']), version(5, ['preview'])];
  assert.deepEqual(candidates(versions, new Map(), {closedPR: 7}).map(v => v.id), [1]);
  assert.deepEqual(candidates(versions, new Map([[7, sha(99)]]), {closedPR: 7}), []);
  assert.deepEqual(candidates(versions, new Map()).map(v => v.id), [1, 2]);
});
test('multiple tags preserve version if any tag is retained', () => {
  const versions = Array.from({length: 17}, (_, i) => version(i + 1, [sha(i + 1)]));
  versions[16].metadata.container.tags.push(`pr-9-${sha(17)}`);
  assert.deepEqual(candidates(versions, new Map([[9, sha(99)]])).map(v => v.id), [16]);
});
test('a PR alias on a main version never deletes the main image', () => {
  // 変更のないコンポーネントの pr タグは、main の `<SHA>` と同じバージョンに付く。
  const aliased = [version(1, [sha(1), `pr-7-${sha(50)}`]), version(2, [`preview-${sha(1)}`, `pr-7-${sha(50)}`])];
  assert.deepEqual(candidates(aliased, new Map(), {closedPR: 7}), []);
  assert.deepEqual(candidates(aliased, new Map()), []);
  // main の15世代より古くても、open な PR の head が使っている間は残す。
  const old = [...Array.from({length: 15}, (_, i) => version(i + 1, [sha(i + 1)])), version(16, [sha(16), `pr-7-${sha(50)}`])];
  assert.deepEqual(candidates(old, new Map([[7, sha(50)]])), []);
});
test('release tags follow the main generation they were promoted with', () => {
  const versions = Array.from({length: 17}, (_, i) => version(i + 1, [sha(i + 1), `1.0.${i + 1}`]));
  assert.deepEqual(candidates(versions, new Map()).map(v => v.id), [16, 17]);
  // latest など別のタグも付いたバージョンは、リリースタグがあっても残す。
  assert.deepEqual(candidates([version(1, ['1.0.1', 'latest'])], new Map()), []);
  assert.deepEqual(candidates([version(1, ['1.0.1-rc'])], new Map()), []);
});
test("only selected components get a release tag; migrate follows backend", () => {
  const sha1 = sha(1);
  assert.deepEqual(promotionAliases(["frontend"], sha1, "1.0.5"), [
    ["ghcr.io/zli-uoa/zoo2-frontend", "plan-1.0.5-frontend", sha1],
    ["ghcr.io/zli-uoa/zoo2-frontend", "latest", sha1],
    ["ghcr.io/zli-uoa/zoo2-frontend", "1.0.5", sha1],
  ]);
  const mixed = promotionAliases(["frontend", "backend", "migrate", "zoobot"], sha1, "1.0.5");
  assert.deepEqual(mixed.filter(([,tag]) => tag.startsWith("plan-")).map(([,tag]) => tag),
    Array(3).fill("plan-1.0.5-frontend_backend_migrate"));
  assert.ok(mixed.every(([image, tag]) => !image.endsWith("-zoobot") || !tag.startsWith("plan-")));
  const pair = promotionAliases(["migrate", "backend"], sha1, "1.0.5");
  assert.deepEqual(pair.filter(([, tag]) => tag === "1.0.5").map(([name]) => name),
    ["ghcr.io/zli-uoa/zoo2-backend", "ghcr.io/zli-uoa/zoo2-migrate"]);
  assert.throws(() => promotionAliases(["backend"], sha1, "1.0.5"), /together/);
  assert.throws(() => promotionAliases(["frontend"], sha1, "0.0.5"), /Unexpected release tag/);
  assert.ok(isReleaseTag("1.0.999999"));
  assert.ok(["1.0.0", "1.0.01", "1.0.1-rc", "latest"].every(tag => !isReleaseTag(tag)));
});
test("production keeps released digests and Preview keeps the current baseline", () => {
  const old = version(16, [sha(16), "1.0.16"]);
  const newer = Array.from({length: 15}, (_, i) => version(i + 1, [sha(i + 1)]));
  assert.deepEqual(candidates([...newer, old], new Map(), {production: true}), []);
  assert.deepEqual(candidates([...newer, old], new Map(), {baseline: sha(16)}), []);
});
test('untagged grace period', () => {
  assert.deepEqual(candidates([version(1, [], 0.5), version(2, [], 2)], new Map()).map(v => v.id), [2]);
});
test('OCI indexes recursively protect shared platform and attestation manifests', async () => {
  const manifests = {root: {manifests: [{digest: 'platform'}, {digest: 'attestation'}]}, platform: {}, attestation: {}};
  assert.deepEqual([...await referencedDigests(['root'], async d => manifests[d])], ['root', 'platform', 'attestation']);
  await assert.rejects(referencedDigests(['root'], async () => {throw new Error('403');}));
});
test('only missing versions are ignored', async () => {
  assert.equal(await ignoreMissing(async () => {throw {status: 404};}), null);
  await assert.rejects(ignoreMissing(async () => {throw new Error('403');}));
});

import plan, {oidcConfig, verifiedFrontend, pullRequestComponents, wantsPreview, hadPreviewChanges, mainComponents, changedGitPaths} from './image-plan.mjs';
import {readFileSync, mkdirSync, writeFileSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
function planFixture({files = [], fork = false, labeled = true, draft = false, author = 'contributor', state = 'open', currentSha = sha(1)} = {}) {
  const outputs = {};
  let requestedPages = false;
  const core = {setOutput: (key, value) => {outputs[key] = value;}, summary: {addHeading() {return this;}, addCodeBlock() {return this;}, async write() {}}};
  const context = {repo: {owner: 'Zli-UoA', repo: 'zoo2'}, sha: sha(99), payload: {inputs: {preview_pr: "7", preview_sha: sha(1)}}};
  let requestedVersions = false;
  const github = {rest: {repos: {getBranch: async () => ({data: {commit: {sha: context.sha}}})}, pulls: {get: async () => ({data: {state, draft, user: {login: author},
    labels: labeled ? [{name: 'preview'}] : [], head: {sha: currentSha, repo: {full_name: fork ? 'someone/zoo2' : 'Zli-UoA/zoo2'}}}}), listFiles: 'listFiles'}, packages: {getAllPackageVersionsForPackageOwnedByOrg: 'versions'}}, paginate: async (method, params) => {
    assert.equal(params.per_page, 100);
    // latest は main の SHA 98 を指す。より新しいバージョンがあっても昇格済みの SHA を使う。
    if (params.package_name?.startsWith('zoo2-preview-')) return [];
    if (method === 'versions') { requestedVersions = true; return [version(2, [sha(97)]), version(1, ['latest', sha(98), '1.0.10'])]; }
    assert.equal(method, 'listFiles'); requestedPages = true; return files;
  }};
  return {github, context, core, outputs, paginated: () => requestedPages, readVersions: () => requestedVersions};
}
test('PR plan uses head SHA, paginated whole-PR diff, and aliases unchanged components to the promoted main', async () => {
  const fixture = planFixture({files: [{filename: 'backend/src/main.rs'}]});
  await plan(fixture);
  assert.equal(fixture.paginated(), true);
  assert.equal(fixture.outputs.sha, sha(1));
  assert.equal(fixture.outputs.pr, '7');
  assert.equal(fixture.outputs.release, '');
  assert.deepEqual(JSON.parse(fixture.outputs.tags), {frontend: `pr-7-${sha(1)}`, backend: `pr-7-${sha(1)}`, migrate: `pr-7-${sha(1)}`, 'sfu-bridge': `pr-7-${sha(1)}`, zoobot: `pr-7-${sha(1)}`});
  assert.deepEqual(JSON.parse(fixture.outputs.aliases), [{component: 'frontend', source: `preview-${sha(98)}`}, {component: 'sfu-bridge', source: sha(98)}, {component: 'zoobot', source: sha(98)}]);
  assert.deepEqual(JSON.parse(fixture.outputs.matrix), {include: [{component: 'backend'}, {component: 'migrate'}]});
});
test("PR aliases use the original Preview build after promotion to a later SHA", async () => {
  const f = planFixture();
  f.github.paginate = async method => method === "versions"
    ? [version(1, [sha(97), "1.0.10", `commit-1.0.10-${sha(98)}`])]
    : [{filename: "frontend/src/app.ts"}];
  await plan(f);
  assert.deepEqual(JSON.parse(f.outputs.aliases).map(a => a.source), Array(4).fill(sha(97)));
});

test('renames include the original path; huge diffs build all images', async () => {
  const rename = planFixture({files: [{filename: 'docs/old.rs', previous_filename: 'backend/src/old.rs'}]});
  await plan(rename);
  assert.deepEqual(JSON.parse(rename.outputs.matrix).include, [{component: 'backend'}, {component: 'migrate'}]);
  const huge = planFixture({files: Array.from({length: 3000}, () => ({filename: 'docs/a.md'}))});
  await plan(huge);
  assert.equal(JSON.parse(huge.outputs.matrix).include.length, 5);
  // すべてビルドする場合は別名がなく、main の SHA も調べない。
  assert.deepEqual(JSON.parse(huge.outputs.aliases), []);
  assert.equal(huge.readVersions(), false);
});
test('only labeled ready same-repository PRs at the current head may publish', async () => {
  for (const options of [{fork: true}, {state: 'closed'}, {currentSha: sha(2)}, {labeled: false}, {draft: true}, {author: 'dependabot[bot]'}]) {
    const fixture = planFixture(options);
    await plan(fixture);
    assert.equal(fixture.outputs.enabled, 'false');
    assert.equal(fixture.outputs.matrix, undefined);
    assert.equal(fixture.paginated(), false);
    assert.equal(fixture.readVersions(), false);
  }
});
test("an overlapping manual label skips a complete Preview but repairs missing tags", async () => {
  const fixture = planFixture();
  let complete = true;
  fixture.github.paginate = async (method, {package_name}) => {
    if (method === "listFiles") return [{filename: "frontend/src/app.ts"}];
    if (!complete && package_name === "zoo2-preview-frontend") return [];
    return [version(1, [`pr-7-${sha(1)}`])];
  };
  await plan(fixture);
  assert.equal(fixture.outputs.enabled, "false");
  complete = false;
  await plan(fixture);
  assert.equal(fixture.outputs.enabled, "true");
  assert.equal(fixture.outputs.sha, sha(1));
});

test('docs-only PR publishes nothing and does not read the main SHA', async () => {
  const fixture = planFixture({files: [{filename: 'frontend/README.md'}, {filename: 'docs/a.md', previous_filename: 'docs/b.md'}]});
  await plan(fixture);
  assert.equal(fixture.outputs.enabled, 'false');
  assert.equal(fixture.outputs.matrix, undefined);
  assert.equal(fixture.readVersions(), false);
});
test('Android-only inputs, test files and DB measurement tooling do not build app images', () => {
  const paths = ['frontend/vite.media-preview.config.ts',
    'frontend/scripts/media-preview-bundle.test.mjs', 'infra/db/compare-phone-work.py', 'infra/db/erd.sh',
    'frontend/e2e/oidc.spec.ts', 'frontend/src/components/Button.browser.test.tsx', 'backend/tests/apns_test.rs'];
  assert.deepEqual(changedComponents(paths), []);
  const files = [...paths, 'frontend/.storybook/coverage.json', 'frontend/src/ui/Button.stories.tsx'].map(filename => ({ filename }));
  assert.equal(wantsPreview(files), false);
  assert.deepEqual(pullRequestComponents(files), []);
  assert.deepEqual(changedComponents([...paths, 'frontend/src/lib/sip/controller.ts', 'infra/db/schema.sql']), ['frontend', 'migrate']);
});

test('wantsPreview needs a frontend change', () => {
  for (const filename of ['frontend/src/main.tsx', 'infra/Dockerfile-frontend-deploy', 'infra/frontend-nginx.conf', 'infra/csp-hashes.mjs', 'infra/frontend-entrypoint.sh', 'nsh/App.tsx', 'client-types/src/mfm.rs']) {
    assert.equal(wantsPreview([{filename}]), true, filename);
    // Preview に反映されるよう、frontend イメージもビルドする。
    assert.deepEqual(pullRequestComponents([{filename}]), ['frontend'], filename);
  }
  assert.equal(wantsPreview([{filename: 'docs/a.tsx', previous_filename: 'frontend/a.tsx'}]), true);
  // backend・migrate だけ、ビルド用の共有ファイルだけでは、イメージはビルドしても Preview は付けない。
  for (const filename of ['backend/src/main.rs', 'infra/db/migrations/1.sql', 'infra/Dockerfile-backend-deploy', '.github/scripts/image-plan.mjs', '.github/workflows/cd-images.yaml', '.dockerignore', 'frontend/README.md', 'docs/a.md']) {
    assert.equal(wantsPreview([{filename}]), false, filename);
  }
  assert.equal(wantsPreview(Array.from({length: 3000}, () => ({filename: 'docs/a.md'}))), true);
});
test('hadPreviewChanges treats a truncated Compare diff as already previewed', () => {
  assert.equal(hadPreviewChanges([{filename: 'frontend/src/main.tsx'}]), true);
  assert.equal(hadPreviewChanges([{filename: 'backend/src/main.rs'}]), false);
  // 300件の上限に達すると、後方の frontend の変更は返ってこない。外したラベルを付け直さないよう、対象だったものとして扱う。
  const truncated = Array.from({length: 300}, (_, i) => ({filename: `backend/src/f${i}.rs`}));
  assert.equal(hadPreviewChanges(truncated), true);
  assert.equal(hadPreviewChanges(truncated.slice(0, 299)), false);
});
test("main reuses an unpublished backend and the released migration without scheduling builds", async () => {
  const f = planFixture();
  f.context.payload = {};
  f.context.runNumber = 42;
  const backend = { ...version(1, [sha(97)]), name: "sha256:" + "a".repeat(64) };
  const release = { ...version(2, [sha(98), "1.0.10"]), name: "sha256:" + "b".repeat(64) };
  f.github.paginate = async (_, {package_name}) => package_name.endsWith("-backend") ? [backend, release] : [release];
  await plan({...f, changedPaths: async base => base === sha(98) ? ["backend/src/lib.rs"] : ["AGENTS.md"]});
  assert.equal(f.outputs.enabled, "true");
  assert.equal(f.outputs.has_images, "false");
  const selected = JSON.parse(f.outputs.selected);
  assert.deepEqual(selected, ["backend", "migrate"]);
  const aliases = promotionAliases(selected, sha(99), f.outputs.release, JSON.parse(f.outputs.reuse));
  assert.deepEqual(aliases.slice(0, 2).map(([,tag]) => tag), Array(2).fill("plan-1.0.42-backend_migrate"));
  assert.deepEqual(aliases.filter(([,tag]) => tag === "commit-1.0.42-" + sha(99)).map(a => a[2]),
    [backend.name, release.name]);
  assert.deepEqual(aliases.at(-1), ["ghcr.io/zli-uoa/zoo2-migrate", "1.0.42", release.name]);
});

test("reverse push arrival keeps the newest main and drops stale work before package reads", async () => {
  const workflow = readFileSync(new URL('../workflows/cd-images.yaml', import.meta.url), 'utf8');
  assert.match(workflow, /^  queue: max$/m);
  assert.match(workflow, /^  cancel-in-progress: false$/m);
  const source = workflow.split("      - id: current")[1].split("          script: |\n")[1].split("      - if:")[0];
  const check = new (async () => {}).constructor("github", "context", source);
  const f = planFixture();
  f.context.payload = {};
  f.github.rest.repos.getBranch = async () => ({data: {commit: {sha: sha(100)}}});
  assert.equal(await check(f.github, {...f.context, sha: sha(100)}), true);
  assert.equal(await check(f.github, f.context), false);
  await plan(f);
  assert.equal(f.outputs.enabled, "false");
  assert.equal(f.readVersions(), false);
});

test("missing Preview, changed client types and unverified OIDC prevent reuse", async () => {
  const f = planFixture();
  f.context.payload = {};
  f.context.runNumber = 42;
  const candidate = {...version(1, [sha(97)]), name: "sha256:" + "c".repeat(64)};
  const release = {...version(2, [sha(98), "1.0.10"]), name: "sha256:" + "b".repeat(64)};
  f.github.paginate = async (_, {package_name}) => {
    if (package_name === "zoo2-preview-migrate") return [];
    if (package_name === "zoo2-preview-frontend") return [version(3, [`preview-${sha(97)}`])];
    return [candidate, release];
  };
  await plan({...f, changedPaths: async base => base === sha(98)
    ? ["frontend/src/app.ts", "client-types/src/lib.rs"] : ["client-types/src/lib.rs"]});
  assert.deepEqual(JSON.parse(f.outputs.matrix).include.map(c => c.component), ["frontend", "backend", "migrate"]);
});

test("a new main repairs a partially released plan even after the remaining change was reverted", async () => {
  const old = {tag: "1.0.10", sha: sha(98)};
  const frontend = {tag: "1.0.11", sha: sha(99), tags: ["plan-1.0.11-frontend_backend_migrate"]};
  const deployed = {frontend, backend: old, migrate: old, "sfu-bridge": old, zoobot: old};
  assert.deepEqual(await mainComponents(sha(100), deployed, async () => []), ["frontend", "backend", "migrate"]);
});

test("a same-SHA retry binds the current OIDC settings to the exact digest before promotion", async () => {
  const env = {VITE_OIDC_ISSUER: "https://example.invalid", VITE_OIDC_CLIENT_ID: "client"};
  const config = oidcConfig(env);
  const build = sha(99);
  const digest = "sha256:" + "a".repeat(64);
  const image = {...version(1, [build]), name: digest};
  const marker = `oidc-${build}-${config}`;
  const f = planFixture();
  f.github.paginate = async () => [image, version(2, [marker])];
  const verify = expected => verifiedFrontend(f.github, "Zli-UoA", build, config, expected, env);
  await assert.rejects(verify(), /new commit/);
  image.metadata.container.tags.push(marker);
  assert.deepEqual(await verify(), {build, digest});
  await assert.rejects(verify({build, digest: "sha256:" + "b".repeat(64)}), /new commit/);
  const older = sha(98);
  const candidate = {...version(3, [older, `oidc-${older}-${config}`]), name: "sha256:" + "c".repeat(64)};
  f.github.paginate = async () => [candidate, version(4, [build])];
  await assert.rejects(verify({build: older, digest: candidate.name}), /new commit/);
  f.github.paginate = async () => [image];
  env.VITE_OIDC_CLIENT_ID = "changed";
  await assert.rejects(verify(), /new commit/);
});

test("main selects only frontend for a frontend-only diff", async () => {
  const fixture = planFixture();
  fixture.context.payload = {};
  fixture.context.runNumber = 42;
  await plan({...fixture, changedPaths: async (base, head) => {
    assert.deepEqual([base, head], [sha(98), sha(99)]);
    return ["frontend/src/main.tsx"];
  }});
  assert.deepEqual(JSON.parse(fixture.outputs.matrix), {include: [{component: "frontend"}]});
  assert.equal(fixture.outputs.release, "1.0.42");
});
test("rerunning a partial promotion keeps the already released frontend in the plan", async () => {
  const f = planFixture();
  f.context.payload = {};
  f.context.runNumber = 42;
  f.github.paginate = async (_, {package_name}) => [version(1, package_name === "zoo2-frontend"
    ? [sha(99), "1.0.42"] : [sha(98), "1.0.10"])];
  await plan({...f, changedPaths: async () => ["backend/src/main.rs"]});
  assert.deepEqual(JSON.parse(f.outputs.matrix).include.map(c => c.component), ["frontend", "backend", "migrate"]);
});

test("a new dispatch carries forward the frontend from the interrupted release of this SHA", async () => {
  const f = planFixture();
  f.context.payload = {};
  f.context.runNumber = 124;
  f.github.paginate = async (_, {package_name}) => [version(1, package_name === "zoo2-frontend"
    ? [sha(99), "1.0.123", "plan-1.0.123-frontend_backend_migrate"] : [sha(98), "1.0.122"])];
  await plan({...f, changedPaths: async () => ["backend/src/main.rs"]});
  const selected = JSON.parse(f.outputs.matrix).include.map(c => c.component);
  assert.deepEqual(selected, ["frontend", "backend", "migrate"]);
  assert.equal(f.outputs.release, "1.0.124");
  assert.equal(promotionAliases(selected, sha(99), f.outputs.release)[0][1],
    "plan-1.0.124-frontend_backend_migrate");
});

test("main checks each component since its own release and repairs an interrupted pair", async () => {
  const old = {tag: "1.0.10", sha: sha(98)};
  const latest = {tag: "1.0.11", sha: sha(99)};
  const deployed = {frontend: latest, backend: latest, migrate: old, "sfu-bridge": old, zoobot: old};
  const changedPaths = async base => base === sha(98) ? ["sfu-bridge/main.go"] : [];
  assert.deepEqual(await mainComponents(sha(100), deployed, changedPaths),
    ["backend", "migrate", "sfu-bridge"]);
  assert.equal((await mainComponents(sha(100), {}, changedPaths)).length, 5);
});

test("Git planning reads beyond 300 paths without rebuilding unrelated components", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "zoo2-image-plan-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Image Test", "-c", "user.email=images@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], {cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
  git("init");
  git("commit", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  mkdirSync(join(cwd, "docs"));
  mkdirSync(join(cwd, "frontend"));
  for (let i = 0; i < 301; i++) writeFileSync(join(cwd, "docs", String(i)), "doc");
  writeFileSync(join(cwd, "frontend", "main.ts"), "change");
  git("add", ".");
  git("commit", "-m", "change frontend and docs");
  const head = git("rev-parse", "HEAD");
  const deployed = Object.fromEntries(["frontend", "backend", "migrate", "sfu-bridge", "zoobot"]
    .map(component => [component, {tag: "1.0.1", sha: base}]));
  assert.deepEqual(await mainComponents(head, deployed, (a, b) => changedGitPaths(a, b, cwd)), ["frontend"]);
});

test('image planning cannot be excluded by GitHub path truncation', () => {
  const workflow = readFileSync(new URL('../workflows/cd-images.yaml', import.meta.url), 'utf8');
  assert.doesNotMatch(workflow, /^    paths:/m);
  assert.match(workflow, /workflow_dispatch:\n/);
  assert.match(workflow, /push:\n    branches: \[main\]/);
});

import cleanup from './image-cleanup.mjs';
function cleanupFixture({pinned = false, dryRun = false, changedTags = false, denied = false, reopened = false, publishing = false, missingManifest = false, deleteFails = false} = {}) {
  const versions = [
    version(1, [`pr-7-${sha(1)}`]), version(2, []),
    version(3, ['latest']), version(4, []), version(5, [], 0.1), version(6, []),
  ];
  // index 3 は残す対象で 4 を参照する。index 1 は削除してよく、6 を参照する。
  const children = {[versions[2].name]: versions[3].name, [versions[0].name]: versions[5].name};
  if (pinned) {
    const index = "sha256:eec5515db6e70cadf667ea283fc61269bd9a1fe414eab21eef03ced4ee3bacdb";
    versions[0] = {...version(1, [sha(1)], 30), name: index};
    children[index] = versions[5].name;
    children[versions[5].name] = versions[1].name;
    versions.push(...Array.from({length: 16}, (_, i) => version(i + 7, [sha(i + 7)])));
  }
  const deleted = [];
  const rows = [];
  const summary = {addHeading() {return this;}, addTable(table) {rows.push(...table.slice(1)); return this;}, async write() {}};
  const calls = {pulls: 0};
  const github = {
    rest: {
      repos: {getBranch: async ({branch}) => ({data: {commit: {sha: branch === 'main' ? sha(98) : null}}})},
      pulls: {list: 'pulls', get: async ({pull_number}) => ({data: {state: reopened && pull_number === 7 ? 'open' : 'closed', head: {sha: sha(50)}}})},
      actions: {listWorkflowRuns: async ({workflow_id, status}) => {
        assert.equal(workflow_id, 'cd-images.yaml');
        return {data: {total_count: publishing && status === 'in_progress' ? 1 : 0}};
      }},
      packages: {
        getAllPackageVersionsForPackageOwnedByOrg: 'versions',
        getPackageVersionForOrganization: async ({package_version_id}) => {
          if (denied) throw new Error('403 forbidden');
          const data = structuredClone(versions.find(v => v.id === package_version_id));
          if (changedTags && package_version_id === 1) data.metadata.container.tags.push('latest');
          return {data};
        },
        deletePackageVersionForOrg: async ({package_version_id}) => {
          if (deleteFails && deleted.length) throw new Error('500 delete');
          deleted.push(package_version_id);
        },
      },
    },
    paginate: async (method, params) => {
      assert.equal(params.per_page, 100);
      if (method === 'pulls') { calls.pulls++; return []; }
      if (params.package_name !== (pinned ? 'zoo2-backend' : 'zoo2-preview-frontend')) throw {status: 404};
      return versions;
    },
  };
  const context = {repo: {owner: 'Zli-UoA', repo: 'zoo2'}, eventName: 'schedule'};
  const core = {notice() {}, info() {}, summary};
  const fetchMock = async url => {
    if (url.includes('/token?')) return {ok: true, json: async () => ({token: 'test'})};
    const digest = url.split('/').at(-1);
    if (missingManifest && digest === versions[pinned ? 0 : 2].name) return {ok: false, status: 404};
    const child = children[digest];
    return {ok: true, status: 200, json: async () => child ? {manifests: [{digest: child}]} : {}};
  };
  return {github, context, core, deleted, rows, calls, fetchMock, dryRun, production: pinned};
}
async function runCleanupFixture(options, fixture = cleanupFixture(options)) {
  const originalFetch = globalThis.fetch;
  const originalDryRun = process.env.DRY_RUN;
  globalThis.fetch = fixture.fetchMock;
  process.env.DRY_RUN = String(fixture.dryRun);
  try { await cleanup(fixture); } finally {
    globalThis.fetch = originalFetch;
    if (originalDryRun === undefined) delete process.env.DRY_RUN;
    else process.env.DRY_RUN = originalDryRun;
  }
  return fixture;
}
test('production preserves the pinned backend index and nested manifests beyond 15 generations', async () => {
  const fixture = await runCleanupFixture({pinned: true});
  assert.deepEqual(fixture.deleted, [22]);
  const missing = cleanupFixture({pinned: true, missingManifest: true});
  await assert.rejects(runCleanupFixture({}, missing), /404/);
  assert.deepEqual(missing.deleted, []);
});

test('cleanup API flow deletes disposable versions and protects retained index children', async () => {
  const fixture = await runCleanupFixture({});
  assert.deepEqual(fixture.deleted, [1, 2, 6]);
  assert.equal(fixture.calls.pulls, 1);
});
test('dry run performs no deletions', async () => {
  const fixture = await runCleanupFixture({dryRun: true});
  assert.deepEqual(fixture.deleted, []);
  assert.deepEqual(fixture.rows.map(r => r[1]), ['1', '2', '6']);
});
test('tag changes and reopened PRs keep the version and its children without aborting', async () => {
  assert.deepEqual((await runCleanupFixture({changedTags: true})).deleted, [2]);
  assert.deepEqual((await runCleanupFixture({reopened: true})).deleted, [2]);
});
test('running publication defers scheduled cleanup', async () => {
  assert.deepEqual((await runCleanupFixture({publishing: true})).deleted, []);
});
test('a missing retained manifest protects nothing', async () => {
  assert.deepEqual((await runCleanupFixture({missingManifest: true})).deleted, [1, 2, 4, 6]);
});
test('API failures abort cleanup but still record completed deletions', async () => {
  await assert.rejects(runCleanupFixture({denied: true}), /403/);
  const fixture = cleanupFixture({deleteFails: true});
  await assert.rejects(runCleanupFixture({}, fixture), /500/);
  assert.deepEqual(fixture.rows.map(r => r[1]), ['1']);
});
test('manifest reads stay within the concurrency limit across nested indexes', async () => {
  const manifests = {root: {manifests: Array.from({length: 20}, (_, i) => ({digest: `child${i}`}))}};
  let active = 0, peak = 0;
  const read = async digest => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 1));
    active--;
    return manifests[digest] ?? {};
  };
  assert.equal((await referencedDigests(['root'], read, {concurrency: 3})).size, 21);
  assert.equal(peak, 3);
});


test("production keeps 15 unpublished generations in addition to released versions", () => {
  const versions = [
    ...Array.from({length: 16}, (_, i) => version(i + 1, [sha(i + 1), `1.0.${i + 1}`])),
    ...Array.from({length: 16}, (_, i) => version(i + 17, [sha(i + 17)])),
  ];
  assert.deepEqual(candidates(versions, new Map(), {production: true}).map(v => v.id), [32]);
});

test("production cleanup uses the PAT for paginated reads and deletion", async () => {
  const requests = [];
  const registry = productionRegistry("test-pat", async (url, options) => {
    requests.push({url, ...options});
    if (options.method === "DELETE") return new Response(null, {status: 204});
    if (url.endsWith("/99")) return new Response(null, {status: 404});
    return Response.json(url.endsWith("page=2") ? [] : url.includes("?") ? [{id: 7}] : {id: 7});
  });
  const params = {org: "Zli-UoA", package_name: "zoo2-backend", per_page: 1};
  const api = registry.rest.packages;
  assert.deepEqual(await registry.paginate(api.getAllPackageVersionsForPackageOwnedByOrg, params), [{id: 7}]);
  assert.deepEqual(await api.getPackageVersionForOrganization({...params, package_version_id: 7}), {data: {id: 7}});
  await api.deletePackageVersionForOrg({...params, package_version_id: 7});
  assert.equal(await ignoreMissing(() => api.getPackageVersionForOrganization({...params, package_version_id: 99})), null);
  assert.ok(requests.every(({headers}) => headers.Authorization === "Bearer test-pat"));
  assert.match(requests[3].url, /\/packages\/container\/zoo2-backend\/versions\/7$/);
  assert.equal(requests[3].method, "DELETE");
});

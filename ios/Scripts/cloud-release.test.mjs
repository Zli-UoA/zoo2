import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';

const script = fileURLToPath(new URL('../ci_scripts/ci_post_clone.sh', import.meta.url));
function git(cwd, ...args) {
  const result = spawnSync('git', args, {cwd, encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function fixture(t, shallow = false) {
  const root = mkdtempSync(join(tmpdir(), 'zoo-release-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const seed = join(root, 'seed');
  const remote = join(root, 'remote.git');
  const clone = join(root, 'clone');
  mkdirSync(seed);
  git(seed, 'init', '-b', 'main');
  git(seed, 'config', 'user.name', '配布検証');
  git(seed, 'config', 'user.email', 'test@example.invalid');
  mkdirSync(join(seed, 'ios/Scripts'), {recursive: true});
  writeFileSync(join(seed, 'ios/Scripts/prepare-cloud-build.sh'), 'touch .prepared\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', '検証用の配布準備');
  git(root, 'clone', '--bare', seed, remote);
  git(root, 'clone', ...(shallow ? ['--depth', '1'] : []), `file://${remote}`, clone);
  git(clone, 'config', 'user.name', '配布検証');
  git(clone, 'config', 'user.email', 'test@example.invalid');
  git(seed, 'remote', 'add', 'origin', remote);
  // clone後にmainが進んでも、古いmainのコミットは配布できる。
  writeFileSync(join(seed, 'main.txt'), 'mainの更新\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', 'mainを進める');
  git(seed, 'push', 'origin', 'main');
  return {clone, seed};
}
function run(root, overrides = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CI_')));
  return spawnSync('bash', [script], {encoding: 'utf8', env: {...env,
    CI_XCODE_CLOUD: 'TRUE', CI_BRANCH: 'release-ios', CI_PRIMARY_REPOSITORY_PATH: root, ...overrides}});
}
for (const shallow of [false, true]) {
  test(`${shallow ? '浅い' : '通常の'}cloneでmainの履歴を取得して配布準備へ進む`, t => {
    const {clone, seed} = fixture(t, shallow);
    const result = run(clone);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(clone, '.prepared')), true);
    assert.equal(git(clone, 'rev-parse', 'origin/main'), git(seed, 'rev-parse', 'main'));
    assert.equal(git(clone, 'rev-parse', '--is-shallow-repository'), 'false');
  });
}
test('mainに含まれないコミットでは配布準備を実行しない', t => {
  const {clone} = fixture(t);
  writeFileSync(join(clone, 'unreviewed.txt'), 'mainに含まれない変更\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-m', '未統合の変更');
  const result = run(clone);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /mainに含まれないコミット/);
  assert.equal(existsSync(join(clone, '.prepared')), false);
});
test('mainを取得できない場合も配布準備を実行しない', t => {
  const {clone} = fixture(t);
  git(clone, 'remote', 'remove', 'origin');
  assert.notEqual(run(clone).status, 0);
  assert.equal(existsSync(join(clone, '.prepared')), false);
});
test('Cloud外・別ブランチ・PR・タグはGitの操作前に停止する', () => {
  for (const env of [{CI_XCODE_CLOUD: ''}, {CI_BRANCH: 'main'}, {CI_PULL_REQUEST_NUMBER: '1'}, {CI_TAG: 'ios-v1'}]) {
    const result = run('/存在しない配布用パス', env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /TestFlight配布はXcode Cloud/);
  }
});
test('配布準備スクリプトの失敗を呼び出し元へ返す', t => {
  const {clone} = fixture(t);
  writeFileSync(join(clone, 'ios/Scripts/prepare-cloud-build.sh'), 'exit 23\n');
  assert.equal(run(clone).status, 23);
});

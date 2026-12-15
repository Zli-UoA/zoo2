import { isAndroidFrontendOnly } from './frontend-test-selection-paths.mjs';

// Publish images（cd-images.yaml）の plan ジョブから呼ぶ。ビルドするコンポーネントと、付けるイメージタグを決める。
// sfu-bridge は通話の SFU の中継（docs/calls-sfu.md）、zoobot はワークスペース標準 App（apps/zoobot/README.md）。
// どちらもほかと同じリリースタグで Flux が配る。
export const components = ['frontend', 'backend', 'migrate', 'sfu-bridge', 'zoobot'];

// main の昇格ですべてのイメージに共通して付けるリリースタグ。zoo2-infra の Flux Operator が semver で最新を選ぶので、
// ワークフローの実行番号を patch に入れる。実行番号は実行ごとに増え、同じ実行の再実行では変わらない。
export const releaseTag = runNumber => `0.0.${runNumber}`;

// リリースタグの形。Flux が追従するタグと同じ形（^0\.0\.[1-9][0-9]*$）だけを許す。
export const isReleaseTag = tag => /^0\.0\.[1-9][0-9]*$/.test(tag);

// 昇格で付けるタグを、付ける順に返す。各要素は [イメージ, 付けるタグ, 元のタグ]。
// latest・preview を先に付け替え、リリースタグは最後に付ける。zoo2-infra は migrate のリリースタグだけを見るので、
// migrate を最後にして、そのタグが見えた時点でほかのイメージにも同じタグが付いているようにする。
// Flux はすべてに同じタグを使うため、すべてをビルドした場合だけリリースタグを付ける。
export function promotionAliases(selected, sha, release) {
  const image = component => `ghcr.io/zli-uoa/zoo2-${component}`;
  const aliases = selected.flatMap(component => [
    [image(component), 'latest', sha],
    ...(component === 'frontend' ? [[image(component), 'preview', `preview-${sha}`]] : []),
  ]);
  if (release && !isReleaseTag(release)) throw new Error(`Unexpected release tag: ${release}`);
  if (release && components.every(component => selected.includes(component))) {
    const ordered = [...selected].sort((a, b) => Number(a === 'migrate') - Number(b === 'migrate'));
    aliases.push(...ordered.map(component => [image(component), release, sha]));
  }
  return aliases;
}

// 変更されたファイルの一覧から、ビルドが必要なコンポーネントを返す。
// イメージ計画・配布workflow・.dockerignore が変わった場合は、全コンポーネントを検証する。
// それ以外は、各コンポーネントのソースと Dockerfile の変更を見る（migrate のソースは infra/db/、frontend は nginx 設定・CSP ハッシュ生成・entrypoint も含む）。
export function changedComponents(files) {
  const shared = files.some(f => ['.github/scripts/image-plan.mjs', '.github/workflows/cd-images.yaml', '.dockerignore'].includes(f));
  return components.filter(c => shared || files.some(f => componentFile(c, f)));
}

// infra/Dockerfile-frontend-deploy が frontend/ のほかに COPY するファイル。
const frontendInfraFiles = ['infra/frontend-nginx.conf', 'infra/csp-hashes.mjs', 'infra/frontend-entrypoint.sh'];

// infra/Dockerfile-zoobot-deploy が apps/zoobot/ のほかに COPY する crate（パス依存）。
const zoobotCrates = ['crates/zoo-app-sdk/', 'crates/zoo-components/'];

// Migration image COPY inputs from infra/Dockerfile-migrate-deploy.
const migrationFiles = ['infra/db/atlas.hcl', 'infra/db/schema.sql', 'infra/db/migrate.sh'];

// コンポーネント自身のソースと Dockerfile のファイルか。ビルド用の共有ファイルは含まない。
function componentFile(c, f) {
  if (c === 'frontend' && (isAndroidFrontendOnly(f) || f.startsWith('frontend/e2e/') ||
      /^frontend\/playwright\..+\.config\.ts$/.test(f) ||
      /^frontend\/(?:src|scripts)\/.+\.test\.(?:ts|tsx|mjs)$/.test(f))) return false;
  if (c === 'backend' && f.startsWith('backend/tests/')) return false;
  // zoobot のテストと統合テスト用の compose はイメージに入らない（Dockerfile-zoobot-deploy.dockerignore）。
  if (c === 'zoobot' && (f.startsWith('apps/zoobot/tests/') || f === 'apps/zoobot/compose.test.yaml' || f.startsWith('crates/zoo-app-sdk/tests/'))) return false;
  return f.startsWith(`infra/Dockerfile-${c}-deploy`) ||
    (c === 'migrate' ? (f.startsWith('infra/db/migrations/') || migrationFiles.includes(f)) : c === 'zoobot' ? f.startsWith('apps/zoobot/') : f.startsWith(`${c}/`)) ||
    (c === 'zoobot' && zoobotCrates.some(prefix => f.startsWith(prefix))) ||
    (c === 'frontend' && frontendInfraFiles.includes(f)) ||
    (c === 'frontend' && (f.startsWith('crates/zoo-crypto/') || f.startsWith('crates/zoo-crypto-wasm/') || f.startsWith('crates/zoo-deepfilter-wasm/') || f === 'rust-toolchain.toml')) ||
    (c === 'backend' && (f === 'docs/slack-event-coverage.json' || f === 'frontend/src/lib/emoji/emoji-kitchen.json' || f.startsWith('crates/zoo-crypto/') || f.startsWith('crates/zoo-components/')));
}

const fileNames = files => files.flatMap(f => [f.filename, f.previous_filename].filter(Boolean));
const previewInputs = files => fileNames(files).filter(path => path !== 'frontend/README.md');

// listFiles が返す PR 全体の差分から、ビルドが必要なコンポーネントを返す。
// GitHub の変更ファイル一覧は3000件で打ち切られる。変更を見落とさないよう、3000件以上ならすべてビルドする。
export function pullRequestComponents(files) {
  return files.length >= 3000 ? components : changedComponents(previewInputs(files));
}

// Preview label ワークフローが使う。Preview は画面を確かめるためのものなので、frontend 自身の変更がある PR だけに付ける。
// backend・migrate だけ、またはビルド用の共有ファイルだけの変更では付けない。3000件以上は見落としを避けて付ける。
export function wantsPreview(files) {
  return files.length >= 3000 || previewInputs(files).some(f => componentFile('frontend', f));
}

// push 前の head が、すでに Preview の対象だったか。Compare API の差分から判定する。
// Compare API は変更ファイルを最大300件しか返さず、残りは取得できない。300件に達した一覧は不完全なので、
// 対象だったものとして扱い、手で外したラベルを付け直さない。
export function hadPreviewChanges(files) {
  return files.length >= 300 || wantsPreview(files);
}

// 現在 latest が指している main コミットの SHA を GHCR から取得する。
// latest は `<SHA>` タグと同じバージョンを指すため、そのバージョンに付いている40桁のタグを読む。
// 昇格は全コンポーネントのビルド成功後に行われるので、backend だけ見れば他のコンポーネントにも同じ SHA のイメージがある。
export async function promotedMainSha(github, org) {
  const versions = await github.paginate(github.rest.packages.getAllPackageVersionsForPackageOwnedByOrg, {org, package_type: 'container', package_name: 'zoo2-backend', per_page: 100});
  const tags = versions.find(v => v.metadata?.container?.tags?.includes('latest'))?.metadata.container.tags ?? [];
  const sha = tags.find(t => /^[a-f0-9]{40}$/.test(t));
  if (!sha) throw new Error('zoo2-backend:latest has no main commit tag');
  return sha;
}

export async function mainRequiresImages(github, repo, sha) {
  let promoted;
  try {
    const latest = await Promise.all(components.map(async component => {
      const versions = await github.paginate(github.rest.packages.getAllPackageVersionsForPackageOwnedByOrg, {
        org: repo.owner, package_type: 'container', package_name: `zoo2-${component}`, per_page: 100,
      });
      return versions.find(v => v.metadata?.container?.tags?.includes('latest'))?.metadata.container.tags ?? [];
    }));
    const common = latest[0].filter(tag => latest.every(tags => tags.includes(tag)));
    // latest aliases move before the terminal migrate release tag. An
    // interrupted promotion must not become a checkpoint for a later push.
    // Require every latest manifest to share a completed release and SHA.
    if (!common.some(isReleaseTag)) return true;
    promoted = common.find(tag => /^[a-f0-9]{40}$/.test(tag));
    if (!promoted) return true;
  }
  catch (error) {
    if (error.status === 404) return true;
    throw error;
  }
  if (promoted === sha) return false;
  const { data } = await github.rest.repos.compareCommitsWithBasehead({ ...repo, basehead: `${promoted}...${sha}`, per_page: 100 });
  // Compare truncates its file list at 300. Unknown/diverged history and
  // truncated diffs must build, rather than hide an unpromoted application.
  if (!['ahead', 'identical'].includes(data.status) || !Array.isArray(data.files) || data.files.length >= 300) return true;
  return pullRequestComponents(data.files).length > 0;
}

// ビルド計画を作り、ジョブの出力に渡す。
// - main への push・手動実行: 全コンポーネントをビルドし、タグは `<SHA>`
// - PR: 変更のあるコンポーネントだけをビルドする。タグは全コンポーネントで `pr-<番号>-<SHA>` にそろえ、
//   変更のないコンポーネントには、昇格済み main コミットの不変タグ（frontend は Preview 用ビルドの `preview-<SHA>`）を元に別名を付ける。
//   site1 の Flux は PR 番号と head SHA だけからタグを組み立てるため、3つのタグがそろっている必要がある。
//   可変タグの latest・preview を元にしないのは、別名の付与と main の昇格が前後しても3つを同じコミットにそろえるため。
// fork の PR、close 済みの PR、すでに新しいコミットが push された PR、ビルド対象のコンポーネントを変更しない PR は `enabled=false` にしてビルドしない。
export default async function plan({github, context, core}) {
  const pr = context.payload.pull_request;
  if (pr && pr.head.repo.full_name !== `${context.repo.owner}/${context.repo.repo}`) {
    core.setOutput('enabled', 'false');
    return;
  }
  let selected = components;
  if (!pr && context.eventName === 'push' && !await mainRequiresImages(github, context.repo, context.sha)) {
    core.setOutput('enabled', 'false');
    return;
  }
  if (pr) {
    // イベントの発生後に PR が close・更新されていれば、古いコミットはビルドしない。
    const {data: current} = await github.rest.pulls.get({...context.repo, pull_number: pr.number});
    if (current.state !== 'open' || current.head.sha !== pr.head.sha) {
      core.setOutput('enabled', 'false');
      return;
    }
    const files = await github.paginate(github.rest.pulls.listFiles, {...context.repo, pull_number: pr.number, per_page: 100});
    selected = pullRequestComponents(files);
    // ドキュメントなどだけの PR は、イメージも Preview も要らない。タグを付けないので、Preview label もラベルを付けない。
    if (selected.length === 0) {
      core.setOutput('enabled', 'false');
      return;
    }
  }
  const sha = pr?.head.sha ?? context.sha;
  const tags = Object.fromEntries(components.map(c => [c, pr ? `pr-${pr.number}-${sha}` : sha]));
  // 変更のないコンポーネントと、別名の元にするタグ。main では全コンポーネントをビルドするので空になる。
  const unchanged = components.filter(c => !selected.includes(c));
  const mainSha = unchanged.length ? await promotedMainSha(github, context.repo.owner) : null;
  const aliases = unchanged.map(component => ({component, source: component === 'frontend' ? `preview-${mainSha}` : mainSha}));
  core.setOutput('enabled', 'true');
  core.setOutput('matrix', JSON.stringify({include: selected.map(component => ({component}))}));
  core.setOutput('has_images', String(selected.length > 0));
  core.setOutput('sha', sha);
  core.setOutput('tags', JSON.stringify(tags));
  core.setOutput('aliases', JSON.stringify(aliases));
  core.setOutput('pr', pr ? String(pr.number) : '');
  // PR は昇格しないので、リリースタグを付けない。
  core.setOutput('release', pr ? '' : releaseTag(context.runNumber));
  await core.summary.addHeading('Image references').addCodeBlock(JSON.stringify({tags, aliases}, null, 2), 'json').write();
}

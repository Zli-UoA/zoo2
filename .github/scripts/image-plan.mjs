import {execFile} from "node:child_process";
import {promisify} from "node:util";
import { isAndroidFrontendOnly } from './frontend-test-selection-paths.mjs';

// Publish images（cd-images.yaml）の plan ジョブから呼ぶ。ビルドするコンポーネントと、付けるイメージタグを決める。
// sfu-bridge は通話の SFU の中継（docs/calls-sfu.md）、zoobot はワークスペース標準 App（apps/zoobot/README.md）。
export const components = ["frontend", "backend", "migrate", "sfu-bridge", "zoobot"];
// 旧 ResourceSet が追う 0.0.N は切り替えまでレジストリに残す。
export const releaseTag = runNumber => `1.0.${runNumber}`;
export const isReleaseTag = tag => /^1\.0\.[1-9][0-9]*$/.test(tag);
export const image = (component, preview = false) =>
  `ghcr.io/zli-uoa/zoo2-${preview ? "preview-" : ""}${component}`;
export const baselineTag = (component, sha) => component === "frontend" ? `preview-${sha}` : sha;

function includeDatabasePair(selected) {
  if (selected.includes("migrate") || selected.includes("backend")) {
    return components.filter(component => selected.includes(component) || component === "backend" || component === "migrate");
  }
  return selected;
}

export function promotionAliases(selected, sha, release) {
  if (!isReleaseTag(release)) throw new Error(`Unexpected release tag: ${release}`);
  if (selected.includes("migrate") !== selected.includes("backend")) throw new Error("Publish backend and migrate together");
  const order = components.filter(component => component !== "migrate").concat("migrate");
  // Publish the plan before Flux can see this component's release tag.
  // zoobot has its own ResourceSet and database.
  const app = components.filter(c => c !== "zoobot" && selected.includes(c));
  const plan = `plan-${release}-${app.join("_")}`;
  return order.filter(component => selected.includes(component)).flatMap(component => [
    ...(component === "zoobot" ? [] : [[image(component), plan, sha]]),
    [image(component), "latest", sha],
    [image(component), release, sha],
  ]);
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
// Storybook has its own preview. Keep main release inputs unchanged.
const previewInputs = files => fileNames(files).filter(path =>
  path !== 'frontend/README.md' && path !== 'frontend/.storybook/coverage.json' &&
  !/^frontend\/src\/.+\.stories\.tsx$/.test(path));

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

// Flux と同じタグを調べる。タグを発行する前のビルドは配備済みとして扱わない。
async function releases(github, org, component) {
  try {
    const versions = await github.paginate(github.rest.packages.getAllPackageVersionsForPackageOwnedByOrg, {
      org, package_type: "container", package_name: `zoo2-${component}`, per_page: 100,
    });
    return versions.flatMap(version => {
      const tags = version.metadata?.container?.tags ?? [];
      const shas = tags.filter(tag => /^[a-f0-9]{40}$/.test(tag));
      return tags.filter(isReleaseTag).map(tag => ({tag, sha: shas.length === 1 ? shas[0] : null}));
    }).sort((a, b) => Number(b.tag.slice(4)) - Number(a.tag.slice(4)));
  } catch (error) {
    if (error.status === 404) return [];
    throw error;
  }
}

export async function mainReleases(github, org) {
  return Object.fromEntries(await Promise.all(components.map(async component => [component, (await releases(github, org, component))[0]])));
}

const git = promisify(execFile);

export async function changedGitPaths(base, sha, cwd = process.cwd()) {
  if (![base, sha].every(value => /^[a-f0-9]{40}$/.test(value))) throw new Error("Invalid release SHA");
  // A rename can affect both components. With rename detection off Git emits both paths.
  const {stdout} = await git("git", ["diff", "--no-renames", "--name-only", "-z", base, sha, "--"], {
    cwd, maxBuffer: 32 * 1024 * 1024,
  });
  return stdout.split("\0").filter(Boolean);
}

export async function mainComponents(sha, deployed, changedPaths = changedGitPaths) {
  const comparisons = new Map();
  async function diff(base) {
    if (base === sha) return [];
    if (!base) return components;
    return changedComponents((await changedPaths(base, sha)).filter(path => path !== "frontend/README.md"));
  }
  const changed = await Promise.all(components.map(async component => {
    const base = deployed[component]?.sha;
    if (!comparisons.has(base)) comparisons.set(base, diff(base));
    return (await comparisons.get(base)).includes(component) ? component : null;
  }));
  if (deployed.backend?.tag !== deployed.migrate?.tag || deployed.backend?.sha !== deployed.migrate?.sha) {
    changed.push("backend", "migrate");
  }
  return includeDatabasePair(changed.filter(Boolean));
}

export default async function plan({github, context, core, changedPaths = changedGitPaths}) {
  const pr = context.payload.pull_request;
  if (pr && pr.head.repo.full_name !== `${context.repo.owner}/${context.repo.repo}`) {
    core.setOutput('enabled', 'false');
    return;
  }
  let selected = components;
  let aliases = [];
  if (!pr) {
    const deployed = await mainReleases(github, context.repo.owner);
    const changed = await mainComponents(context.sha, deployed, changedPaths);
    // A fresh dispatch after partial promotion has a different run number.
    // Retag the already published members too: Flux may still use older digests.
    const continuingApp = changed.some(c => c !== "zoobot");
    selected = components.filter(c => changed.includes(c) ||
      (deployed[c]?.sha === context.sha &&
       (deployed[c].tag === releaseTag(context.runNumber) || (continuingApp && c !== "zoobot"))));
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
    if (selected.length && selected.length < components.length) {
      selected = includeDatabasePair(selected);
      const deployed = await mainReleases(github, context.repo.owner);
      if (deployed.backend?.tag !== deployed.migrate?.tag || deployed.backend?.sha !== deployed.migrate?.sha) {
        selected = includeDatabasePair([...selected, "backend"]);
      }
      // 初回の本番公開前はベースラインがないため、必要なイメージを PR で作る。
      selected = components.filter(component => selected.includes(component) || !deployed[component]?.sha);
      selected = includeDatabasePair(selected);
      aliases = components.filter(component => !selected.includes(component)).map(component =>
        ({component, source: baselineTag(component, deployed[component].sha)}));
    }
  }
  if (!selected.length) {
    core.setOutput("enabled", "false");
    return;
  }
  const sha = pr?.head.sha ?? context.sha;
  const tags = Object.fromEntries(components.map(c => [c, pr ? `pr-${pr.number}-${sha}` : sha]));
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

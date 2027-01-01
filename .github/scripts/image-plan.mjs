import {createHash} from "node:crypto";
import {releaseCommit} from "./image-release.mjs";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import { isAndroidFrontendOnly } from './frontend-test-selection-paths.mjs';

// Publish images（cd-images.yaml）の plan ジョブから呼ぶ。ビルドするコンポーネントと、付けるイメージタグを決める。
// sfu-bridge は通話の SFU の中継（docs/calls-sfu.md）、zoobot はワークスペース標準 App（apps/zoobot/README.md）。
export const components = ["frontend", "backend", "migrate", "sfu-bridge", "zoobot"];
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

export function promotionAliases(selected, sha, release, reuse = {}) {
  if (!isReleaseTag(release)) throw new Error(`Unexpected release tag: ${release}`);
  if (selected.includes("migrate") !== selected.includes("backend")) throw new Error("Publish backend and migrate together");
  const order = components.filter(component => component !== "migrate").concat("migrate");
  // Publish the plan before Flux can see this component's release tag.
  // zoobot has its own ResourceSet and database.
  const app = components.filter(c => c !== "zoobot" && selected.includes(c));
  const plan = `plan-${release}-${app.join("_")}`;
  const targets = order.filter(component => selected.includes(component));
  const alias = (component, tag) => [image(component), tag, reuse[component]?.digest ?? sha];
  return [
    ...app.map(component => alias(component, plan)),
    ...targets.filter(component => reuse[component] && reuse[component].build !== sha)
      .map(component => alias(component, `commit-${release}-${sha}`)),
    ...targets.flatMap(component => [alias(component, "latest"), alias(component, release)]),
  ];
}

// 変更されたファイルの一覧から、ビルドが必要なコンポーネントを返す。
// イメージ計画・配布workflow・.dockerignore が変わった場合は、全コンポーネントを検証する。
// それ以外は、各コンポーネントのソースと Dockerfile の変更を見る（migrate のソースは infra/db/、frontend は nginx 設定・CSP ハッシュ生成・entrypoint も含む）。
export function changedComponents(files) {
  const shared = files.some(f => ['.github/scripts/image-plan.mjs', '.github/scripts/image-release.mjs', '.github/workflows/cd-images.yaml', '.dockerignore'].includes(f));
  return components.filter(c => shared || files.some(f => componentFile(c, f)));
}

// infra/Dockerfile-frontend-deploy が frontend/ のほかに COPY するファイル。
const frontendInfraFiles = ['infra/frontend-nginx.conf', 'infra/csp-hashes.mjs', 'infra/frontend-entrypoint.sh'];
// Web イメージは NSH クライアントの Web 版も同梱する（nsh/ とその Rust 依存）。
const frontendNshInputs = ['nsh/', 'client-types/', 'crates/zoo-components/'];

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
    (c === 'frontend' && frontendNshInputs.some(prefix => f.startsWith(prefix))) ||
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
async function packageVersions(github, org, component) {
  try {
    return await github.paginate(github.rest.packages.getAllPackageVersionsForPackageOwnedByOrg, {
      org, package_type: "container", package_name: `zoo2-${component}`, per_page: 100,
    });
  } catch (error) {
    if (error.status === 404) return [];
    throw error;
  }
}

async function inventory(github, org, component) {
  const versions = await packageVersions(github, org, component);
  const pending = [];
  let latest;
  for (const {name: digest, metadata} of versions) {
    const tags = metadata?.container?.tags ?? [];
    const releases = tags.filter(isReleaseTag);
    for (const tag of releases) {
      if (!latest || Number(tag.slice(4)) > Number(latest.tag.slice(4))) {
        latest = {tag, digest, tags};
      } else if (tag === latest.tag && latest.digest !== digest) {
        throw new Error(`Ambiguous ${component} release ${tag}`);
      }
    }
    if (releases.length || pending.length >= 15) continue;
    const builds = tags.filter(tag => /^[a-f0-9]{40}$/.test(tag));
    if (builds.length === 1) pending.push({build: builds[0], digest, tags});
  }
  if (latest) Object.assign(latest, releaseCommit(latest.tags, latest.tag));
  return {latest, pending};
}

export async function mainReleases(github, org, pending = {}) {
  return Object.fromEntries(await Promise.all(components.map(async component => {
    const result = await inventory(github, org, component);
    pending[component] = result.pending;
    return [component, result.latest];
  })));
}

const git = promisify(execFile);

export async function changedGitPaths(base, sha, cwd = process.cwd()) {
  if (![base, sha].every(value => /^[a-f0-9]{40}$/.test(value))) throw new Error("Invalid release SHA");
  await git("git", ["merge-base", "--is-ancestor", base, sha], {cwd});
  // A rename can affect both components. With rename detection off Git emits both paths.
  const {stdout} = await git("git", ["diff", "--no-renames", "--name-only", "-z", base, sha, "--"], {
    cwd, maxBuffer: 32 * 1024 * 1024,
  });
  return stdout.split("\0").filter(Boolean);
}

function compareInputs(sha, changedPaths) {
  const comparisons = new Map();
  async function diff(base) {
    if (base === sha) return [];
    if (!base) return components;
    try {
      const files = (await changedPaths(base, sha)).filter(path => path !== "frontend/README.md");
      const changed = changedComponents(files);
      // Only production planning needs the additional backend COPY input.
      if (files.some(path => path.startsWith("client-types/"))) changed.push("backend");
      return changed;
    } catch (error) {
      console.warn(`Cannot compare ${base} to ${sha}, assuming all inputs changed: ${error.message}`);
      return components;
    }
  }
  return base => {
    if (!comparisons.has(base)) comparisons.set(base, diff(base));
    return comparisons.get(base);
  };
}

export function mainComponents(sha, deployed, changedPaths = changedGitPaths) {
  return selectedComponents(deployed, compareInputs(sha, changedPaths));
}

async function selectedComponents(deployed, compare) {
  const changed = await Promise.all(components.map(async component => {
    return (await compare(deployed[component]?.sha)).includes(component) ? component : null;
  }));
  if (deployed.backend?.tag !== deployed.migrate?.tag || deployed.backend?.sha !== deployed.migrate?.sha) {
    changed.push("backend", "migrate");
  }
  // If main advanced after a partial promotion, the new plan must still
  // cover its published members even when their inputs didn't change.
  for (const item of Object.values(deployed)) {
    if (!item?.tags) continue;
    const prefix = `plan-${item.tag}-`;
    const plan = item.tags.find(tag => tag.startsWith(prefix));
    const targets = plan?.slice(prefix.length).split("_") ?? [];
    if (targets.some(c => !deployed[c] || Number(deployed[c].tag.slice(4)) < Number(item.tag.slice(4)))) {
      changed.push(...targets.filter(c => components.includes(c)));
    }
  }
  return includeDatabasePair([...new Set(changed.filter(Boolean))]);
}

// A formal release determines what to promote. Unreleased builds can only
// supply the bytes, never advance the comparison base.
async function reusableImages(selected, deployed, pending, compare, config, github, org) {
  const reuse = {};
  await Promise.all(selected.map(async component => {
    const latest = deployed[component];
    if (!latest?.sha) return;
    let previews;
    for (const candidate of [latest, ...pending[component]]) {
      const {build, digest, tags} = candidate;
      if (!build || !/^sha256:[a-f0-9]{64}$/.test(digest)) continue;
      if (component === "frontend" && !tags.includes(`oidc-${build}-${config}`)) continue;
      if (!(await compare(build)).includes(component)) {
        previews ??= await packageVersions(github, org, `preview-${component}`);
        if (previews.some(version => version.metadata?.container?.tags?.includes(baselineTag(component, build)) &&
            (component === "frontend" || version.name === digest))) {
          reuse[component] = {build, digest};
          return;
        }
      }
    }
  }));
  return reuse;
}

export function oidcConfig(env = process.env) {
  return createHash("sha256").update(JSON.stringify(["ISSUER", "CLIENT_ID", "REDIRECT_URI",
    "SCOPE", "RESOURCE", "POST_LOGOUT_REDIRECT_URI"].map(key => env[`VITE_OIDC_${key}`] ?? ""))).digest("hex");
}

// A retry of a failed job may retain an old plan and use new repository variables.
// Bind the build SHA and the current configuration to one immutable manifest.
export async function verifiedFrontend(github, org, sha, config, expected, env = process.env) {
  if (config === oidcConfig(env) && env.VITE_OIDC_ISSUER?.trim() && env.VITE_OIDC_CLIENT_ID?.trim()) {
    const build = expected?.build ?? sha;
    const versions = await packageVersions(github, org, "frontend");
    const verifiedDigest = source => {
      const matches = versions.filter(v => v.metadata?.container?.tags?.includes(source));
      if (matches.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(matches[0].name)) return null;
      const markers = matches[0].metadata.container.tags.filter(t => t.startsWith(`oidc-${source}-`));
      return markers.length === 1 && markers[0] === `oidc-${source}-${config}` ? matches[0].name : null;
    };
    // Reusing an older matching build must not mask a conflicting same-SHA image.
    const targetExists = versions.some(v => v.metadata?.container?.tags?.includes(sha));
    const digest = verifiedDigest(build);
    if (digest && (!expected || expected.digest === digest) &&
        (sha === build || !targetExists || verifiedDigest(sha))) return {build, digest};
  }
  throw new Error("Cannot verify frontend OIDC settings for this digest. Keep the immutable SHA tag and publish a new commit with the intended configuration.");
}

export function hasNewerRelease(deployed, runNumber) {
  return Object.values(deployed).some(item => item && Number(item.tag.slice(4)) > runNumber);
}

export default async function plan({github, context, core, changedPaths = changedGitPaths}) {
  const {preview_pr, preview_sha} = context.payload.inputs ?? {};
  let pr;
  if (preview_pr || preview_sha) {
    if (!/^[1-9][0-9]*$/.test(preview_pr) || !/^[a-f0-9]{40}$/.test(preview_sha)) throw new Error("Invalid Preview request");
    pr = {number: Number(preview_pr), head: {sha: preview_sha}};
  }
  let selected = components;
  let aliases = [];
  let reuse = {};
  if (!pr) {
    const {data} = await github.rest.repos.getBranch({...context.repo, branch: "main"});
    if (data.commit.sha !== context.sha) return core.setOutput("enabled", "false");
    const pending = {};
    const deployed = await mainReleases(github, context.repo.owner, pending);
    if (hasNewerRelease(deployed, context.runNumber)) {
      return core.setOutput("enabled", "false");
    }
    const compare = compareInputs(context.sha, changedPaths);
    const changed = await selectedComponents(deployed, compare);
    // A fresh dispatch after partial promotion has a different run number.
    // Retag the already published members too: Flux may still use older digests.
    const continuingApp = changed.some(c => c !== "zoobot");
    selected = components.filter(c => changed.includes(c) ||
      (deployed[c]?.sha === context.sha &&
       (deployed[c].tag === releaseTag(context.runNumber) || (continuingApp && c !== "zoobot"))));
    const config = oidcConfig();
    core.setOutput("config", config);
    reuse = await reusableImages(selected, deployed, pending, compare, config, github, context.repo.owner);
    core.setOutput("reuse", JSON.stringify(reuse));
    core.setOutput("selected", JSON.stringify(selected));
  }
  if (pr) {
    // イベントの発生後に PR が close・更新されていれば、古いコミットはビルドしない。
    const {data: current} = await github.rest.pulls.get({...context.repo, pull_number: pr.number});
    if (current.state !== 'open' || current.head.sha !== pr.head.sha || current.draft ||
        current.head.repo?.full_name !== `${context.repo.owner}/${context.repo.repo}` ||
        current.user.login === 'dependabot[bot]' || !current.labels.some(l => l.name === 'preview')) {
      core.setOutput('enabled', 'false');
      return;
    }
    // Manual labeling can overlap an automatic label or a push. The PR
    // queue serializes runs. Check migrate (published last) first, and
    // only skip a complete set so interrupted publications remain repairable.
    const files = await github.paginate(github.rest.pulls.listFiles, {...context.repo, pull_number: pr.number, per_page: 100});
    selected = pullRequestComponents(files);
    if (selected.length) {
      const tag = `pr-${pr.number}-${pr.head.sha}`;
      const published = async component => (await packageVersions(github, context.repo.owner, `preview-${component}`))
        .some(version => version.metadata?.container?.tags?.includes(tag));
      if (await published("migrate") &&
          (await Promise.all(components.filter(c => c !== "migrate").map(published))).every(Boolean)) {
        return core.setOutput("enabled", "false");
      }
    }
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
        ({component, source: baselineTag(component, deployed[component].build)}));
    }
  }
  if (!selected.length) {
    core.setOutput("enabled", "false");
    return;
  }
  const sha = pr?.head.sha ?? context.sha;
  const tags = Object.fromEntries(components.map(c => [c, pr ? `pr-${pr.number}-${sha}` : sha]));
  core.setOutput('enabled', 'true');
  const builds = selected.filter(component => !reuse[component]);
  core.setOutput('matrix', JSON.stringify({include: builds.map(component => ({component}))}));
  core.setOutput('has_images', String(builds.length > 0));
  core.setOutput('sha', sha);
  core.setOutput('tags', JSON.stringify(tags));
  core.setOutput('aliases', JSON.stringify(aliases));
  core.setOutput('pr', pr ? String(pr.number) : '');
  // PR は昇格しないので、リリースタグを付けない。
  core.setOutput('release', pr ? '' : releaseTag(context.runNumber));
  await core.summary.addHeading('Image references').addCodeBlock(JSON.stringify({builds, reuse, aliases, tags}, null, 2), 'json').write();
}

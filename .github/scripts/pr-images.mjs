// CI が撮った画像の成果物を、PR のコメントに貼る。pr-images.yaml から呼ぶ（docs/pr-images.md）。
// 成果物は PR のコードが作ったものなので、データとしてだけ読む。zip は自前で読み、PNG だけを取り出し、
// 名前・大きさ・展開後の大きさを確かめる。成果物の中身を実行したり、PR のコードを checkout したりしない。
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {inflateRawSync} from 'node:zlib';
import {visuallyEqual} from './pr-images-png.mjs';

export const MARKER = '<!-- pr-images -->';
const BOT = 'github-actions[bot]';
// PR 本文の末尾にある、CI の画像のコメントへのリンクの欄（.github/pull_request_template.md）。
export const LINK_START = '<!-- pr-images-link:start -->';
export const LINK_END = '<!-- pr-images-link:end -->';

const BASELINE_PAGE_LIMIT = 5;
const start = key => `<!-- pr-images:${key}:start -->`;
const end = key => `<!-- pr-images:${key}:end -->`;

export function loadConfig(url = new URL('../pr-images.json', import.meta.url)) {
  return validateConfig(JSON.parse(readFileSync(url, 'utf8')));
}

export function validateConfig(config) {
  const positive = ['retentionDays', 'maxImages', 'maxRemovedNames', 'maxArtifactBytes', 'maxImageBytes', 'maxTotalImageBytes'];
  if (!/^[\w.-]+$/.test(config.branch ?? '') || config.branch === 'main') throw new Error('pr-images: invalid branch');
  for (const key of positive) if (!Number.isInteger(config[key]) || config[key] <= 0) throw new Error(`pr-images: invalid ${key}`);
  if (!Array.isArray(config.sources) || !config.sources.length) throw new Error('pr-images: sources are required');
  const keys = new Set();
  for (const source of config.sources) {
    if (!/^[a-z0-9-]+$/.test(source.key ?? '') || keys.has(source.key)) throw new Error(`pr-images: invalid source key ${source.key}`);
    keys.add(source.key);
    for (const field of ['label', 'workflow', 'artifact']) if (typeof source[field] !== 'string' || !source[field]) throw new Error(`pr-images: ${source.key}.${field} is required`);
    // 空文字は成果物の zip の直下（actions/upload-artifact が共通の親ディレクトリを取り除いた結果）を指す。
    if (!Array.isArray(source.paths) || !source.paths.length || source.paths.some(p => typeof p !== 'string' || (p !== '' && !p.endsWith('/')) || p.startsWith('/') || p.split('/').includes('..'))) {
      throw new Error(`pr-images: ${source.key}.paths must be relative directories ending in / (or "" for the artifact root)`);
    }
    // PR の実行が呼び出し側の workflow（pr-ci.yaml の CI など）に属するとき、main の比較元を別の workflow ファイルから探す。
    if (source.baselineWorkflow !== undefined && !/^[\w.-]+\.ya?ml$/.test(source.baselineWorkflow)) throw new Error(`pr-images: ${source.key}.baselineWorkflow must be a workflow file name`);
  }
  return config;
}

// zip を読み、accept が真を返したファイルだけを展開する。暗号化・ZIP64・未知の圧縮方式は拒否する。
// 展開後の大きさは central directory の値を上限にして inflate し、上限を超える zip bomb を止める。
export function readZip(input, {accept, maxEntryBytes, maxTotalBytes}) {
  const buf = Buffer.from(input);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: end of central directory not found');
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) throw new Error('zip: ZIP64 is not supported');
  const entries = [];
  const skipped = [];
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) throw new Error('zip: broken central directory');
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const compressed = buf.readUInt32LE(offset + 20);
    const size = buf.readUInt32LE(offset + 24);
    const nameLength = buf.readUInt16LE(offset + 28);
    const local = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + buf.readUInt16LE(offset + 30) + buf.readUInt16LE(offset + 32);
    if (name.endsWith('/') || !accept(name)) continue;
    if (flags & 1) throw new Error(`zip: encrypted entry ${name}`);
    if (size > maxEntryBytes) { skipped.push(name); continue; }
    total += size;
    if (total > maxTotalBytes) throw new Error('zip: selected entries exceed the size limit');
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`zip: broken local header for ${name}`);
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (dataStart + compressed > buf.length) throw new Error(`zip: truncated entry ${name}`);
    const raw = buf.subarray(dataStart, dataStart + compressed);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = inflateRawSync(raw, {maxOutputLength: Math.max(size, 1)});
    else throw new Error(`zip: unsupported compression method ${method} for ${name}`);
    if (data.length !== size) throw new Error(`zip: size mismatch for ${name}`);
    entries.push({name, data: Buffer.from(data)});
  }
  return {entries, skipped};
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const isPng = data => data.length > PNG.length && data.subarray(0, PNG.length).equals(PNG);
const SEGMENT = '[A-Za-z0-9_][A-Za-z0-9._-]{0,127}';
const IMAGE_NAME = new RegExp(`^(?:${SEGMENT}/){0,4}${SEGMENT}\\.png$`);

// 成果物の中のパスを、source.paths からの相対名にする。対象外や、URL・Markdown に使えない名前は null。
export function imageName(path, source) {
  const prefix = source.paths.find(p => path.startsWith(p));
  if (prefix === undefined) return null;
  const name = path.slice(prefix.length);
  return IMAGE_NAME.test(name) && !name.split('/').some(s => s === '.' || s === '..') ? name : null;
}

export function extractImages(zip, source, config) {
  const {entries, skipped} = readZip(zip, {
    accept: path => imageName(path, source) !== null,
    maxEntryBytes: config.maxImageBytes,
    maxTotalBytes: config.maxTotalImageBytes,
  });
  // 大きすぎる画像と PNG でない画像は、名前だけを残し、比較の対象から外す。
  const excluded = new Set(skipped.map(path => imageName(path, source)));
  const images = new Map();
  for (const {name: path, data} of entries) {
    const name = imageName(path, source);
    if (!isPng(data)) { excluded.add(name); continue; }
    images.set(name, {data, hash: createHash('sha256').update(data).digest('hex')});
  }
  return {images, skipped: [...excluded].sort()};
}

// baseline が null（main の成果物が無い）なら、すべてを追加として扱う。
// excluded（どちらかで大きすぎるか PNG でなかった名前）は、変更・追加・削除のどれにも数えない。
// judgeRemoved が偽（撮影が最後まで終わったと確かめられない実行）のときは、削除を判定しない。
// 撮影が途中で止まると、撮れなかった画像がすべて削除に見えるためである。
export function diffImages(current, baseline, {excluded = new Set(), judgeRemoved = true} = {}) {
  const names = [...current.keys()].filter(name => !excluded.has(name)).sort();
  const removedUnknown = !judgeRemoved;
  if (!baseline) return {changed: [], added: names, removed: [], unchanged: 0, removedUnknown};
  const changed = [], added = [];
  let unchanged = 0;
  const budget = {remaining: 2 ** 31}; // 両側の展開量の合計。1 組ずつ処理する。
  for (const name of names) {
    const before = baseline.get(name);
    if (!before) added.push(name);
    else if (before.hash !== current.get(name).hash && !visuallyEqual(before.data, current.get(name).data, budget)) changed.push(name);
    else unchanged++;
  }
  const removed = judgeRemoved ? [...baseline.keys()].filter(name => !current.has(name) && !excluded.has(name)).sort() : [];
  return {changed, added, removed, unchanged, removedUnknown};
}

// 上限の枚数まで、変更、追加の順に貼る。変更は main の画像も置くが、枚数は PR 側の画像で数える。
export function planImages(diff, maxImages) {
  const changed = diff.changed.slice(0, maxImages);
  const added = diff.added.slice(0, maxImages - changed.length);
  return {changed, added, omitted: diff.changed.length + diff.added.length - changed.length - added.length};
}

const encodePath = path => path.split('/').map(encodeURIComponent).join('/');
export const imageUrl = (repo, branch, path) => `https://github.com/${repo.owner}/${repo.repo}/blob/${encodePath(branch)}/${encodePath(path)}?raw=true`;
const img = (url, name) => `<img src="${url}" alt="${name}" width="240">`;

export function renderSection({source, diff, plan, urls, run, baseline, artifactUrl, skipped = [], config}) {
  const lines = [start(source.key), `### ${source.label}`, ''];
  const sha = run.head_sha.slice(0, 7);
  const from = `[${run.name} #${run.run_number}](${run.html_url}) の \`${source.artifact}\`（\`${sha}\`）`;
  const removed = diff.removedUnknown ? '未判定' : String(diff.removed.length);
  const counts = `変更 ${diff.changed.length}・追加 ${diff.added.length}・削除 ${removed}・変更なし ${diff.unchanged}`;
  lines.push(baseline
    ? `${from}を、main の [${baseline.name ?? run.name} #${baseline.run_number}](${baseline.html_url}) と比べました。${counts}。`
    : `${from}を貼ります。main の比較元の成果物が見つからないため、すべてを追加として扱いました。${counts}。`);
  if (diff.removedUnknown) {
    lines.push('', `この実行は成功していない（\`${run.conclusion}\`）ため、撮影が途中で止まった可能性があります。判定したのは撮影できた画像だけで、削除は判定していません。`);
    if (!diff.changed.length && !diff.added.length) lines.push('', '撮影できた画像に、main からの変更・追加はありません。');
  } else if (!diff.changed.length && !diff.added.length && !diff.removed.length) {
    lines.push('', skipped.length ? '比較できた画像に、main との差分はありません。' : 'main との差分はありません。');
  }
  if (plan.changed.length) {
    lines.push('', `<details open><summary>変更（${diff.changed.length}）</summary>`, '', '| 画像 | main | この PR |', '| --- | --- | --- |');
    for (const name of plan.changed) lines.push(`| \`${name}\` | ${img(urls.before(name), `main: ${name}`)} | ${img(urls.after(name), name)} |`);
    lines.push('', '</details>');
  }
  if (plan.added.length) {
    lines.push('', `<details open><summary>追加（${diff.added.length}）</summary>`, '', '| 画像 | この PR |', '| --- | --- |');
    for (const name of plan.added) lines.push(`| \`${name}\` | ${img(urls.after(name), name)} |`);
    lines.push('', '</details>');
  }
  if (diff.removed.length) {
    lines.push('', `<details><summary>削除（${diff.removed.length}）</summary>`, '');
    for (const name of diff.removed.slice(0, config.maxRemovedNames)) lines.push(`- \`${name}\``);
    if (diff.removed.length > config.maxRemovedNames) lines.push(`- ほか ${diff.removed.length - config.maxRemovedNames} 件`);
    lines.push('', '</details>');
  }
  if (plan.omitted) lines.push('', `表示の上限（${config.maxImages} 枚）を超えた ${plan.omitted} 枚は省きました。すべての画像は[成果物](${artifactUrl})にあります。`);
  if (skipped.length) {
    lines.push('', `<details><summary>比較対象外（${skipped.length}）</summary>`, '', `PR と main のどちらかで、PNG でないか ${Math.round(config.maxImageBytes / 1048576)} MiB を超えるため、比べていない画像です。`, '');
    for (const name of skipped.slice(0, config.maxRemovedNames)) lines.push(`- \`${name}\``);
    if (skipped.length > config.maxRemovedNames) lines.push(`- ほか ${skipped.length - config.maxRemovedNames} 件`);
    lines.push('', '</details>');
  }
  lines.push(end(source.key));
  return lines.join('\n');
}

export const noteSection = (source, text) => [start(source.key), `### ${source.label}`, '', text, end(source.key)].join('\n');

export function hasSection(body, key) {
  return Boolean(body?.includes(start(key)) && body.includes(end(key)));
}

// 既存のコメントのうち、この source の部分だけを置き換える。他の source（iOS など）の部分は残す。
export function composeComment(body, key, section, config, repo) {
  const retention = `PR を閉じても消さず、最後に貼ってから ${config.retentionDays} 日以上たったものを消します。`;
  body = body?.replace(/PR を閉じたときと、\d+ 日たったときに消します。/, retention);
  if (body && hasSection(body, key)) {
    const before = body.slice(0, body.indexOf(start(key)));
    const after = body.slice(body.indexOf(end(key)) + end(key).length);
    return before + section + after;
  }
  if (body) return `${body.trimEnd()}\n\n${section}`;
  return [
    MARKER,
    '## CI の画像',
    '',
    `CI が撮った画像のうち、main と違うものを貼ります（[説明](https://github.com/${repo.owner}/${repo.repo}/blob/main/docs/pr-images.md)）。新しい実行のたびに、このコメントを更新します。画像は \`${config.branch}\` ブランチに置き、${retention}`,
    '',
    section,
  ].join('\n');
}

const README = `# CI の画像の置き場

このブランチは \`.github/workflows/pr-images.yaml\` が管理します。PR のコメントに貼る、CI が撮った画像を置きます。
手で変更しないでください。保存期間を過ぎたときに消し、履歴は1つのコミットにまとめ直します。
`;

async function readBranch(github, repo, branch) {
  let ref;
  try {
    ({data: ref} = await github.rest.git.getRef({...repo, ref: `heads/${branch}`}));
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
  const {data: commit} = await github.rest.git.getCommit({...repo, commit_sha: ref.object.sha});
  const {data: tree} = await github.rest.git.getTree({...repo, tree_sha: commit.tree.sha, recursive: 'true'});
  if (tree.truncated) throw new Error(`${branch}: tree is too large to read`);
  const files = new Map(tree.tree.filter(e => e.type === 'blob').map(e => [e.path, e.sha]));
  return {sha: ref.object.sha, tree: commit.tree.sha, parents: commit.parents.length, files};
}

// change は現在のファイル（パス → blob の SHA）を受け取り、次のファイル一覧を返す。値は SHA か {content}。
// squash のときは親のないコミットにして、消した画像を履歴からも外す（強制更新）。
// 書き込みは pr-images.yaml の concurrency で直列にする。fast-forward の競合は読み直してやり直す。
export async function updateBranch({github, repo, branch, message, change, squash = false}) {
  const blobs = new Map();
  for (let attempt = 1; ; attempt++) {
    const head = await readBranch(github, repo, branch);
    const next = change(new Map(head?.files ?? []));
    next.set('README.md', {content: Buffer.from(README)});
    const tree = [];
    for (const [path, value] of [...next].sort(([a], [b]) => (a < b ? -1 : 1))) {
      let sha = value;
      if (typeof value !== 'string') {
        const key = createHash('sha256').update(value.content).digest('hex');
        if (!blobs.has(key)) {
          const {data} = await github.rest.git.createBlob({...repo, content: value.content.toString('base64'), encoding: 'base64'});
          blobs.set(key, data.sha);
        }
        sha = blobs.get(key);
      }
      tree.push({path, mode: '100644', type: 'blob', sha});
    }
    if (head && !(squash && head.parents) && tree.length === head.files.size && tree.every(e => head.files.get(e.path) === e.sha)) return null;
    const {data: created} = await github.rest.git.createTree({...repo, tree});
    if (head && created.sha === head.tree && !(squash && head.parents)) return null;
    const {data: commit} = await github.rest.git.createCommit({...repo, message, tree: created.sha, parents: head && !squash ? [head.sha] : []});
    try {
      if (head) await github.rest.git.updateRef({...repo, ref: `heads/${branch}`, sha: commit.sha, force: squash});
      else await github.rest.git.createRef({...repo, ref: `refs/heads/${branch}`, sha: commit.sha});
      return commit.sha;
    } catch (error) {
      if (error.status !== 422 || attempt >= 5) throw error;
    }
  }
}

async function findComment(github, repo, number) {
  const comments = await github.paginate(github.rest.issues.listComments, {...repo, issue_number: number, per_page: 100});
  return comments.find(c => c.user?.login === BOT && c.body?.includes(MARKER)) ?? null;
}

// 本文に欄（LINK_START〜LINK_END）がある PR だけ、その中をコメントへのリンクに置き換える。欄のない本文は変えない。
// 置き換えが不要（欄がない、すでに同じ）なら null を返す。
export function composePrBodyLink(body, url) {
  if (!body || !url) return null;
  // 開始・終了の印は、単独の行にあるものだけを数える（説明文の中の例示は対象にしない）。
  const lines = body.split('\n');
  let fence;
  const starts = [];
  const ends = [];
  for (const [i, line] of lines.entries()) {
    if (/^( {4}| *\t)/.test(line)) continue;
    const text = line.trim();
    if (fence) {
      if (text.startsWith(fence) && [...text].every(c => c === fence[0])) fence = null;
      continue;
    }
    fence = /^(`{3,}(?!`)(?=[^`]*$)|~{3,})/.exec(text)?.[1];
    if (text === LINK_START) starts.push(i);
    if (text === LINK_END) ends.push(i);
  }
  const [from] = starts;
  const [to] = ends;
  if (starts.length !== 1 || ends.length !== 1 || to <= from) return null;
  // テンプレート末尾の欄だけを扱い、例示や利用者が書き込んだ内容は残す。
  const template = readFileSync(new URL('../pull_request_template.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const slot = template.slice(template.lastIndexOf('## CI の画像')).trimEnd();
  const header = slot.split(LINK_START)[0];
  if (!lines.slice(0, from).join('\n').replaceAll('\r\n', '\n').endsWith(header.trimEnd()) ||
      lines.slice(to + 1).join('').trim()) return null;
  const content = lines.slice(from + 1, to).join('\n').trim();
  if (content !== slot.split(LINK_START)[1]?.split(LINK_END)[0].trim() &&
      !/^\[CI の画像\]\(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+#issuecomment-\d+\)$/.test(content)) return null;
  const link = `[CI の画像](${url})`;
  if (content === link) return null;
  lines.splice(from + 1, to - from - 1, link + (lines[from].endsWith('\r') ? '\r' : ''));
  return lines.join('\n');
}

async function writeComment(github, repo, number, comment, body) {
  const {data} = comment
    ? await github.rest.issues.updateComment({...repo, comment_id: comment.id, body})
    : await github.rest.issues.createComment({...repo, issue_number: number, body});
  return data?.html_url;
}

// 画像のコメントは本文を変えずに残す。リンクの更新に失敗しても、貼った画像は有効なままにする。
async function linkFromPrBody(github, core, repo, number, url) {
  try {
    if (!url) return;
    const params = {...repo, pull_number: number};
    const {data: current, headers} = await github.rest.pulls.get(params);
    const body = composePrBodyLink(current.body, url);
    if (body === null) return;
    const etag = headers?.etag;
    if (!etag?.startsWith('"') || (await github.rest.pulls.get(params)).data.body !== current.body) {
      core.warning('pr-images: cannot safely update PR body');
      return;
    }
    await github.rest.pulls.update({...params, body, headers: {'if-match': etag}});
  } catch (error) {
    core.warning(`pr-images: could not link the comment from the PR body (${error.message})`);
  }
}

// workflow_run の PR のうち、同じリポジトリから出ていて、今も head がこの実行の SHA のものを返す。
// 古い実行（あとから push された PR）や、閉じた PR には貼らない。新しい実行が貼る。
async function findPullRequest(github, repo, run) {
  const full = `${repo.owner}/${repo.repo}`;
  let numbers = (run.pull_requests ?? []).map(p => p.number);
  if (!numbers.length && run.head_branch) {
    const {data} = await github.rest.pulls.list({...repo, state: 'open', head: `${repo.owner}:${run.head_branch}`, per_page: 10});
    numbers = data.map(p => p.number);
  }
  for (const number of numbers) {
    const {data: pr} = await github.rest.pulls.get({...repo, pull_number: number});
    if (pr.state === 'open' && pr.head.sha === run.head_sha && pr.head.repo?.full_name === full) return pr;
  }
  return null;
}

async function findArtifact(github, repo, runId, name) {
  const {data} = await github.rest.actions.listWorkflowRunArtifacts({...repo, run_id: runId, name, per_page: 10});
  return data.artifacts.find(a => a.name === name && !a.expired) ?? null;
}

async function download(github, repo, artifact) {
  const {data} = await github.rest.actions.downloadArtifact({...repo, artifact_id: artifact.id, archive_format: 'zip'});
  return Buffer.from(data);
}

async function iosBaselineArtifacts(github, repo, candidate, artifactName) {
  const attempt = candidate.run_attempt;
  if (!Number.isSafeInteger(attempt) || attempt < 1) return [];
  // 部分再実行で撮影が省かれた場合は、同じ run の撮影成果物を新しい試行から探す。
  const artifacts = await github.paginate(github.rest.actions.listWorkflowRunArtifacts, {
    ...repo, run_id: candidate.id, per_page: 100,
  });
  const byName = new Map(artifacts.filter(artifact => !artifact.expired).map(artifact => [artifact.name, artifact]));
  const captures = [];
  for (let number = attempt; number >= 1; number--) {
    const capture = byName.get(`${artifactName}-${number}`);
    if (capture) captures.push(capture);
  }
  // 試行番号なしの旧形式は、初回以外ではどの試行の撮影か分からない。
  if (attempt === 1 && byName.has(artifactName)) captures.push(byName.get(artifactName));
  return captures;
}

// iOS は撮影後の単体テストが失敗しても、同じ run の撮影成果物を比較元にできる。
// PR の実行は main とのマージ結果を撮るので、PR の実行より前に始まった、最新の main の実行と比べる。
// PR の実行のあとに main で変わった画像を、PR の変更として出さないためである。
async function findBaseline(github, repo, run, source, defaultBranch, config) {
  const created = run.created_at ? {created: `<=${run.created_at}`} : {};
  const ios = source.key === 'ios';
  const pages = github.paginate.iterator(github.rest.actions.listWorkflowRuns, {
    ...repo, workflow_id: source.baselineWorkflow ?? run.workflow_id,
    branch: defaultBranch, event: 'push', status: ios ? 'completed' : 'success', per_page: 10, ...created,
  });
  let pagesChecked = 0;
  for await (const {data: candidates} of pages) {
    for (const candidate of candidates) {
      if (ios && !['success', 'failure'].includes(candidate.conclusion)) continue;
      const artifacts = ios ? await iosBaselineArtifacts(github, repo, candidate, source.artifact)
        : [await findArtifact(github, repo, candidate.id, source.artifact)];
      for (const artifact of artifacts) {
        if (!artifact || artifact.size_in_bytes > config.maxArtifactBytes) continue;
        const captures = extractImages(await download(github, repo, artifact), source, config);
        if (captures.images.size || captures.skipped.length) return {run: candidate, captures};
      }
    }
    if (++pagesChecked === BASELINE_PAGE_LIMIT) break;
  }
  return null;
}

const day = date => date.toISOString().slice(0, 10);
const prPrefix = (number, key) => `pr/${number}/${key}/`;

async function updateImageSection({github, core, repo, pr, run, source, comment, section, config, dir}) {
  const {data: latest} = await github.rest.pulls.get({...repo, pull_number: pr.number});
  if (latest.head.sha !== run.head_sha || latest.state !== 'open') return false;
  const url = await writeComment(github, repo, pr.number, comment, composeComment(comment?.body, source.key, section, config, repo));
  await linkFromPrBody(github, core, repo, pr.number, url);
  const prefix = prPrefix(pr.number, source.key);
  await updateBranch({
    github, repo, branch: config.branch,
    message: `PR #${pr.number}: drop earlier ${source.label} images`,
    change: existing => {
      for (const path of existing.keys()) {
        if (path.startsWith(prefix) && (!dir || !path.startsWith(dir))) existing.delete(path);
      }
      return existing;
    },
  });
  return true;
}

// 書き込みのできないトークン（Dependabot の実行など）の 403 だけを、権限不足とみなす。
// レート制限の 403 は、再実行が必要な失敗として投げる。
export function isPermissionError(error) {
  if (error?.status !== 403) return false;
  const headers = error.response?.headers ?? {};
  if (String(headers['x-ratelimit-remaining']) === '0' || headers['retry-after'] !== undefined) return false;
  return !/rate limit/i.test(error.message ?? '');
}

async function withPermission(core, operation) {
  try {
    return await operation();
  } catch (error) {
    if (isPermissionError(error)) {
      core.warning(`pr-images: no permission (${error.message}); nothing was posted`);
      return {skipped: 'no permission'};
    }
    throw error;
  }
}

export async function publish({github, context, core, config = loadConfig(), now = new Date()}) {
  const run = context.payload.workflow_run;
  const repo = context.repo;
  const skip = reason => { core.notice(`pr-images: ${reason}`); return {skipped: reason}; };
  if (!run || run.event !== 'pull_request') return skip('not a pull_request run');
  if (run.head_repository?.full_name !== `${repo.owner}/${repo.repo}`) return skip('fork pull requests are not handled');
  if (['cancelled', 'skipped', 'stale'].includes(run.conclusion)) return skip(`run ${run.conclusion}`);
  const source = config.sources.find(s => s.workflow === run.name);
  if (!source) return skip(`no source for ${run.name}`);
  return withPermission(core, async () => {
    const pr = await findPullRequest(github, repo, run);
    if (!pr) return skip('no open pull request at this head');
    // Check only this attempt's marker. The marker is data from the PR
    // workflow, so its contents are never downloaded or interpreted.
    if (['android', 'ios'].includes(source.key) &&
        await findArtifact(github, repo, run.id, `zoo-${source.key}-captures-skipped-${run.run_attempt ?? 1}`)) {
      const comment = await findComment(github, repo, pr.number);
      if (!hasSection(comment?.body, source.key)) return skip(`no earlier ${source.label} images`);
      const section = noteSection(source, `[${run.name} #${run.run_number}](${run.html_url})（${run.head_sha.slice(0, 7)}）は、変更内容に応じて ${source.label} の画面撮影を省略しました。`);
      if (!await updateImageSection({github, core, repo, pr, run, source, comment, section, config})) return skip('pull request moved on');
      return {posted: pr.number};
    }
    const artifact = await findArtifact(github, repo, run.id, source.artifact);
    if (!artifact) return skip(`no ${source.artifact} artifact`);
    if (artifact.size_in_bytes > config.maxArtifactBytes) return skip(`${source.artifact} is too large`);
    const current = extractImages(await download(github, repo, artifact), source, config);
    const baselineRun = await findBaseline(github, repo, run, source, context.payload.repository?.default_branch ?? 'main', config);
    let baseline = null;
    const excluded = new Set(current.skipped);
    if (baselineRun) {
      baseline = baselineRun.captures.images;
      for (const name of baselineRun.captures.skipped) excluded.add(name);
    }
    const diff = diffImages(current.images, baseline, {excluded, judgeRemoved: run.conclusion === 'success'});
    const comment = await findComment(github, repo, pr.number);
    // 比較対象外の画像も、比べられなかったことを伝えるため、差分と同じように報告する。
    const hasDiff = diff.changed.length + diff.added.length + diff.removed.length + excluded.size > 0;
    // 差分がなく、まだ何も貼っていなければ、コメントもブランチも作らない。
    if (!hasDiff && !hasSection(comment?.body, source.key)) return skip('no image differences');
    const prefix = prPrefix(pr.number, source.key);
    // publish の timeout-minutes (10) を足し、日をまたいでも投稿日より前にならないようにする。
    const deadline = new Date(now.getTime() + 10 * 60_000);
    const dir = `${prefix}${day(deadline)}-${run.id}-${run.run_attempt ?? 1}/`;
    const plan = planImages(diff, config.maxImages);
    const files = new Map();
    for (const name of plan.changed) {
      files.set(`${dir}before/${name}`, {content: baseline.get(name).data});
      files.set(`${dir}after/${name}`, {content: current.images.get(name).data});
    }
    for (const name of plan.added) files.set(`${dir}after/${name}`, {content: current.images.get(name).data});
    // 新しい画像を置き、コメントを書き換えてから、前の実行の画像を消す。
    // 途中で失敗しても、コメントが参照する画像は残る。残った古い画像は、次の実行か掃除が消す。
    if (files.size) {
      await updateBranch({
        github, repo, branch: config.branch,
        message: `PR #${pr.number}: ${source.label} images from run ${run.id}`,
        change: existing => {
          for (const [path, value] of files) existing.set(path, value);
          return existing;
        },
      });
    }
    const urls = {
      before: name => imageUrl(repo, config.branch, `${dir}before/${name}`),
      after: name => imageUrl(repo, config.branch, `${dir}after/${name}`),
    };
    const artifactUrl = `${run.html_url}/artifacts/${artifact.id}`;
    const section = renderSection({source, diff, plan, urls, run, baseline: baseline && baselineRun.run, artifactUrl, skipped: [...excluded].sort(), config});
    if (!await updateImageSection({github, core, repo, pr, run, source, comment, section, config, dir})) return skip('pull request moved on');
    core.notice(`pr-images: posted ${plan.changed.length + plan.added.length} images to #${pr.number}`);
    return {posted: pr.number, diff, plan};
  });
}

// 投稿前に中断した実行が別の画像の期限を延ばさないよう、実行ごとに判定する。
// 日付しか残らないため、その日の終わりから retentionDays 日を数える。
export function planCleanup(paths, {retentionDays, now = new Date()}) {
  const dirs = new Map();
  const limit = now.getTime() - (retentionDays + 1) * 24 * 60 * 60 * 1000;
  for (const path of paths) {
    const match = path.match(/^pr\/(\d+)\/([a-z0-9-]+)\/([^/]+)\//);
    if (!match) continue;
    const [prefix, number, key, run] = match;
    if (Date.parse(run.slice(0, 10)) <= limit) {
      dirs.set(prefix, {prefix, number: Number(number), key, reason: 'expired'});
    }
  }
  return [...dirs.values()];
}

export async function cleanup({github, context, core, config = loadConfig(), dryRun = false, now = new Date()}) {
  const repo = context.repo;
  const head = await readBranch(github, repo, config.branch);
  if (!head) { core.notice(`pr-images: ${config.branch} does not exist`); return {removals: []}; }
  const removals = planCleanup(head.files.keys(), {retentionDays: config.retentionDays, now});
  for (const r of removals) core.info(`pr-images: ${dryRun ? 'would remove' : 'removing'} ${r.prefix} (${r.reason})`);
  if (dryRun) return {removals};
  // コメントを先に書き換え、書き換えられた PR の画像だけを消す。コメントの更新が失敗した PR の画像は残し、
  // 次の掃除（再実行や日次）で、残ったパスからやり直す。
  const done = [];
  const failed = [];
  for (const number of new Set(removals.map(r => r.number))) {
    const targets = removals.filter(r => r.number === number);
    try {
      const comment = await findComment(github, repo, number);
      let body = comment?.body;
      for (const r of targets) {
        const source = config.sources.find(s => s.key === r.key) ?? {key: r.key, label: r.key};
        if (!hasSection(body, r.key)) continue;
        const section = body.slice(body.indexOf(start(r.key)), body.indexOf(end(r.key)));
        const urlPrefix = imageUrl(repo, config.branch, r.prefix).split('?')[0];
        if (!section.includes(`<img src="${urlPrefix}`)) continue;
        const text = `保存期間（${config.retentionDays} 日）を過ぎたため、画像を消しました。PR が開いている場合は、最新コミットの CI を再実行すると再撮影できます。`;
        body = composeComment(body, r.key, noteSection(source, text), config, repo);
      }
      if (comment && body !== comment.body) await github.rest.issues.updateComment({...repo, comment_id: comment.id, body});
      done.push(...targets);
    } catch (error) {
      core.warning(`pr-images: could not update the comment on #${number}; keeping its images (${error.message})`);
      failed.push(number);
    }
  }
  // 履歴を1つのコミットにまとめ直し、消した画像を履歴からも外す。
  await updateBranch({
    github, repo, branch: config.branch, squash: true,
    message: 'Prune PR images',
    change: files => {
      for (const path of files.keys()) if (done.some(r => path.startsWith(r.prefix))) files.delete(path);
      return files;
    },
  });
  if (failed.length) throw new Error(`pr-images: comments on ${failed.map(n => `#${n}`).join(', ')} were not updated; re-run to retry`);
  return {removals};
}

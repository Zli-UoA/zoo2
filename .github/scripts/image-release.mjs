// Keep one immutable build SHA per digest. A digest may be promoted by many
// different main commits, each with its own release number.
export function releaseCommit(tags, release) {
  const builds = tags.filter(tag => /^[a-f0-9]{40}$/.test(tag));
  if (builds.length > 1) throw new Error("Image digest has multiple commit SHA tags");
  if (!builds.length) return null;
  const prefix = `commit-${release}-`;
  const commits = tags.filter(tag => tag.startsWith(prefix)).map(tag => tag.slice(prefix.length));
  if (commits.length > 1 || (commits.length && !/^[a-f0-9]{40}$/.test(commits[0]))) {
    throw new Error(`Invalid commit mapping for ${release}`);
  }
  return {sha: commits[0] ?? builds[0], build: builds[0]};
}

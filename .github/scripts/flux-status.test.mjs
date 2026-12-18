import { summarize } from "./deployment-badges.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import {
  createApi,
  findStateRun,
  fitCheckText,
  logLine,
  publishMessages,
  parseEvent,
  parseState,
  pruneStateArtifacts,
  report,
  resolveSha,
} from "./flux-status.mjs";

const sha = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
const sha2 = "c".repeat(40);
const digest2 = `sha256:${"d".repeat(64)}`;
const base = "/repos/Zli-UoA/zoo2";
const runUrl = "https://github.com/Zli-UoA/zoo2/actions/runs/123";

function event(name = "zoo2", changes = {}) {
  return {
    action: `Kustomization/${name}.flux-system`,
    client_payload: {
      involvedObject: { kind: "Kustomization", namespace: "flux-system", name },
      reportingController: "kustomize-controller",
      severity: "info",
      reason: "ReconciliationSucceeded",
      timestamp: "2026-10-22T10:00:00Z",
      metadata: { digest, "release-tag": "0.0.123" },
      ...changes,
    },
  };
}

function fixture() {
  const writes = [];
  const statuses = [];
  const deployments = [];
  const deploymentStatuses = new Map();
  const checkRuns = [];
  const checkWrites = [];
  const failures = { deployments: 0 };
  const api = async (path, body) => {
    if (body !== undefined) {
      if (path === `${base}/check-runs`) {
        const value = { ...body, id: checkRuns.length + 1 };
        checkRuns.push(value);
        checkWrites.push({ path, body });
        return value;
      }
      const patch = path.match(/\/check-runs\/(\d+)$/);
      if (patch) {
        Object.assign(checkRuns[Number(patch[1]) - 1], body);
        checkWrites.push({ path, body });
        return body;
      }
      writes.push({ path, body });
      if (path.startsWith(`${base}/statuses/`)) {
        statuses.unshift({ ...body, sha: path.split("/").at(-1) });
        return body;
      }
      if (path === `${base}/deployments` && failures.deployments > 0) {
        failures.deployments--;
        throw new Error("GitHub API 503: deployments");
      }
      if (path === `${base}/deployments`) {
        const value = { ...body, sha: body.ref, id: deployments.length + 1 };
        deployments.unshift(value);
        return value;
      }
      const match = path.match(/\/deployments\/(\d+)\/statuses$/);
      if (match) {
        deploymentStatuses.set(Number(match[1]), [body]);
        return body;
      }
      throw new Error(`Unexpected write: ${path}`);
    }
    if (path.startsWith("/orgs/"))
      return [
        {
          name: digest,
          metadata: { container: { tags: ["0.0.123", "0.0.125", sha] } },
        },
        { name: digest2, metadata: { container: { tags: ["0.0.124", sha2] } } },
      ];
    if (path === `${base}/commits/${sha}`) return { sha };
    if (path === `${base}/commits/${sha2}`) return { sha: sha2 };
    if (path.includes("/commits/") && path.includes("/statuses?"))
      return statuses.filter(
        (s) => s.sha === path.split("/commits/")[1].split("/")[0],
      );
    if (path.includes("/check-runs?")) {
      const name = decodeURIComponent(path.match(/check_name=([^&]+)/)[1]);
      return {
        check_runs: checkRuns.filter(
          (run) =>
            run.name === name &&
            run.head_sha === path.split("/commits/")[1].split("/")[0],
        ),
      };
    }
    if (path.startsWith(`${base}/deployments?`)) return deployments;
    const match = path.match(/\/deployments\/(\d+)\/statuses\?/);
    if (match) return deploymentStatuses.get(Number(match[1])) ?? [];
    throw new Error(`Unexpected read: ${path}`);
  };
  return {
    api,
    writes,
    statuses,
    deployments,
    deploymentStatuses,
    checkRuns,
    checkWrites,
    failures,
    messages: true, // exercised here; the production default is off
    runUrl,
    state: { version: 1, workloads: {} },
  };
}

test("Web completion reports the image SHA and a successful production Deployment", async () => {
  const f = fixture();
  await report(event(), f);
  assert.equal(f.writes.length, 3);
  assert.deepEqual(f.writes[0], {
    path: `${base}/statuses/${sha}`,
    body: {
      state: "success",
      context: "flux/zoo2",
      description: `zoo2: success 0.0.123 ${digest}`,
      target_url: runUrl,
    },
  });
  const deployment = f.writes[1].body;
  assert.equal(deployment.ref, sha);
  assert.equal(deployment.environment, "production");
  assert.equal(deployment.auto_merge, false);
  assert.deepEqual(deployment.required_contexts, []);
  assert.equal(deployment.payload.digest, digest);
  assert.equal(f.writes[2].body.environment_url, "https://zli.chat");
  assert.equal(f.writes[2].body.state, "success");
});

test("migration completion creates only its commit status", async () => {
  const f = fixture();
  await report(event("zoo2-migrate"), f);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].body.context, "flux/zoo2-migrate");
});

for (const name of ["zoo2", "zoo2-migrate"]) {
  test(`${name} failure reports failure without a Deployment`, async () => {
    const f = fixture();
    await report(
      event(name, { severity: "error", reason: "HealthCheckFailed" }),
      f,
    );
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].body.state, "failure");
    assert.equal(f.writes[0].body.context, `flux/${name}`);
  });
}

test("intermediate and dependency events cannot turn a commit green", async () => {
  for (const reason of [
    "DependencyNotReady",
    "Succeeded",
    "HealthCheckCanceled",
  ]) {
    const result = await report(event("zoo2", { reason }), {
      api: () => assert.fail("Intermediate event must not call GitHub"),
      runUrl,
    });
    assert.equal(result.skipped, "intermediate");
  }
});

test("rejects an unexpected object, controller, action, malformed digest or timestamp", () => {
  for (const changes of [
    {
      involvedObject: {
        kind: "Kustomization",
        namespace: "other",
        name: "zoo2",
      },
    },
    { reportingController: "other" },
    { metadata: {} },
    { metadata: { digest: "sha256:invalid" } },
    { timestamp: "yesterday" },
  ])
    assert.throws(() => parseEvent(event("zoo2", changes)));
  assert.throws(() =>
    parseEvent({ ...event(), action: "Kustomization/other.flux-system" }),
  );
});

test("finds a digest and SHA on subsequent package API pages", async () => {
  const calls = [];
  const result = await resolveSha(
    async (path) => {
      calls.push(path);
      if (path.endsWith("page=1"))
        return Array.from({ length: 100 }, () => ({ name: "unrelated" }));
      return [
        {
          name: digest,
          metadata: { container: { tags: ["0.0.123", "0.0.125", sha] } },
        },
      ];
    },
    digest,
    "0.0.123",
  );
  assert.equal(result, sha);
  assert.equal(calls.length, 2);
  assert.match(calls[1], /per_page=100&page=2$/);
});

test("a reused digest reports each release against its own main commit", async () => {
  const next = "d".repeat(40);
  const tags = [sha, "1.0.1", "1.0.2", `commit-1.0.2-${next}`];
  const api = async () => [{ name: digest, metadata: { container: { tags } } }];
  assert.equal(await resolveSha(api, digest, "1.0.1"), sha);
  assert.equal(await resolveSha(api, digest, "1.0.2"), next);
  tags.push(`commit-1.0.2-${sha}`);
  await assert.rejects(resolveSha(api, digest, "1.0.2"), /Invalid commit/);
});

test("missing digest or SHA tag warns and skips without writing", async () => {
  for (const versions of [
    [],
    [{ name: digest, metadata: { container: { tags: ["0.0.123"] } } }],
  ]) {
    const warnings = [];
    const result = await report(event(), {
      api: async () => versions,
      runUrl,
      warn: (message) => warnings.push(message),
    });
    assert.equal(result.skipped, "missing-sha");
    assert.equal(warnings.length, 1);
  }
});

test("ambiguous SHA tags fail rather than attributing to an arbitrary commit", async () => {
  await assert.rejects(
    resolveSha(
      async () => [
        {
          name: digest,
          metadata: { container: { tags: ["0.0.123", sha, "c".repeat(40)] } },
        },
      ],
      digest,
      "0.0.123",
    ),
    /multiple/,
  );
});

test("a package or status API failure fails the run", async () => {
  await assert.rejects(
    report(event(), {
      api: async () => {
        throw new Error("GitHub API 403");
      },
      runUrl,
    }),
    /403/,
  );
  const f = fixture();
  await assert.rejects(
    report(event(), {
      ...f,
      api: async (path, body) => {
        if (body) throw new Error("GitHub API 503");
        return f.api(path);
      },
    }),
    /503/,
  );
});

test("does not post a SHA that fails repository commit validation", async () => {
  const f = fixture();
  await assert.rejects(
    report(event(), {
      ...f,
      api: async (path, body) =>
        path === `${base}/commits/${sha}`
          ? { sha: "c".repeat(40) }
          : f.api(path, body),
    }),
    /zoo2 commit/,
  );
  assert.equal(f.writes.length, 0);
});

test("rerunning the same event does not duplicate any writes", async () => {
  const f = fixture();
  await report(event(), f);
  await report(event(), f);
  assert.equal(f.writes.length, 3);
});

test("a retry completes an existing Deployment after its status API failed", async () => {
  const f = fixture();
  await assert.rejects(
    report(event(), {
      ...f,
      api: async (path, body) => {
        if (body && path.endsWith("/deployments/1/statuses"))
          throw new Error("503");
        return f.api(path, body);
      },
    }),
    /503/,
  );
  assert.equal(f.deployments.length, 1);
  await report(event(), f);
  assert.equal(f.deployments.length, 1);
  assert.equal(f.deploymentStatuses.get(1)[0].state, "success");
});

test("a delayed older success cannot overwrite a newer failure on the commit", async () => {
  const f = fixture();
  await report(
    event("zoo2", {
      severity: "error",
      reason: "HealthCheckFailed",
      timestamp: "2026-10-22T11:00:00Z",
    }),
    f,
  );
  assert.equal((await report(event(), f)).skipped, "older-event");
  assert.equal(f.writes.length, 1);
});

test("an older image event cannot create a Deployment after a newer production result", async () => {
  const f = fixture();
  f.deployments.push({
    sha: "c".repeat(40),
    payload: { source: "flux/zoo2", timestamp: "2026-10-22T11:00:00Z" },
  });
  assert.equal((await report(event(), f)).skipped, "older-deployment");
  assert.equal(f.writes.length, 1);
});

test("HTTP errors surface without logging the token or response body", async () => {
  const api = createApi(
    "secret-token",
    async () => new Response("private data", { status: 403 }),
  );
  await assert.rejects(api("/example"), (error) => {
    assert.match(error.message, /GitHub API 403/);
    assert.doesNotMatch(error.message, /secret-token|private data/);
    return true;
  });
});

test("API client sends JSON and authorization with the fixed GitHub host", async () => {
  let request;
  const api = createApi("test-token", async (url, options) => {
    request = { url, options };
    return Response.json({ id: 1 });
  });
  assert.deepEqual(await api("/example", { state: "success" }), { id: 1 });
  assert.equal(request.url, "https://api.github.com/example");
  assert.equal(request.options.headers.Authorization, "Bearer test-token");
  assert.equal(request.options.body, '{"state":"success"}');
});

test("later successful reconciliation reuses the Deployment and advances its durable watermark", async () => {
  const f = fixture();
  await report(event(), f);
  await report(event("zoo2", { timestamp: "2026-10-22T12:00:00Z" }), f);
  assert.equal(f.writes.length, 3);
  assert.equal(f.deployments.length, 1);
  assert.equal(f.state.workloads.zoo2.timestamp, "2026-10-22T12:00:00Z");
  // A new runner restores the artifact rather than keeping in-process state.
  const restored = parseState(JSON.stringify(f.state));
  const result = await report(
    event("zoo2", {
      timestamp: "2026-10-22T11:00:00Z",
      severity: "error",
      reason: "HealthCheckFailed",
    }),
    { ...f, state: restored },
  );
  assert.equal(result.skipped, "older-event");
  assert.equal(f.writes.length, 3);
});

test("repeated failures do not exhaust the commit status limit, but still advance the watermark", async () => {
  const f = fixture();
  for (const timestamp of ["2026-10-22T10:00:00Z", "2026-10-22T12:00:00Z"]) {
    await report(
      event("zoo2-migrate", {
        severity: "error",
        reason: "HealthCheckFailed",
        timestamp,
      }),
      f,
    );
  }
  assert.equal(f.writes.length, 1);
  const result = await report(
    event("zoo2-migrate", { timestamp: "2026-10-22T11:00:00Z" }),
    f,
  );
  assert.equal(result.skipped, "older-event");
  assert.equal(f.writes.length, 1);
});

test("different digests share the watermark and delayed events cannot replace a newer rollout", async () => {
  const f = fixture();
  await report(
    event("zoo2", {
      metadata: { digest: digest2, "release-tag": "0.0.124" },
      timestamp: "2026-10-22T12:00:00Z",
    }),
    f,
  );
  assert.equal((await report(event(), f)).skipped, "older-event");
  assert.equal(f.deployments.length, 1);
  assert.equal(f.deployments[0].sha, sha2);
});

test("A to B to A records a real rollback rather than reusing historical A", async () => {
  const f = fixture();
  await report(event(), f);
  await report(
    event("zoo2", {
      metadata: { digest: digest2, "release-tag": "0.0.124" },
      timestamp: "2026-10-22T11:00:00Z",
    }),
    f,
  );
  await report(event("zoo2", { timestamp: "2026-10-22T12:00:00Z" }), f);
  assert.deepEqual(
    f.deployments.map((d) => d.sha),
    [sha, sha2, sha],
  );
  assert.equal(f.deployments[0].payload.timestamp, "2026-10-22T12:00:00Z");
});

test("invalid watermark fails closed rather than silently losing event ordering", () => {
  for (const text of [
    "null",
    "{}",
    '{"version":1,"workloads":[]}',
    '{"version":1,"workloads":{"zoo2":{"timestamp":"bad"}}}',
  ])
    assert.throws(() => parseState(text));
});

test("artifact restoration accepts only this workflow on the trusted default branch", async () => {
  const trusted = {
    event: "repository_dispatch",
    head_branch: "main",
    path: ".github/workflows/flux-status.yaml",
    head_repository: { full_name: "Zli-UoA/zoo2" },
  };
  const runs = {
    1: { ...trusted, event: "pull_request" },
    2: { ...trusted, path: ".github/workflows/ci.yml" },
    3: { ...trusted, head_repository: { full_name: "other/zoo2" } },
    4: trusted,
  };
  const result = await findStateRun(async (path) => {
    if (path.includes("/artifacts?"))
      return {
        artifacts: [1, 2, 3, 4].map((id) => ({ workflow_run: { id } })),
      };
    return runs[Number(path.split("/").at(-1))];
  });
  assert.equal(result, 4);
  assert.equal(await findStateRun(async () => ({ artifacts: [] })), null);
  await assert.rejects(
    findStateRun(async () => {
      throw new Error("403");
    }),
    /403/,
  );
});

test("workflow serializes all images, retains pending events and restores/saves ordering state", async () => {
  const workflow = await readFile(
    new URL("../workflows/flux-status.yaml", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /group: flux-zoo2-production-status/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /queue: max/);
  assert.doesNotMatch(workflow, /group:.*digest/);
  assert.ok(
    workflow.indexOf("--state-run") <
      workflow.indexOf("run: node .github/scripts/flux-status.mjs"),
  );
  assert.ok(
    workflow.indexOf("run: node .github/scripts/flux-status.mjs") <
      workflow.indexOf("name: Save event watermark"),
  );
});

test("watermark restoration orders all artifact pages by snapshot creation, including retries of old runs", async () => {
  const trusted = {
    event: "repository_dispatch",
    head_branch: "main",
    path: ".github/workflows/flux-status.yaml",
    head_repository: { full_name: "Zli-UoA/zoo2" },
  };
  const calls = [];
  const result = await findStateRun(async (path) => {
    calls.push(path);
    if (path.includes("/artifacts?") && path.endsWith("page=1"))
      return {
        artifacts: [
          {
            id: 200,
            created_at: "2026-10-22T10:00:00Z",
            workflow_run: { id: 20 },
          },
          ...Array.from({ length: 99 }, () => ({ expired: true })),
        ],
      };
    if (path.includes("/artifacts?"))
      return {
        artifacts: [
          {
            id: 300,
            created_at: "2026-10-22T12:00:00Z",
            workflow_run: { id: 11 },
          },
        ],
      };
    return trusted;
  });
  assert.equal(result, 11);
  assert.equal(calls.filter((path) => path.includes("/artifacts?")).length, 2);
});

test("state restoration accepts main ref suffix and rejects other refs", async () => {
  for (const [path, expected] of [
    [".github/workflows/flux-status.yaml@main", 10],
    [".github/workflows/flux-status.yaml@feature", null],
    [".github/workflows/flux-status.yaml@main/extra", null],
  ]) {
    assert.equal(
      await findStateRun(async (url) =>
        url.includes("/artifacts?")
          ? { artifacts: [{ workflow_run: { id: 10 } }] }
          : {
              event: "repository_dispatch",
              head_branch: "main",
              path,
              head_repository: { full_name: "Zli-UoA/zoo2" },
            },
      ),
      expected,
    );
  }
});

test("snapshot pruning retains latest two trusted snapshots including older-run retries", async () => {
  const artifacts = [
    { id: 4, created_at: "2026-10-23T04:00:00Z", workflow_run: { id: 1 } },
    { id: 3, created_at: "2026-10-23T03:00:00Z", workflow_run: { id: 3 } },
    { id: 2, created_at: "2026-10-23T02:00:00Z", workflow_run: { id: 2 } },
    { id: 5, created_at: "2026-10-23T05:00:00Z", workflow_run: { id: 5 } },
  ];
  const deleted = [];
  await pruneStateArtifacts(async (url, body, method) => {
    if (method === "DELETE") {
      deleted.push(url);
      return null;
    }
    if (url.includes("/artifacts?")) return { artifacts };
    return {
      event: url.endsWith("/5") ? "pull_request" : "repository_dispatch",
      head_branch: "main",
      path: ".github/workflows/flux-status.yaml@main",
      head_repository: { full_name: "Zli-UoA/zoo2" },
    };
  });
  assert.deepEqual(deleted, [`${base}/actions/artifacts/2`]);
});

test("failed snapshot pruning surfaces the API error without deleting newer snapshots", async () => {
  const calls = [];
  await assert.rejects(
    pruneStateArtifacts(async (url, body, method) => {
      if (url.includes("/artifacts?"))
        return {
          artifacts: [3, 2, 1].map((id) => ({ id, workflow_run: { id } })),
        };
      if (method === "DELETE") {
        calls.push(url);
        throw new Error("403");
      }
      return {
        event: "repository_dispatch",
        head_branch: "main",
        path: ".github/workflows/flux-status.yaml",
        head_repository: { full_name: "Zli-UoA/zoo2" },
      };
    }),
    /403/,
  );
  assert.deepEqual(calls, [`${base}/actions/artifacts/1`]);
});

test("a digest without the requested release tag cannot identify a deployed commit", async () => {
  const warnings = [];
  const f = fixture();
  const result = await report(
    event("zoo2", { metadata: { digest, "release-tag": "0.0.999" } }),
    {
      ...f,
      warn: (message) => warnings.push(message),
    },
  );
  assert.equal(result.skipped, "missing-sha");
  assert.equal(warnings.length, 1);
  assert.equal(f.writes.length, 0);
});

test("new release of the same SHA and digest creates a new deployment, and its retries are deduplicated", async () => {
  const f = fixture();
  await report(event(), f);
  const redeploy = event("zoo2", {
    timestamp: "2026-10-22T11:00:00Z",
    metadata: { digest, "release-tag": "0.0.125" },
  });
  await report(redeploy, f);
  assert.equal(f.deployments.length, 2);
  assert.equal(f.deployments[0].payload.releaseTag, "0.0.125");
  assert.equal(f.deployments[0].sha, sha);
  const count = f.writes.length;
  await report(redeploy, f);
  assert.equal(f.writes.length, count);
});

test("release tags are mandatory production release identifiers", () => {
  for (const tag of [
    undefined,
    "latest",
    "pr-1-abc",
    "0.0.0",
    "0.0.01",
    "2.0.123",
    "0.0.123;echo x",
  ]) {
    assert.throws(
      () =>
        parseEvent(event("zoo2", { metadata: { digest, "release-tag": tag } })),
      /release tag/,
    );
  }
});

for (const name of ["zoo2", "zoo2-migrate"]) {
  test(`${name}: a success with the same timestamp as a processed failure cannot override it`, async () => {
    const warnings = [];
    const f = fixture();
    const failure = event(name, {
      severity: "error",
      reason: "HealthCheckFailed",
    });
    await report(failure, f);
    const result = await report(event(name), {
      ...f,
      warn: (message) => warnings.push(message),
    });
    assert.equal(result.skipped, "ambiguous-same-time");
    assert.equal(warnings.length, 1);
    assert.equal(f.writes.length, 1);
    assert.equal(f.statuses[0].state, "failure");
    assert.equal(f.deployments.length, 0);
    assert.deepEqual(f.state.workloads[name], {
      timestamp: "2026-10-22T10:00:00Z",
      state: "failure",
      releaseTag: "0.0.123",
      digest,
    });
    // A later reconciliation still reports the recovery.
    await report(event(name, { timestamp: "2026-10-22T10:00:01Z" }), f);
    assert.equal(f.statuses[0].state, "success");
    assert.equal(f.deployments.length, name === "zoo2" ? 1 : 0);
  });
}

test("a failure with the same timestamp as a processed success is still recorded", async () => {
  const f = fixture();
  await report(event(), f);
  await report(
    event("zoo2", { severity: "error", reason: "HealthCheckFailed" }),
    f,
  );
  assert.equal(f.statuses[0].state, "failure");
  assert.equal(f.state.workloads.zoo2.state, "failure");
  // Rerunning the earlier success cannot turn the commit green again.
  assert.equal((await report(event(), f)).skipped, "ambiguous-same-time");
  assert.equal(f.statuses[0].state, "failure");
});

test("rerunning the same failure or success event stays idempotent", async () => {
  for (const changes of [
    {},
    { severity: "error", reason: "HealthCheckFailed" },
  ]) {
    const f = fixture();
    await report(event("zoo2", changes), f);
    const count = f.writes.length;
    await report(event("zoo2", changes), f);
    assert.equal(f.writes.length, count);
  }
});

test("watermarks accept legacy entries without state and reject unknown states", () => {
  assert.doesNotThrow(() =>
    parseState(
      '{"version":1,"workloads":{"zoo2":{"timestamp":"2026-10-22T10:00:00Z"}}}',
    ),
  );
  assert.throws(() =>
    parseState(
      '{"version":1,"workloads":{"zoo2":{"timestamp":"2026-10-22T10:00:00Z","state":"pending"}}}',
    ),
  );
});

const progress = (name = "zoo2", changes = {}) =>
  event(name, {
    reason: "Progressing",
    message: "Reconciliation in progress",
    timestamp: "2026-10-22T09:59:00Z",
    ...changes,
  });

test("a progress event opens an in_progress Check Run without touching status, Deployment or watermark", async () => {
  const f = fixture();
  const result = await report(progress(), f);
  assert.equal(result.checkRun, "created");
  assert.equal(f.writes.length, 0);
  assert.deepEqual(f.state, { version: 1, workloads: {} });
  const run = f.checkRuns[0];
  assert.equal(run.name, "flux/zoo2");
  assert.equal(run.head_sha, sha);
  assert.equal(run.external_id, `zoo2:0.0.123:${digest}`);
  assert.equal(run.status, "in_progress");
  assert.equal(run.conclusion, undefined);
  assert.equal(run.details_url, runUrl);
  assert.equal(
    run.output.text,
    "```\n2026-10-22T09:59:00Z Progressing: Reconciliation in progress\n```",
  );
});

test("events of one rollout append to a single Check Run and completion concludes it", async () => {
  const f = fixture();
  await report(progress(), f);
  await report(
    progress("zoo2", {
      reason: "ProgressingWithRetry",
      severity: "error",
      message: "waiting",
      timestamp: "2026-10-22T09:59:30Z",
    }),
    f,
  );
  await report(event(), f);
  assert.equal(f.checkRuns.length, 1);
  const run = f.checkRuns[0];
  assert.equal(run.status, "completed");
  assert.equal(run.conclusion, "success");
  assert.equal(run.completed_at, "2026-10-22T10:00:00Z");
  assert.deepEqual(
    run.output.text
      .split("\n")
      .slice(1, -1)
      .map((l) => l.split(" ")[1].replace(":", "")),
    ["Progressing", "ProgressingWithRetry", "ReconciliationSucceeded"],
  );
});

test("a delayed progress event cannot reopen a completed Check Run", async () => {
  const f = fixture();
  await report(event(), f);
  const before = f.checkWrites.length;
  const result = await report(
    progress("zoo2", { timestamp: "2026-10-22T10:00:00Z" }),
    f,
  );
  assert.equal(result.checkRun, "unchanged");
  assert.equal(f.checkWrites.length, before);
  assert.equal(f.checkRuns[0].status, "completed");
});

test("a progress event older than the recorded watermark is skipped", async () => {
  const f = fixture();
  await report(event(), f);
  f.checkWrites.length = 0;
  const result = await report(
    progress("zoo2", { timestamp: "2026-10-22T09:00:00Z" }),
    f,
  );
  assert.equal(result.skipped, "older-event");
  assert.equal(f.checkWrites.length, 0);
});

test("repeating a progress event or an interval success changes nothing", async () => {
  const f = fixture();
  await report(progress(), f);
  await report(progress(), f);
  assert.equal(f.checkWrites.length, 1);
  await report(event(), f);
  const count = f.checkWrites.length;
  await report(event("zoo2", { timestamp: "2026-10-22T10:10:00Z" }), f);
  assert.equal(f.checkWrites.length, count);
});

test("a failure concludes the Check Run and a later recovery updates it", async () => {
  const f = fixture();
  await report(progress("zoo2-migrate"), f);
  await report(
    event("zoo2-migrate", { severity: "error", reason: "HealthCheckFailed" }),
    f,
  );
  assert.equal(f.checkRuns[0].conclusion, "failure");
  await report(event("zoo2-migrate", { timestamp: "2026-10-22T10:05:00Z" }), f);
  assert.equal(f.checkRuns.length, 1);
  assert.equal(f.checkRuns[0].conclusion, "success");
});

test("progress events without a release tag or digest are ignored", async () => {
  for (const metadata of [{}, { digest }, { "release-tag": "0.0.123" }]) {
    const result = await report(progress("zoo2", { metadata }), {
      api: () => assert.fail("must not call GitHub"),
      runUrl,
    });
    assert.equal(result.skipped, "intermediate");
  }
});

test("Check Run text is a code block, capped, and drops the oldest lines", () => {
  const lines = Array.from(
    { length: 5000 },
    (_, i) => `line-${i} ${"x".repeat(30)}`,
  );
  const text = fitCheckText(lines);
  assert.ok(text.length <= 65535);
  assert.ok(text.startsWith("```\n(older events omitted)\n"));
  assert.ok(text.endsWith("line-4999 " + "x".repeat(30) + "\n```"));
  assert.equal(fitCheckText(["a", "b"]), "```\na\nb\n```");
  assert.equal(
    fitCheckText(["a"], true),
    "```\n(older events omitted)\na\n```",
  );
});

test("a message cannot close the code block", async () => {
  const f = fixture();
  await report(progress("zoo2", { message: "```\n# injected `x`" }), f);
  const text = f.checkRuns[0].output.text;
  assert.equal(text.match(/```/g).length, 2);
});

test("the omitted marker is kept once across later updates", async () => {
  const f = fixture();
  await report(progress(), f);
  f.checkRuns[0].output.text = fitCheckText(
    Array.from({ length: 5000 }, (_, i) => `l${i} ${"y".repeat(30)}`),
  );
  await report(progress("zoo2", { timestamp: "2026-10-22T09:59:10Z" }), f);
  const text = f.checkRuns[0].output.text;
  assert.equal(text.split("(older events omitted)").length, 2);
  assert.ok(text.length <= 65535);
  assert.ok(text.includes("2026-10-22T09:59:10Z Progressing"));
});

const rolloutB = { metadata: { digest: digest2, "release-tag": "0.0.124" } };

test("a delayed completion for an older rollout still ends its in_progress Check Run", async () => {
  const f = fixture();
  await report(progress(), f); // A starts
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  ); // B completes first
  const writes = f.writes.length;
  const result = await report(event(), f); // A completes late
  assert.equal(result.skipped, "older-event");
  assert.equal(result.checkRun, "updated");
  assert.equal(f.writes.length, writes); // no status, Deployment or watermark
  assert.equal(f.state.workloads.zoo2.digest, digest2);
  const runA = f.checkRuns.find((run) => run.external_id.includes(digest));
  assert.equal(runA.status, "completed");
  assert.equal(runA.conclusion, "success");
});

test("a delayed failure for an older rollout also ends its Check Run", async () => {
  const f = fixture();
  await report(progress(), f);
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  );
  await report(
    event("zoo2", { severity: "error", reason: "HealthCheckFailed" }),
    f,
  );
  const runA = f.checkRuns.find((run) => run.external_id.includes(digest));
  assert.equal(runA.conclusion, "failure");
});

test("an older completion never creates, reopens or changes other Check Runs", async () => {
  const f = fixture();
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  );
  const before = f.checkWrites.length;
  const result = await report(event(), f); // A was never seen; nothing to end
  assert.equal(result.checkRun, "unchanged");
  assert.equal(f.checkWrites.length, before);
});

test("an older completion cannot end a newer rollback run", async () => {
  const f = fixture();
  await report(event(), f); // A done
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  ); // B done
  await report(progress("zoo2", { timestamp: "2026-10-22T10:10:00Z" }), f); // A again
  const rollback = f.checkRuns.at(-1);
  assert.equal(rollback.status, "in_progress");
  await report(event("zoo2", { timestamp: "2026-10-22T10:01:00Z" }), f); // old A
  assert.equal(rollback.status, "in_progress");
});

test("A to B to A gives the rollback its own Check Run and reconciliation then changes nothing", async () => {
  const f = fixture();
  await report(progress(), f);
  await report(event(), f);
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  );
  assert.equal(f.checkRuns.length, 2);
  // Rolling back to A: progress, a second progress, completion.
  await report(progress("zoo2", { timestamp: "2026-10-22T10:10:00Z" }), f);
  await report(
    progress("zoo2", { timestamp: "2026-10-22T10:10:05Z", message: "again" }),
    f,
  );
  await report(event("zoo2", { timestamp: "2026-10-22T10:11:00Z" }), f);
  assert.equal(f.checkRuns.length, 3);
  const rollback = f.checkRuns[2];
  assert.equal(
    rollback.external_id,
    `zoo2:0.0.123:${digest}@2026-10-22T10:10:00Z`,
  );
  assert.equal(rollback.status, "completed");
  assert.equal(rollback.conclusion, "success");
  assert.equal(rollback.output.text.split("\n").length, 5);
  assert.equal(f.checkRuns[0].conclusion, "success"); // the first A is untouched
  assert.equal(f.deployments.length, 3);
  const writes = f.checkWrites.length;
  await report(event("zoo2", { timestamp: "2026-10-22T10:20:00Z" }), f);
  await report(progress("zoo2", { timestamp: "2026-10-22T10:21:00Z" }), f);
  assert.equal(f.checkWrites.length, writes);
});

test("a rollback completed without a progress event still gets a Check Run", async () => {
  const f = fixture();
  await report(event(), f);
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  );
  await report(event("zoo2", { timestamp: "2026-10-22T10:10:00Z" }), f);
  assert.equal(f.checkRuns.length, 3);
});

test("watermark release identity is validated and legacy entries stay valid", () => {
  const ok = { timestamp: "2026-10-22T10:00:00Z", state: "success" };
  parseState(JSON.stringify({ version: 1, workloads: { zoo2: ok } }));
  parseState(
    JSON.stringify({
      version: 1,
      workloads: { zoo2: { ...ok, digest, releaseTag: "0.0.1" } },
    }),
  );
  for (const bad of [{ digest: "x" }, { releaseTag: "1.0.0" }])
    assert.throws(() =>
      parseState(
        JSON.stringify({ version: 1, workloads: { zoo2: { ...ok, ...bad } } }),
      ),
    );
});

// A rerun after a partial failure sees the watermark from before the event.
const snapshot = (f) => structuredClone(f.state);

test("rerunning a forward rollout after a Deployment API failure reuses its Check Run", async () => {
  const f = fixture();
  await report(event(), f); // A done
  const before = snapshot(f);
  f.failures.deployments = 1;
  await assert.rejects(
    report(
      event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
      f,
    ),
    /503/,
  );
  f.state = before; // the failed run saved no watermark
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  );
  assert.equal(f.checkRuns.length, 2);
  assert.equal(f.deployments.length, 2);
});

test("rerunning a rollback completion after a Deployment API failure reuses its Check Run", async () => {
  const f = fixture();
  await report(event(), f); // A
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  ); // B
  const before = snapshot(f);
  f.failures.deployments = 1;
  const completion = event("zoo2", { timestamp: "2026-10-22T10:10:00Z" });
  await assert.rejects(report(completion, f), /503/);
  f.state = before;
  await report(completion, f);
  assert.equal(f.checkRuns.length, 3);
  assert.equal(f.checkRuns[2].conclusion, "success");
  assert.equal(f.deployments.length, 3);
});

test("rerunning a rollback with progress after a lost watermark save keeps one Check Run", async () => {
  const f = fixture();
  await report(event(), f);
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  );
  const before = snapshot(f);
  const events = [
    progress("zoo2", { timestamp: "2026-10-22T10:10:00Z" }),
    event("zoo2", { timestamp: "2026-10-22T10:11:00Z" }),
  ];
  for (const e of events) await report(e, f);
  assert.equal(f.checkRuns.length, 3);
  f.state = before; // the artifact upload failed after the run
  for (const e of events) await report(e, f);
  assert.equal(f.checkRuns.length, 3);
  assert.equal(f.checkRuns[2].output.text.split("\n").length, 4);
});

test("reason is sanitized and a single oversized line stays within the cap", async () => {
  const f = fixture();
  await report(
    progress("zoo2", { reason: "Progressing", severity: "info" }),
    f,
  );
  await report(
    event("zoo2", {
      severity: "error",
      reason: "Bad```\nReason" + "x".repeat(500),
      message: "m",
    }),
    f,
  );
  const text = f.checkRuns[0].output.text;
  assert.equal(text.match(/```/g).length, 2);
  assert.ok(!text.includes("Bad```"));
  assert.ok(text.split("\n").every((line) => line.length < 400));
  const huge = fitCheckText(["x".repeat(70000)]);
  assert.ok(huge.length <= 65535);
  assert.ok(huge.startsWith("```\n") && huge.endsWith("\n```"));
});

test("Check Runs beyond the first API page are found", async () => {
  const f = fixture();
  await report(progress(), f);
  const real = f.api;
  const filler = Array.from({ length: 100 }, (_, i) => ({
    id: 1000 + i,
    name: "flux/zoo2",
    external_id: `other:${i}`,
  }));
  const api = async (path, body) => {
    if (path.includes("/check-runs?")) {
      const page = Number(path.match(/page=(\d+)/)[1]);
      const data = await real(path, body);
      return page === 1 ? { check_runs: filler } : data;
    }
    return real(path, body);
  };
  await report(event(), { ...f, api });
  assert.equal(f.checkRuns.length, 1);
  assert.equal(f.checkRuns[0].conclusion, "success");
});

test("a completion older than the legacy commit-status time still ends its Check Run", async () => {
  const f = fixture();
  await report(progress(), f);
  f.statuses.unshift({
    sha,
    context: "flux/zoo2",
    state: "success",
    description: "2026-10-22T10:30:00Z legacy",
  });
  const writes = f.writes.length;
  const result = await report(event(), f);
  assert.equal(result.skipped, "older-event");
  assert.equal(result.checkRun, "updated");
  assert.equal(f.writes.length, writes);
  assert.equal(f.checkRuns[0].status, "completed");
});

test("a public repository publishes no Flux message by default", async () => {
  assert.equal(publishMessages, false);
  const f = { ...fixture(), messages: undefined };
  await report(progress("zoo2", { message: "Deployment/zoo2/secret-name" }), f);
  await report(event("zoo2", { message: "internal-host.example" }), f);
  const text = f.checkRuns[0].output.text;
  assert.ok(!text.includes("secret-name"));
  assert.ok(!text.includes("internal-host"));
  assert.ok(
    text.includes("Progressing") && text.includes("ReconciliationSucceeded"),
  );
});

test("the workflow log never prints a Flux message", async () => {
  const sentinel = "PRIVATE_MESSAGE_SENTINEL";
  for (const [name, changes] of [
    ["zoo2", { message: sentinel }],
    [
      "zoo2",
      {
        message: sentinel,
        reason: "Progressing",
        timestamp: "2026-10-22T09:59:00Z",
      },
    ],
    [
      "zoo2-migrate",
      { message: sentinel, severity: "error", reason: "HealthCheckFailed" },
    ],
  ]) {
    const result = await report(event(name, changes), fixture());
    // The result carries the message, so removing it is what keeps it out.
    assert.ok(JSON.stringify(result).includes(sentinel));
    const line = logLine(result);
    assert.ok(!line.includes(sentinel));
    assert.equal(JSON.parse(line).context, `flux/${name}`);
  }
});

test("a rollback progress that arrives before the first completion starts its own run", async () => {
  const f = fixture();
  await report(progress(), f); // A starts (A1)
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  ); // B completes
  await report(progress("zoo2", { timestamp: "2026-10-22T10:10:00Z" }), f); // A again
  assert.equal(f.checkRuns.length, 3);
  const [a1, , a2] = f.checkRuns;
  assert.equal(a2.external_id, `zoo2:0.0.123:${digest}@2026-10-22T10:10:00Z`);
  assert.equal(a1.output.text.split("\n").length, 3); // only its own progress
  // The first completion (after B) now ends A1, not the rollback run.
  await report(event("zoo2", { timestamp: "2026-10-22T10:06:00Z" }), f);
  assert.equal(a1.status, "completed");
  assert.equal(a2.status, "in_progress");
  // The rollback completion ends the rollback run.
  await report(event("zoo2", { timestamp: "2026-10-22T10:11:00Z" }), f);
  assert.equal(a2.status, "completed");
  assert.equal(f.checkRuns.length, 3);
});

test("the first completion arriving after a rollback progress still ends the older run", async () => {
  const f = fixture();
  await report(progress(), f); // A1
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  );
  await report(progress("zoo2", { timestamp: "2026-10-22T10:10:00Z" }), f); // A2
  // Older than the rollback run's start: ends A1 through the stale path too.
  await report(event("zoo2", { timestamp: "2026-10-22T10:01:00Z" }), f);
  assert.equal(f.checkRuns[0].status, "completed");
  assert.equal(f.checkRuns[2].status, "in_progress");
});

test("an event older than every run of the rollout changes nothing", async () => {
  const f = fixture();
  await report(progress("zoo2", { timestamp: "2026-10-22T10:00:00Z" }), f);
  const before = f.checkWrites.length;
  const result = await report(
    progress("zoo2", { timestamp: "2026-10-22T09:00:00Z" }),
    f,
  );
  assert.equal(result.checkRun, "unchanged");
  assert.equal(f.checkWrites.length, before);
});

test("rollback progress events arriving out of order share one Check Run", async () => {
  const f = fixture();
  await report(event(), f); // A done 10:00
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  ); // B done 10:05
  await report(progress("zoo2", { timestamp: "2026-10-22T10:10:00Z" }), f);
  await report(
    progress("zoo2", { timestamp: "2026-10-22T10:08:00Z", message: "late" }),
    f,
  );
  assert.equal(f.checkRuns.length, 3); // A, B, one rollback run
  const rollback = f.checkRuns[2];
  assert.equal(
    rollback.external_id,
    `zoo2:0.0.123:${digest}@2026-10-22T10:10:00Z`,
  );
  assert.equal(rollback.output.text.split("\n").length, 4); // both progress lines
  await report(event("zoo2", { timestamp: "2026-10-22T10:11:00Z" }), f);
  assert.equal(f.checkRuns.length, 3);
  assert.equal(rollback.status, "completed");
  assert.ok(f.checkRuns.every((run) => run.status === "completed"));
});

test("a late rollback progress never reopens a finished rollback run", async () => {
  const f = fixture();
  await report(event(), f);
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  );
  await report(progress("zoo2", { timestamp: "2026-10-22T10:10:00Z" }), f);
  await report(event("zoo2", { timestamp: "2026-10-22T10:11:00Z" }), f);
  const writes = f.checkWrites.length;
  await report(
    progress("zoo2", { timestamp: "2026-10-22T10:09:00Z", message: "late" }),
    f,
  );
  assert.equal(f.checkRuns.length, 3);
  assert.equal(f.checkWrites.length, writes);
});

test("an earlier rollback progress arriving first is not duplicated by the later one", async () => {
  const f = fixture();
  await report(event(), f);
  await report(
    event("zoo2", { ...rolloutB, timestamp: "2026-10-22T10:05:00Z" }),
    f,
  );
  await report(progress("zoo2", { timestamp: "2026-10-22T10:08:00Z" }), f);
  await report(
    progress("zoo2", { timestamp: "2026-10-22T10:10:00Z", message: "x" }),
    f,
  );
  assert.equal(f.checkRuns.length, 3);
});


const digests = {
  frontend: digest, migrate: digest2, backend: "sha256:" + "e".repeat(64),
  "sfu-bridge": "sha256:" + "f".repeat(64),
};
function releaseFixture(plan) {
  const f = fixture();
  const api = f.api;
  f.api = async (path, body) => {
    if (!path.startsWith("/orgs/")) return api(path, body);
    const component = path.match(/zoo2-([^/]+)\/versions/)[1];
    const tags = [sha, "1.0.123"];
    if (plan) tags.push("plan-1.0.123-" + plan);
    return [{ name: digests[component], metadata: { container: { tags } } }];
  };
  return f;
}

function release(component, second, { migration = false, failed = false, overrides = {} } = {}) {
  return event(migration ? "zoo2-migrate" : "zoo2", {
    timestamp: `2026-10-22T10:00:0${second}Z`,
    ...(failed ? {severity: "error", reason: "HealthCheckFailed"} : {}),
    metadata: {
      "release-tag": "1.0.123", "release-component": component, digest: digests[component],
      ...Object.fromEntries(Object.entries(digests).map(([c, d]) => [c + "-digest", d])),
      ...overrides,
    },
  });
}

test("frontend first cannot deploy a mixed release before migration, including failure and recovery", async () => {
  const f = releaseFixture("frontend_backend_migrate");
  await report(release("frontend", 1, {overrides: {"migrate-digest": digest, "backend-digest": digest}}), f);
  assert.equal(f.statuses[0].state, "pending");
  assert.equal(f.checkRuns[0].conclusion, "neutral");
  assert.equal(f.deployments.length, 0);
  await report(release("migrate", 2, {migration: true, failed: true}), f);
  await report(release("migrate", 3), f);
  assert.equal(f.statuses[0].state, "pending");
  await report(release("migrate", 4, {migration: true}), f);
  assert.equal(f.deployments.length, 0);
  await report(release("migrate", 5, {failed: true}), f);
  assert.equal(f.deployments.length, 0);
  await report(release("migrate", 6), f);
  assert.equal(f.deployments.length, 1);
  assert.equal(f.deploymentStatuses.get(1)[0].state, "success");
});

test("complete app dispatched before its earlier migration resumes once after restoring state", async () => {
  const f = releaseFixture("backend_migrate");
  await report(release("migrate", 3), f);
  assert.equal(f.statuses[0].state, "pending");
  assert.equal(f.deployments.length, 0);
  f.state = parseState(JSON.stringify(f.state));
  await report(release("migrate", 2, {migration: true}), f);
  assert.equal(f.statuses[0].state, "success");
  assert.equal(f.deployments.length, 1);
  await report(release("migrate", 2, {migration: true}), f);
  assert.equal(f.deployments.length, 1);
});

test("a missing plan or stale selected digest cannot turn a complete migration green", async () => {
  for (const plan of [null, "frontend_backend_migrate_sfu-bridge"]) {
    const f = releaseFixture(plan);
    await report(release("migrate", 1, {migration: true}), f);
    for (const component of Object.keys(digests)) {
      await report(release("migrate", 2, {overrides: {[component + "-digest"]: "sha256:" + "0".repeat(64)}}), f);
      assert.equal(f.statuses[0].state, "pending");
      assert.equal(f.deployments.length, 0);
    }
    await report(release("migrate", 3), f);
    assert.equal(f.deployments.length, plan ? 1 : 0);
  }
});

test("app-only plans require every selected digest and no migration", async () => {
  for (const component of ["frontend", "sfu-bridge"]) {
    const f = releaseFixture(component);
    await report(release(component, 1), f);
    assert.equal(f.deployments.length, 1);
    assert.match(f.statuses[0].description, / app-only$/);
  }
  const f = releaseFixture("frontend_sfu-bridge");
  await report(release("frontend", 1, {overrides: {"sfu-bridge-digest": digest}}), f);
  assert.equal(f.deployments.length, 0);
  await report(release("frontend", 2), f);
  assert.equal(f.deployments.length, 1);
});

const badgeState = f => summarize(f.statuses, ["flux/zoo2-migrate", "flux/zoo2"], "app").state;

test("a fresh dispatch waits until Flux actually applies the carried frontend digest", async () => {
  const f = releaseFixture("frontend_backend_migrate");
  const api = f.api;
  f.api = async (path, body) => {
    const values = await api(path, body);
    if (path.startsWith("/orgs/")) {
      const tags = values[0].metadata.container.tags;
      tags.push(...tags.slice(1).map(t => t.replace("1.0.123", "1.0.124")));
    }
    return values;
  };
  const overrides = {"release-tag": "1.0.124"};
  await report(release("migrate", 1, {migration: true, overrides}), f);
  await report(release("migrate", 2, {overrides: {...overrides, "frontend-digest": digest2}}), f);
  assert.equal(badgeState(f), "pending");
  assert.equal(f.deployments.length, 0);
  await report(release("migrate", 3, {overrides}), f);
  assert.equal(badgeState(f), "success");
  assert.equal(f.deployments.length, 1);
});

test("migration failure invalidates an existing app success through recovery", async () => {
  const f = releaseFixture("backend_migrate");
  await report(release("migrate", 1, {migration: true}), f);
  await report(release("migrate", 2), f);
  assert.equal(badgeState(f), "success");
  await report(release("migrate", 3, {migration: true, failed: true}), f);
  assert.equal(badgeState(f), "failure");
  f.state = parseState(JSON.stringify(f.state));
  await report(release("migrate", 5, {migration: true}), f);
  assert.equal(badgeState(f), "pending");
  await report(release("migrate", 4), f);
  assert.equal(badgeState(f), "pending");
  await report(release("migrate", 7, {migration: true}), f);
  f.state = parseState(JSON.stringify(f.state));
  await report(release("migrate", 6), f);
  assert.equal(badgeState(f), "success");
  assert.equal(f.deployments.length, 1);
});

test("a later periodic migration success does not invalidate a delayed healthy app", async () => {
  const f = releaseFixture("backend_migrate");
  await report(release("migrate", 1, {migration: true}), f);
  await report(release("migrate", 2), f);
  await report(release("migrate", 4, {migration: true}), f);
  await report(release("migrate", 3), f);
  assert.equal(badgeState(f), "success");
  assert.equal(f.deployments.length, 1);
  assert.equal(f.state.workloads["zoo2-migrate"].timestamp, release("migrate", 4).client_payload.timestamp);
});

test("delayed frontend-only completion closes the partial check as neutral", async () => {
  const f = releaseFixture("frontend_backend_migrate");
  const start = release("frontend", 1);
  start.client_payload.reason = "Progressing";
  await report(start, f);
  await report(release("migrate", 3, {migration: true}), f);
  await report(release("migrate", 4), f);
  await report(release("frontend", 2), f);
  assert.equal(f.checkRuns[0].conclusion, "neutral");
  assert.equal(badgeState(f), "success");
  assert.equal(f.deployments.length, 1);
});

const migrationAt = (second, failed = false, overrides = {}) =>
  release("migrate", second, {migration: true, failed, overrides});

test("a failure delivered after recovery splits the migration success interval", async () => {
  const f = releaseFixture("backend_migrate");
  for (const notification of [migrationAt(1), migrationAt(4), migrationAt(3, true)]) {
    await report(notification, f);
    f.state = parseState(JSON.stringify(f.state));
  }
  await report(release("migrate", 2), f);
  assert.equal(badgeState(f), "pending");
  assert.equal(f.deployments.length, 0);
  const migration = f.state.workloads["zoo2-migrate"];
  assert.equal(migration.state, "success");
  assert.equal(migration.timestamp, migrationAt(4).client_payload.timestamp);
  assert.equal(migration.successSince, migration.timestamp);
  const writes = f.writes.length;
  await report(migrationAt(3, true), f);
  await report(migrationAt(4), f);
  await report(release("migrate", 2), f);
  assert.equal(f.writes.length, writes);
  await report(release("migrate", 5), f);
  assert.equal(badgeState(f), "success");
  assert.equal(f.deployments.length, 1);
});

test("a late failure invalidates an already reported pre-recovery app only once", async () => {
  const f = releaseFixture("backend_migrate");
  await report(migrationAt(1), f);
  await report(release("migrate", 2), f);
  await report(migrationAt(4), f);
  await report(migrationAt(3, true), f);
  assert.equal(badgeState(f), "pending");
  const writes = f.writes.length;
  await report(migrationAt(3, true), f);
  assert.equal(f.writes.length, writes);
  await report(release("migrate", 5), f);
  assert.equal(badgeState(f), "success");
  assert.equal(f.deployments.length, 1);
});

test("periodic confirmations after recovery preserve the first healthy app", async () => {
  for (const order of [[1, 4, 6], [1, 6, 4]]) {
    const f = releaseFixture("backend_migrate");
    for (const second of order) await report(migrationAt(second), f);
    await report(migrationAt(3, true), f);
    await report(release("migrate", 5), f);
    assert.equal(badgeState(f), "success");
    assert.equal(f.deployments.length, 1);
    await report(migrationAt(3, true), f);
    assert.equal(badgeState(f), "success");
    assert.equal(f.state.workloads["zoo2-migrate"].successSince, migrationAt(4).client_payload.timestamp);
  }
});

test("an unrelated delayed failure cannot break a continuous healthy interval", async () => {
  const f = releaseFixture("backend_migrate");
  await report(migrationAt(1), f);
  await report(migrationAt(4), f);
  await report(migrationAt(3, true, {"release-tag": "1.0.122"}), f);
  await report(migrationAt(3, true, {digest}), f);
  await report(release("migrate", 2), f);
  assert.equal(badgeState(f), "success");
  assert.equal(f.deployments.length, 1);
});

test("delayed recovery between the failure and a later confirmation resumes a waiting app", async () => {
  const f = releaseFixture("backend_migrate");
  for (const notification of [migrationAt(1), migrationAt(6), migrationAt(3, true), release("migrate", 5)]) {
    await report(notification, f);
    f.state = parseState(JSON.stringify(f.state));
  }
  assert.equal(badgeState(f), "pending");
  await report(migrationAt(2), f);
  assert.equal(f.deployments.length, 0);
  await report(migrationAt(4), f);
  assert.equal(badgeState(f), "success");
  assert.equal(f.deployments.length, 1);
  assert.equal(f.state.workloads["zoo2-migrate"].timestamp, migrationAt(6).client_payload.timestamp);
});

test("the first migration success can arrive last, regardless of app and reconfirmation order", async () => {
  const events = [migrationAt(1), release("migrate", 2), migrationAt(3)];
  for (const order of ["231", "321", "312", "132", "123", "213"]) {
    const f = releaseFixture("backend_migrate");
    const seen = new Set();
    for (const index of order) {
      seen.add(index);
      await report(events[Number(index) - 1], f);
      f.state = parseState(JSON.stringify(f.state));
      assert.equal(f.deployments.length, seen.has("1") && seen.has("2") ? 1 : 0, order);
    }
    assert.equal(badgeState(f), "success", order);
    assert.equal(f.deployments.length, 1, order);
    const migration = f.state.workloads["zoo2-migrate"];
    assert.equal(migration.timestamp, events[2].client_payload.timestamp, order);
    assert.equal(migration.successSince, events[0].client_payload.timestamp, order);
    const writes = f.writes.length;
    for (const notification of events) await report(notification, f);
    assert.equal(f.writes.length, writes, order);
  }
});

test("an earlier success cannot cross a late failure before the first observed success", async () => {
  const f = releaseFixture("backend_migrate");
  await report(release("migrate", 2), f);
  await report(migrationAt(4), f);
  await report(migrationAt(3, true), f);
  f.state = parseState(JSON.stringify(f.state));
  await report(migrationAt(1), f);
  await report(migrationAt(3), f);
  assert.equal(badgeState(f), "pending");
  assert.equal(f.deployments.length, 0);
  await report(release("migrate", 5), f);
  assert.equal(f.deployments.length, 1);
});

test("a late first confirmation must match the release tag, digest and verified SHA", async () => {
  const f = releaseFixture("backend_migrate");
  await report(release("migrate", 2), f);
  await report(migrationAt(3), f);
  await report(migrationAt(1, false, {"release-tag": "1.0.122"}), f);
  await report(migrationAt(1, false, {digest}), f);
  const api = async (path, body) => {
    const values = await f.api(path, body);
    if (path.startsWith("/orgs/")) values[0].metadata.container.tags[0] = sha2;
    return values;
  };
  await report(migrationAt(1), {...f, api});
  assert.equal(badgeState(f), "pending");
  assert.equal(f.deployments.length, 0);
});

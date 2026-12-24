import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createApplication } from "../src/composition-root.js";
import { StateStore } from "../src/lib/state-store.js";
import { createDashboardServer } from "../src/server.js";
import { ownerWorkRequestForItem } from "../public/manual-work-assignment.js";

const REQUEST_ID = "123e4567-e89b-42d3-a456-426614174000";

function guardFactory() {
  return {
    async acquire() {},
    async run(operation) {
      return operation();
    },
    async close() {},
  };
}

function role() {
  return {
    name: "Command orchestrator",
    mission: "Coordinate one bounded shared-work graph.",
    enabled: true,
    scheduleMinutes: 0,
    initialPaused: false,
    workerId: "employee-orchestrator",
    permissions: { allowedIntents: ["orchestrate", "complete"] },
    brain: {
      provider: "fixture-local",
      model: "fixture-orchestrator",
      remoteData: { requirements: false, code: false, memory: false },
    },
  };
}

function config() {
  return {
    port: 4173,
    refreshMinutes: 10,
    trackedRepositories: [],
    prResponsibility: {},
    brain: { enabled: false },
    dingtalk: { enabled: false },
    githubActions: { enabled: false, enabledActions: [] },
    codeExecutor: { enabled: false },
    changePackages: { enabled: false },
    workflowRouting: {
      schemaVersion: 1,
      enabled: true,
      maxHops: 8,
      rules: [],
    },
    workCoordination: {
      enabled: true,
      intakeLimit: 20,
      workLimit: 20,
      dispatchLimit: 20,
      attentionLimit: 20,
      proposalLimit: 20,
      conditionLimit: 20,
      codeJobLimit: 20,
      codeJobMemoryLimit: 20,
      leaseDurationMs: 60_000,
      resolveTimeoutMs: 5_000,
      decisionTimeoutMs: 5_000,
      maxAttempts: 3,
      retryBaseMs: 1_000,
      retryMaxMs: 2_000,
      factMaximumAgeMs: 60_000,
      policy: {
        version: 2,
        capabilityRoles: { coordination: "orchestrator" },
        githubReviewRoles: [],
        codeActionRoles: [],
        codeOperationsByRole: {},
        workspaceByRepository: {},
      },
    },
    memory: { enabled: false },
    brainProviders: {
      "fixture-local": {
        kind: "ollama",
        baseUrl: "http://127.0.0.1:11434",
      },
    },
    employees: {
      prReviewer: { enabled: false },
      roles: { orchestrator: role() },
    },
  };
}

function ownerRequest(overrides = {}) {
  return {
    schemaVersion: 1,
    requestId: REQUEST_ID,
    workType: "general",
    priority: "normal",
    title: "Coordinate a local acceptance task",
    description: "Create one persistent shared root through production composition.",
    acceptanceCriteria: ["One orchestrator-owned root", "Replay is idempotent"],
    ...overrides,
  };
}

function request(server, {
  method = "GET",
  pathname,
  body = null,
  trusted = false,
} = {}) {
  const headers = { host: "127.0.0.1:4173" };
  const encoded = body === null ? null : JSON.stringify(body);
  if (trusted) {
    headers.origin = "http://127.0.0.1:4173";
    headers["x-mydashboard-action"] = "1";
    headers["content-type"] = "application/json";
  }
  if (encoded !== null) headers["content-length"] = Buffer.byteLength(encoded);
  return new Promise((resolve, reject) => {
    const outgoing = http.request(
      {
        host: "127.0.0.1",
        port: server.address().port,
        method,
        path: pathname,
        headers,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: response.statusCode,
            body: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    outgoing.on("error", reject);
    if (encoded !== null) outgoing.end(encoded);
    else outgoing.end();
  });
}

async function composedServer(store, root, signals, configuration = config(), onReady = () => {}) {
  const clock = () => new Date();
  const application = await createApplication({
    config: configuration,
    versionedConfiguration: false,
    externalActions: false,
    store,
    operationsRuntimeFactory: () => Object.freeze({
      admission: Object.freeze({ run: (operation) => operation() }),
    }),
    workflowRoutingDependencies: { createGuard: guardFactory, clock },
    workLedgerDependencies: { createGuard: guardFactory, clock },
    ownerWorkRequestDependencies: { createGuard: guardFactory, clock },
    attentionInboxDependencies: { createGuard: guardFactory, clock },
    workProposalDependencies: { createGuard: guardFactory, clock },
    confirmationRuntimeDependencies: { createGuard: guardFactory, clock },
    prEngineerExclusiveGuardFactory: guardFactory,
    workCoordinationDependencies: {
      clock,
      brainDependencies: {
        async fetch() {
          throw new Error("owner intake must not call a model");
        },
      },
    },
    operationsOptions: {
      dataDirectory: path.join(root, "state"),
      backupDirectory: path.join(root, "backups"),
    },
  });
  onReady(application);
  const server = createDashboardServer(application, {
    backgroundWork: {
      async signalAgency(options) {
        signals.push(options);
      },
      async stop() {},
    },
    reportError(error) {
      throw error;
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

test("real loopback HTTP reaches production routing, feed, ledger, graph, and restart recovery", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "owner-http-e2e-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new StateStore(path.join(root, "state"));
  const signals = [];
  let server = await composedServer(store, root, signals);

  const injection = await request(server, {
    method: "POST",
    pathname: "/api/work/requests",
    trusted: true,
    body: { ...ownerRequest(), roleId: "developer" },
  });
  assert.equal(injection.status, 400);

  const created = await request(server, {
    method: "POST",
    pathname: "/api/work/requests",
    trusted: true,
    body: ownerRequest(),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.deduplicated, false);
  assert.equal(created.body.phase, "intaken");
  assert.equal(created.body.progress.status, "queued");
  assert.equal(created.body.progress.itemId, created.body.workItemId);
  assert.deepEqual(created.body.assignment.target, {
    type: "role",
    id: "orchestrator",
  });

  const [assignments, items, graph, requests] = await Promise.all([
    request(server, { pathname: "/api/workflow/assignments?limit=10" }),
    request(server, { pathname: "/api/work/items?limit=10" }),
    request(server, { pathname: "/api/work/graph" }),
    request(server, { pathname: "/api/work/requests?limit=10" }),
  ]);
  assert.equal(assignments.status, 200);
  assert.equal(items.status, 200);
  assert.equal(graph.status, 200);
  assert.equal(requests.status, 200);
  assert.equal(assignments.body.items.length, 1);
  assert.equal(items.body.items.length, 1);
  assert.equal(graph.body.totalTaskCount, 1);
  assert.equal(requests.body.items.length, 1);
  assert.equal(requests.body.items[0].progress.status, "queued");
  assert.equal(requests.body.items[0].progress.itemId, created.body.workItemId);
  assert.deepEqual(requests.body.items[0].progress.currentTarget, { type: "role", id: "orchestrator" });
  assert.equal(assignments.body.items[0].target.id, "orchestrator");
  assert.equal(items.body.items[0].itemId, created.body.workItemId);
  assert.equal(graph.body.graph.tasks[0].taskId, created.body.workItemId);
  assert.deepEqual(signals, [{ trigger: "owner_request_created" }]);

  await server.shutdown();
  server = await composedServer(store, root, signals);
  const replay = await request(server, {
    method: "POST",
    pathname: "/api/work/requests",
    trusted: true,
    body: ownerRequest(),
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.deduplicated, true);
  assert.equal(replay.body.workItemId, created.body.workItemId);
  assert.equal(
    (await request(server, { pathname: "/api/workflow/assignments?limit=10" }))
      .body.items.length,
    1,
  );
  assert.equal(
    (await request(server, { pathname: "/api/work/items?limit=10" })).body
      .items.length,
    1,
  );
  assert.deepEqual(signals, [{ trigger: "owner_request_created" }]);
  await server.shutdown();
});

test("sync lists Issues without starting work, selected development survives retries, updates and restart", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "selected-issues-"));
  const store = new StateStore(path.join(root, "state"));
  const configuration = config();
  configuration.employees.roles.developer = { ...role(), workerId: "employee-developer",
    permissions: { allowedIntents: ["ask_user", "handoff", "submit_delivery", "complete"] } };
  configuration.employees.roles.tester = { ...configuration.employees.roles.developer, workerId: "employee-tester" };
  configuration.workCoordination.policy.capabilityRoles.development = "developer";
  configuration.workCoordination.policy.capabilityRoles.testing = "tester";
  configuration.workflowRouting.rules = [{ id: "legacy-issues", source: "root", enabled: true,
    priority: 1, fallback: false, condition: { op: "globAny", path: "eventType", patterns: ["issue.*"] },
    targets: [{ type: "role", id: "developer" }], onMatch: "stop" }];
  let app;
  const start = () => composedServer(store, root, [], configuration, value => { app = value; });
  let server = await start();
  t.after(async () => {
    if (server.listening) await server.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  const at = seconds => new Date(Date.now() - 60_000 + seconds * 1000).toISOString();
  const items = [1, 2, 3].map(number => ({
    kind: "issue", repo: "acme/repo", number, id: `github:issue:acme/repo#${number}`,
    title: "Fix display", state: "open", relation: "assigned", updatedAt: at(number === 3 ? -2_000_000 : 0),
  }));
  const sync = async seconds => {
    const snapshot = { refreshedAt: at(seconds), sourceStatus: { githubIssues: { ok: true, stale: false } }, items };
    await store.write("snapshot", snapshot);
    const result = await app.workflowRouting.ingestSnapshot({ snapshot });
    await app.workCoordination.intake();
    return result;
  };
  const post = (item, requestId = crypto.randomUUID()) => request(server, {
    method: "POST", pathname: "/api/work/requests", trusted: true,
    body: ownerWorkRequestForItem(item, { requestId, workType: "development", priority: "high" }),
  });
  assert.equal((await sync(1)).assignments.length, 0);
  const [first, repeated] = await Promise.all([post(items[0]), post(items[0])]);
  assert.deepEqual([first.status, repeated.status].sort(), [200, 201]);
  assert.equal(first.body.workItemId, repeated.body.workItemId);
  assert.equal((await post(items[2])).status, 201);
  assert.deepEqual((await app.workflowRouting.ingestSnapshot({ snapshot: await store.read("snapshot") })).assignments, []);
  await server.shutdown();
  server = await start();
  assert.equal((await post(items[0])).body.workItemId, first.body.workItemId);
  items[0].title = "Updated display";
  items[0].updatedAt = at(2);
  items[1].updatedAt = at(2);
  await sync(3);
  const records = (await store.read("work-ledger-state")).items;
  assert.deepEqual(records.map(item => item.event.subject.number), [1, 3]);
  assert.equal(records[0].issueUpdate.payload.title, items[0].title);
  assert.equal(records[0].currentTarget.id, "developer");
  assert.equal(records[1].issueUpdate.subject.number, 3);
  const testIssue = () => request(server, { method: "POST", pathname: "/api/work/requests", trusted: true,
    body: ownerWorkRequestForItem(items[0], { requestId: crypto.randomUUID(), workType: "testing", priority: "high" }) });
  const tests = await Promise.all([testIssue(), testIssue()]);
  assert.deepEqual(tests.map(response => response.status).sort(), [200, 201]);
  assert.equal(tests[0].body.workItemId, tests[1].body.workItemId);
  assert.notEqual(tests[0].body.workItemId, first.body.workItemId);
  assert.equal(tests[0].body.assignment.target.id, "tester");
  items.shift();
  await sync(4);
  assert.equal((await store.read("work-ledger-state")).items[0].status, "cancelled");
});

test("manual Issue requirements crosses HTTP intake and replays one durable task after restart", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "owner-issue-http-"));
  const store = new StateStore(path.join(root, "state"));
  const signals = [];
  const configuration = config();
  configuration.employees.roles["requirements-analyst"] = {
    ...role(),
    name: "Requirements analyst",
    workerId: "employee-requirements-analyst",
    permissions: { allowedIntents: ["ask_user", "handoff", "submit_delivery", "complete"] },
  };
  configuration.workCoordination.policy.capabilityRoles.requirements = "requirements-analyst";
  let server = await composedServer(store, root, signals, configuration);
  t.after(async () => {
    if (server.listening) await server.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  const input = ownerWorkRequestForItem({
    kind: "issue",
    repo: "ExampleOrg/ProductApp",
    number: 13303,
    title: "Add a scan protocol",
  }, { workType: "requirements", priority: "high", requestId: REQUEST_ID });

  const untrusted = await request(server, {
    method: "POST", pathname: "/api/work/requests", body: input,
  });
  assert.equal(untrusted.status, 403);
  const missingIssue = { ...input };
  delete missingIssue.issue;
  for (const body of [
    missingIssue,
    { ...input, targetRoleId: "developer" },
    { ...input, issue: { ...input.issue, number: 0 } },
    { ...input, workType: "pull_request" },
  ]) {
    const rejected = await request(server, {
      method: "POST", pathname: "/api/work/requests", trusted: true, body,
    });
    assert.equal(rejected.status, 400);
  }
  assert.equal((await request(server, {
    pathname: "/api/work/requests?limit=10",
  })).body.items.length, 0);

  const created = await request(server, {
    method: "POST", pathname: "/api/work/requests", trusted: true, body: input,
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.phase, "intaken");
  assert.deepEqual(created.body.request, input);
  assert.deepEqual(created.body.assignment.target, { type: "role", id: "requirements-analyst" });
  const items = await request(server, { pathname: "/api/work/items?limit=10" });
  assert.equal(items.body.items.length, 1);
  assert.equal(items.body.items[0].event.eventType, "issue.owner_requested");
  assert.deepEqual(items.body.items[0].event.subject, {
    id: "github:issue:ExampleOrg/ProductApp#13303",
    repository: "ExampleOrg/ProductApp",
    number: 13303,
  });

  await server.shutdown();
  server = await composedServer(store, root, signals, configuration);
  const replay = await request(server, {
    method: "POST", pathname: "/api/work/requests", trusted: true, body: input,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.deduplicated, true);
  assert.equal(replay.body.workItemId, created.body.workItemId);
  const conflict = await request(server, {
    method: "POST", pathname: "/api/work/requests", trusted: true,
    body: { ...input, priority: "urgent" },
  });
  assert.equal(conflict.status, 409);
  const sourceUrl = "https://github.com/ExampleOrg/ProductApp/issues/13303";
  const history = await request(server, {
    pathname: `/api/work/requests?sourceUrl=${encodeURIComponent(sourceUrl)}`,
  });
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.items.map(({ requestId }) => requestId), [input.requestId]);
  assert.equal(history.body.items[0].workItemId, created.body.workItemId);
  for (const query of [
    `sourceUrl=${encodeURIComponent(sourceUrl.replace("issues", "pull"))}`,
    `sourceUrl=${encodeURIComponent(sourceUrl.replace("13303", "133030"))}`,
  ]) {
    assert.deepEqual((await request(server, { pathname: `/api/work/requests?${query}` })).body.items, []);
  }
  for (const query of ["sourceUrl=invalid", `sourceUrl=${encodeURIComponent(sourceUrl)}&sourceUrl=invalid`]) {
    assert.equal((await request(server, { pathname: `/api/work/requests?${query}` })).status, 400);
  }
  assert.equal((await request(server, {
    pathname: "/api/work/items?limit=10",
  })).body.items.length, 1);
  assert.deepEqual(signals, [{ trigger: "owner_request_created" }]);
});

test("real owner intake accepts the canonical contract maximum and rejects bodies over 72 KiB", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "owner-http-limit-"));
  const store = new StateStore(path.join(root, "state"));
  const signals = [];
  const server = await composedServer(store, root, signals);
  t.after(async () => {
    if (server.listening) await server.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  const maximumRequest = ownerRequest({
    requestId: "123e4567-e89b-42d3-a456-426614174001",
    priority: "urgent",
    title: "T".repeat(256),
    description: "\\".repeat(12 * 1024),
    acceptanceCriteria: Array.from(
      { length: 20 },
      (_, index) => `${String(index).padStart(2, "0")}${"\\".repeat(998)}`,
    ),
  });
  const maximumBytes = Buffer.byteLength(JSON.stringify(maximumRequest));
  assert.equal(maximumBytes > 16 * 1024, true);
  assert.equal(maximumBytes < 72 * 1024, true);

  const accepted = await request(server, {
    method: "POST",
    pathname: "/api/work/requests",
    trusted: true,
    body: maximumRequest,
  });
  assert.equal(accepted.status, 201);
  assert.equal(accepted.body.phase, "intaken");
  assert.deepEqual(accepted.body.assignment.target, {
    type: "role",
    id: "orchestrator",
  });

  const oversizedRequest = ownerRequest({
    requestId: "123e4567-e89b-42d3-a456-426614174002",
    description: "x".repeat(72 * 1024),
  });
  assert.equal(
    Buffer.byteLength(JSON.stringify(oversizedRequest)) > 72 * 1024,
    true,
  );
  const rejected = await request(server, {
    method: "POST",
    pathname: "/api/work/requests",
    trusted: true,
    body: oversizedRequest,
  });
  assert.equal(rejected.status, 413);
  assert.equal((await request(server, {
    pathname: "/api/work/requests?limit=10",
  })).body.items.length, 1);
  assert.deepEqual(signals, [{ trigger: "owner_request_created" }]);
});

import assert from "node:assert/strict";
import test from "node:test";
import { createWorkflowRouter } from "../src/domain/workflow-router.js";
import { normalizeWorkflowEvent } from "../src/domain/workflow-events.js";
import { createWorkflowRoutingRuntime } from "../src/workflow-routing-runtime.js";
import { WorkLedgerService } from "../src/services/work-ledger-service.js";
import { currentWorkItemExecutionBinding } from "../src/services/work-ledger-pr-source.js";

class MemoryStore {
  constructor() {
    this.values = new Map();
    this.writes = 0;
  }

  async read(name, fallback = null) {
    return this.values.has(name)
      ? structuredClone(this.values.get(name))
      : structuredClone(fallback);
  }

  async write(name, value) {
    this.values.set(name, structuredClone(value));
    this.writes += 1;
  }
}

class FakeGuard {
  constructor(events = []) {
    this.events = events;
    this.tail = Promise.resolve();
    this.closePromise = null;
  }

  async acquire() {
    this.events.push("acquire");
  }

  run(operation) {
    this.events.push("run");
    const result = this.tail.then(operation, operation);
    this.tail = result.catch(() => {});
    return result;
  }

  close() {
    this.closePromise ||= Promise.resolve().then(() => {
      this.events.push("close");
    });
    return this.closePromise;
  }
}

function guardFactory(events = []) {
  return (options) => {
    assert.deepEqual(options, { name: "mydashboard-workflow-routing-v1" });
    return new FakeGuard(events);
  };
}

function definition(enabled = true) {
  return {
    schemaVersion: 1,
    enabled,
    maxHops: 8,
    rules: [],
  };
}

function assignedIssue(number, updatedAt) {
  return {
    id: `github:issue:acme/repo#${number}`,
    kind: "issue",
    repo: "acme/repo",
    number,
    title: `Issue ${number}`,
    author: "octocat",
    relation: "assigned",
    state: "open",
    createdAt: updatedAt,
    updatedAt,
    labels: [],
    assignees: ["local-owner"],
  };
}

test("upgrading a catch-all PR route ignores seven own-Head refreshes and retains repair, internal review, QA and incoming work", async t => {
  const store = new MemoryStore();
  const workflowRouting = { ...definition(), rules: [{ id: "pr-events-to-pr-engineer", source: "root",
    enabled: true, priority: 100, fallback: false, onMatch: "stop", targets: [{ type: "role", id: "pr-engineer" }],
    condition: { op: "oneOf", path: "eventType", values: ["pull_request.observed", "pull_request.created",
      "pull_request.updated", "pull_request.classified", "pull_request.status", "pull_request.left_scope"] } }] };
  const start = () => createWorkflowRoutingRuntime({
    githubActions: { enabled: true, automaticOwnPrRepair: true }, workflowRouting,
  }, { store, createGuard: guardFactory() });
  const headRefOid = "a".repeat(40);
  const own = { id: "github:pr:acme/repo#42", kind: "pull_request", repo: "acme/repo", number: 42, title: "Qt",
    author: "owner", relation: "authored", state: "open", isDraft: false, headRefOid,
    actionState: "waiting_other", nextAction: "wait_review" };
  const snapshot = (minute, ...items) => ({ refreshedAt: new Date(Date.UTC(2026, 7, 2, 4, minute)).toISOString(),
    sourceStatus: { githubPullRequests: { ok: true, complete: true, stale: false } }, items });
  const roles = result => result.assignments.filter(row => row.target.type === "role").map(row => row.target.id);
  const old = await start();
  await old.replaceConfig({ definition: workflowRouting, expectedVersion: 1, changedBy: "local-config" });
  assert.deepEqual(roles(await old.ingestSnapshot({ snapshot: snapshot(0, own) })), ["pr-engineer"]);
  await old.close();
  const current = await start();
  t.after(() => current.close());
  for (let i = 1; i <= 7; i++) {
    const changes = snapshot(i, { ...own, ciStatus: i % 2 ? "PENDING" : "SUCCESS" });
    const routed = await current.ingestSnapshot({ snapshot: changes });
    assert.deepEqual(routed.events.map(row => row.eventType), ["pull_request.updated", "pull_request.status"]);
    assert.deepEqual(roles(routed), []);
    assert.deepEqual(roles(await current.ingestSnapshot({ snapshot: changes })), []);
  }
  const repair = { ...own, actionState: "action_now", nextAction: "address_review" };
  const incoming = { ...own, id: "github:pr:acme/repo#43", number: 43, author: "other", relation: "review_requested",
    actionState: "action_now", nextAction: "review" };
  const work = await current.ingestSnapshot({ snapshot: snapshot(8, repair, incoming) });
  assert.deepEqual([...new Set(roles(work))], ["developer", "pr-engineer"]);
  const internal = await current.ingest({ event: { schemaVersion: 1, eventType: "pull_request.internal_review_requested",
    occurredAt: snapshot(9).refreshedAt, subject: { id: own.id, repository: own.repo, number: own.number },
    source: { provider: "internal-review-repair", scopeId: "internal-review:123e4567-e89b-42d3-a456-426614174000" },
    payload: { workType: "pull_request", state: "open", headRefOid, gitTargetAvailable: true,
      gitTarget: { schemaVersion: 1, provider: "github", sourceAccountId: "owner", baseRepository: own.repo,
        headRepository: own.repo, baseRefName: "main", headRefName: "fix", headRefOid, baseRefOid: "b".repeat(40) },
      internalReview: { kind: "own_pr_repair", headRefOid, feedbackDigest: "c".repeat(64),
        publicationConfirmationId: "publication", controlledCommitEvidenceId: "commit" } } } });
  assert.deepEqual(roles(internal), ["pr-engineer"]);
  const qa = await current.ingestSnapshot({ snapshot: snapshot(10, { ...own, nextAction: "wait_merge",
    reviewDecision: "APPROVED" }, incoming) });
  assert.deepEqual([...new Set(roles(qa))], ["tester"]);
});

test("a repair after silent pushes retains only an unbroken GitHub Head history on the same account and refs", async t => {
  for (const change of ["none", "scope", "account", "branch", "base", "gap"]) {
    const store = new MemoryStore();
    const runtime = await createWorkflowRoutingRuntime({ workflowRouting: definition(),
      githubActions: { enabled: true, automaticOwnPrRepair: true } }, { store, createGuard: guardFactory() });
    t.after(() => runtime.close());
    const ledger = new WorkLedgerService({ store, exclusiveLease: new FakeGuard(), assignmentSource: runtime,
      idFactory: () => "test-repair" });
    await ledger.recover();
    const item = (head, repair) => ({ id: "github:pr:acme/repo#42", repo: "acme/repo", number: 42,
      kind: "pull_request", state: "open", relation: "authored", author: "owner", headRefOid: head.repeat(40),
      actionState: repair ? "action_now" : "waiting_other", nextAction: repair ? "address_review" : "wait_review",
      gitTargetAvailable: true, gitTarget: { schemaVersion: 1, provider: "github", sourceAccountId: "owner",
        baseRepository: "acme/repo", headRepository: "acme/repo", baseRefName: "main", headRefName: "fix",
        headRefOid: head.repeat(40), baseRefOid: "f".repeat(40) } });
    const refresh = async (minute, row, sourceScopeId) => {
      const result = await runtime.ingestSnapshot({ sourceScopeId, snapshot: { items: [row],
        refreshedAt: new Date(Date.UTC(2026, 7, 2, 4, minute)).toISOString(),
        sourceStatus: { githubPullRequests: { ok: true, complete: true, stale: false } } } });
      await ledger.intake();
      return result.events[0];
    };
    await refresh(0, item("a", true));
    const waiting = item("b", false);
    if (change === "account") waiting.author = waiting.gitTarget.sourceAccountId = "other";
    if (change === "branch") waiting.gitTarget.headRefName = "other";
    if (change === "base") waiting.gitTarget.baseRefName = "release";
    const observed = await refresh(1, waiting, change === "scope" ? "other" : undefined);
    if (change === "gap") await runtime.ingest({ event: { schemaVersion: 1, eventType: "pull_request.updated",
      source: observed.source, subject: observed.subject, occurredAt: "2026-08-02T04:01:01.000Z",
      payload: { ...observed.payload, previousHeadRefOid: "e".repeat(40) } } });
    await refresh(2, item("c", false));
    const repair = await refresh(3, item("c", true));
    assert.equal(repair.payload.previousHeadRefOid, change === "none" ? "a".repeat(40) : undefined, change);
    if (change === "none") {
      const [root] = (await ledger.listItems()).items;
      assert.equal(root.currentTarget.id, "developer");
      const binding = await ledger.verifyPullRequestExecutionBinding(currentWorkItemExecutionBinding(root));
      assert.equal(binding.headRefOid, "c".repeat(40));
    }
  }
});

test("runtime admits a host role handoff only from complete fresh facts and the configured approved route", async () => {
  let calls = 0;
  const handoff = normalizeWorkflowEvent({ schemaVersion: 1, eventType: "pull_request.role_handoff",
    occurredAt: "2026-08-02T04:00:00.000Z", source: { provider: "github", scopeId: "github-dashboard" },
    subject: { id: "github:pr:acme/repo#42", repository: "acme/repo", number: 42 },
    payload: { relation: "authored", actionState: "waiting_other", nextAction: "wait_merge",
      reviewDecision: "APPROVED", state: "open", headRefOid: "a".repeat(40), roleHandoffProof: "b".repeat(64) } });
  const runtime = await createWorkflowRoutingRuntime({ workflowRouting: definition() }, {
    store: new MemoryStore(), clock: () => "2026-08-02T04:00:00.000Z", createGuard: guardFactory(),
    roleHandoffReader: { async read() { calls++; return [handoff]; } },
  });
  await assert.rejects(runtime.ingest({ event: { schemaVersion: 1, eventType: handoff.eventType,
    occurredAt: "2026-08-02T03:59:00.000Z", source: handoff.source, subject: handoff.subject, payload: handoff.payload } }),
    error => error.code === "WORKFLOW_EVENT_HOST_ONLY");
  for (const [index, health] of [{ ok: true, complete: false }, { ok: false, complete: true },
    { ok: true, complete: true, stale: true }, { ok: true, complete: true, stale: false }].entries()) {
    const result = await runtime.ingestSnapshot({ snapshot: { refreshedAt: `2026-08-02T04:0${index}:00.000Z`,
      sourceStatus: { githubPullRequests: health, githubIssues: { ok: true } }, items: [] } });
    if (index < 3) assert.equal(calls, 0);
    else {
      assert.equal(calls, 1);
      assert.deepEqual(result.assignments.map(x => x.target), [{ type: "node", id: "system-pull-request-scope-lifecycle" },
        { type: "role", id: "tester" }]);
    }
  }
  await runtime.close();
});

test("an absent workflow definition constructs no routing state", async () => {
  const store = new MemoryStore();

  const runtime = await createWorkflowRoutingRuntime({}, { store });

  assert.equal(runtime, null);
  assert.equal(store.writes, 0);
});

test('automatic scope reentry reads only complete healthy GitHub snapshots', async () => {
  let calls = 0;
  const runtime = await createWorkflowRoutingRuntime({ workflowRouting: definition() }, {
    store: new MemoryStore(), createGuard: guardFactory(),
    scopeReentryReader: { async read() { calls++; return []; } },
  });
  try {
    for (const [index, health] of [{ ok: false, complete: true }, { ok: true, complete: false },
      { ok: true, complete: true, stale: true }, { ok: true, complete: true, stale: false }].entries()) {
      await runtime.ingestSnapshot({ snapshot: { refreshedAt: `2026-08-02T04:0${index}:00.000Z`, items: [],
        sourceStatus: { githubPullRequests: health, githubIssues: { ok: true } } } });
      assert.equal(calls, index === 3 ? 1 : 0);
    }
  } finally { await runtime.close(); }
});

test('a staged own repair bridge defers the same snapshot created lifecycle until settlement', async () => {
  let stage = false;
  const bridge = normalizeWorkflowEvent({ schemaVersion: 1, eventType: 'pull_request.updated',
    occurredAt: '2026-08-02T04:01:00.000Z', source: { provider: 'github', scopeId: 'github-dashboard' },
    subject: { id: 'github:pr:acme/repo#42', repository: 'acme/repo', number: 42 },
    payload: { headRefOid: 'b'.repeat(40), previousHeadRefOid: 'a'.repeat(40), changedFields: ['headRefOid'],
      author: 'local-owner', relation: 'authored', state: 'open', isDraft: false, actionState: 'action_now', nextAction: 'address_review' } });
  const runtime = await createWorkflowRoutingRuntime({ workflowRouting: definition() }, { store: new MemoryStore(),
    createGuard: guardFactory(), scopeReentryReader: { async read() { return stage ? [bridge] : []; } } });
  const snapshot = { refreshedAt: '2026-08-02T04:00:00.000Z', items: [],
    sourceStatus: { githubPullRequests: { ok: true, complete: true, stale: false }, githubIssues: { ok: true } } };
  try {
    await runtime.ingestSnapshot({ snapshot });
    stage = true;
    const result = await runtime.ingestSnapshot({ snapshot: { ...snapshot, refreshedAt: '2026-08-02T04:01:00.000Z',
      items: [{ ...bridge.payload, id: bridge.subject.id, repo: 'acme/repo', number: 42, kind: 'pull_request' }] } });
    assert.deepEqual(result.events.map(event => event.eventType), ['pull_request.updated']);
  } finally { await runtime.close(); }
});

test('reentry restrictions cover same-snapshot companions while other PRs and scope exits remain ordinary', async () => {
  const source = { provider: 'github', scopeId: 'github-dashboard' };
  const subject = { id: 'github:pr:acme/repo#42', repository: 'acme/repo', number: 42 };
  const payload = { headRefOid: 'b'.repeat(40), previousHeadRefOid: 'a'.repeat(40), changedFields: ['headRefOid'],
    author: 'local-owner', relation: 'authored', state: 'open', isDraft: false, actionState: 'action_now', nextAction: 'address_review' };
  const reentries = ['updated', 'created'].map(name => normalizeWorkflowEvent({ schemaVersion: 1,
    eventType: `pull_request.${name}`, occurredAt: '2026-08-02T04:01:00.000Z', source, subject,
    payload: { ...payload, automaticScopeReentry: 'old-review-source' } }));
  let stage = false;
  const runtime = await createWorkflowRoutingRuntime({ workflowRouting: definition() }, { store: new MemoryStore(),
    createGuard: guardFactory(), scopeReentryReader: { read: async () => stage ? reentries : [] } });
  const item = number => ({ ...payload, id: `github:pr:acme/repo#${number}`, repo: 'acme/repo', number, kind: 'pull_request' });
  const snapshot = { refreshedAt: '2026-08-02T04:00:00.000Z', items: [],
    sourceStatus: { githubPullRequests: { ok: true, complete: true, stale: false }, githubIssues: { ok: true } } };
  try {
    stage = true;
    const current = await runtime.ingestSnapshot({ snapshot: { ...snapshot, refreshedAt: '2026-08-02T04:01:00.000Z', items: [item(42), item(43)] } });
    const companions = current.events.filter(event => event.subject.number === 42);
    assert.ok(companions.some(event => event.eventType === 'pull_request.observed'));
    assert.ok(companions.every(event => event.payload.automaticScopeReentry === 'old-review-source'));
    assert.ok(current.events.some(event => event.subject.number === 43));
    assert.ok(current.events.filter(event => event.subject.number === 43).every(event => !Object.hasOwn(event.payload, 'automaticScopeReentry')));
    const exit = await runtime.ingestSnapshot({ snapshot: { ...snapshot, refreshedAt: '2026-08-02T04:02:00.000Z', items: [item(43)] } });
    const revoked = exit.events.find(event => event.subject.number === 42 && event.eventType === 'pull_request.left_scope');
    assert.ok(revoked);
    assert.equal(Object.hasOwn(revoked.payload, 'automaticScopeReentry'), false);
  } finally { await runtime.close(); }
});

test("startup records the local definition once and reuses the same version", async () => {
  const store = new MemoryStore();
  const config = { workflowRouting: definition() };
  const first = await createWorkflowRoutingRuntime(config, {
    store,
    router: createWorkflowRouter(),
    clock: () => "2026-08-02T04:00:00.000Z",
    createGuard: guardFactory(),
  });
  const firstConfig = await first.getConfig();
  const second = await createWorkflowRoutingRuntime(config, {
    store,
    router: createWorkflowRouter(),
    clock: () => "2026-08-02T04:01:00.000Z",
    createGuard: guardFactory(),
  });

  assert.equal(firstConfig.current.version, 1);
  assert.equal((await second.getConfig()).current.version, 1);
  assert.equal(store.writes, 1);
  await Promise.all([first.close(), second.close()]);
});

test("runtime injects the configured issue active window into snapshot routing", async () => {
  const runtime = await createWorkflowRoutingRuntime(
    {
      workflowRouting: definition(),
      githubRead: { issueActiveWindowDays: 3 },
    },
    {
      store: new MemoryStore(),
      router: createWorkflowRouter(),
      clock: () => "2026-08-02T04:00:00.000Z",
      createGuard: guardFactory(),
    },
  );

  const result = await runtime.ingestSnapshot({
    snapshot: {
      refreshedAt: "2026-08-02T01:00:00.000Z",
      sourceStatus: {
        githubPullRequests: { ok: true, stale: false },
        githubIssues: { ok: true, stale: false },
      },
      items: [
        assignedIssue(1, "2026-07-28T00:00:00.000Z"),
        assignedIssue(2, "2026-07-31T00:00:00.000Z"),
      ],
    },
  });

  assert.deepEqual(result.events.map(({ subject }) => subject.number), [2]);
  await runtime.close();
});

test("a whole local replacement advances version and preserves history", async () => {
  const store = new MemoryStore();
  const first = await createWorkflowRoutingRuntime(
    { workflowRouting: definition(true) },
    {
      store,
      clock: () => "2026-08-02T04:00:00.000Z",
      createGuard: guardFactory(),
    },
  );

  const runtime = await createWorkflowRoutingRuntime(
    { workflowRouting: definition(false) },
    {
      store,
      clock: () => "2026-08-02T04:01:00.000Z",
      createGuard: guardFactory(),
    },
  );
  const projection = await runtime.getConfig();

  assert.equal(projection.current.version, 2);
  assert.equal(projection.current.definition.enabled, false);
  assert.deepEqual(
    projection.history.map((entry) => entry.definition.enabled),
    [true, false],
  );
  await Promise.all([first.close(), runtime.close()]);
});

test("runtime acquires the named guard and exposes idempotent close", async () => {
  const events = [];
  const runtime = await createWorkflowRoutingRuntime(
    { workflowRouting: definition() },
    {
      store: new MemoryStore(),
      createGuard: guardFactory(events),
    },
  );

  assert.equal(Object.isFrozen(runtime), true);
  assert.equal(typeof runtime.close, "function");
  assert.equal(typeof runtime.readAssignmentBatch, "function");
  assert.deepEqual(await runtime.readAssignmentBatch({ afterSequence: 0 }), {
    items: [],
    nextSequence: 0,
    highWatermark: 0,
    oldestAvailableSequence: 1,
  });
  assert.deepEqual(events.slice(0, 2), ["acquire", "run"]);
  const firstClose = runtime.close();
  const secondClose = runtime.close();
  assert.strictEqual(firstClose, secondClose);
  await firstClose;
  assert.equal(events.filter((event) => event === "close").length, 1);
});

test("runtime closes its guard when acquisition or recovery fails", async (t) => {
  await t.test("acquisition failure", async () => {
    let closes = 0;
    const acquisitionFailure = new Error("guard held");
    await assert.rejects(
      createWorkflowRoutingRuntime(
        { workflowRouting: definition() },
        {
          store: new MemoryStore(),
          createGuard: () => ({
            async acquire() {
              throw acquisitionFailure;
            },
            async run(operation) {
              return operation();
            },
            async close() {
              closes += 1;
            },
          }),
        },
      ),
      (error) => error === acquisitionFailure,
    );
    assert.equal(closes, 1);
  });

  await t.test("recovery failure", async () => {
    let closes = 0;
    const store = new MemoryStore();
    store.values.set("workflow-routing-state", { corrupt: true });
    await assert.rejects(
      createWorkflowRoutingRuntime(
        { workflowRouting: definition() },
        {
          store,
          createGuard: () => ({
            async acquire() {},
            async run(operation) {
              return operation();
            },
            async close() {
              closes += 1;
            },
          }),
        },
      ),
      (error) => error.code === "WORKFLOW_STATE_CORRUPTED",
    );
    assert.equal(closes, 1);
  });
});

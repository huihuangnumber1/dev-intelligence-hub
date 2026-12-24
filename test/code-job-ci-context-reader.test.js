import assert from 'node:assert/strict';
import test from 'node:test';
import { CodeJobCiContextReader } from '../src/services/code-job-ci-context-reader.js';
import { CiRepairContextReader } from '../src/services/ci-repair-context-reader.js';
import { createPullRequestWorkSource, currentWorkItemExecutionBinding,
  currentWorkItemInputBinding } from '../src/services/work-ledger-pr-source.js';
import { normalizeWorkflowEvent } from '../src/domain/workflow-events.js';
import { createPullRequestReadFacts, createPullRequestReadIdentity } from '../src/domain/pull-request-read-facts.js';

function fixture({ owner = false, nested = false, narrow = false } = {}) {
  const gitTarget = { schemaVersion: 1, provider: 'github', sourceAccountId: 'me', baseRepository: 'acme/repo',
    baseRefName: 'main', baseRefOid: 'a'.repeat(40), headRepository: 'acme/repo', headRefName: 'fix/ci', headRefOid: 'b'.repeat(40) };
  const event = normalizeWorkflowEvent({ schemaVersion: 1, eventType: owner ? 'pull_request.owner_requested' : 'pull_request.updated',
    occurredAt: '2026-10-23T10:00:00.000Z', source: owner
      ? { provider: 'local-owner', scopeId: 'owner-request:123e4567-e89b-42d3-a456-426614174000' }
      : { provider: 'github', scopeId: 'github-dashboard' },
    subject: { id: 'acme/repo#42', repository: 'acme/repo', number: 42 },
    payload: { ...(owner ? { workType: 'general', suggestedCapability: 'development', expectedHeadRefOid: gitTarget.headRefOid }
      : { relation: 'authored' }), nextAction: 'fix_ci', headRefOid: gitTarget.headRefOid, gitTargetAvailable: true, gitTarget } });
  const source = createPullRequestWorkSource({ sequence: 1, event, assignment: {
    assignmentId: 'assignment-ci', eventId: event.eventId, target: { type: 'role', id: 'pr-engineer' },
    reason: 'fixture', createdAt: event.occurredAt } }).source;
  const root = { itemId: 'work-ci', kind: 'source_root', graph: { parentItemId: null }, source, sourceQuarantine: null,
    status: 'working', currentTarget: { type: 'role', id: nested ? 'orchestrator' : 'developer' } };
  const child = { itemId: 'work-child', kind: 'graph_task', graph: { parentItemId: root.itemId },
    assignment: { graphTask: { sourceBinding: currentWorkItemInputBinding(root) } }, event,
    sourceQuarantine: null, status: 'working', currentTarget: { type: 'role', id: 'developer' } };
  const task = nested ? child : root, binding = currentWorkItemExecutionBinding(root);
  const config = { githubActions: { enabled: true, automaticOwnPrRepair: true, actorAccountId: 'ME' }, trackedRepositories: ['acme/repo'] };
  const role = { enabled: true, paused: false }, runs = new Map();
  const items = new Map([[root.itemId, root], [child.itemId, child]]), calls = [];
  let afterRead = () => {};
  const live = { state: 'open', author: 'me', headRefOid: gitTarget.headRefOid, baseRefOid: gitTarget.baseRefOid, mergeStateStatus: 'CLEAN' };
  const ci = new CiRepairContextReader({ github: {
    async readPullRequestLocalWorkFacts() { calls.push('github-target'); return structuredClone(live); },
    async loadPullRequestFacts({ inputBinding, executionBinding, event }) {
      calls.push('github-checks');
      return createPullRequestReadFacts({ identity: createPullRequestReadIdentity({ executionBinding: executionBinding ?? inputBinding, event }),
        observedAt: '2026-10-23T10:00:00.000Z', reviewDecision: 'NONE', comments: [], reviews: [], reviewThreads: [],
        checks: [{ kind: 'status_context', name: 'QuickTest', url: 'http://ci.example/job/QuickTest/12/', status: 'COMPLETED',
          conclusion: 'FAILURE', startedAt: null, completedAt: null, requirement: 'required' }],
        truncation: { comments: false, reviews: false, reviewThreads: false, checks: false, byteBudget: false } });
    } }, diagnostics: { async read() { calls.push('jenkins'); afterRead(); return null; } } });
  const legacyLedger = {
    async readPullRequestExecutionContext() { return { inputBinding: binding }; },
    async readItemForReconciliation({ itemId }) { return items.get(itemId) ?? null; } };
  const localCalls = { ledger: 0, controls: 0 };
  const project = item => ({ ...item, inputBinding: currentWorkItemExecutionBinding(item) });
  const reader = new CodeJobCiContextReader({ ledger: narrow ? {
    async readPullRequestTaskContext({ inputBinding, itemId }) {
      localCalls.ledger++;
      const ancestors = [], seen = new Set(); let current = items.get(itemId);
      while (current) { if (seen.has(current.itemId)) return null; seen.add(current.itemId); ancestors.push(project(current));
        if (current.itemId === root.itemId) break; current = items.get(current.graph.parentItemId); }
      if (current?.itemId !== root.itemId) return null;
      return { inputBinding, root: project(root), ancestors, event: root.source.current.event };
    } } : legacyLedger,
    configurationReader: { async readActive() { return { configuration: config }; } },
    roleStateReader: { async read() { return role; } },
    taskRuns: narrow ? { async readExecutionControls(queries) { localCalls.controls++;
      return queries.map(({kind,taskId}) => { const run = runs.get(taskId); return { kind, taskId, control: !run ? null : {
        mode: run.mode, pendingCommand: run.pendingCommand !== null, stopUnconfirmed: run.stopUnconfirmed === true,
        phase: run.phase, receiptPhase: run.receipt?.phase ?? null, terminalStatus: run.terminalStatus ?? null } }; }); } }
      : { async get(_kind, id) { return runs.get(id) ?? null; } }, ciRepairContextReader: ci });
  return { reader, request: { inputBinding: binding, requestedBy: { roleId: 'developer', workItemId: task.itemId } },
    root, child, task, binding, config, role, runs, items, calls, localCalls, live, afterRead: fn => { afterRead = fn; } };
}

test('current own CI inspection captures through existing checked CI reader without creating a repair source', async () => {
  for (const owner of [false, true]) for (const nested of [false, true]) for (const narrow of [false, true]) {
    const f = fixture({ owner, nested, narrow }), before = structuredClone(f.request);
    assert.equal(await f.reader.verify(f.request), true);
    assert.deepEqual(f.calls, []);
    const context = await f.reader.read(f.request);
    assert.deepEqual(context.inputBinding, f.binding);
    assert.equal(context.ciEvidence.checks[0].conclusion, 'FAILURE');
    assert.deepEqual(f.request, before); assert.equal(context.executionSource, undefined);
    assert.deepEqual(f.calls, ['github-target', 'github-checks', 'jenkins', 'github-target']);
    if (narrow) assert.deepEqual(f.localCalls, { ledger: 3, controls: 3 });
  }
});

test('inspection authority rejects wrong identity, current source, scope and all ancestor holds before remote calls', async () => {
  const mutations = [
    f => { f.request.requestedBy.roleId = 'tester'; },
    f => { f.config.githubActions.enabled = false; }, f => { f.config.githubActions.automaticOwnPrRepair = false; },
    f => { f.config.githubActions.actorAccountId = 'other'; }, f => { f.config.trackedRepositories = []; },
    f => { f.role.enabled = false; }, f => { f.role.paused = true; },
    f => { f.root.source.scope.active = false; }, f => { f.root.source.pendingRevision = 2; },
    f => { f.root.sourceQuarantine = {}; }, f => { f.child.sourceQuarantine = {}; },
    f => { f.root.status = 'blocked'; }, f => { f.child.status = 'completed'; },
    f => { f.child.graph.parentItemId = 'other-root'; }, f => { f.child.currentTarget.id = 'tester'; },
    f => { f.root.source.current.inputDigest = 'e'.repeat(64); },
    f => { f.root.source.current.event = { ...f.root.source.current.event,
      payload: { ...f.root.source.current.event.payload, gitTarget: { ...f.root.source.current.event.payload.gitTarget, baseRefOid: 'c'.repeat(40) } } }; },
    f => { f.root.source.scope.kind = 'internal_review'; },
    ...['mode', 'pendingCommand', 'stopUnconfirmed'].map(field => f => { f.runs.set(f.root.itemId,
      { mode: field === 'mode' ? 'paused' : 'active', pendingCommand: field === 'pendingCommand' ? {} : null, stopUnconfirmed: field === 'stopUnconfirmed' }); }),
    f => { f.runs.set(f.root.itemId, { mode: 'active', pendingCommand: null, phase: 'unknown',
      receipt: { phase: 'unknown', stopConfirmed: false } }); },
    f => { f.runs.set(f.root.itemId, { mode: 'active', pendingCommand: null, phase: 'idle',
      receipt: { phase: 'unknown', stopConfirmed: false } }); },
  ];
  for (const mutate of mutations) for (const narrow of [false, true]) {
    const f = fixture({ nested: true, narrow }); mutate(f);
    assert.equal(await f.reader.read(f.request), null, mutate.toString());
    assert.deepEqual(f.calls, []);
  }
});

test('current GitHub Base and owner validation remain required, and local revocation during capture discards evidence', async () => {
  for (const field of ['author', 'baseRefOid', 'headRefOid']) {
    const f = fixture(); f.live[field] = field === 'author' ? 'other' : 'e'.repeat(40);
    assert.equal(await f.reader.read(f.request), null);
    assert.deepEqual(f.calls, ['github-target']);
  }
  const f = fixture({ nested: true }); f.afterRead(() => { f.role.paused = true; });
  assert.equal(await f.reader.read(f.request), null);
  assert.equal(await f.reader.verify(f.request), false);
});

test('cancellation before inspection discovery makes no remote calls', async () => {
  const f = fixture(), controller = new AbortController(); controller.abort(new Error('cancelled'));
  await assert.rejects(f.reader.read(f.request, { signal: controller.signal }), /cancelled/);
  assert.deepEqual(f.calls, []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { AutomaticOwnPrHandoff } from '../src/services/automatic-own-pr-handoff.js';
import { internalRepairReviewRequestId, internalReviewEvidence } from '../src/domain/internal-repair-review.js';
import { currentWorkItemInputBinding, trustedPrRoleForEvent } from '../src/services/work-ledger-pr-source.js';
import { candidateUiTests } from '../src/adapters/candidate-ui-tests.js';
import { octUiPreparation } from '../src/adapters/oct-ui-preparation.js';
import { OwnPrRepairProgressReader } from '../src/services/own-pr-repair-progress-reader.js';
import { RefreshService } from '../src/services/refresh-service.js';
import { workflowEventsFromSnapshots } from '../src/domain/workflow-snapshot-events.js';

function fixture() {
  const head = '1'.repeat(40);
  const binding = { schemaVersion: 2, kind: 'pull_request', repository: 'acme/repo', pullRequestNumber: 42,
    rootItemId: 'root', workKey: 'pr-work-42', inputRevision: 1, headRevision: 1, headRefOid: head,
    eventId: 'event', eventDigest: 'a'.repeat(64), inputDigest: 'b'.repeat(64), gitTarget: { schemaVersion: 1,
      provider: 'github', sourceAccountId: 'me', baseRepository: 'acme/repo', baseRefName: 'main',
      baseRefOid: '2'.repeat(40), headRepository: 'acme/repo', headRefName: 'fix', headRefOid: head } };
  const root = { itemId: 'root', kind: 'source_root', status: 'completed', currentTarget: { type: 'role', id: 'developer' },
    source: { scope: { active: true } }, event: { eventType: 'pull_request.status', subject: { repository: 'acme/repo', number: 42 },
      payload: { relation: 'authored', author: 'me', headRefOid: head } } };
  root.decisionContext = { source: 'proposal', outcome: 'succeeded', referenceId: 'proposal', value: { kind: 'code_action_proposal', evidence: ['code-job:code-job-' + 'a'.repeat(55), 'code-job-status:completed', 'memory:receipt'] } };
  const job = { operation: 'verify', status: 'completed', terminalResult: { kind: 'completed' }, requestedBy: { roleId: 'developer', workItemId: 'root' }, proposalId: 'proposal', inputBinding: binding, memoryProjection: { recordId: 'receipt' } };
  const item = { kind: 'pull_request', repo: 'acme/repo', number: 42, author: 'me', currentUser: 'me', state: 'open', relation: 'authored',
    title: 'Qt report fix', headRefOid: head, gitTarget: binding.gitTarget, reviewDecision: 'CHANGES_REQUESTED' };
  const config = { githubActions: { enabled: true, automaticOwnPrRepair: true, actorAccountId: 'me' },
    trackedRepositories: ['acme/repo'], workCoordination: { policy: { reviewOwnersByProduct: { qt: ['reviewer'] }, testingOwnersByProduct: { qt: ['qa'] } } } };
  const facts = { state: 'open', isDraft: false, author: 'me', currentUser: 'me', repo: 'acme/repo', number: 42,
    headRefOid: head, reviewDecision: 'CHANGES_REQUESTED', assignees: ['me'],
    reviewDecisions: [{ author: 'reviewer', state: 'CHANGES_REQUESTED', reviewedHeadRefOid: '0'.repeat(40), submittedAt: '2026-10-20T01:00:00Z' }] };
  const saved = new Map(); const assignments = [];
  const ports = { store: { async read(key, fallback) { return structuredClone(saved.get(key) ?? fallback); },
    async write(key, value) { saved.set(key, structuredClone(value)); } },
    configurationReader: { async readActive() { return { configuration: config }; } },
    ledger: { async listItems() { return { items: [root], nextCursor: null }; },
      async readItemForReconciliation() { return root; },
      async readPullRequestExecutionContext() { return { inputBinding: binding, author: 'me' }; } },
    codeJobReader: { async get() { return structuredClone(job); } },
    bindingReader: { read: () => binding },
    roleStateReader: { async read() { return { enabled: true, paused: false }; } },
    github: { async readOwnPullRequestHandoff() { return structuredClone(facts); } },
    assignee: { async assignAssignee(request, { beforeQaAdd } = {}) {
      await beforeQaAdd?.();
      assignments.push(request);
      facts.assignees = [request.assigneeLogin];
      return { status: 'applied', assigneeLogin: request.assigneeLogin };
    } },
  };
  saved.set('snapshot', { sourceStatus: { githubPullRequests: { ok: true } }, items: [item] });
  return { root, job, binding, item, facts, config, ports, saved, assignments, service: new AutomaticOwnPrHandoff(ports) };
}

function reviewedRepair() {
  const f = fixture();
  const { root, binding, config, ports, saved, item } = f;
  const metadata = { kind: 'own_pr_repair', headRefOid: binding.headRefOid, feedbackDigest: 'a'.repeat(64),
    publicationConfirmationId: 'confirmed-push', controlledCommitEvidenceId: 'sealed-repair' };
  const pullRequest = { repository: item.repo, number: item.number };
  const request = { schemaVersion: 7, workType: 'pull_request', priority: 'high', title: 'Repair review',
    description: 'Inspect this published repair', acceptanceCriteria: ['Check for regressions'], pullRequest,
    internalReview: metadata, requestId: internalRepairReviewRequestId({ ...pullRequest, ...metadata }) };
  const delivery = { request, status: 'completed', roleId: 'pr-engineer', workItemId: root.itemId };
  saved.set('automatic-own-pr-repair-state', { schemaVersion: 1, repairs: [], published: [{ ...pullRequest,
    feedbackDigest: metadata.feedbackDigest, commitOid: binding.headRefOid,
    confirmationId: metadata.publicationConfirmationId, reviewDelivery: delivery }] });
  const event = { eventType: 'pull_request.internal_review_requested', source: { provider: 'internal-review-repair' },
    subject: pullRequest, payload: { internalReview: metadata, headRefOid: binding.headRefOid } };
  Object.assign(root, { statusReason: 'intent_delivered', currentTarget: { type: 'role', id: 'pr-engineer' },
    decisionContext: null, activeIntentId: null, sourceQuarantine: null, inputDigest: binding.inputDigest,
    source: { kind: 'pull_request', scope: { kind: 'internal_review', active: true }, activeRevision: 1,
      pendingRevision: null, revisions: [{ headRevision: 1 }], workKey: binding.workKey, current: { event, ...binding } } });
  const box = { itemId: root.itemId, status: 'delivered', inputDigest: root.inputDigest, requestedBy: { roleId: 'pr-engineer' },
    sourceBinding: currentWorkItemInputBinding(root),
    intent: { type: 'complete', outcome: 'done', evidence: internalReviewEvidence(metadata) } };
  ports.ledger.listItems = async ({ roleId }) => ({ items: !roleId || roleId === 'pr-engineer' ? [root] : [], nextCursor: null });
  ports.ledger.listOutbox = async () => ({ items: [box] });
  ports.ledger.readPullRequestExecutionContext = async () => { throw new Error('no new code execution'); };
  config.workCoordination.policy.issueDeliveryByRepository = { [item.repo]: { requiredChecks: ['ui'] } };
  config.workCoordination.policy.reviewOwnersByProduct.qt.unshift('fallback');
  ports.uiTest = candidateUiTests(ports.store);
  return { ...f, box, delivery, cycle: () => new AutomaticOwnPrHandoff(ports).runCycle() };
}

test('refresh routes a delegated conflict and a subsequent failed check once each, retaining the clean merge for review', async () => {
  const f = fixture();
  f.saved.delete('snapshot');
  const pr = { ...f.item, id: 'github:pr:acme/repo#42', assignees: ['qa'], isDraft: false,
    reviewFactsAvailable: true, gitTargetAvailable: true, updatedAt: new Date().toISOString(), ciStatus: 'SUCCESS', mergeStateStatus: 'DIRTY' };
  const github = {
    async searchRelevantPullRequests() { return [structuredClone(pr)]; },
    async searchIssues() { return []; }, async versions() { return []; },
    async isCommitAncestor() { assert.fail('only the published Head can resume'); },
  };
  const refresh = async () => {
    const prior = f.saved.get('snapshot');
    const service = new RefreshService({ github, store: f.ports.store, notifier: {}, dingtalk: {},
      config: { trackedRepositories: [pr.repo], dingtalk: { enabled: false }, brain: { enabled: false } },
      repairProgressReader: new OwnPrRepairProgressReader({ store: f.ports.store, github }) });
    await service.refresh();
    return workflowEventsFromSnapshots(prior ?? null, f.saved.get('snapshot'));
  };
  const check = async action => {
    const events = await refresh();
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.nextAction, action);
    assert.equal(trustedPrRoleForEvent(events[0]).roleId, 'developer');
    assert.deepEqual(await refresh(), []);
  };
  await check('resolve_conflict');
  pr.headRefOid = '8'.repeat(40);
  pr.gitTarget = { ...pr.gitTarget, headRefOid: pr.headRefOid };
  pr.mergeStateStatus = 'CLEAN';
  f.saved.set('automatic-own-pr-conflict-state', { records: [{ status: 'published', commitOid: pr.headRefOid,
    inputBinding: { repository: pr.repo, pullRequestNumber: pr.number } }] });
  assert.deepEqual((await refresh()).map(event => event.eventType), ['pull_request.left_scope']);
  assert.equal(f.saved.get('snapshot').items[0].reviewRepairProgress.status, 'handoff');
  pr.ciStatus = 'FAILURE';
  await check('fix_ci');
  pr.ciStatus = 'SUCCESS';
  pr.headRefOid = '9'.repeat(40);
  pr.gitTarget = { ...pr.gitTarget, headRefOid: pr.headRefOid };
  await refresh();
  assert.deepEqual(f.saved.get('snapshot').items, []);
});

test('delegated repairs require a clean Head, independent review and UI before reassignment from QA', async () => {
  const f = reviewedRepair();
  f.item.reviewRepairProgress = { status: 'handoff', headRefOid: f.item.headRefOid };
  f.facts.assignees = ['qa'];
  for (const failure of [{ ciStatus: 'FAILURE' }, { ciStatus: 'PENDING' }, { mergeStateStatus: 'DIRTY' }]) {
    Object.assign(f.facts, failure);
    await f.cycle();
    assert.equal(f.assignments.length, 0);
    assert.equal([...f.saved.keys()].some(key => key.startsWith('ui-request-')), false);
    for (const key in failure) delete f.facts[key];
  }
  assert.equal((await f.cycle()).lastError, 'OWN_PR_UI_TEST_REQUIRED');
  f.ports.uiTest = async () => ({ status: 'passed', headOid: f.item.headRefOid });
  f.facts.assignees = ['unrelated'];
  await f.cycle();
  assert.equal(f.assignments.length, 0);
  f.facts.assignees = ['qa'];
  await f.cycle();
  await f.cycle();
  assert.deepEqual(f.assignments.map(a => [a.expectedAssigneeLogin, a.assigneeLogin]), [['qa', 'reviewer']]);
});

function delegatedRepair() {
  const f = reviewedRepair();
  f.item.reviewRepairProgress = { status: 'handoff', headRefOid: f.item.headRefOid };
  f.facts.assignees = ['qa'];
  f.facts.reviewDecision = 'APPROVED';
  f.facts.reviewDecisions[0].state = 'APPROVED'; // A prior Head, never the current one.
  return f;
}

function wireDesktop(f, { session, beforePrepare, onInspect, onRun }) {
  const { config, item, ports } = f;
  const installation = { repository: item.repo };
  const host = { account: 'me', sourceRoot: 'trusted', slots: [{ slot: 2, region: 'CN' }] };
  config.workCoordination.policy.workspaceByRepository = { [item.repo]: 'source' };
  config.codeExecutor = { enabled: true, workspaces: [{ id: 'source', sourceRoot: host.sourceRoot }] };
  const path = session ? 'Projects/Services/CaptureService/Entry.cpp' : 'Source/PatientSearch.cpp';
  ports.github.loadReviewContext = async () => ({ headRefOid: item.headRefOid, gitTarget: item.gitTarget,
    files: [{ path }], changedFiles: 1, title: session ? 'Qt CaptureService' : 'Qt patient search' });
  const receipt = { status: 'passed', headOid: item.headRefOid, buildSha256: 'a'.repeat(64),
    evidenceSha256: 'b'.repeat(64), cases: [{ name: 'case', status: 'passed' }],
    runtime: { kind: 'qt-desktop', exe: 'VanGogh.exe', head: item.headRefOid, exe_sha256: 'a'.repeat(64),
      attached_pid: 42, source_build_binding_verified: true, running_build_binding_verified: true } };
  const actions = [];
  const prepare = octUiPreparation({ config, installation, github: ports.github,
    readSkill: async () => [], history: async () => [],
    inspect: async () => {
      actions.push('inspect');
      onInspect?.(f);
      return [{ slot: 2, directory: 'repository', registered: 'released',
        sameRepository: true, changed: false, processesObserved: false }];
    },
    runSession: async () => {
      actions.push('capture');
      onRun?.(f);
      return { receipt, failures: 0 };
    } });
  ports.uiTest = candidateUiTests(ports.store, null, async ({ request, parentTask, context }) => {
    const options = { target: request.target, context, host, parentTask,
      session: session ? { digest: 'e'.repeat(64), pool: host.slots, live: true } : undefined };
    beforePrepare?.(f, options);
    const selected = await prepare(options);
    if (selected.state) return null;
    if (selected.recipe) {
      actions.push('recipe');
      onRun?.(f);
      if (!await selected.checkOwner()) return null;
    }
    return { ...(selected.receipt ?? receipt), requestId: request.requestId };
  }, installation);
  return actions;
}

for (const session of [false, true]) test(`QA repair reaches real UI preparation and returns to the previous approver, session=${session}`, async () => {
  const f = delegatedRepair();
  const calls = wireDesktop(f, { session });
  assert.equal((await f.cycle()).lastError, 'OWN_PR_UI_TEST_REQUIRED');
  assert.deepEqual(calls, ['inspect', session ? 'capture' : 'recipe']);
  assert.equal((await f.cycle()).assigned, 1);
  assert.deepEqual(f.assignments.map(row => [row.expectedAssigneeLogin, row.assigneeLogin]), [['qa', 'reviewer']]);
  assert.equal((await f.cycle()).assigned, 0);
});

for (const [name, beforePrepare] of [
  ['unbound QA name', (_, options) => { options.context.repairQa = 'qa'; }],
  ['different task', (_, options) => { options.parentTask = 'other'; }],
  ['different PR', (_, options) => { options.target = { ...options.target, pullRequest: 13 }; }],
  ['approval revoked', f => { f.box.intent.evidence.pop(); }],
  ['role disabled', f => { f.ports.roleStateReader.read = async () => ({ enabled: false }); }],
  ['wrong assignee', f => { f.facts.assignees = ['other']; }],
  ['author took over', f => { f.facts.assignees = ['me']; }],
  ['mixed owners', f => { f.facts.assignees.push('reviewer'); }],
]) test(`delegated UI refuses ${name} before any slot or driver`, async () => {
  const f = delegatedRepair();
  const calls = wireDesktop(f, { session: true, beforePrepare });
  assert.equal((await f.cycle()).lastError, 'OWN_PR_UI_TEST_REQUIRED');
  assert.deepEqual(calls, []);
  assert.equal(f.assignments.length, 0);
});

for (const session of [false, true]) test(`delegated UI rechecks QA ownership after inspection and execution, session=${session}`, async () => {
  for (const step of ['onInspect', 'onRun']) {
    const f = delegatedRepair();
    const calls = wireDesktop(f, { session, [step]: current => { current.facts.assignees = ['new-owner']; } });
    assert.equal((await f.cycle()).lastError, 'OWN_PR_UI_TEST_REQUIRED');
    assert.deepEqual(calls, step === 'onInspect' ? ['inspect'] : ['inspect', session ? 'capture' : 'recipe']);
    assert.equal([...f.saved.keys()].some(key => key.startsWith('ui-result-')), false);
    assert.equal(f.assignments.length, 0);
  }
});

test('QA handoff resumes the exact reviewer addition after a lost acknowledgement, once', async () => {
  const f = delegatedRepair();
  const calls = wireDesktop(f, { session: true });
  const transfer = f.ports.assignee.assignAssignee;
  const attempts = [];
  f.ports.assignee.assignAssignee = async (request, options) => {
    attempts.push(options.resumeQa);
    if (!options.resumeQa) {
      await options.beforeQaAdd();
      f.facts.assignees = [request.assigneeLogin, 'qa'];
      throw new Error('lost add response');
    }
    return transfer(request);
  };
  await f.cycle();
  assert.equal((await f.cycle()).pending, 1);
  assert.deepEqual(f.facts.assignees, ['reviewer', 'qa']);
  assert.equal((await f.cycle()).assigned, 1);
  assert.deepEqual(f.facts.assignees, ['reviewer']);
  f.facts.assignees = ['qa', 'reviewer'];
  await f.cycle();
  assert.deepEqual(attempts, [false, true]);
  assert.deepEqual(calls, ['inspect', 'capture']);
});

test('QA handoff never consumes an unrelated multi-assignment or reuses stale transfer intent', async () => {
  const f = delegatedRepair();
  f.ports.uiTest = async target => ({ headOid: target.headOid, status: 'passed' });
  f.facts.assignees = ['qa', 'reviewer'];
  await f.cycle();
  assert.equal(f.assignments.length, 0);
  f.facts.assignees = ['qa'];
  f.ports.assignee.assignAssignee = async (request, { beforeQaAdd }) => {
    await beforeQaAdd();
    f.assignments.push(request);
    throw new Error('ack lost');
  };
  await f.cycle();
  for (const owners of [['qa', 'reviewer', 'other'], ['qa', 'reviewer']]) {
    f.facts.assignees = owners;
    await f.cycle();
  }
  assert.equal(f.assignments.length, 1);
});

test('a rejected QA handoff cannot authorize a manual pair on restart', async () => {
  const f = delegatedRepair();
  f.ports.uiTest = async target => ({ headOid: target.headOid, status: 'passed' });
  f.ports.assignee.assignAssignee = async request => {
    f.assignments.push(request);
    f.facts.assignees = ['qa', 'reviewer'];
    throw Object.assign(new Error('owner drift'), { code: 'GITHUB_HANDOFF_OWNER_CHANGED' });
  };
  assert.equal((await f.cycle()).lastError, 'GITHUB_HANDOFF_OWNER_CHANGED');
  await f.cycle();
  assert.equal(f.assignments.length, 1);
});

test('QA return fails closed when the intent cannot be stored or handoff points to an old Head', async () => {
  const f = delegatedRepair();
  f.item.reviewRepairProgress.headRefOid = 'a'.repeat(40);
  f.ports.uiTest = async target => ({ headOid: target.headOid, status: 'passed' });
  assert.equal((await f.cycle()).assigned, 0);
  f.item.reviewRepairProgress.headRefOid = f.item.headRefOid;
  f.ports.store.write = async () => { throw new Error('cannot persist intent'); };
  assert.equal((await f.cycle()).pending, 1);
  assert.equal(f.assignments.length, 0);
});

test('post-push internal review requests UI for the repaired Head, then assigns the original reviewer once', async () => {
  const f = reviewedRepair();
  assert.equal((await f.cycle()).lastError, 'OWN_PR_UI_TEST_REQUIRED');
  const [name, request] = [...f.saved].find(([key]) => key.startsWith('ui-request-'));
  const key = name.replace('request', 'result');
  assert.equal(request.target.pullRequest, f.item.number);
  assert.equal(request.target.headOid, f.item.headRefOid);
  const result = { requestId: request.requestId, headOid: 'a'.repeat(40), status: 'passed',
    buildSha256: 'b'.repeat(64), evidenceSha256: 'c'.repeat(64), cases: [{ name: 'check', status: 'passed' }] };
  f.saved.set(key, result);
  await f.cycle();
  assert.equal(f.assignments.length, 0);
  result.headOid = f.item.headRefOid;
  result.cases[0].status = result.status = 'failed';
  assert.equal((await f.cycle()).lastError, 'OWN_PR_UI_TEST_FAILED');
  assert.equal(f.assignments.length, 0);
  result.cases[0].status = result.status = 'passed';
  assert.equal((await f.cycle()).assigned, 1);
  assert.equal(f.assignments[0].assigneeLogin, 'reviewer');
  assert.equal((await f.cycle()).already, 1);
  assert.equal(f.assignments.length, 1);

  // GitHub removes the author from Assignees after the first handoff. A
  // complete refresh and restart must still let this same repair reach QA.
  const github = {
    async searchRelevantPullRequests({ includeDelegated }) {
      assert.equal(includeDelegated, true);
      return [{ ...f.item, ...f.facts, id: 'github:pr:acme/repo#42', reviewFeedbackCount: 0 }];
    },
    async searchIssues() { return []; }, async versions() { return []; },
    async isCommitAncestor() { assert.fail('handoff needs an exact commit'); },
  };
  const refresh = new RefreshService({ github, store: f.ports.store, notifier: {}, dingtalk: {}, brain: null,
    config: { trackedRepositories: [f.item.repo], dingtalk: { enabled: false }, brain: { enabled: false } },
    repairProgressReader: new OwnPrRepairProgressReader({ store: f.ports.store, github }) });
  await refresh.refresh();
  const waiting = f.saved.get('dashboard').groups.waitingOther;
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].nextAction, 'wait_assignee');
  assert.deepEqual(waiting[0].assignees, ['reviewer']);
  assert.deepEqual(workflowEventsFromSnapshots(null, f.saved.get('snapshot')), []);
  assert.equal((await f.cycle()).assigned, 0);
  const discover = github.searchRelevantPullRequests;
  github.searchRelevantPullRequests = async () => { throw new Error('offline'); };
  await refresh.refresh();
  assert.equal(f.saved.get('dashboard').groups.waitingOther.length, 1);
  assert.equal((await f.cycle()).assigned, 0);
  github.searchRelevantPullRequests = discover;
  f.facts.reviewDecision = 'APPROVED';
  f.facts.reviewDecisions = [{ author: 'reviewer', state: 'APPROVED', reviewedHeadRefOid: '0'.repeat(40) }];
  await refresh.refresh();
  assert.equal((await f.cycle()).assigned, 0);
  f.facts.reviewDecisions[0].reviewedHeadRefOid = f.item.headRefOid;
  await refresh.refresh();
  assert.equal((await f.cycle()).assigned, 1);
  assert.equal(f.assignments[1].assigneeLogin, 'qa');
  await refresh.refresh();
  assert.equal((await f.cycle()).already, 1);
  assert.equal(f.assignments.length, 2);
  f.facts.headRefOid = '9'.repeat(40);
  await refresh.refresh();
  assert.deepEqual(f.saved.get('snapshot').items, []);
});

for (const [name, mutate] of [
  ['internal review merely submitted', f => { f.root.status = 'working'; }],
  ['unrelated publication', f => { f.delivery.workItemId = 'other'; }],
  ['outdated completion', f => { f.box.sourceBinding = { ...f.box.sourceBinding, headRefOid: 'b'.repeat(40) }; }],
  ['missing publication evidence', f => { f.box.intent.evidence.pop(); }],
  ['returned to developer', f => { f.box.intent.type = 'handoff'; }],
  ['new changes requested', f => { f.facts.reviewDecisions[0].reviewedHeadRefOid = f.item.headRefOid; }],
  ['manual assignment', f => { f.facts.assignees = ['other']; }],
  ['disabled handoff', f => { f.config.githubActions.assignAfterAutomaticReview = false; }],
]) test(`repaired PR cannot start UI or assign with ${name}`, async () => {
  const f = reviewedRepair(); mutate(f);
  const result = await f.cycle();
  assert.equal(result.pending, 0);
  assert.equal(f.assignments.length, 0);
  assert.equal([...f.saved.keys()].some(key => key.startsWith('ui-request-')), false);
});

test('completed current own-PR work returns to the original reviewer and survives restart without duplicate assignment', async () => {
  const f = fixture();
  assert.equal((await f.service.runCycle()).assigned, 1);
  assert.equal(f.assignments[0].assigneeLogin, 'reviewer');
  assert.equal(f.assignments[0].expectedHeadOid, f.item.headRefOid);
  assert.equal(f.assignments[0].expectedAssigneeLogin, 'me');
  await new AutomaticOwnPrHandoff(f.ports).runCycle();
  assert.equal(f.assignments.length, 1);
});

test('a repaired PR requiring UI tests cannot be sent back before this version passes', async () => {
  const f = fixture();
  f.config.workCoordination.policy.issueDeliveryByRepository = { 'acme/repo': { requiredChecks: ['ui'] } };
  for (const result of [null, { status: 'passed', headOid: 'f'.repeat(40) }, { status: 'failed', headOid: f.item.headRefOid }]) {
    const service = new AutomaticOwnPrHandoff({ ...f.ports, uiTest: async () => result });
    assert.equal((await service.runCycle()).pending, 1);
    assert.equal(f.assignments.length, 0);
  }
  const service = new AutomaticOwnPrHandoff({ ...f.ports, uiTest: async target => ({ status: 'passed', headOid: target.headOid }) });
  assert.equal((await service.runCycle()).assigned, 1);
  assert.equal(f.assignments[0].assigneeLogin, 'reviewer');
});

test('only a human approval on the current Head moves the PR from reviewer to QA', async () => {
  const f = fixture(); await f.service.runCycle();
  f.item.reviewDecision = f.facts.reviewDecision = 'APPROVED';
  f.facts.reviewDecisions = [{ author: 'reviewer', state: 'APPROVED', reviewedHeadRefOid: '0'.repeat(40) }];
  await f.service.runCycle(); assert.equal(f.assignments.length, 1);
  f.facts.reviewDecisions[0].reviewedHeadRefOid = f.item.headRefOid;
  assert.equal((await f.service.runCycle()).assigned, 1);
  assert.equal(f.assignments[1].assigneeLogin, 'qa');
  assert.equal(f.assignments[1].expectedAssigneeLogin, 'reviewer');
});

for (const [name, mutate] of [
  ['other author', f => { f.facts.author = 'other'; }],
  ['changed Head', f => { f.facts.headRefOid = '9'.repeat(40); }],
  ['paused work', f => { f.root.status = 'paused'; }],
  ['closed PR', f => { f.facts.state = 'closed'; }],
  ['draft PR', f => { f.facts.isDraft = true; }],
  ['manual assignment', f => { f.facts.assignees = ['someone-else']; }],
  ['automation disabled', f => { f.config.githubActions.automaticOwnPrRepair = false; }],
]) {
  test(`own-PR handoff preserves ${name}`, async () => {
    const f = fixture(); mutate(f); await f.service.runCycle(); assert.equal(f.assignments.length, 0);
  });
}

test('a lost assignment acknowledgement is reconciled by reading the existing assignee', async () => {
  const f = fixture();
  f.ports.assignee.assignAssignee = async request => { f.assignments.push(request); f.facts.assignees = [request.assigneeLogin]; throw new Error('ACK lost'); };
  await f.service.runCycle();
  const result = await new AutomaticOwnPrHandoff(f.ports).runCycle();
  assert.equal(f.assignments.length, 1);
  assert.equal(result.already, 1);
});

for (const [name, mutate] of [
  ['no verify receipt', f => { f.root.decisionContext = null; }],
  ['failed verify', f => { f.job.status = 'failed'; }],
  ['old Head verify', f => { f.job.inputBinding = { ...f.binding, headRefOid: '9'.repeat(40) }; }],
  ['inspection only', f => { f.job.operation = 'inspect'; }],
  ['different job receipt', f => { f.job.proposalId = 'other'; }],
]) test(`completed work with ${name} does not hand off`, async () => {
  const f = fixture(); mutate(f); await f.service.runCycle(); assert.equal(f.assignments.length, 0);
});

test('approval revoked during QA preparation stops transfer', async () => {
  const f = fixture(); f.facts.reviewDecision = 'APPROVED';
  f.facts.reviewDecisions = [{ author: 'reviewer', state: 'APPROVED', reviewedHeadRefOid: f.item.headRefOid }];
  let reads = 0;
  f.ports.github.readOwnPullRequestHandoff = async () => { reads++; return { ...structuredClone(f.facts), ...(reads > 1 ? { reviewDecision: 'CHANGES_REQUESTED' } : {}) }; };
  await f.service.runCycle(); assert.equal(f.assignments.length, 0);
});

test('history scanning advances one page per cycle and resets a stale cursor', async () => {
  const f = fixture(); const queries = [];
  f.ports.ledger.listItems = async query => {
    queries.push(query);
    if (query.cursor === 'old-page') throw Object.assign(new Error('cursor changed'), { code: 'WORK_LEDGER_CURSOR_INVALID' });
    return { items: [], nextCursor: queries.length === 1 ? 'old-page' : null };
  };
  await f.service.runCycle(); assert.equal(queries.length, 1);
  await f.service.runCycle(); assert.equal(queries.length, 3);
  assert.equal(queries[1].cursor, 'old-page'); assert.equal(queries[2].cursor, undefined);
});

test('configuration change during preparation preserves current assignment', async () => {
  const f = fixture();
  f.ports.github.readOwnPullRequestHandoff = async () => { f.config.githubActions.automaticOwnPrRepair = false; return structuredClone(f.facts); };
  await f.service.runCycle(); assert.equal(f.assignments.length, 0);
});

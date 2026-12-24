import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createCiRepairEvidence } from '../src/domain/ci-repair-evidence.js';
import { jenkinsBuildMaterialDigest } from '../src/domain/jenkins-build-material.js';
import { CodeJobCiMaterialReader } from '../src/services/code-job-ci-material-reader.js';
import { beginCodeExecutionSession, createCodeExecutionContext } from '../src/lib/code-execution-context.js';
import { createCodeExecutionWatchdog, startCodeExecutionTurn, closeCodeExecutionWatchdog,
  codeExecutionWatchdogSignal } from '../src/lib/code-execution-watchdog.js';

const sha = value => createHash('sha256').update(value, 'utf8').digest('hex');
function fixture(text = 'header\nfirst real error in the middle\nfooter\n') {
  const head = 'a'.repeat(40), branch = 'feature/fix', repository = 'acme/repo';
  const binding = { schemaVersion: 2, kind: 'pull_request', repository, pullRequestNumber: 42,
    rootItemId: `work-item-${'1'.repeat(64)}`, workKey: `pr-work-${'2'.repeat(64)}`, inputRevision: 1,
    headRevision: 1, headRefOid: head, eventId: `workflow-event-${'3'.repeat(64)}`,
    eventDigest: '3'.repeat(64), inputDigest: '4'.repeat(64), gitTarget: { schemaVersion: 1, provider: 'github',
      sourceAccountId: 'owner', baseRepository: repository, baseRefName: 'main', baseRefOid: 'b'.repeat(40),
      headRepository: repository, headRefName: branch, headRefOid: head } };
  const checkout = { source: 'console_header_and_git_reset', sha: head, branch, resetPrefix: head.slice(0, 11),
    matched: true, changedAfterTestStart: false };
  const payload = { repository, headRefOid: head, buildUrl: 'http://jenkins.example/job/QuickTest/123/', buildNumber: 123,
    checkout, building: false, result: 'FAILURE', console: text };
  const materialDigest = jenkinsBuildMaterialDigest(payload);
  const report = { schemaVersion: 1, check: 'QuickTest.cn', repository, headRefOid: head, buildUrl: payload.buildUrl,
    buildNumber: 123, checkout, state: 'available', result: 'FAILURE', materialDigest,
    failures: [], failuresTruncated: false, consoleHasReplacementCharacters: true, untrustedEvidence: true };
  const evidence = () => createCiRepairEvidence({ schemaVersion: 1, repository, number: 42, headRefOid: head,
    headRefName: branch, checks: [{ kind: 'status_context', name: report.check, url: report.buildUrl, conclusion: 'FAILURE' }],
    diagnostics: [report] });
  const job = { jobId: 'code-job-ci-fixture', grant: { repository, inputBinding: binding, allowedActions: ['read_text', 'complete'],
    executionSource: { kind: 'ci_repair', inputBinding: structuredClone(binding), ciEvidence: evidence() } } };
  let transform = value => value, revoked = false;
  const calls = { verify: 0, fetch: 0 };
  const materialSource = { async readMaterial(request, { signal }) {
    signal?.throwIfAborted(); calls.fetch++;
    assert.deepEqual(request, { repository, headRefOid: head, headRefName: branch,
      buildUrl: payload.buildUrl, materialDigest });
    return transform({ ...payload, headRefName: branch, content: text, materialDigest, bytes: Buffer.byteLength(text), sha256: sha(text) });
  } };
  const reader = new CodeJobCiMaterialReader({ materialSource });
  const open = () => reader.open({ job, verifyCurrent: async signal => {
    signal?.throwIfAborted(); calls.verify++;
    if (revoked) throw Object.assign(new Error('revoked'), { code: 'INVALID_CODE_JOB_AUTHORITY' });
  } });
  return { job, report, evidence, open, calls, materialSource, path: `ci-log:${materialDigest}`, materialDigest,
    transform: value => { transform = value; }, revoke: () => { revoked = true; } };
}

function inspectionFixture() {
  const f = fixture();
  Object.assign(f.job.grant, { operation: 'inspect', requestedBy: { roleId: 'developer', workItemId: 'work-ci' }, executionSource: null });
  let permitted = true, jobActive = true, verify = async () => permitted;
  let capture = async () => ({ inputBinding: f.job.grant.inputBinding, ciEvidence: f.evidence() });
  const reader = new CodeJobCiMaterialReader({ materialSource: f.materialSource, inspectionContextSource: {
    async read(request, options) { f.calls.capture = (f.calls.capture ?? 0) + 1; return capture(request, options); },
    async verify(request, options) { return verify(request, options); } } });
  return { ...f, openInspection: options => reader.openInspection({ job: f.job, verifyCurrent: async signal => {
    signal?.throwIfAborted(); f.calls.verify++;
    if (!jobActive) throw Object.assign(new Error('Job no longer active'), { code: 'INVALID_CODE_JOB_AUTHORITY' }); } }, options),
    revokeInspection: () => { permitted = false; }, revokeJob: () => { jobActive = false; },
    capture: fn => { capture = fn; }, verifyContext: fn => { verify = fn; } };
}

test('host inspection catalog retains the original read-only grant and rechecks context on every page', async () => {
  const f = inspectionFixture(), original = structuredClone(f.job.grant), scope = await f.openInspection();
  assert.equal(scope.state().provenance, 'host_verified_inspection');
  assert.equal(scope.state().evidenceDigest, f.evidence().contentDigest);
  assert.equal(f.calls.fetch, 0);
  assert.equal((await scope.read({ path: f.path, offset: 0, length: 4 })).text, 'head');
  f.revokeInspection();
  await assert.rejects(scope.verify(), { code: 'CODE_READ_CI_NOT_AUTHORIZED' });
  await assert.rejects(scope.read({ path: f.path, offset: 4, sourceVersion: f.materialDigest }), { code: 'CODE_READ_CI_NOT_AUTHORIZED' });
  assert.equal(scope.state().documents[0].fullyRead, false);
  assert.deepEqual(f.job.grant, original); assert.equal(f.calls.fetch, 1); scope.close();
});

test('inspection capture requires original inspect/read_text authority and an exact full binding', async () => {
  for (const mutate of [job => { job.grant.allowedActions = ['complete']; },
    job => { job.grant.allowedActions.push('write_text'); }, job => { job.grant.repository = 'other/repo'; }]) {
    const f = inspectionFixture(); mutate(f.job);
    await assert.rejects(f.openInspection(), { code: 'CODE_READ_CI_NOT_AUTHORIZED' });
    assert.equal(f.calls.capture ?? 0, 0); assert.equal(f.calls.fetch, 0);
  }
  for (const mutate of [job => { job.grant.operation = 'modify'; },
    job => { job.grant.requestedBy.roleId = 'tester'; }, job => { job.grant.executionSource = {}; }]) {
    const f = inspectionFixture(); mutate(f.job);
    assert.equal(await f.openInspection(), null); assert.equal(f.calls.capture ?? 0, 0);
  }
  const changed = inspectionFixture();
  changed.capture(async () => ({ inputBinding: { ...changed.job.grant.inputBinding,
    gitTarget: { ...changed.job.grant.inputBinding.gitTarget, baseRefOid: 'e'.repeat(40) } }, ciEvidence: changed.evidence() }));
  await assert.rejects(changed.openInspection(), { code: 'CODE_READ_CI_INTEGRITY_FAILED' });
  assert.equal(changed.calls.fetch, 0);
});

test('optional inspection capture is bounded and cancellation interrupts an uncooperative source', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = inspectionFixture(); let captureSignal, entered;
  const started = new Promise(resolve => { entered = resolve; });
  f.capture(async (_request, { signal }) => { captureSignal = signal; entered(); return new Promise(() => {}); });
  const opening = f.openInspection(); await started; t.mock.timers.tick(60000);
  const scope = await opening;
  assert.equal(captureSignal.aborted, true);
  assert.equal(scope.state().limitations[0].code, 'CODE_READ_CI_CONTEXT_UNAVAILABLE');
  assert.equal(scope.state().limitations[0].timedOut, true);
  assert.equal(scope.state().limitations[0].budgetMs, 60000);
  await assert.rejects(scope.read({ path: f.path, offset: 0 }), { code: 'CODE_READ_CI_NOT_AUTHORIZED' });
  assert.equal(f.calls.fetch, 0);
  const cancelled = inspectionFixture(), controller = new AbortController();
  let startedCancel;
  const cancelEntered = new Promise(resolve => { startedCancel = resolve; });
  cancelled.capture(async () => { startedCancel(); return new Promise(() => {}); });
  const pending = cancelled.openInspection({ signal: controller.signal }); await cancelEntered;
  controller.abort(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
  await assert.rejects(pending, { code: 'CANCELLED' });
  assert.equal(cancelled.calls.fetch, 0);
});

test('first capture has its own remote budget and bounded stage observations without extending page control checks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = inspectionFixture(); let entered, finish;
  const started = new Promise(resolve => { entered = resolve; });
  f.capture(async (_request, { signal, observe }) => {
    observe({ stage: 'local_before', state: 'completed', elapsedMs: 700 });
    observe({ stage: 'ci_capture', state: 'started', elapsedMs: 0 });
    observe({ stage: 'private-error-details', state: 'started', elapsedMs: 0 });
    entered(); await new Promise(resolve => { finish = resolve; }); signal.throwIfAborted();
    observe({ stage: 'ci_capture', state: 'completed', elapsedMs: 11000 });
    return { inputBinding: f.job.grant.inputBinding, ciEvidence: f.evidence() };
  });
  const pending = f.openInspection(); await started; t.mock.timers.tick(11000); finish();
  const scope = await pending;
  assert.equal(scope.state().capture.budgetMs, 60000);
  assert.deepEqual(scope.state().capture.stages.map(x => x.stage), ['local_before', 'ci_capture', 'ci_capture']);
  scope.state().capture.stages.length = 0;
  assert.equal(scope.state().capture.stages.length, 3); scope.close();
});

test('optional context verification has a deadline and final job revocation cannot return cached pages', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = inspectionFixture(), scope = await f.openInspection();
  await scope.read({ path: f.path, offset: 0, length: 4 });
  let entered, signal;
  const started = new Promise(resolve => { entered = resolve; });
  f.verifyContext(async (_request, options) => { signal = options.signal; entered(); return new Promise(() => {}); });
  const pending = scope.read({ path: f.path, offset: 4, sourceVersion: f.materialDigest });
  await started; t.mock.timers.tick(5000);
  await assert.rejects(pending, { code: 'CODE_READ_CI_CONTEXT_UNAVAILABLE' });
  assert.equal(signal.aborted, true); assert.equal(f.calls.fetch, 1);
  f.verifyContext(async () => { f.revokeJob(); return true; });
  await assert.rejects(scope.read({ path: f.path, offset: 4, sourceVersion: f.materialDigest }), { code: 'INVALID_CODE_JOB_AUTHORITY' });
  assert.equal(scope.state().documents[0].fullyRead, false); scope.close();
});

test('complete CI text is paged independently of workspace proof with fresh authorization on each page', async () => {
  const text = 'head\n' + '\u6d4b\u8bd5\ud83d\ude00'.repeat(10000) + '\nfirst real error\nfooter';
  const f = fixture(text), scope = f.open();
  assert.equal(scope.state().documents[0].fetched, false);
  assert.equal(f.calls.fetch, 0, 'listing sources never starts a network read');
  let offset = 0, result = '';
  do {
    const page = await scope.read({ path: f.path, offset, length: 499,
      ...(offset ? { sourceVersion: f.materialDigest } : {}) });
    assert.equal(page.readOnly, true); assert.equal(page.sourceKind, 'ci_log');
    assert.equal(page.consoleHasReplacementCharacters, true);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 48 * 1024);
    result += page.text; offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(result, text);
  assert.equal(f.calls.fetch, 1);
  assert.ok(f.calls.verify > 100);
  assert.equal(scope.state().documents[0].fullyRead, true);
  assert.equal(scope.state().coverage, 'requested_documents');
  assert.equal(scope.readIdentity().sha256, sha(text));
  scope.assertComplete(); scope.close();
  await assert.rejects(scope.read({ path: f.path, offset: 0 }), { code: 'CODE_READ_SESSION_REVOKED' });
});

test('unknown CI IDs, invalid cursors and stale versions fail before fetching', async () => {
  const f = fixture(), scope = f.open();
  for (const args of [{ path: `ci-log:${'f'.repeat(64)}`, offset: 0 },
    { path: 'ci-log:../auth.json', offset: 0 }, { path: f.path, offset: -1, sourceVersion: f.materialDigest },
    { path: f.path, offset: 1 }, { path: f.path, offset: 0, sourceVersion: 'f'.repeat(64) }]) {
    await assert.rejects(scope.read(args));
  }
  assert.equal(f.calls.fetch, 0);
  f.revoke(); await assert.rejects(scope.read({ path: f.path, offset: 0 }), { code: 'INVALID_CODE_JOB_AUTHORITY' });
  assert.equal(f.calls.fetch, 0);
});

test('read permission and exact source binding cannot be replaced by an arbitrary digest', () => {
  for (const mutate of [job => { job.grant.allowedActions = ['complete']; },
    job => { job.grant.executionSource.kind = 'review_repair'; },
    job => { job.grant.executionSource.inputBinding.gitTarget.baseRefOid = 'c'.repeat(40); }]) {
    const f = fixture(); mutate(f.job);
    assert.throws(f.open); assert.equal(f.calls.fetch, 0);
  }
});

test('the full material digest is recomputed in addition to the decoded byte SHA', async () => {
  for (const change of [value => ({ ...value, content: 'tampered', bytes: 8, sha256: sha('tampered') }),
    value => ({ ...value, repository: 'other/repo' }), value => ({ ...value, buildNumber: 124 }),
    value => ({ ...value, sha256: 'f'.repeat(64) }), value => ({ ...value, bytes: value.bytes + 1 })]) {
    const f = fixture(); f.transform(change);
    await assert.rejects(f.open().read({ path: f.path, offset: 0 }), { code: 'CODE_READ_CI_INTEGRITY_FAILED' });
  }
});

test('requested partial CI reads retain incomplete coverage and old missing digests remain explicit', async () => {
  const f = fixture(), scope = f.open();
  await scope.read({ path: f.path, offset: 0, length: 5 });
  assert.throws(scope.assertComplete, { code: 'CODE_ARTIFACT_READ_INCOMPLETE' });
  assert.equal(scope.state().documents[0].fullyRead, false);
  delete f.report.materialDigest;
  f.job.grant.executionSource.ciEvidence = f.evidence();
  const old = f.open();
  assert.deepEqual(old.state().documents, []);
  assert.equal(old.state().limitations[0].code, 'CODE_READ_CI_REFERENCE_UNAVAILABLE');
});

test('concurrent CI pages share one snapshot and recheck revocation after fetching', async () => {
  const f = fixture(), scope = f.open();
  await Promise.all([scope.read({ path: f.path, offset: 0, length: 5 }),
    scope.read({ path: f.path, offset: 5, sourceVersion: f.materialDigest })]);
  assert.equal(f.calls.fetch, 1);
  scope.assertComplete();
  const revoked = fixture();
  revoked.transform(value => { revoked.revoke(); return value; });
  await assert.rejects(revoked.open().read({ path: revoked.path, offset: 0 }), { code: 'INVALID_CODE_JOB_AUTHORITY' });
});

test('full serialized CI page envelopes stay bounded for Unicode and JSON expansion', async () => {
  const f = fixture(('\u6d4b\u8bd5\ud83d\ude00\n"\\').repeat(20000)), scope = f.open();
  let offset = 0, text = '';
  do {
    const page = await scope.read({ path: f.path, offset, length: 48000,
      ...(offset ? { sourceVersion: f.materialDigest } : {}) });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 48 * 1024);
    text += page.text; offset = page.nextOffset;
  } while (offset !== null);
  scope.assertComplete();
  assert.equal(sha(text), scope.readIdentity().sha256);
});

test('normal source callbacks refresh watchdog only for fresh bound CI ranges', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(), scope = f.open();
  const watchdog = createCodeExecutionWatchdog({ startupMs: 1000 });
  startCodeExecutionTurn(watchdog);
  const context = createCodeExecutionContext({ readSource: (args, options) => scope.read(args, options),
    sourceReadIdentity: () => scope.readIdentity(), getState: () => scope.state(),
    performAction: () => { throw new Error('CI sources have no actions'); } });
  const tools = beginCodeExecutionSession(context, { watchdog });
  t.after(async () => { closeCodeExecutionWatchdog(watchdog); await tools.close(); scope.close(); });
  t.mock.timers.tick(14 * 60_000);
  await tools.invoke('read_source', { path: f.path, offset: 0, length: 5 });
  t.mock.timers.tick(14 * 60_000);
  assert.equal(codeExecutionWatchdogSignal(watchdog).aborted, false);
  await tools.invoke('read_source', { path: f.path, offset: 5, sourceVersion: f.materialDigest });
  t.mock.timers.tick(14 * 60_000);
  await tools.invoke('read_source', { path: f.path, offset: 5, sourceVersion: f.materialDigest });
  t.mock.timers.tick(60_000);
  assert.equal(codeExecutionWatchdogSignal(watchdog).reason.code, 'STRUCTURED_PROVIDER_IDLE_TIMEOUT');
});

test('closing or cancelling during a fetch cannot return bytes or retain coverage', async () => {
  for (const action of ['close', 'abort']) {
    const f = fixture(), scope = f.open(), controller = new AbortController();
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    f.transform(async value => { entered(); await new Promise(resolve => { release = resolve; }); return value; });
    const pending = scope.read({ path: f.path, offset: 0 }, { signal: controller.signal });
    await started;
    if (action === 'close') scope.close();
    else controller.abort(Object.assign(new Error('fixture abort'), { code: 'FIXTURE_ABORT' }));
    release();
    await assert.rejects(pending, { code: action === 'close' ? 'CODE_READ_SESSION_REVOKED' : 'FIXTURE_ABORT' });
    assert.equal(scope.state().documents[0].fetched, false);
  }
});

test('missing and changed retained builds have explicit bounded errors without private messages', async () => {
  for (const [providerCode, expected] of [['JENKINS_MATERIAL_CHANGED', 'CODE_READ_CI_MATERIAL_CHANGED'],
    ['JENKINS_RESPONSE_TOO_LARGE', 'CODE_READ_CI_TOO_LARGE'], ['UNEXPECTED_PRIVATE', 'CODE_READ_CI_UNAVAILABLE']]) {
    const f = fixture(); f.transform(() => { throw Object.assign(new Error('private build detail'), { code: providerCode }); });
    await assert.rejects(f.open().read({ path: f.path, offset: 0 }), error => error.code === expected && !error.message.includes('private'));
  }
});

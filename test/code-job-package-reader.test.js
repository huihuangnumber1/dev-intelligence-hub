import assert from 'node:assert/strict';
import test from 'node:test';
import { createChangePackage } from '../src/domain/change-package-contract.js';
import { CodeJobPackageReader } from '../src/services/code-job-package-reader.js';
import { createCodeExecutionContext } from '../src/lib/code-execution-context.js';
import { createCodeJobExecutionMcp } from '../src/adapters/code-job-execution-mcp.js';

const clone = structuredClone;
const sha = character => character.repeat(64);

function inputBinding() {
  return { schemaVersion: 2, kind: 'pull_request', repository: 'acme/repo', pullRequestNumber: 42,
    rootItemId: `work-item-${sha('1')}`, workKey: `pr-work-${sha('2')}`, inputRevision: 1,
    headRevision: 1, headRefOid: 'a'.repeat(40), eventId: `workflow-event-${sha('3')}`,
    eventDigest: sha('3'), inputDigest: sha('4'), gitTarget: { schemaVersion: 1, provider: 'github',
      sourceAccountId: 'owner', baseRepository: 'acme/repo', baseRefName: 'main', baseRefOid: 'b'.repeat(40),
      headRepository: 'acme/repo', headRefName: 'fix', headRefOid: 'a'.repeat(40) } };
}

function fixture(content = 'const value = 42;\n', { excludePaths = [], filePath = 'src/answer.js' } = {}) {
  const evidence = kind => ({ path: `old-job/test-action/${kind}.json`, sha256: sha('c'), bytes: 12 });
  const produced = createChangePackage({ job: { id: 'code-job-old', revision: 7, recordDigest: sha('a') },
    proposal: { id: 'proposal-old', contentDigest: sha('b') }, grant: { digest: sha('c') },
    workspace: { id: 'workspace-1', sourceRevision: sha('a'), workspaceRevision: sha('b') },
    passedProfiles: [{ id: 'node-tests', configDigest: sha('c'), workspaceRevision: sha('b'),
      actionId: 'test-action', attemptNumber: 1, imageId: 'sha256:node-test-image',
      artifacts: { output: evidence('output'), stdout: evidence('stdout'), stderr: evidence('stderr') } }],
    created: [{ path: filePath, content: Buffer.isBuffer(content) ? content : Buffer.from(content) }], modified: [], deleted: [] });
  const manifest = clone(produced.manifest);
  const currentJob = { jobId: 'code-job-new', grant: { inputBinding: inputBinding(), allowedActions: ['read_text', 'complete'], workspaceId: 'workspace-1' } };
  const detail = { job: { jobId: 'code-job-old', status: 'completed', inputBinding: inputBinding(),
    grantDigest: sha('c'), proposalId: 'proposal-old', proposalContentDigest: sha('b'), workspaceId: 'workspace-1' },
    changePackage: { status: 'ready', receipt: { packageId: manifest.packageId, packageDigest: manifest.packageDigest } } };
  const calls = { verify: 0, manifest: 0, detail: 0, body: 0 };
  let revoked = false, readBody = null, failVerify = null;
  const reader = new CodeJobPackageReader({ packageReader: {
    get: async () => { calls.manifest++; return manifest; },
    readFile: async () => { calls.body++; return readBody ? readBody() : Buffer.from(produced.blobs.find(blob => blob.sha256 === manifest.changes.created[0].blob.sha256).content); },
  }, codeJobReader: { getDetail: async () => { calls.detail++; return detail; } },
  workspaceAuthority: { workspaces: [{ id: 'workspace-1', excludePaths }] } });
  const open = () => reader.open({ job: currentJob, verifyCurrent: async signal => {
    calls.verify++;
    if (failVerify?.(calls.verify)) throw Object.assign(new Error('Temporary authority failure'), { code: 'INVALID_CODE_JOB_AUTHORITY' });
    signal?.throwIfAborted();
    if (revoked) throw Object.assign(new Error('Revoked'), { code: 'INVALID_CODE_JOB_AUTHORITY' });
  } });
  return { manifest, detail, currentJob, calls, open, revoke: () => { revoked = true; }, setBody: value => { readBody = value; },
    setVerifyFailure: value => { failVerify = value; } };
}

async function allPages(scope, packageId, document, path, length = 97) {
  let offset = 0, sourceVersion, result = '';
  do {
    const page = await scope.read({ packageId, document, ...(path ? { path } : {}), offset, length,
      ...(sourceVersion ? { sourceVersion } : {}) });
    sourceVersion = page.sourceVersion;
    result += page.text;
    offset = page.nextOffset;
  } while (offset !== null);
  return result;
}

test('a bound package exposes complete manifest and sealed files with independent read coverage', async () => {
  const content = '\u6d4b\u8bd5\ud83d\ude00'.repeat(15_000);
  const f = fixture(content), scope = f.open();
  const manifest = JSON.parse(await allPages(scope, f.manifest.packageId, 'manifest', null, 512));
  assert.equal(manifest.manifest.packageDigest, f.manifest.packageDigest);
  assert.equal(manifest.historicalInputBinding.rootItemId, f.currentJob.grant.inputBinding.rootItemId);
  scope.assertComplete();
  assert.equal(f.calls.body, 0, 'manifest reads do not load repository file bodies');
  await scope.read({ packageId: f.manifest.packageId, document: 'file', path: 'src/answer.js', offset: 0, length: 10 });
  assert.throws(() => scope.assertComplete(), { code: 'CODE_ARTIFACT_READ_INCOMPLETE' });
  assert.equal(await allPages(scope, f.manifest.packageId, 'file', 'src/answer.js', 24_000), content);
  scope.assertComplete();
  assert.ok(scope.state().documents.every(document => document.fullyRead));
  assert.equal(f.calls.body, 1, 'immutable content is retained only inside this invocation');
  scope.close();
  await assert.rejects(scope.read({ packageId: f.manifest.packageId, document: 'manifest', offset: 0 }), { code: 'CODE_PACKAGE_READ_REVOKED' });
});

for (const variant of ['root', 'work-key', 'repository', 'head', 'base', 'account', 'workspace', 'grant',
  'proposal', 'receipt', 'status', 'missing-binding', 'missing-job']) test(`package body stays private when its binding does not match (${variant})`, async () => {
  const f = fixture();
  if (variant === 'root') f.detail.job.inputBinding.rootItemId = `work-item-${sha('8')}`;
  if (variant === 'work-key') f.detail.job.inputBinding.workKey = `pr-work-${sha('8')}`;
  if (variant === 'repository') {
    f.detail.job.inputBinding.repository = 'other/repo';
    f.detail.job.inputBinding.gitTarget.baseRepository = 'other/repo';
  }
  if (variant === 'head') {
    f.detail.job.inputBinding.headRefOid = 'e'.repeat(40);
    f.detail.job.inputBinding.gitTarget.headRefOid = 'e'.repeat(40);
  }
  if (variant === 'base') f.detail.job.inputBinding.gitTarget.baseRefOid = 'e'.repeat(40);
  if (variant === 'account') f.detail.job.inputBinding.gitTarget.sourceAccountId = 'other';
  if (variant === 'workspace') f.detail.job.workspaceId = 'other-workspace';
  if (variant === 'grant') f.detail.job.grantDigest = sha('e');
  if (variant === 'proposal') f.detail.job.proposalId = 'another-proposal';
  if (variant === 'receipt') f.detail.changePackage.receipt.packageDigest = sha('e');
  if (variant === 'status') f.detail.job.status = 'failed';
  if (variant === 'missing-binding') delete f.detail.job.inputBinding;
  if (variant === 'missing-job') delete f.detail.job;
  await assert.rejects(f.open().read({ packageId: f.manifest.packageId, document: 'manifest', offset: 0 }), { code: 'CODE_PACKAGE_SOURCE_NOT_ALLOWED' });
  assert.equal(f.calls.body, 0);
});

test('revoked, unsupported and getter-controlled jobs never reach package storage', async () => {
  const f = fixture(), scope = f.open();
  f.revoke();
  await assert.rejects(scope.read({ packageId: f.manifest.packageId, document: 'manifest', offset: 0 }), { code: 'INVALID_CODE_JOB_AUTHORITY' });
  assert.equal(f.calls.manifest, 0);
  const legacy = fixture();
  legacy.currentJob.grant.inputBinding.schemaVersion = 1;
  delete legacy.currentJob.grant.inputBinding.gitTarget;
  assert.throws(legacy.open, { code: 'CODE_PACKAGE_SOURCE_NOT_ALLOWED' });
  legacy.currentJob.grant.inputBinding = inputBinding();
  legacy.currentJob.grant.allowedActions = ['complete'];
  assert.throws(legacy.open, { code: 'CODE_PACKAGE_SOURCE_NOT_ALLOWED' });
  let getters = 0;
  Object.defineProperty(legacy.currentJob, 'grant', { get() { getters++; return {}; } });
  assert.throws(legacy.open, { code: 'CODE_PACKAGE_READ_INVALID' });
  assert.equal(getters, 0);
  assert.equal(legacy.calls.manifest, 0);
});

test('malformed paths and stale pagination cannot read package bodies', async () => {
  const f = fixture(), scope = f.open();
  for (const input of [
    { document: 'file', path: '../outside', offset: 0 },
    { document: 'manifest', path: 'private', offset: 0 },
    { document: 'manifest', offset: 1 },
  ]) await assert.rejects(scope.read({ packageId: f.manifest.packageId, ...input }));
  assert.equal(f.calls.manifest, 0);
  await assert.rejects(scope.read({ packageId: f.manifest.packageId, document: 'file', path: 'src/not-in-package.js', offset: 0 }), { code: 'CODE_PACKAGE_DOCUMENT_NOT_FOUND' });
  await assert.rejects(scope.read({ packageId: f.manifest.packageId, document: 'file', path: 'src/answer.js', offset: 1, sourceVersion: sha('0') }), { code: 'CODE_READ_REVISION_INVALID' });
  assert.equal(f.calls.body, 0);
});

test('corrupt or non-text blobs fail closed without a partial read receipt', async () => {
  const corrupt = fixture();
  corrupt.setBody(() => Buffer.from('changed bytes'));
  const a = corrupt.open();
  await assert.rejects(a.read({ packageId: corrupt.manifest.packageId, document: 'file', path: 'src/answer.js', offset: 0 }), { code: 'CODE_PACKAGE_CONTENT_CORRUPTED' });
  assert.deepEqual(a.state().packages, []);
  const binary = fixture(Buffer.from([0xff, 0xfe]));
  const b = binary.open();
  await assert.rejects(b.read({ packageId: binary.manifest.packageId, document: 'file', path: 'src/answer.js', offset: 0 }), { code: 'CODE_PACKAGE_NON_TEXT_DOCUMENT' });
  assert.deepEqual(b.state().packages, []);
  assert.equal(JSON.parse(await allPages(b, binary.manifest.packageId, 'manifest')).manifest.changes.created[0].blob.bytes, 2);
  b.assertComplete();
});

test('a revoked read during blob I/O cannot expose content and a fresh session must read everything again', async () => {
  const f = fixture();
  f.setBody(() => { f.revoke(); return Buffer.from('const value = 42;\n'); });
  const scope = f.open();
  await assert.rejects(scope.read({ packageId: f.manifest.packageId, document: 'file', path: 'src/answer.js', offset: 0 }), { code: 'INVALID_CODE_JOB_AUTHORITY' });
  assert.deepEqual(scope.state().packages, []);
  const clean = fixture(), first = clean.open();
  await allPages(first, clean.manifest.packageId, 'manifest');
  await allPages(first, clean.manifest.packageId, 'file', 'src/answer.js');
  first.assertComplete(); first.close();
  const second = clean.open();
  await second.read({ packageId: clean.manifest.packageId, document: 'manifest', offset: 0, length: 10 });
  assert.throws(() => second.assertComplete(), { code: 'CODE_ARTIFACT_READ_INCOMPLETE' });
  second.close();
});

test('current configured exclusions reject an older sealed package before metadata or blob exposure', async () => {
  const f = fixture('retained content', { excludePaths: ['src/answer.js'] });
  for (const document of ['manifest', 'file']) {
    await assert.rejects(f.open().read({ packageId: f.manifest.packageId, document,
      ...(document === 'file' ? { path: 'src/answer.js' } : {}), offset: 0 }), { code: 'CODE_PACKAGE_SOURCE_NOT_ALLOWED' });
  }
  assert.equal(f.calls.body, 0);
});

test('a rejected final authority check cannot count an unreturned page as fully read', async () => {
  const f = fixture(), scope = f.open();
  f.setVerifyFailure(count => count === 4);
  await assert.rejects(scope.read({ packageId: f.manifest.packageId, document: 'manifest', offset: 0 }), { code: 'INVALID_CODE_JOB_AUTHORITY' });
  assert.equal(scope.state().documents[0].fullyRead, false);
  assert.throws(() => scope.assertComplete(), { code: 'CODE_ARTIFACT_READ_INCOMPLETE' });
  f.setVerifyFailure(null);
  await allPages(scope, f.manifest.packageId, 'manifest');
  scope.assertComplete();
});

test('bounded internal IDs preserve maximum-length logical paths and reject NUL binary data', async () => {
  const filePath = `${'abc/'.repeat(250)}file.txt`;
  const long = fixture('long path content', { filePath });
  assert.equal(await allPages(long.open(), long.manifest.packageId, 'file', filePath), 'long path content');
  const nul = fixture(Buffer.from([65, 0, 66]));
  await assert.rejects(nul.open().read({ packageId: nul.manifest.packageId, document: 'file', path: 'src/answer.js', offset: 0 }),
    { code: 'CODE_PACKAGE_NON_TEXT_DOCUMENT' });
});

test('normal HTTP MCP entry reads a complete verified package without exposing host files or granting writes', async t => {
  const content = '\u6d4b\u8bd5\ud83d\ude00'.repeat(12_000);
  const f = fixture(content), scope = f.open();
  const endpoint = await createCodeJobExecutionMcp(createCodeExecutionContext({
    performAction: async () => { throw new Error('No action was authorized by package reading'); },
    readSource: async () => { throw new Error('Current workspace was not read'); }, getState: async () => scope.state(),
    readPackage: (args, options) => scope.read(args, options), sourceReadIdentity: () => scope.readIdentity(),
  }));
  t.after(async () => { await endpoint.close(); scope.close(); });
  let id = 0;
  const remote = { read: async args => {
    const response = await fetch(endpoint.url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'read_package', arguments: args } }) });
    const { result } = await response.json();
    if (result.isError) throw Object.assign(new Error(result.content[0].text), { code: result.content[0].text });
    return JSON.parse(result.content[0].text);
  } };
  assert.equal(JSON.parse(await allPages(remote, f.manifest.packageId, 'manifest', null, 1024)).manifest.packageId, f.manifest.packageId);
  assert.equal(await allPages(remote, f.manifest.packageId, 'file', 'src/answer.js', 24_000), content);
  scope.assertComplete();
  await assert.rejects(remote.read({ packageId: f.manifest.packageId, document: 'file', path: '../config.local.json', offset: 0 }),
    { code: 'CODE_EXECUTION_ARGUMENT_INVALID' });
  assert.equal(f.calls.body, 1);
});

test('a missing package ID does not reveal a different failure from an out-of-scope package', async () => {
  const f = fixture();
  const reader = new CodeJobPackageReader({ workspaceAuthority: { workspaces: [{ id: 'workspace-1', excludePaths: [] }] },
    packageReader: { get: async () => { throw Object.assign(new Error('private path'), { code: 'CHANGE_PACKAGE_NOT_FOUND' }); },
      readFile: async () => { throw new Error('Must not read'); } }, codeJobReader: { getDetail: async () => { throw new Error('Must not inspect jobs'); } } });
  const scope = reader.open({ job: f.currentJob, verifyCurrent: async () => {} });
  await assert.rejects(scope.read({ packageId: f.manifest.packageId, document: 'manifest', offset: 0 }),
    { code: 'CODE_PACKAGE_SOURCE_NOT_ALLOWED' });
});

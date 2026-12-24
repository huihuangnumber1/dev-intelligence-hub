import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { createJenkinsRuntime } from '../src/jenkins-runtime.js';
import { projectIdentityDigest } from '../src/lib/project-identity.js';

const projectRoot = path.resolve(import.meta.dirname, '..');
const input = { repository: 'acme/repo', buildUrl: 'http://jenkins.example/job/Test/1/', username: 'fixture-user', password: 'fixture-secret' };
const privateRuntimeDirectory = path.join(os.tmpdir(), 'jenkins-runtime-test', projectIdentityDigest({ projectRoot }));

test('connection verifies the actual Basic-auth build endpoint before persisting a credential', async () => {
  const order = [];
  const runtime = createJenkinsRuntime({ projectRoot, privateRuntimeDirectory,
    connectionStore: { async status() { return { configured: false }; }, async set(value) { order.push('persist'); assert.deepEqual(value, input); return { configured: true, username: value.username }; }, async acquire() {} },
    fetchImpl: async (url, options) => {
      order.push('probe'); assert.equal(url, `${input.buildUrl}api/json`); assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'manual');
      assert.equal(options.headers.Authorization, `Basic ${Buffer.from(`${input.username}:${input.password}`).toString('base64')}`);
      return new Response(JSON.stringify({ number: 1, building: false }));
    },
  });
  assert.equal(Object.isFrozen(runtime.connection), true);
  const result = await runtime.connection.connect(input);
  assert.deepEqual(order, ['probe', 'persist']); assert.equal(result.state, 'available'); assert.ok(!JSON.stringify(result).includes(input.password));
});

test('failed authentication or redirected build never replaces a working stored connection', async () => {
  for (const status of [403, 302]) {
    let saves = 0;
    const runtime = createJenkinsRuntime({ projectRoot, privateRuntimeDirectory,
      connectionStore: { async status() {}, async set() { saves++; }, async acquire() {} },
      fetchImpl: async () => new Response('not an authorized build', { status, headers: { Location: 'http://other.example/' } }),
    });
    await assert.rejects(runtime.connection.connect(input), error => error.statusCode === 400 && !error.message.includes(input.password));
    assert.equal(saves, 0);
  }
});

test('Jenkins is optional when no matching project-private runtime is available', () => {
  assert.equal(createJenkinsRuntime({ projectRoot, privateRuntimeDirectory: null }), null);
  assert.equal(createJenkinsRuntime({ projectRoot, privateRuntimeDirectory: path.join(os.tmpdir(), 'unrelated') }), null);
});

test('normal runtime exposes bound status without console material and retains specialist diagnostics', async () => {
  const head = 'a'.repeat(40), branch = 'fixture-branch';
  let fetches = 0;
  const runtime = createJenkinsRuntime({ projectRoot, privateRuntimeDirectory,
    connectionStore: { async status() {}, async set() { assert.fail('read-only diagnostics must not save credentials'); },
      async acquire(request) { assert.equal(request.repository, input.repository); return { ...input, version: 'fixture' }; } },
    fetchImpl: async (url, options) => {
      fetches++; assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'manual');
      assert.equal(options.headers.Authorization, `Basic ${Buffer.from(`${input.username}:${input.password}`).toString('base64')}`);
      return new Response(url.endsWith('api/json') ? JSON.stringify({ number: 1, building: false, result: 'FAILURE' })
        : `HEAD is now at ${head.slice(0, 11)} fixture\n[INFO] Branch: ${branch}  SHA: ${head}\nfixture CI failure ${input.password}\n`);
    },
  });
  const request = { repository: input.repository, headRefOid: head, headRefName: branch,
    checks: [{ name: 'QuickTest.cn', conclusion: 'FAILURE', url: input.buildUrl }], maximumBytes: 4096 };
  assert.equal(Object.isFrozen(runtime.diagnostics), true);
  const status = await runtime.diagnostics.readStatus(request);
  assert.equal(status.reports[0].state, 'available');
  assert.equal(status.reports[0].checkoutMatched, true);
  assert.equal(status.reports[0].failureDetailsAvailable, true);
  assert.ok(!JSON.stringify(status).includes('fixture CI failure'));
  assert.ok(!JSON.stringify(status).includes(input.password));
  const full = await runtime.diagnostics.read({ ...request, maximumBytes: 12000 });
  assert.match(full.reports[0].failureSummary.text, /fixture CI failure/);
  assert.ok(!full.reports[0].failureSummary.text.includes(input.password));
  assert.equal(fetches, 2);
  const repair = await runtime.diagnostics.readRepairEvidence({ ...request, maximumBytes: 12000 });
  const material = await runtime.diagnostics.readMaterial({ repository: input.repository,
    headRefOid: head, headRefName: branch, buildUrl: input.buildUrl, materialDigest: repair.reports[0].materialDigest });
  assert.match(material.content, /fixture CI failure/);
  assert.ok(!material.content.includes(input.password));
  assert.equal(material.materialDigest, full.reports[0].materialDigest);
  assert.equal(fetches, 4);
});

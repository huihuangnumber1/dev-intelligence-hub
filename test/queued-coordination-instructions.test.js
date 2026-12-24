import assert from 'node:assert/strict';
import test from 'node:test';
import { TaskRunRegistry, TASK_RUN_STATE_KEY } from '../src/services/task-run-registry.js';
import { TASK_RUN_RECEIPT_STATE_KEY } from '../src/services/task-run-execution-receipts.js';
import { createCoordinatorInstructionTargetReader } from '../src/services/work-ledger-run-control.js';

function fixture() {
  const values = new Map();
  const store = { async read(key, fallback) { return structuredClone(values.get(key) ?? fallback); },
    async write(key, value) { values.set(key, structuredClone(value)); } };
  const task = { kind: 'work-item', taskId: 'root-one', roleId: 'orchestrator', revision: 12,
    title: 'Coordinate existing work', subject: 'acme/repo#42' };
  let eligible = true;
  const create = () => new TaskRunRegistry({ store, receiptStore: store,
    settleControl: async () => assert.fail('queued context must not transition work'),
    readInstructionTarget: async ({ taskRevision, roleId }) => eligible && taskRevision === task.revision && roleId === task.roleId ? structuredClone(task) : null });
  return { values, store, task, create, setEligible(value) { eligible = value; } };
}
const instruct = (view, text = 'Complete bound CI console paging is now available') => ({
  runId: view.runId, expectedRevision: view.revision, command: 'instruct', instruction: text });

test('a completed model turn on an eligible root accepts durable revision-bound facts through normal control', async () => {
  const f = fixture(), runs = f.create();
  await runs.run(f.task, async () => 'old decision');
  const beforeReceipts = structuredClone(f.values.get(TASK_RUN_RECEIPT_STATE_KEY));
  const view = await runs.get('work-item', f.task.taskId);
  assert.equal(view.active, false); assert.equal(view.canQueueInstruction, true);
  const result = await runs.control('work-item', f.task.taskId, instruct(view));
  assert.equal(result.instructions[0].taskRevision, 12);
  assert.equal(result.appliedRevision, 0);
  assert.deepEqual(f.values.get(TASK_RUN_RECEIPT_STATE_KEY), beforeReceipts);
  const recovered = f.create();
  const revision = await recovered.readCoordinationInputRevision({ taskId: f.task.taskId, taskRevision: 12 });
  assert.equal(revision, 1);
  assert.equal(await recovered.readCoordinationInputRevision({ taskId: f.task.taskId, taskRevision: 13 }), 0);
  await recovered.run(f.task, async ({ instructions }) => {
    assert.deepEqual(instructions, ['Complete bound CI console paging is now available']); return 'new decision';
  });
  assert.equal(await recovered.readCoordinationInputRevision({ taskId: f.task.taskId, taskRevision: 12 }), revision,
    'consumption must not create another scheduling input');
});

test('queued facts do not cross task revisions while their original audit text remains retained', async () => {
  const f = fixture(), runs = f.create(); await runs.run(f.task, async () => {});
  await runs.control('work-item', f.task.taskId, instruct(await runs.get('work-item', f.task.taskId)));
  f.task.revision++;
  await runs.run(f.task, async ({ instructions }) => assert.deepEqual(instructions, []));
  assert.equal(f.values.get(TASK_RUN_STATE_KEY).records[0].instructions[0].taskRevision, 12);
});

test('stale, terminal, unknown-stop, leased, non-coordinator and legacy targets reject before any settings write', async () => {
  for (const mutate of [f => f.setEligible(false), f => { f.task.roleId = 'developer'; },
    f => { f.task.kind = 'code-job'; }, f => { f.task.leaseId = 'lease-one'; },
    f => { const s = f.values.get(TASK_RUN_RECEIPT_STATE_KEY); s.records[0].stopConfirmed = false; },
    f => { const s = f.values.get(TASK_RUN_RECEIPT_STATE_KEY); s.records[0].phase = 'unknown'; s.records[0].finishedAt = null; }]) {
    const f = fixture(), runs = f.create(); await runs.run(f.task, async () => {});
    const view = await runs.get('work-item', f.task.taskId);
    mutate(f);
    await assert.rejects(f.create().control('work-item', 'root-one', instruct(view)));
    assert.equal(f.values.has(TASK_RUN_STATE_KEY), false);
  }
  const f = fixture(), runs = f.create(); await runs.run(f.task, async () => {});
  const view = await runs.get('work-item', f.task.taskId);
  await assert.rejects(runs.control('work-item', f.task.taskId, { ...instruct(view), expectedRevision: 99 }), { code: 'TASK_RUN_CONFLICT' });
  const legacy = new TaskRunRegistry({ store: f.store, receiptStore: f.store, settleControl: async () => {} });
  await assert.rejects(legacy.control('work-item', f.task.taskId, instruct(view)));
  assert.equal(f.values.has(TASK_RUN_STATE_KEY), false);
});

test('queued facts are ordered once within the existing priority class', async () => {
  const f = fixture(), runs = f.create(); await runs.run(f.task, async () => {});
  await runs.control('work-item', f.task.taskId, instruct(await runs.get('work-item', f.task.taskId)));
  const other = { itemId: 'other', revision: 1 }, root = { itemId: f.task.taskId, revision: 12 };
  assert.deepEqual(await runs.order([other, root], 'work-item', 'itemId'), [root, other]);
  await runs.run(f.task, async () => {});
  assert.deepEqual(await runs.order([other, root], 'work-item', 'itemId'), [other, root]);
});

test('stopped-run recovery uses the same public snapshot and a newly queued instruction fences its old snapshot', async () => {
  const f = fixture(), runs = f.create(); await runs.run(f.task, async () => {});
  const view = await runs.get('work-item', f.task.taskId);
  let called = 0;
  assert.deepEqual(await runs.withStoppedRuns([view], () => { called++; return 'safe recovery'; }),
    { executed: true, result: 'safe recovery' });
  await runs.control('work-item', f.task.taskId, instruct(view));
  assert.deepEqual(await runs.withStoppedRuns([view], () => { called++; }), { executed: false });
  assert.equal(called, 1);
});

test('the production target reader admits only a current idle coordinator root and performs no transitions', async () => {
  const root = { itemId: 'root', revision: 12, currentTarget: { type: 'role', id: 'orchestrator' },
    graph: { parentItemId: null }, status: 'queued', sourceQuarantine: null, ownerId: null,
    leaseId: null, leaseUntil: null, activeIntentId: null, event: { payload: { title: 'Coordinate PR' }, subject: { id: 'acme/repo#42' } } };
  let item = structuredClone(root), reads = 0;
  const read = createCoordinatorInstructionTargetReader({ ledger: { async readItemForReconciliation(input) {
    reads++; assert.deepEqual(input, { itemId: 'root' }); return structuredClone(item);
  } } });
  const input = { taskId: 'root', taskRevision: 12, roleId: 'orchestrator' };
  assert.equal((await read(input)).revision, 12);
  for (const mutate of [x => { x.status = 'completed'; }, x => { x.status = 'blocked'; }, x => { x.status = 'paused'; },
    x => { x.revision++; }, x => { x.graph.parentItemId = 'parent'; }, x => { x.activeIntentId = 'intent'; },
    x => { x.leaseId = 'lease'; }, x => { x.ownerId = 'owner'; }, x => { x.leaseUntil = 'future'; },
    x => { x.sourceQuarantine = {}; }, x => { x.currentTarget.id = 'developer'; }]) {
    item = structuredClone(root); mutate(item); assert.equal(await read(input), null);
  }
  const before = reads;
  assert.equal(await read({ ...input, roleId: 'developer' }), null);
  assert.equal(reads, before, 'non-coordinator calls fail before reading the ledger');
});

test('legacy paused instruction storage does not acquire the new receipt or ledger dependencies', async () => {
  const f = fixture(), runs = f.create(); await runs.run(f.task, async () => {});
  const saved = await runs.control('work-item', f.task.taskId, instruct(await runs.get('work-item', f.task.taskId)));
  const record = f.values.get(TASK_RUN_STATE_KEY).records[0];
  record.mode = 'paused'; record.phase = 'paused'; record.appliedRevision = record.revision;
  const old = new TaskRunRegistry({ store: f.store, settleControl: async () => {},
    receiptStore: { async read() { assert.fail('paused control must not read execution receipts'); }, async write() {} },
    readInstructionTarget: async () => assert.fail('paused control must not read the ledger') });
  const result = await old.control('work-item', f.task.taskId, instruct(saved, 'Keep the paused workflow'));
  assert.equal(result.phase, 'paused');
  assert.equal(result.instructions.at(-1).text, 'Keep the paused workflow');
});

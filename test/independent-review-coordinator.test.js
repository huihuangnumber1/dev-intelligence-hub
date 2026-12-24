import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, link, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { IndependentReviewCoordinator } from "../src/services/independent-review-coordinator.js";
import { independentReviewBinding, independentReviewSizeFloor } from "../src/domain/independent-review-contract.js";
import { NativeIndependentReviewStore } from "../src/adapters/native-independent-review-store.js";

const input = {
  model: "gpt-6.1-sol", reasoningEffort: "high", sourceDigest: "f".repeat(64),
  target: { pullRequestNumber: 42, feedbackSnapshot: { taskId: "review-task", materialDigest: "c".repeat(64) },
    gitTarget: { schemaVersion: 1, provider: "github", sourceAccountId: "owner", baseRepository: "owner/repo",
      baseRefName: "main", baseRefOid: "a".repeat(40), headRepository: "owner/repo", headRefName: "fix", headRefOid: "b".repeat(40) } },
};
const result = { schemaVersion: 1, summary: "Reviewed current pinned evidence", findings: [], limitations: ["No business tests executed"] };
const output = ({ binding, perspective }) => ({ text: JSON.stringify(result), threadId: `thread-${perspective}`,
  bindingDigest: binding.bindingDigest, sourceDigest: binding.sourceDigest, readComplete: true, processStopped: true });

test("the host size floor establishes T3 without treating unclassified small changes as T1", () => {
  const manifest = { repository: input.target.gitTarget.baseRepository, pullRequestNumber: 42,
    head: input.target.gitTarget.headRefOid, base: input.target.gitTarget.baseRefOid,
    changedFiles: 1, files: [{ path: "src/main.cpp", additions: 200, deletions: 0 }] };
  assert.equal(independentReviewSizeFloor(manifest, input.target).tier, "T3");
  assert.equal(independentReviewSizeFloor({ ...manifest, files: [{ ...manifest.files[0], additions: 10 }] }, input.target), null);
  assert.equal(independentReviewSizeFloor({ ...manifest, files: [{ ...manifest.files[0], path: "docs/readme.md" }] }, input.target), null);
  assert.throws(() => independentReviewSizeFloor({ ...manifest, head: "d".repeat(40) }, input.target));
});

async function fixture(t, runReviewer = output) {
  const root = await mkdtemp(path.join(tmpdir(), "host-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new NativeIndependentReviewStore({ root });
  return { root, store, coordinator: new IndependentReviewCoordinator({ store, runReviewer }) };
}

test("three distinct host roots checkpoint before the aggregate decision and survive restarts", async t => {
  const calls = [];
  const f = await fixture(t, async request => { calls.push(request); return output(request); });
  for (let count = 1; count <= 3; count += 1) {
    const coordinator = new IndependentReviewCoordinator({ store: new NativeIndependentReviewStore({ root: f.root }),
      runReviewer: async request => { calls.push(request); return output(request); } });
    assert.equal((await coordinator.advance(input)).completed, count);
  }
  const bundle = await f.coordinator.advance(input);
  assert.equal(bundle.ready, true);
  assert.equal(bundle.receipts.length, 3);
  assert.equal(new Set(bundle.receipts.map(x => x.threadId)).size, 3);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(x => x.binding.model === input.model && x.binding.reasoningEffort === input.reasoningEffort));
  assert.deepEqual(await f.coordinator.advance(input), bundle);
});

test("invalid authority, incomplete reading, unsettled processes and forged decisions never become receipts", async t => {
  let calls = 0;
  const f = await fixture(t, request => { calls += 1; return output(request); });
  const missingBinding = structuredClone(input); delete missingBinding.target.feedbackSnapshot;
  await assert.rejects(f.coordinator.advance(missingBinding));
  assert.equal(calls, 0);
  for (const change of [{ readComplete: false }, { processStopped: false }, { bindingDigest: "d".repeat(64) },
    { text: JSON.stringify({ ...result, intent: { type: "propose_github_review" } }) }]) {
    const bad = new IndependentReviewCoordinator({ store: f.store, runReviewer: request => ({ ...output(request), ...change }) });
    await assert.rejects(bad.advance(input));
  }
  assert.equal((await f.coordinator.advance(input)).completed, 1);
});

test("partial failure preserves completed reviewers and a changed material starts an isolated batch", async t => {
  const f = await fixture(t);
  await f.coordinator.advance(input);
  const failed = new IndependentReviewCoordinator({ store: f.store, runReviewer: () => { throw new Error("transport failed"); } });
  await assert.rejects(failed.advance(input), /transport failed/u);
  assert.equal((await f.coordinator.advance(input)).completed, 2);
  const changed = structuredClone(input); changed.target.feedbackSnapshot.materialDigest = "e".repeat(64);
  assert.equal((await f.coordinator.advance(changed)).completed, 1);
  const changedBody = { ...input, sourceDigest: "a".repeat(64) };
  assert.equal((await f.coordinator.advance(changedBody)).completed, 1);
  assert.equal((await f.coordinator.advance(input)).completed, 3);
});

test("a cancelled reviewer does not write a success and repeated thread identities are rejected", async t => {
  const controller = new AbortController();
  const f = await fixture(t, request => { controller.abort(); return output(request); });
  await assert.rejects(f.coordinator.advance(input, { signal: controller.signal }));
  const sameThread = new IndependentReviewCoordinator({ store: f.store, runReviewer: request => ({ ...output(request), threadId: "same-thread" }) });
  assert.equal((await sameThread.advance(input)).completed, 1);
  await assert.rejects(sameThread.advance(input), { code: "NATIVE_INDEPENDENT_REVIEW_INVALID" });
});

test("a retained receipt cannot be adopted as an independent view after the main session mapping changes", async t => {
  let calls = 0;
  const f = await fixture(t, request => { calls += 1; return output(request); });
  await f.coordinator.advance(input);
  const restarted = new IndependentReviewCoordinator({ store: new NativeIndependentReviewStore({ root: f.root }),
    runReviewer: () => assert.fail("aliased history must fail before another reviewer starts") });
  await assert.rejects(restarted.advance(input, { excludedThreadIds: ["thread-correctness-state"] }),
    { code: "NATIVE_INDEPENDENT_REVIEW_INVALID" });
  assert.equal(calls, 1);
});

test("corrupt, hard-linked and contradictory receipts fail closed across restarts", async t => {
  const f = await fixture(t);
  const binding = independentReviewBinding(input);
  const key = `review-${binding.bindingDigest}-correctness-state`;
  const file = path.join(f.root, `${key}.json`);
  await writeFile(file, "{partial");
  await assert.rejects(f.coordinator.advance(input), { code: "NATIVE_INDEPENDENT_REVIEW_STORE_INVALID" });
  await writeFile(file, "null");
  await assert.rejects(f.coordinator.advance(input), { code: "NATIVE_INDEPENDENT_REVIEW_STORE_INVALID" });
  await rm(file);
  await f.coordinator.advance(input);
  const value = await f.store.read(key);
  await assert.rejects(f.store.write(key, { ...value, threadId: "another-thread" }), { code: "NATIVE_INDEPENDENT_REVIEW_STORE_INVALID" });
  await link(file, path.join(f.root, "outside-copy"));
  await assert.rejects(f.coordinator.advance(input), { code: "NATIVE_INDEPENDENT_REVIEW_STORE_INVALID" });
});

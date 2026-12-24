import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { uiTarget } from "../src/adapters/candidate-ui-tests.js";
import { octUiInventory, verifiedOctCases } from "../src/adapters/oct-ui-inventory.js";
import { reusableCase } from "../src/domain/oct-ui-cases.js";
import { canonicalJsonDigest } from "../src/lib/canonical-json-digest.js";
import { StateStore } from "../src/lib/state-store.js";
import { installation } from "../test-support/oct-host.js";

const repository = installation.repository;
const head = "a".repeat(40);
const scene = { name: "Private case", tab: "Analysis", expect: [{ kind: "ButtonControl", name: "Private control", enabled: true }] };

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "oct-ui-catalog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new StateStore(dir);
  async function save(number, change = () => {}, overrides = {}) {
    const requestId = randomUUID();
    const target = uiTarget({ repository, headOid: head, pullRequest: number, ...overrides }, installation);
    const key = canonicalJsonDigest(target);
    const request = { requestId, target };
    const progress = { requestId, state: "passed", updatedAt: new Date(1700000000000 + number * 1000).toISOString() };
    const buildSha256 = "1".repeat(64);
    const result = { requestId, headOid: target.headOid, status: "passed", buildSha256, evidenceSha256: "2".repeat(64),
      runtime: { region: "USA", kind: "qt-desktop", head: target.headOid, exe: "E:/private/VanGogh.exe",
        exe_sha256: buildSha256, attached_pid: 1, source_build_binding_verified: true, running_build_binding_verified: true },
      cases: [{ name: scene.name, status: "passed" }],
      catalog: [reusableCase("USA", scene, ["Source/Private.cpp"])] };
    change({ request, result, progress });
    await store.write("ui-request-" + key, request);
    await store.write("ui-progress-" + key, progress);
    await store.write("ui-result-" + key, result);
    return { key, result, progress };
  }
  return { dir, store, save };
}

test("inventory distinguishes skill planning from verified UI coverage", async t => {
  const f = await fixture(t);
  await f.save(1, ({ result, progress }) => {
    result.status = "invalid";
    progress.state = "needs_cases";
    progress.skill = { count: 42, capture: true, private: "private metadata", smoke: [
      { surface: "Web", setup: "A", action: "B", expected: "C", extra: "private metadata" },
      { surface: "Qt", setup: "A", action: "<script>", expected: "C" },
    ] };
  });
  const view = await octUiInventory(f.store, installation);
  assert.equal(view.requests[0].skillPoints, 42);
  assert.deepEqual(view.requests[0].smoke, [{ surface: "Web", setup: "A", action: "B", expected: "C" }]);
  assert.equal(view.requests[0].capture, true);
  assert.equal(view.requests[0].stage, "needs_cases");
  assert.equal(view.cases.length, 0);
  assert.doesNotMatch(JSON.stringify(view), /private metadata/);
});

test("only distinct passing revisions count, with a private merged scope and a public summary across restart", async t => {
  const f = await fixture(t);
  await f.save(1);
  await f.save(2, () => {}, { pullRequest: null, issue: "github:issue:" + repository + "#17", requirements: "private" });
  const { progress } = await f.save(3, ({ result }) => {
    result.catalog = [reusableCase("USA", scene, ["Projects/Feature.ui"])];
  }, { headOid: "b".repeat(40) });
  const store = new StateStore(f.dir);
  store.write = () => assert.fail("inventory cannot change state");
  const data = await octUiInventory(store, installation);
  assert.equal(data.requests.length, 3);
  assert.equal(data.requests[0].pullRequest, 3);
  assert.equal(data.requests[1].issue, "github:issue:" + repository + "#17");
  assert.equal(data.cases.length, 1);
  assert.equal(data.cases[0].passes, 2);
  assert.equal(data.cases[0].lastHead, "b".repeat(40));
  assert.equal(data.cases[0].lastPassedAt, progress.updatedAt);
  assert.doesNotMatch(JSON.stringify(data), /private|VanGogh|Feature\.ui|expect|requirements|requestId/i);
  assert.deepEqual(await verifiedOctCases(store, installation), [reusableCase("USA", scene, ["Source/Private.cpp", "Projects/Feature.ui"])]);
});

test("only the known legacy FDA Mesh case migrates without a catalog", async t => {
  const { store, save } = await fixture(t);
  const old = ({ result }) => {
    delete result.catalog;
    result.cases[0].name = "FDA fixed Mesh comparison access";
  };
  await save(1, old);
  await save(2, row => { old(row); row.result.runtime.region = "CN"; }, { headOid: "2".repeat(40) });
  await save(3, ({ result }) => { delete result.catalog; });
  assert.deepEqual(await verifiedOctCases(store, installation), [reusableCase("USA", { scenario: "fixed-mesh" }, [])]);
  assert.equal((await octUiInventory(store, installation)).cases[0].passes, 1);
});

test("wrong repository, filenames, subject or changed request digest cannot populate the library", async t => {
  const { store, dir, save } = await fixture(t);
  await save(1, () => {}, { repository: "other/imaging" });
  await save(2, ({ request }) => { request.target.pullRequest++; });
  await save(3, () => {}, { pullRequest: null, issue: "github:issue:other/imaging#42" });
  const { key } = await save(4, ({ request }) => { request.target.skill = "other"; });
  await writeFile(path.join(dir, "ui-request-" + key + ".json"), "{");
  await store.write("ui-request-other", { target: { repository } });
  assert.deepEqual(await octUiInventory(store, installation), { cases: [], requests: [] });
});

test("OCT Product Issue requests surface with the Software candidate", async t => {
  const { store, save } = await fixture(t);
  const issue = "github:issue:example/tracker#42";
  await save(1, () => {}, { pullRequest: null, issue });
  assert.equal((await octUiInventory(store, installation)).requests[0].issue, issue);
});

test("rejects stale receipts, failed runs and catalogs that do not exactly reproduce the tested case", async t => {
  const { store, save } = await fixture(t);
  const changes = [
    row => { row.requestId = randomUUID(); },
    row => { row.runtime.running_build_binding_verified = false; },
    row => { row.headOid = "b".repeat(40); },
    row => { row.status = row.cases[0].status = "failed"; },
    row => { row.runtime.region = "CN"; },
    row => { row.cases[0].name = "Other"; },
    row => { row.catalog[0].id = "f".repeat(64); },
    row => { row.catalog[0].files.push("Source/../private.cpp"); },
    row => { row.catalog[0].test.command = "private"; },
    row => { row.catalog[0].test.expect[0].enabled = false; },
    row => { row.catalog.push(row.catalog[0]); },
  ];
  for (const [i, change] of changes.entries()) await save(i + 1, ({ result }) => change(result));
  assert.deepEqual(await verifiedOctCases(store, installation), []);
  const { cases, requests } = await octUiInventory(store, installation);
  assert.deepEqual(cases, []);
  assert.equal(requests.find(row => row.pullRequest === 4).state, "failed");
  assert.equal(requests.find(row => row.pullRequest === 1).state, "unavailable");
});

test("old requests with no progress are distinct from a new automatic request in the queue", async t => {
  const { store } = await fixture(t);
  for (const pullRequest of [1, 2]) {
    const target = uiTarget({ repository, pullRequest, headOid: head }, installation);
    await store.write("ui-request-" + canonicalJsonDigest(target), { requestId: randomUUID(), target,
      ...(pullRequest === 2 ? { automatic: true } : {}) });
  }
  const { requests } = await octUiInventory(store, installation);
  assert.equal(requests.find(row => row.pullRequest === 1).stage, "manual_plan");
  assert.equal(requests.find(row => row.pullRequest === 2).stage, "queued");
});

test("reads scoped Issue and PR progress without trusting arbitrary worker messages", async t => {
  const { store, save } = await fixture(t);
  const pending = state => ({ result, progress }) => { result.requestId = "expired"; progress.state = state; };
  await save(1, pending("needs_cases"));
  await save(2, pending("needs_build"), { pullRequest: null, issue: "github:issue:" + repository + "#1", jobId: "hidden" });
  await save(3, pending("private"));
  const { requests } = await octUiInventory(store, installation);
  assert.deepEqual(requests.map(r => r.stage), ["unavailable", "needs_build", "needs_cases"]);
  assert.doesNotMatch(JSON.stringify(requests), /private|hidden/);
});

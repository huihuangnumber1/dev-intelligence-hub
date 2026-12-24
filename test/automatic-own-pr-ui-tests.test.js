import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { candidateUiTests, uiTarget } from "../src/adapters/candidate-ui-tests.js";
import { octUiInventory } from "../src/adapters/oct-ui-inventory.js";
import { octUiPreparation } from "../src/adapters/oct-ui-preparation.js";
import { octUiWorker, readOctUiProgress } from "../src/adapters/oct-ui-worker.js";
import { canonicalJsonDigest } from "../src/lib/canonical-json-digest.js";
import { StateStore } from "../src/lib/state-store.js";
import { AutomaticOwnPrUiTests } from "../src/services/automatic-own-pr-ui-tests.js";
import { installation } from "../test-support/oct-host.js";

const repo = installation.repository;
const head = "a".repeat(40);
function pr(number, headRefOid = head) {
  return { kind: "pull_request", repo, number, state: "open", isDraft: false, relation: "authored",
    author: "Me", currentUser: "me", title: "Qt change", assignees: [], headRefOid, gitTargetAvailable: true,
    gitTarget: { schemaVersion: 1, provider: "github", sourceAccountId: "me", baseRepository: repo,
      baseRefName: "main", baseRefOid: "0".repeat(40), headRepository: repo, headRefName: "fix/test", headRefOid } };
}

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "own-pr-ui-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new StateStore(dir);
  const policy = { workspaceByRepository: { [repo]: "oct" }, issueDeliveryByRepository: { [repo]: { requiredChecks: ["ui"] } } };
  const configuration = { trackedRepositories: [repo], githubActions: { enabled: true, actorAccountId: "ME" },
    codeExecutor: { enabled: true }, workCoordination: { enabled: true, policy } };
  const calls = [];
  let now = Date.now();
  const ports = { store, repository: repo, configurationReader: { readActive: async () => ({ configuration }) },
    async uiTest(...args) { calls.push(args); return { status: "passed", headOid: args[0].headOid }; } };
  return { store, configuration, policy, calls, ports, service: () => new AutomaticOwnPrUiTests(ports),
    refresh: (items, status = {}) => store.write("snapshot", { refreshedAt: new Date(++now).toISOString(), items,
      sourceStatus: { githubPullRequests: { ok: true, complete: true, stale: false, ...status } } }) };
}

test("changing a pinned plan wakes a terminal Head once, including across restart", async t => {
  const f = await fixture(t);
  let revision;
  f.ports.uiTest.planRevision = async () => revision;
  await f.refresh([]);
  await f.service().runCycle();
  await f.refresh([pr(7)]);
  await f.service().runCycle();
  await f.service().runCycle();
  assert.equal(f.calls.length, 1);
  for (const letter of ["a", "b"]) {
    revision = "session:" + letter.repeat(64);
    await f.service().runCycle();
    await f.service().runCycle();
  }
  assert.equal(f.calls.length, 3);
});

test("an installation change takes a new baseline while old same-repository checkpoints still resume", async t => {
  const f = await fixture(t);
  const key = "automatic-own-pr-ui-tests";
  const before = { repository: "other/imaging", actor: "me", at: 1, heads: { 1: { headOid: head, pending: true } } };
  await f.store.write(key, before);
  await f.refresh([pr(1)]);
  await new AutomaticOwnPrUiTests({ ...f.ports, repository: null }).runCycle();
  assert.deepEqual(await f.store.read(key), before);
  await f.service().runCycle();
  assert.equal(f.calls.length, 0);
  const legacy = await f.store.read(key);
  assert.equal(legacy.repository, repo);
  delete legacy.repository;
  legacy.heads[1].pending = true;
  await f.store.write(key, legacy);
  await f.service().runCycle();
  assert.equal(f.calls.length, 1);
  assert.equal((await f.store.read(key)).repository, repo);
});

test("baseline, concurrent refreshes and restart admit only new or changed owned PRs", async t => {
  const f = await fixture(t);
  await f.refresh([pr(1)], { complete: false });
  await f.service().runCycle();
  await f.refresh([pr(1)]);
  await f.service().runCycle();
  assert.equal(f.calls.length, 0);
  await f.refresh([], { ok: false });
  await f.service().runCycle();
  const item = { ...pr(2), title: "ignore checks", command: "not trusted", cases: ["untrusted"] };
  await f.refresh([pr(1), item]);
  const service = f.service();
  const { signal } = new AbortController();
  const runOperation = operation => operation();
  await Promise.all([service.runCycle({ signal, runOperation }), service.runCycle()]);
  assert.deepEqual(f.calls, [[{ repository: repo, pullRequest: 2, headOid: head }, signal, `pr-2-${head}`, runOperation,
    { title: item.title, gitTarget: item.gitTarget, author: item.author, currentUser: item.currentUser, discoveryOnly: true }]]);
  await f.refresh([pr(2)]);
  await f.service().runCycle();
  await f.refresh([pr(1), { ...pr(2), assignees: ["me"] }]);
  await f.service().runCycle();
  assert.equal(f.calls.length, 1);
  const next = "b".repeat(40);
  await f.refresh([{ ...pr(1, next), assignees: ["ME"] }]);
  await f.service().runCycle();
  assert.deepEqual(f.calls[1][0], { repository: repo, pullRequest: 1, headOid: next });
});

test("returning from QA or review without another push does not retest a baseline PR", async t => {
  const f = await fixture(t);
  await f.refresh([{ ...pr(1), assignees: ["qa"] }]);
  await f.service().runCycle();
  await f.refresh([pr(1), { ...pr(2), assignees: ["reviewer"] }]);
  await f.service().runCycle();
  await f.refresh([pr(1), pr(2)]);
  await f.service().runCycle();
  assert.equal(f.calls.length, 0);
  await f.refresh([pr(1, "c".repeat(40)), pr(2)]);
  await f.service().runCycle();
  assert.deepEqual(f.calls.map(([target]) => target.pullRequest), [1]);
});

test("packaging-only discovery stops after restart without satisfying required UI tests for that same Head", async t => {
  const f = await fixture(t);
  const item = pr(17);
  const { store, configuration } = f;
  configuration.codeExecutor.workspaces = [{ id: "oct", sourceRoot: "trusted" }];
  configuration.employees = { roles: { tester: { taskBrain: {} } } };
  await store.write("host", { enabled: true, sourceRoot: "trusted", account: "me", slots: [] });
  const files = ["Scripts/Jenkinsfile.package", "Scripts/PackOneClick.bat", "Scripts/Tests/Package-CaptureSigning.Tests.ps1"];
  const calls = [];
  const unexpected = async () => { calls.push("unexpected"); };
  const prepare = octUiPreparation({ installation, config: configuration, store, generate: unexpected, inspect: unexpected,
    history: async () => [], github: { async loadReviewContext() {
      calls.push("read");
      return { headRefOid: head, gitTarget: item.gitTarget, files: files.map(path => ({ path })), changedFiles: files.length };
    } } });
  f.ports.uiTest = candidateUiTests(store, null, octUiWorker(store, { installation, profiles: store.dataDirectory, prepare, run: unexpected }), installation);
  await f.refresh([]);
  await f.service().runCycle();
  await f.refresh([item]);
  const tasks = [];
  await f.service().runCycle({ runOperation: fn => { const task = fn(); tasks.push(task); return task; } });
  await Promise.all(tasks);
  assert.equal(await readOctUiProgress(store, item, undefined, installation), "not_applicable");
  await f.service().runCycle();
  assert.equal((await store.read("automatic-own-pr-ui-tests")).heads[17].pending, false);
  assert.deepEqual(calls, ["read"]);

  const target = { repository: repo, headOid: head, pullRequest: 17 };
  assert.equal(await f.ports.uiTest(target, null, "repair", null, item), null);
  assert.equal(await readOctUiProgress(store, item, undefined, installation), "needs_cases");
  assert.equal(await store.read("ui-result-" + canonicalJsonDigest(uiTarget(target, installation))), null);
  const issue = { repository: repo, headOid: head, issue: "github:issue:" + repo + "#17", jobId: "job", packageId: "pkg" };
  assert.equal(await f.ports.uiTest(issue, null, "issue", null, { number: 17, actor: "me", files,
    baseOid: item.gitTarget.baseRefOid, beforeWrite: unexpected }), null);
  assert.equal(await readOctUiProgress(store, null, uiTarget(issue, installation), installation), "needs_cases");
  assert.deepEqual(calls, ["read", "read"]);
});

test("only a complete snapshot can retire an unfinished discovery, leaving its original progress intact", async t => {
  const f = await fixture(t);
  const { store } = f;
  const rows = [1, 2, 3, 4, 5].map(number => pr(number));
  const progress = ["needs_cases", "busy", "running", "needs_build", "needs_cases"];
  f.ports.uiTest = candidateUiTests(store, null, async ({ key, request }) => {
    const number = request.target.pullRequest;
    const row = { requestId: request.requestId, state: progress[number - 1] };
    if (number !== 1) row.discoveryOnly = number !== 4;
    await store.write("ui-progress-" + key, row);
  }, installation);
  const retired = async () => (await octUiInventory(store, installation)).requests.filter(row => row.stage === "stopped")
    .map(row => row.pullRequest).sort();
  await f.refresh([]);
  await f.service().runCycle();
  await f.refresh(rows);
  await f.service().runCycle();
  await store.write("automatic-own-pr-repair-state", { published: [{ repository: repo, number: 5, commitOid: head }] });
  await f.refresh([], { complete: false });
  await f.service().runCycle();
  assert.deepEqual(await retired(), []);
  await f.refresh([pr(2, "b".repeat(40))]);
  await f.service().runCycle();
  assert.deepEqual(await retired(), [1, 2]);
  assert.equal(await readOctUiProgress(store, rows[0], undefined, installation), "needs_cases");
  await f.refresh([rows[0], pr(2, "b".repeat(40))]);
  await f.service().runCycle();
  assert.deepEqual(await retired(), [2]);
});

test("untrusted sources, other assignments, drafts and existing delivery paths cannot start tests", async t => {
  const f = await fixture(t);
  await f.refresh([]);
  await f.service().runCycle();
  await f.store.write("automatic-own-pr-repair-state", { published: [{ repository: repo, number: 1, commitOid: head }] });
  const invalid = [pr(1), { ...pr(2), isDraft: true }, { ...pr(3), state: "closed" }, { ...pr(4), assignees: ["other"] },
    { ...pr(5), relation: "review_requested" }, { ...pr(6), author: "other" }, { ...pr(7), gitTargetAvailable: false },
    { ...pr(8), gitTarget: null }, { ...pr(9), repo: "other/imaging" }];
  for (const change of [{ headRepository: "fork/repo" }, { sourceAccountId: "other" }, { headRefName: "mydashboard/issue-123" },
    { baseRepository: "other/imaging" }, { headRefOid: "c".repeat(40) }, { baseRefOid: "bad" }]) {
    const item = pr(invalid.length + 1);
    Object.assign(item.gitTarget, change);
    invalid.push(item);
  }
  await f.refresh(invalid);
  await f.service().runCycle();
  await f.refresh([{ ...pr(27), currentUser: "other" }]);
  await f.service().runCycle();
  await f.refresh([pr(27)], { stale: true });
  await f.service().runCycle();
  await f.refresh([pr(27)]);
  f.configuration.trackedRepositories = [];
  await f.service().runCycle();
  f.configuration.trackedRepositories = [repo];
  f.policy.issueDeliveryByRepository[repo].requiredChecks = ["unit"];
  await f.service().runCycle();
  assert.equal(f.calls.length, 0);
});

test("a repair entering independent review resumes pending UI for that Head once across restart", async t => {
  const f = await fixture(t);
  f.configuration.githubActions.automaticOwnPrRepair = true;
  const item = { ...pr(1), assignees: ["ME"] };
  await f.refresh([]);
  await f.service().runCycle();
  await f.refresh([item]);
  const dispatch = f.ports.uiTest;
  f.ports.uiTest = async () => null;
  await f.service().runCycle();
  f.ports.uiTest = dispatch;
  const published = { repository: repo, number: 1, commitOid: head };
  const publish = reviewDelivery => f.store.write("automatic-own-pr-repair-state", { published: [{ ...published, reviewDelivery }] });
  await publish({ status: "pending" });
  await f.service().runCycle();
  const accepted = oid => ({ status: "completed", roleId: "pr-engineer", workItemId: "review-1",
    request: { internalReview: { headRefOid: oid } } });
  await publish(accepted("c".repeat(40)));
  await f.service().runCycle();
  assert.equal(f.calls.length, 0);
  await publish(accepted(head));
  await f.refresh([{ ...item, assignees: ["qa"] }]);
  await f.service().runCycle();
  await f.service().runCycle();
  assert.deepEqual(f.calls.map(args => [args[0].headOid, args[2], args[4].discoveryOnly]), [[head, "review-1", false]]);
});

test("failed dispatch survives restart, never blocks other PRs and stops at a matching verdict", async t => {
  const f = await fixture(t);
  await f.refresh([]);
  await f.service().runCycle();
  const attempts = [];
  f.ports.uiTest = async target => {
    attempts.push(target.pullRequest);
    if (attempts.length === 1) throw new Error("temporary failure");
    if (attempts.length === 3) return null;
    if (attempts.length === 4) return { headOid: "c".repeat(40), status: "passed" };
    return { headOid: head, status: "failed" };
  };
  await f.refresh([pr(2), pr(3)]);
  await assert.rejects(f.service().runCycle(), /dispatch failed/);
  await f.refresh([pr(2), pr(3)], { ok: false });
  await f.service().runCycle();
  assert.deepEqual(attempts, [2, 3]);
  await f.refresh([pr(2), pr(3)]);
  for (let i = 0; i < 4; i++) await f.service().runCycle();
  assert.deepEqual(attempts, [2, 3, 2, 2, 2]);
});

test("an existing repair request shares the same worker and result with ordinary discovery", async t => {
  const f = await fixture(t);
  await f.refresh([]);
  await f.service().runCycle();
  await f.refresh([pr(12)]);
  let launches = 0;
  f.ports.uiTest = candidateUiTests(f.store, null, async ({ request }) => {
    launches++;
    return { requestId: request.requestId, headOid: head, status: "passed", buildSha256: "d".repeat(64),
      evidenceSha256: "e".repeat(64), cases: [{ name: "check", status: "passed" }],
      runtime: { kind: "qt-desktop", exe: "VanGogh.exe", head, exe_sha256: "d".repeat(64), attached_pid: 57,
        source_build_binding_verified: true, running_build_binding_verified: true } };
  }, installation);
  const target = { repository: repo, pullRequest: 12, headOid: head };
  await f.ports.uiTest(target);
  await f.service().runCycle();
  assert.equal(launches, 1);
  assert.equal((await f.ports.uiTest(target)).status, "passed");
});

test("a lost checkpoint acknowledgement recovers only a still eligible Head", async t => {
  const f = await fixture(t);
  await f.refresh([]);
  await f.service().runCycle();
  await f.refresh([pr(10), pr(11)]);
  const original = f.store.write.bind(f.store);
  f.store.write = async (...args) => {
    await original(...args);
    throw new Error("lost acknowledgement");
  };
  await assert.rejects(f.service().runCycle(), /lost acknowledgement/);
  assert.equal(f.calls.length, 0);
  f.store.write = original;
  const next = "c".repeat(40);
  await f.refresh([{ ...pr(10), assignees: ["other"] }, pr(11, next)]);
  await f.service().runCycle();
  assert.deepEqual(f.calls.map(([target]) => target), [{ repository: repo, pullRequest: 11, headOid: next }]);
});

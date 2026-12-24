import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createOctSessionSkills, inspectSlots, projectSlots } from "../src/adapters/oct-session-skills.js";
import { candidateUiTests } from "../src/adapters/candidate-ui-tests.js";
import { octRepositoryPlan } from "../src/adapters/oct-repository.js";
import { installation } from "../test-support/oct-host.js";

const repo = installation.repository;
test("a slot lock hides only its own checkout while retaining the main owner", async () => {
  const lock = Object.assign(new Error("busy"), { stderr: "Lock busy or unavailable: slot3. held" });
  const rows = await inspectSlots(async slot => {
    if (slot === 3) throw lock;
    return { slot, registry: { state: "released" }, filesystem: "repository", matching_processes: [],
      snapshot: { status: [], origin: "https://github.com/" + repo + ".git" } };
  }, async () => ({ role: "main", parent_task: "task" }));
  const slots = projectSlots(rows, repo, null, "task");
  assert.equal(slots.filter(row => row.registered === "released").length, 7);
  assert.equal(slots[2].sameTask, true);
  assert.equal(slots[2].directory, "unverified");
  await assert.rejects(inspectSlots(async () => { throw new Error("other error"); }), /other error/);
});
const oid = "c".repeat(40);
const grant = {
  repository: "example/product", workspaceId: "oct", requestedBy: { roleId: "developer" },
  issueCodeTarget: { repository: repo, delivery: { sourceOid: oid } },
  requiredProfiles: [{ id: "regression" }], allowedActions: ["read_text"],
};

function reader(root) {
  return createOctSessionSkills({ installation, workspaceByRepository: { [repo]: "oct" },
    workspaces: [{ id: "oct", sourceRoot: "X:\\fixtures\\pool\\repo3" }], skills: root, root });
}

test("only an enabled code target can read OCT skill references", async () => {
  const skills = reader("missing");
  for (const overrides of [{ workspaceId: "other" }, { allowedActions: [] }, { issueCodeTarget: null },
    { requestedBy: { roleId: "orchestrator" } }, { issueCodeTarget: { repository: "other/imaging" } }]) {
    assert.equal(skills.open({ ...grant, ...overrides }), null);
  }
  const job = skills.open(grant);
  assert.equal(job.info.workspaceSlot, 3);
  assert.equal(job.info.sourceOid, oid);
  assert.deepEqual(job.info.fixedProfiles, ["regression"]);
  assert.throws(() => job.read({ name: "../secrets" }), { code: "CODE_EXECUTION_TOOL_NOT_ALLOWED" });
  assert.equal((await job.read({ name: "fastbuild" })).unavailable, "CODE_JOB_SKILL_UNAVAILABLE");
  assert.match((await job.read({ name: "controlled-testing" })).instructions, /run_profile/);
});

test("desktop reads the installed test guidance and BOM reuse record without disclosing credentials or asserting a UI pass", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "dashboard-skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "Config", "RepoPool"), { recursive: true });
  await writeFile(path.join(root, "Config", "RepoPool", "RepoPool.ps1"), "unexpected replacement");
  await mkdir(path.join(root, "vangogh-c5-ui-test"));
  await writeFile(path.join(root, "vangogh-c5-ui-test", "SKILL.md"),
    "## 用例来源与准备\nfixture instructions\n## 登录分支处理\nprivate details\n");
  await writeFile(path.join(root, "Config", "oct-runtime-reuse.json"), "\uFEFF" + JSON.stringify({
    project: repo, preferredSource: "X:/fixtures/pool/repo2/Projects/Apps/build/release",
    lastVerifiedDataBinding: { database: "private", captureDirectory: "//external/private" },
  }));
  const tester = reader(root).open({ ...grant, requestedBy: { roleId: "tester" } });
  const result = await tester.read({ name: "vangogh-c5-ui-test" });
  assert.equal(result.prerequisites.runtimeSourceSlot, 2);
  assert.equal(result.prerequisites.defaultDatabaseRecorded, true);
  assert.equal(result.prerequisites.currentBuildVerified, false);
  assert.equal(result.prerequisites.captureRootPresent, false);
  assert.equal(result.prerequisites.sampleVerified, false);
  assert.match(result.instructions, /fixture instructions/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal((await tester.read({ name: "repo-pool" })).unavailable, "CODE_JOB_POOL_UNVERIFIED");
});

test("slot observations filter processes and require matching repository and exact Head", () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({ slot: i + 1, filesystem: "repository",
    registry: { state: "released", session: "private" },
    snapshot: { origin: "git@github.com:example/imaging.git", head: oid, status: [] },
    matching_processes: [{ CommandLine: "private" }] }));
  rows[1].snapshot.origin = "https://github.com/other/imaging";
  rows[2].snapshot.head = "d".repeat(40);
  rows[3].registry = null;
  const result = projectSlots(rows, repo, oid);
  assert.equal(result[0].matchingHead, true);
  assert.equal(result[1].matchingHead, false);
  assert.equal(result[2].matchingHead, false);
  assert.equal(result[3].registered, "unregistered");
  assert.doesNotMatch(JSON.stringify(result), /private|github\.com/);
  assert.throws(() => projectSlots(rows.slice(1), repo, oid), { code: "CODE_JOB_POOL_UNVERIFIED" });
});

test("OCT pool selects a candidate without claiming or moving the source binding", async () => {
  const workItemId = "work-item-" + "a".repeat(64);
  const rows = Array.from({ length: 8 }, (_, i) => ({ slot: i + 1, filesystem: "empty_directory",
    registry: null, snapshot: null, matching_processes: [] }));
  const ready = { origin: "git@github.com:example/imaging.git", head: oid, status: [] };
  Object.assign(rows[0], { registry: { state: "occupied", parent_task: "private", role: "main" },
    filesystem: "repository", snapshot: ready });
  Object.assign(rows[1], { registry: { state: "released" }, filesystem: "repository",
    snapshot: { ...ready, head: "f".repeat(40) } });
  rows[2].matching_processes = [{}];
  rows[3].matching_processes = null;
  rows[4].filesystem = "missing";
  rows[5].filesystem = "non_repository_directory";
  delete rows[6].registry;
  async function plan(sourceRoot = "D:/source-cache") {
    const job = createOctSessionSkills({ installation, workspaceByRepository: { [repo]: "oct" },
      workspaces: [{ id: "oct", sourceRoot }], inspect: async () => rows })
      .open({ ...grant, requestedBy: { roleId: "developer", workItemId } });
    const result = await job.read({ name: "repo-pool" });
    assert.equal(result.observationOnly, true);
    assert.doesNotMatch(JSON.stringify(result), /private|work-item-/);
    return result.plan;
  }
  assert.deepEqual(await plan(), { slot: 8, action: "initialize" });
  assert.equal(rows[7].registry, null);
  rows[7].matching_processes = [{}];
  assert.deepEqual(await plan(), { slot: 2, action: "verify_revision" });
  rows[1].snapshot = ready;
  assert.deepEqual(await plan(), { slot: 2, action: "reuse" });
  assert.deepEqual(await plan("X:/fixtures/pool/repo1"), { slot: null, action: "wait" });
  rows[0].registry.parent_task = workItemId;
  assert.deepEqual(await plan(), { slot: 1, action: "reuse" });
  rows[0].snapshot = { ...ready, head: "e".repeat(40) };
  assert.deepEqual(await plan(), { slot: 1, action: "verify_revision" });
  rows[0].snapshot.status = [" M file"];
  assert.deepEqual(await plan(), { slot: null, action: "wait" });
});

test("Qt requests plan against the actual candidate once and keep the original work item", async () => {
  const task = "work-item-" + "c".repeat(64);
  const headOid = "a".repeat(40);
  let scans = 0;
  const skills = createOctSessionSkills({ installation, workspaceByRepository: { [repo]: "oct" },
    workspaces: [{ id: "oct", sourceRoot: "D:/source-cache" }], inspect: async () => {
      scans++;
      return Array.from({ length: 8 }, (_, i) => ({ slot: i + 1, filesystem: "repository",
        registry: { state: "released" }, matching_processes: [],
        snapshot: { origin: "git@github.com:example/imaging.git", head: i === 5 ? headOid : oid, status: [] } }));
    } });
  const files = new Map();
  const store = { read: async key => files.get(key), write: async (key, value) => files.set(key, value) };
  const run = candidateUiTests(store, skills.desktopPlan, null, installation);
  const target = { repository: repo, headOid, issue: 1 };
  assert.equal(await run(target, null, task), null);
  assert.equal(await run(target, null, task), null);
  assert.equal(scans, 1);
  const [request] = files.values();
  assert.equal(request.repoPool.parentTask, task);
  assert.equal(request.repoPool.observationOnly, true);
  assert.deepEqual(request.repoPool.plan, { slot: 6, action: "reuse" });
  assert.equal(request.target.repoPool, undefined);
  assert.equal(files.size, 1);
  const unavailable = candidateUiTests(store, async () => { throw new Error("pool busy"); }, null, installation);
  assert.equal(await unavailable({ ...target, headOid: oid }, null, task), null);
  assert.equal(files.size, 2);
});

test("local OCT preparation uses the current delivery and resumes its own released checkout", () => {
  const repository = installation.repository;
  const tracker = installation.issueRepository;
  const itemId = "work-item-" + "b".repeat(64);
  const config = { workCoordination: { policy: { workspaceByRepository: { [repository]: "oct" },
    issueCodeRepositoryBySource: { [tracker]: repository } } },
    codeExecutor: { workspaces: [{ id: "oct", sourceRoot: "D:/cache", gitHeadSnapshot: true }] } };
  const item = { itemId, kind: "assignment", event: { subject: { number: 12, repository: tracker } },
    currentTarget: { id: "developer" }, status: "queued",
    issueDelivery: { repository, baseline: { baseOid: "a".repeat(40), sourceOid: oid } } };
  const rows = Array.from({ length: 8 }, (_, i) => ({ slot: i + 1, filesystem: "empty_directory",
    registry: null, snapshot: null, matching_processes: [] }));
  const plan = (items = [item]) => octRepositoryPlan(config, items, 12, rows, installation);
  assert.throws(() => octRepositoryPlan(config, [item], 12, rows, null), /host not configured/);
  assert.equal(plan().action, "initialize");
  assert.equal(plan().branch, "mydashboard/issue-" + "b".repeat(24));
  item.issueDelivery.branch = "mydashboard/issue-12-mosaic-fix";
  assert.equal(plan().branch, item.issueDelivery.branch);
  Object.assign(rows[1], { filesystem: "repository", registry: { state: "released", role: "main", parent_task: itemId },
    snapshot: { origin: "https://github.com/example/imaging.git", head: oid, status: [] } });
  assert.equal(plan().slot, 2);
  assert.equal(plan().action, "reuse");
  assert.throws(() => plan([item, item]));
  for (const status of ["cancelled", "done", "working"]) assert.throws(() => plan([{ ...item, status }]));
  rows[1].registry.state = "occupied";
  assert.throws(() => plan());
  rows[1].registry.state = "released";
  rows[1].snapshot.status = [" M file"];
  assert.equal(plan().action, "initialize");
  rows[1].snapshot.status = [];
  rows[1].registry.parent_task = "another-task";
  assert.throws(() => plan());
  config.workCoordination.policy.issueCodeRepositoryBySource = {};
  assert.throws(() => plan());
});

test("the session reads only the original task's exact checkout preparation and never imports a UI verdict", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "oct-receipt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = "work-item-" + "d".repeat(64);
  const dir = path.join(root, "Evidence", "MyDashboard", task);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "repo-1-" + "a".repeat(32) + ".json");
  const rows = Array.from({ length: 8 }, (_, i) => ({ slot: i + 1, filesystem: "empty_directory",
    registry: null, snapshot: null, matching_processes: [] }));
  Object.assign(rows[0], { filesystem: "repository",
    registry: { state: "released", role: "main", parent_task: task, saved_evidence: file },
    snapshot: { origin: "https://github.com/example/imaging.git", head: oid, status: [] } });
  const skills = createOctSessionSkills({ installation, root, workspaceByRepository: { [repo]: "oct" },
    workspaces: [{ id: "oct", sourceRoot: "D:/cache" }], inspect: async () => rows });
  const receipt = { task, slot: 1, head: oid, status: "clean", lfsFiles: 433, missing: [], buildExitCode: 1,
    buildError: "OCT_SLOT_LAYOUT_UNSUPPORTED", uiVerified: true, raw: "private" };
  await writeFile(file, "\uFEFF" + JSON.stringify(receipt));
  const read = () => skills.desktopPlan({ repository: repo, headOid: oid }, task);
  assert.deepEqual((await read()).preparation, { lfsFiles: 433, missingLfs: 0,
    build: "failed", buildError: "OCT_SLOT_LAYOUT_UNSUPPORTED" });
  await writeFile(file, JSON.stringify({ ...receipt, head: "e".repeat(40) }));
  assert.equal((await read()).preparation, null);
  await writeFile(file, "{");
  assert.equal((await read()).preparation, null);
});

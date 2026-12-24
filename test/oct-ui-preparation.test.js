import test from "node:test";
import assert from "node:assert/strict";
import { octUiPreparation, selectBuildSlot } from "../src/adapters/oct-ui-preparation.js";
import { reusableCase, selectOctCases } from "../src/domain/oct-ui-cases.js";
import { installation } from "../test-support/oct-host.js";

const repository = installation.repository;
const headOid = "a".repeat(40), baseOid = "b".repeat(40);
const files = ["Source/GUI/Report/ReportDialog.cpp"];
const report = { tab: "Report", name: "Disable export", expect: [{ kind: "ButtonControl", name: "Export", enabled: false }] };
const slot = { slot: 2, directory: "repository", registered: "released", sameRepository: true, changed: false, processesObserved: false };
function fixture(changes = files.map(path => ({ path })), changedFiles = changes.length, patch = {}) {
  const calls = [];
  const target = { repository, headOid, pullRequest: 88 };
  const gitTarget = { baseRepository: repository, headRepository: repository, sourceAccountId: "owner",
    headRefOid: headOid, baseRefOid: baseOid };
  const context = { author: "Owner", currentUser: "owner", gitTarget };
  const host = { account: "owner", sourceRoot: "trusted", slots: [{ slot: 2, region: "CN" }] };
  const config = { githubActions: { actorAccountId: "owner" }, trackedRepositories: [repository],
    workCoordination: { policy: { workspaceByRepository: { [repository]: "source" },
      issueDeliveryByRepository: { [repository]: { requiredChecks: ["ui"] } } } },
    codeExecutor: { enabled: true, workspaces: [{ id: "source", sourceRoot: host.sourceRoot }] },
    employees: { roles: { tester: { taskBrain: { model: "test-model" } } } } };
  const facts = { state: "open", isDraft: false, author: "owner", headRefOid: headOid, assignees: [] };
  const deps = { installation, config, github: {
    async loadReviewContext(item, options) {
      calls.push("read");
      assert.equal(item.url, "https://github.com/" + repository + "/pull/88");
      assert.equal(options.includePatch, true);
      assert.equal(options.completeFiles, true);
      return { headRefOid: headOid, gitTarget, files: changes, title: "Report export",
        changedFiles, patch: "setEnabled(false)", ...patch };
    },
    async readOwnPullRequestHandoff() { calls.push("verify"); return facts; },
  }, inspect: async () => { calls.push("inspect"); return [slot]; }, history: async () => [],
  generate: async request => {
    calls.push("model");
    assert.equal(request.brain.model, "test-model");
    assert.deepEqual(request.dataClasses, ["requirements", "code"]);
    assert.match(request.sessionKey, /^work:/);
    return JSON.stringify({ region: "CN", cases: [{ ...report, command: "malicious" }], slot: 5 });
  } };
  return { calls, deps, facts, target, context, host, run: options => octUiPreparation(deps)({ target, context, host, ...options }) };
}

test("session checks run on the current owned capture PR only and never substitute for desktop evidence", async () => {
  for (const state of ["ready", "reassigned", "moved", "failed"]) {
    const f = fixture([{ path: "Projects/Services/CaptureService/Entry.cpp" }]);
    if (state === "reassigned") f.facts.assignees = ["someone-else"];
    if (state === "moved") f.facts.headRefOid = "d".repeat(40);
    f.deps.readSkill = async () => [{ id: "web_wake", family: "capture", scope: "definition_only", expect: "Check wake" }];
    f.deps.runSession = async (root, session, attempt, target) => {
      assert.equal(target.headOid, headOid);
      assert.equal(attempt, "local");
      f.calls.push("session");
      return { checks: 8, failures: state === "failed" ? 1 : 0, routes: 4, nativeCases: 9 };
    };
    const result = await f.run({ session: { digest: "d".repeat(64) }, attempt: "local" });
    const accepted = ["ready", "failed"].includes(state);
    assert.deepEqual(f.calls, accepted ? ["read", "verify", "session"] : ["read", "verify"]);
    assert.equal(result.state, !accepted ? "unavailable" : state === "failed" ? "session_failed" : "needs_driver");
    assert.equal(result.recipe, undefined);
  }
});

test("a pinned session needs no keyword match and reports the missing dependency", async () => {
  const f = fixture([{ path: "Source/GUI/Toolbar.cpp" }]);
  f.deps.readSkill = async () => [];
  for (const pending of ["needs_sample", "needs_database", "needs_driver"]) {
    f.deps.runSession = async () => ({ checks: 8, failures: 0, routes: 4, nativeCases: 9, pending });
    const result = await f.run({ session: { digest: "d".repeat(64) } });
    assert.equal(result.state, pending);
    assert.equal(result.recipe, undefined);
  }
});

test("capture session waits for a compatible free slot, then rechecks ownership and uses that slot", async () => {
  const f = fixture([{ path: "Source/GUI/ClientCentralWidget.cpp" }]);
  const session = { pool: [{ slot: 7, region: "CN" }] };
  f.deps.readSkill = async () => [{ id: "web_wake", family: "capture", scope: "definition_only", expect: "Check wake" }];
  f.deps.runSession = async (root, plan, attempt, target, signal, chosen) => {
    assert.equal(chosen, 7);
    f.calls.push("session");
    return { checks: 8, failures: 0, routes: 4, nativeCases: 9 };
  };
  assert.equal((await f.run({ session })).state, "busy");
  f.deps.inspect = async () => [{ ...slot, slot: 7 }];
  assert.equal((await f.run({ session })).state, "needs_driver");
  assert.deepEqual(f.calls, ["read", "verify", "inspect", "read", "verify", "verify", "session"]);
});

test("a handoff or head change during capture invalidates the result without replaying it", async () => {
  for (const moved of [{ headRefOid: "b".repeat(40) }, { assignees: ["reviewer"] }]) {
    const f = fixture();
    f.deps.readSkill = async () => [];
    f.deps.runSession = async () => {
      Object.assign(f.facts, moved);
      return { receipt: { status: "passed" }, checks: 8, failures: 0 };
    };
    const session = { live: true, pool: [{ slot: 2, region: "CN" }] };
    assert.deepEqual(await f.run({ session }), { state: "ui_interrupted" });
  }
});

test("discovery requires a complete packaging-only change and never infers scope from the PR title", async () => {
  const setup = [{ path: "Scripts/SetupVG-Basic_TRT.iss" }, { path: "Scripts/Tests/BasicPackageResources.Tests.py" }];
  for (const [changes, count, state, patch] of [
    [setup, 2, "not_applicable"], [setup, 3, "unavailable"],
    [setup, 2, "needs_cases", { patch: "rename from Source/GUI/Report.cpp\nrename to " + setup[0].path }],
    [setup, 2, "needs_cases", { patchTruncated: true }],
    [[setup[0], setup[0]], 2, "needs_cases"],
    [[...setup, { path: "README.md" }], 3, "needs_cases"],
    [[{ ...setup[0], previousPath: files[0] }], 1, "needs_cases"],
    [[{ ...setup[0], status: "renamed" }], 1, "needs_cases"],
    [[{ path: "Scripts/RunUiTests.bat" }], 1, "needs_cases"],
  ]) {
    const f = fixture(changes, count, patch);
    f.context.discoveryOnly = true;
    assert.equal((await f.run({ matchOnly: true })).state, state);
    assert.deepEqual(f.calls, ["read"]);
  }
  const mixed = fixture([...setup, { path: files[0] }]);
  Object.assign(mixed.context, { discoveryOnly: true, title: "Packaging only" });
  assert.equal((await mixed.run()).recipe.cases[0].tab, "Report");
  assert.deepEqual(mixed.calls, ["read", "model", "inspect", "verify"]);
});

test("capture and Web plans cannot pass with an unrelated tab assertion or an empty inventory", async () => {
  for (const path of ["Projects/Services/CaptureService/CaptureServiceCentralWidget.cpp",
    "Source/GUI/ClientCentralWidget.cpp", "Source/Systems/Capture/CaptureSystem.cpp", "Web/src/Return.vue"]) {
    const f = fixture([{ path }], 1, { title: "CaptureService return from Analysis" });
    f.deps.readSkill = async () => [];
    f.deps.history = async () => [reusableCase("CN", report, [path])];
    const result = await f.run();
    assert.equal(result.state, "needs_driver");
    assert.equal(result.recipe, undefined);
    await f.run({ matchOnly: true, previousSkill: structuredClone(result.skill) });
    assert.deepEqual(f.calls, ["read", "model", "read"]);
  }
  const ordinary = fixture([{ path: files[0] }], 1, { title: "Report for CaptureService" });
  assert.equal((await ordinary.run()).recipe.cases[0].tab, "Report");
});

test("an old miss gets one scoped smoke plan, never a Qt substitute for a Web interaction", async () => {
  const f = fixture();
  const check = { surface: "Qt+Web", setup: "Open two distinct tests", action: "Switch records", expected: "Only the second result appears" };
  let calls = 0;
  f.deps.generate = async ({ messages, schema }) => {
    calls++;
    assert.match(messages[0].content, /pr-smoke-test/);
    assert.ok(schema.required.includes("smoke"));
    return JSON.stringify({ region: "CN", cases: [report], smoke: [{ ...check, command: "unsafe" },
      { ...check, setup: "https://invalid.example" }, { ...check, expected: "token=private" }] });
  };
  const result = await f.run({ matchOnly: true, previousSkill: null });
  assert.equal(result.state, "needs_cases");
  assert.deepEqual(result.skill.smoke, [check]);
  assert.equal(result.recipe, undefined);
  const retry = await f.run({ matchOnly: true, previousSkill: structuredClone(result.skill) });
  assert.deepEqual(retry.skill.smoke, [check]);
  assert.equal(calls, 1);
});

test("only static skill expectations reach planning and new coverage retries a miss once", async () => {
  const f = fixture([{ path: "Source/GUI/PatientWidget.cpp" }]);
  const point = { family: "patient", id: "patient_search", expect: "Find patient", scope: "definition_only" };
  const prompts = [];
  f.deps.readSkill = async () => [{ ...point, action: "untrusted", private: "not shared" },
    { ...point, scope: "historical" }, { ...point, family: "dicom" }];
  f.deps.generate = async ({ messages }) => {
    prompts.push(JSON.parse(messages.at(-1).content));
    return JSON.stringify({ region: "CN", cases: [] });
  };
  const miss = await f.run({ matchOnly: true });
  assert.equal(miss.state, "needs_cases");
  assert.equal(miss.skill.count, 1);
  assert.equal(miss.skill.capture, false);
  assert.deepEqual(prompts[0].definitionsOnly, [{ family: point.family, id: point.id, expect: point.expect }]);
  await f.run({ matchOnly: true, previousSkill: miss.skill });
  assert.equal(prompts.length, 1);
  point.expect = "Verify Patient after exit";
  await f.run({ matchOnly: true, previousSkill: miss.skill });
  assert.equal(prompts.length, 2);
  assert.deepEqual(f.calls, ["read", "read", "read"]);
});

test("a case miss can recover from new verified coverage without asking the model again", async () => {
  const f = fixture();
  assert.equal((await f.run({ matchOnly: true })).state, "needs_cases");
  f.deps.history = async () => [reusableCase("CN", report, files)];
  assert.equal((await f.run({ matchOnly: true })).recipe.cases[0].tab, "Report");
  assert.deepEqual(f.calls, ["read", "read", "inspect", "verify"]);
});

test("own PR uses the test model to supplement a missing case without accepting commands or slot selection", async () => {
  const f = fixture();
  const { recipe, catalog } = await f.run();
  assert.deepEqual(f.calls, ["read", "model", "inspect", "verify"]);
  assert.deepEqual(recipe, { slot: 2, headOid, baseOid, pullRequest: 88, region: "CN", cases: [{ ...report, loadExam: true }] });
  assert.deepEqual(catalog, [reusableCase("CN", report, files)]);
  const another = fixture();
  another.deps.history = async () => catalog;
  assert.deepEqual((await another.run()).recipe, recipe);
  assert.deepEqual(another.calls, ["read", "inspect", "verify"]);
});

test("partial file overlap needs additional coverage and duplicate assertions cannot fill it", async () => {
  const previous = [reusableCase("CN", report, files)];
  const changed = [...files, "Source/GUI/Analysis/Plot.cpp"];
  const plan = cases => selectOctCases({ files: changed, previous, suggest: async () => ({ region: "CN", cases }) });
  const plot = { tab: "Analysis", name: "Plot tools", expect: [{ kind: "ButtonControl", name: "Plot", enabled: true }] };
  assert.deepEqual(await plan([]), []);
  assert.deepEqual(await plan([plot, { ...plot, name: "Another name" }]), []);
  assert.deepEqual((await plan([plot])).map(row => row.test.tab), ["Analysis", "Report"]);
});

test("the tester corrects serialization once and compiles a return path on one exam", async () => {
  const f = fixture();
  const analysis = { tab: "Analysis", view: "ONH", expect: [{ kind: "TextControl", name: "Disc Area", enabled: true }] };
  const scripted = { name: "Return to disc", ...analysis, then: [
    { tab: report.tab, view: "", expect: report.expect }, analysis,
  ] };
  let calls = 0;
  f.deps.generate = async ({ schema, messages }) => {
    assert.ok(schema.properties.cases.items.required.includes("then"));
    if (++calls === 1) return "{";
    assert.match(messages.at(-1).content, /not valid JSON/);
    return JSON.stringify({ region: "CN", smoke: [{ surface: "Qt", setup: "ONH", action: "Visit report and return",
      expected: "Disc Area is visible" }], cases: [scripted] });
  };
  const { recipe, catalog } = await f.run();
  assert.equal(calls, 2);
  assert.equal(recipe.cases.length, 1);
  assert.deepEqual(recipe.cases[0].then.map(step => step.tab), ["Report", "Analysis"]);
  assert.equal(recipe.cases[0].loadExam, true);
  assert.deepEqual(catalog[0], reusableCase("CN", recipe.cases[0], files));
  assert.notEqual(catalog[0].id, reusableCase("CN", { ...scripted, then: [] }, files).id);
  for (const then of [[{ ...analysis, view: "Delete" }], [{ ...analysis, tab: "Patient" }],
    [{ ...analysis, tab: "Report" }], Array(6).fill(analysis), [null]]) {
    assert.equal(reusableCase("CN", { ...scripted, then }, files), null);
  }
});

test("a busy slot keeps the generated program through restart without retaining a slot or authorizing a new Head", async () => {
  const f = fixture();
  f.deps.inspect = async () => [];
  const busy = await f.run();
  assert.equal(busy.state, "busy");
  assert.equal(busy.skill.program.cases.length, 1);
  assert.ok(!Object.hasOwn(busy.skill.program, "slot"));
  f.deps.inspect = async () => [slot];
  const previousSkill = structuredClone(busy.skill);
  const retry = await f.run({ previousSkill, matchOnly: true });
  assert.equal(retry.recipe.cases[0].name, report.name);
  assert.deepEqual(f.calls, ["read", "model", "read", "verify"]);
  f.facts.headRefOid = "e".repeat(40);
  assert.equal((await f.run({ previousSkill })).state, "unavailable");
});

test("test project names and unrelated changed paths cannot select a fixed Mesh regression", async () => {
  const changed = ["Test/ExtraTest/MeshSpacingRefreshTest/Test.pro", "Source/Common/Change.cpp",
    "Source/GUI/ClientCentralWidget.cpp"];
  let asked = false;
  const cases = await selectOctCases({ title: "Web capture navigation", files: changed, suggest: async () => {
    asked = true;
    return { region: "CN", cases: [] };
  } });
  assert.equal(asked, true);
  assert.deepEqual(cases, []);
  assert.deepEqual(await selectOctCases({ files: ["Source/GUI/Mesh.cpp", "Source/Common/Change.cpp"] }), []);
  assert.equal((await selectOctCases({ files: ["Source/GUI/FixedMesh.cpp"] }))[0].test.scenario, "fixed-mesh");
});

test("Issue candidate authorizes its local sealed commit again after selecting a usable slot", async () => {
  const f = fixture();
  delete f.target.pullRequest;
  Object.assign(f.target, { issue: "github:issue:" + repository + "#42", jobId: "job", packageId: "pkg" });
  Object.assign(f.context, { number: 42, title: "Patient search", actor: "Owner", baseOid, files,
    beforeWrite: async () => f.calls.push("fresh") });
  const { recipe } = await f.run();
  assert.equal(recipe.cases[0].scenario, "patient-search");
  assert.equal(recipe.pullRequest, null);
  assert.deepEqual(f.calls, ["inspect", "fresh"]);
  const source = installation.issueRepository;
  f.target.issue = "github:issue:" + source + "#42";
  f.context.sourceRepository = source;
  f.deps.config.trackedRepositories.push(source);
  assert.equal((await f.run()).state, "unavailable");
  assert.deepEqual(f.calls, ["inspect", "fresh"]);
  f.deps.config.workCoordination.policy.issueCodeRepositoryBySource = { [source]: repository };
  assert.deepEqual((await f.run()).recipe, recipe);
  assert.deepEqual(f.calls, ["inspect", "fresh", "inspect", "fresh"]);
});

for (const [reason, mutate] of [
  ["missing host configuration", f => { f.deps.installation = null; }],
  ["wrong host repository", f => { f.deps.installation = { ...installation, repository: "other/imaging" }; }],
  ["not the author", f => { f.context.author = "someone"; }],
  ["fork", f => { f.context.gitTarget.headRepository = "other/repo"; }],
  ["different commit", f => { f.context.gitTarget.headRefOid = baseOid; }],
  ["host approval revoked", f => { f.host.account = "other"; }],
  ["UI disabled", f => { f.deps.config.workCoordination.policy.issueDeliveryByRepository[repository].requiredChecks = []; }],
]) test("rejects " + reason + " before any model, provider or pool access", async () => {
  const f = fixture();
  mutate(f);
  assert.equal((await f.run()).state, "unavailable");
  assert.deepEqual(f.calls, []);
});

test("rechecks ownership, assignment and commit after planning and rejects an outdated plan", async () => {
  for (const delta of [{ headRefOid: baseOid }, { author: "other" }, { assignees: ["other"] },
    { assignees: ["owner", "qa"] }, { isDraft: true }]) {
    const f = fixture();
    Object.assign(f.facts, delta);
    assert.equal((await f.run()).state, "unavailable");
  }
});

test("unrelated occupied slot does not block, but an occupied task binding is never moved", () => {
  const busy = { ...slot, slot: 3, registered: "occupied" };
  const host = [{ slot: 2, region: "CN" }, { slot: 3, region: "CN" }];
  assert.equal(selectBuildSlot([busy, slot], host, "CN"), slot);
  assert.equal(selectBuildSlot([{ ...busy, sameTask: true }, slot], host, "CN"), undefined);
  assert.equal(selectBuildSlot([{ ...slot, slot: 3, sameTask: true, changed: true }, slot], host, "CN"), slot);
  assert.equal(selectBuildSlot([{ ...slot, slot: 3, sameTask: true }, { ...slot, matchingHead: true }], host, "CN").slot, 2);
  assert.equal(selectBuildSlot([slot], host, "USA"), undefined);
  assert.equal(selectBuildSlot([{ ...slot, changed: true }], host, "CN"), undefined);
});

test("fixed Mesh chooses the correct regional workflow, never a previous pass", async () => {
  const cn = await selectOctCases({ title: "旧固定 Mesh", files });
  const usa = await selectOctCases({ title: "FDA fixed Mesh", files, previous: cn });
  assert.equal(cn[0].region, "CN");
  assert.equal(usa[0].region, "USA");
  assert.equal(usa[0].test.scenario, "fixed-mesh");
  assert.notEqual(usa[0].id, cn[0].id);
});

test("startup, navigation, arbitrary actions and unrelated file names cannot become a business pass", async () => {
  for (const invalid of [null, { ...report, expect: [] }, { ...report, tab: "Shell" },
    { ...report, expect: [{ kind: "ButtonControl", name: "New", enabled: true }] },
    { ...report, expect: [{ kind: "EditControl", name: "Password", enabled: true }] }]) {
    const result = await selectOctCases({ files, suggest: async () => ({ region: "CN", cases: [invalid] }) });
    assert.deepEqual(result, []);
  }
  assert.deepEqual(await selectOctCases({ files: ["Source/Unknown.cpp"], previous: [reusableCase("CN", report, files)] }), []);
});

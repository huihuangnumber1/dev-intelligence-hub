import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { candidateUiTests, uiTarget } from "../src/adapters/candidate-ui-tests.js";
import { octUiInventory, verifiedOctCases } from "../src/adapters/oct-ui-inventory.js";
import { octUiWorker, readOctUiProgress } from "../src/adapters/oct-ui-worker.js";
import { captureReport } from "../src/adapters/oct-ui-skill.js";
import { reusableCase } from "../src/domain/oct-ui-cases.js";
import { canonicalJsonDigest } from "../src/lib/canonical-json-digest.js";
import { StateStore } from "../src/lib/state-store.js";
import { installation } from "../test-support/oct-host.js";

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "qt-ui-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = { repository: installation.repository, pullRequest: 42, headOid: "a".repeat(40) };
  const item = { repo: target.repository, number: target.pullRequest, headRefOid: target.headOid };
  const key = canonicalJsonDigest(uiTarget(target, installation));
  const plan = { slot: 4, headOid: target.headOid, buildSha256: "b".repeat(64), databaseSha256: "c".repeat(64),
    cases: [{ name: "patient-page", tab: "Patient", expect: [{ kind: "ButtonControl", name: "New", enabled: true }] }] };
  const store = new StateStore(dir);
  const f = { store, key, item, target, plan, calls: 0,
    install: overrides => writeFile(path.join(dir, key + ".json"), JSON.stringify({ ...plan, ...overrides })),
    progress: () => readOctUiProgress(store, item, undefined, installation),
    restart() {
      const run = async ({ attempt, requestId, hash, recipe }) => {
        f.calls++;
        const value = { attempt, requestId, profileHash: hash, state: "passed",
          runtime: { kind: "qt-desktop", exe: "X:/fixtures/pool/repo4/Projects/Apps/build/release/VanGogh.exe",
            head: target.headOid, exe_sha256: plan.buildSha256, attached_pid: 23, hwnd: 99, created_utc: "2026-10-10T10:00:00Z",
            source_build_binding_verified: true, running_build_binding_verified: true },
          cases: [{ name: "patient-page", status: "passed", screenshotSha256: "d".repeat(64) }] };
        const receipt = { value, hash: "e".repeat(64) };
        if (recipe) {
          f.recipe = recipe;
          receipt.plan = { value: { ...plan, ...structuredClone(recipe) }, hash: "f".repeat(64) };
          value.profileHash = receipt.plan.hash;
          value.runtime.region = recipe.region;
          value.cases = recipe.cases.map(row => ({ name: row.name, status: "passed", region: recipe.region,
            sample: row.loadExam ? "loaded-exam" : "patient-search", matchedSha256: "2".repeat(64), screenshotSha256: "3".repeat(64) }));
        }
        await f.change?.(value, receipt);
        return receipt;
      };
      f.poll = candidateUiTests(store, null, octUiWorker(store, { installation, profiles: dir, run, prepare: f.prepare }), installation);
    } };
  f.restart();
  return f;
}

async function automaticFixture(t) {
  const f = await fixture(t);
  f.host = { enabled: true, slots: [{ slot: 4, region: "CN" }] };
  await f.store.write("host", f.host);
  f.catalog = [
    reusableCase("CN", { scenario: "patient-search" }, []),
    reusableCase("CN", { name: "Analysis controls", tab: "Analysis",
      expect: [{ kind: "RadioButtonControl", name: "Single", enabled: true }] }, ["Source/Analysis.cpp"]),
  ];
  f.preparations = [];
  f.prepare = async input => {
    f.preparations.push(input);
    return { catalog: f.catalog, recipe: { slot: 4, region: "CN", headOid: input.target.headOid,
      pullRequest: input.target.pullRequest, cases: f.catalog.map(row => row.test) } };
  };
  f.context = { title: "Test request", files: ["Source/Analysis.cpp"] };
  f.tick = () => f.poll(f.target, null, "parent", null, f.context);
  f.restart();
  return f;
}

test("an automatic request builds a local plan once, stores verified cases and survives restart", async t => {
  const f = await automaticFixture(t);
  assert.equal(await f.tick(), null);
  const request = await f.store.read("ui-request-" + f.key);
  assert.equal(request.automatic, true);
  assert.deepEqual(request.target, uiTarget(f.target, installation));
  assert.equal(f.preparations.length, 1);
  const [input] = f.preparations;
  assert.deepEqual(input.host, f.host);
  assert.equal(input.parentTask, "parent");
  assert.equal(input.context, f.context);
  assert.deepEqual(f.recipe.cases, f.catalog.map(row => row.test));
  const receipt = await f.store.read("ui-result-" + f.key);
  assert.equal(receipt.requestId, request.requestId);
  assert.equal(receipt.attempt, (await f.store.read("ui-progress-" + f.key)).attempt);
  assert.deepEqual(receipt.catalog, f.catalog);
  assert.equal((await verifiedOctCases(f.store, installation)).length, 2);
  f.restart();
  assert.equal((await f.tick()).status, "passed");
  assert.equal(f.preparations.length, 1);
  assert.equal(f.calls, 1);
});

test("a compiled Qt script repairs a locator once, re-observes and requires evidence of every step", async t => {
  const analysis = { tab: "Analysis", view: "ONH", expect: [{ kind: "TextControl", name: "Disc Area", enabled: true }] };
  const report = { tab: "Report", expect: [{ kind: "ButtonControl", name: "Export", enabled: false }] };
  const entry = reusableCase("CN", { name: "Disc report", ...analysis, then: [report, analysis] }, ["Source/Report.cpp"]);
  const python = process.env.PYTHON || (process.platform === "win32" ? "py" : "python3");
  const run = spawnSync(python, ["-I", "-B", "-c", `
import json, sys
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
from oct_ui_script import execute_steps
case = json.load(sys.stdin)
def scenario(mode):
  actions, reads, patches = [], [], []
  def observe(step):
    reads.append(step['tab'])
    if step['tab'] == 'Analysis':
      return {('TextControl', 'Disc Area'): [SimpleNamespace(IsEnabled=True)]}
    name = 'Export' if mode == 'wrong' else '&Export'
    enabled = mode == 'wrong' or (mode == 'changed' and reads.count('Report') > 1)
    return {('ButtonControl', name): [SimpleNamespace(IsEnabled=enabled)] * (2 if mode == 'duplicate' else 1)}
  trace = execute_steps(case, lambda *a: actions.append(a), observe, lambda: '3'*64, lambda *p: patches.append(p))
  if mode == 'normal':
    assert actions == [('Analysis','ONH'), ('Report',None), ('Analysis','ONH')]
    assert reads == ['Analysis','Report','Report','Analysis'] and len(patches) == 1
    assert patches[0][1][0]['enabled'] is False and patches[0][1][0]['locator'] == '&Export'
    assert trace[-1]['status'] == 'passed'
  else:
    assert trace[-1]['status'] == 'failed' and len(actions) == 2
    assert len(patches) == (1 if mode == 'changed' else 0)
  return trace
print(json.dumps([scenario(mode) for mode in ('normal','wrong','duplicate','changed')]))
`, fileURLToPath(new URL("../scripts/", import.meta.url))], {
    input: JSON.stringify(entry.test), encoding: "utf8", windowsHide: true, timeout: 30000,
  });
  if (run.error?.code === "ENOENT" && !process.env.PYTHON) return t.skip("Python unavailable");
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  const [steps, negative] = JSON.parse(run.stdout);
  for (const [trace, state] of [[steps, "passed"], [negative, "failed"], [steps.slice(0, 2), null],
    [steps.toReversed().slice(1).concat(steps[0]), null], [undefined, null]]) {
    const f = await automaticFixture(t);
    f.catalog = [entry];
    f.change = value => {
      value.state = state ?? "passed";
      Object.assign(value.cases[0], { steps: trace, status: value.state });
    };
    await f.tick();
    f.restart();
    assert.equal((await f.tick())?.status ?? null, state);
    assert.equal(f.calls, 1);
    assert.equal((await verifiedOctCases(f.store, installation)).length, state === "passed" ? 1 : 0);
    if (state === "passed") {
      const inventory = await octUiInventory(f.store, installation);
      assert.deepEqual(inventory.requests[0].script, { steps: 3, repairs: 1 });
    }
  }
});

test("an existing manual request cannot opt into automatic preparation after restart", async t => {
  const f = await automaticFixture(t);
  await f.poll(f.target);
  f.restart();
  await f.tick();
  assert.equal(f.preparations.length, 0);
  assert.equal(f.calls, 0);
  assert.equal(await f.progress(), "needs_build");
});

test("automatic preparation requires an enabled host and current task context on every attempt", async t => {
  const f = await automaticFixture(t);
  await f.store.write("host", { enabled: false });
  await f.tick();
  assert.equal((await f.store.read("ui-request-" + f.key)).automatic, true);
  await f.store.write("host", f.host);
  f.restart();
  await f.poll(f.target);
  assert.equal(f.preparations.length, 0);
  assert.equal(f.calls, 0);
  await f.tick();
  assert.equal(f.calls, 1);
});

test("an explicit per-commit plan takes priority over automatic selection", async t => {
  const f = await automaticFixture(t);
  await f.install();
  await f.tick();
  assert.equal(f.preparations.length, 0);
  assert.equal(f.calls, 1);
  assert.equal((await f.tick()).status, "passed");
});

test("a required test retries unavailable discovery once without bypassing host backoff again", async t => {
  const f = await automaticFixture(t);
  const calls = [];
  f.prepare = async ({ context }) => {
    calls.push(context.discoveryOnly);
    return { state: "unavailable" };
  };
  f.restart();
  await f.poll(f.target, null, "pr", null, { discoveryOnly: true });
  f.restart();
  await f.tick();
  f.restart();
  await f.tick();
  assert.deepEqual(calls, [true, undefined]);
  assert.equal(await f.progress(), "unavailable");
});

test("an exact session wakes a waiting PR once, survives restart and cannot authorize review", async t => {
  const f = await automaticFixture(t);
  const write = overrides => writeFile(path.join(f.store.dataDirectory, f.key + ".session.json"),
    JSON.stringify({ ...f.target, runnerSha256: "d".repeat(64), ...overrides }));
  const runs = [];
  f.prepare = async ({ session, attempt }) => {
    runs.push(attempt);
    if (!session) return { state: "needs_cases" };
    assert.equal(session.key, f.key);
    return { state: "needs_driver", skill: { count: 26, capture: true,
      session: { routes: 4, nativeCases: 9, checks: 8, failures: 0 } } };
  };
  f.restart();
  await f.tick();
  assert.equal(await f.progress(), "needs_cases");
  await write({ headOid: "b".repeat(40) });
  await f.tick();
  assert.equal(await f.progress(), "unavailable");
  await write({});
  assert.equal(await f.tick(), null);
  f.restart();
  assert.equal(await f.tick(), null);
  assert.equal(await f.progress(), "needs_driver");
  assert.equal(runs.length, 2);
  await write({ revision: 2 });
  await f.tick();
  assert.equal(runs.length, 3);
  assert.equal(f.calls, 0);
  assert.equal(await f.store.read("ui-result-" + f.key, null), null);
});

test("a bound driver can recover after restart without repeating uncertain UI actions", async t => {
  const f = await automaticFixture(t);
  const name = "ui-progress-" + f.key;
  const plan = { ...f.target, pool: [7], runnerSha256: "c".repeat(64),
    live: { head: f.target.headOid, sha256: "d".repeat(64) } };
  await writeFile(path.join(f.store.dataDirectory, f.key + ".session.json"), JSON.stringify(plan));
  const attempts = [];
  f.prepare = async ({ session }) => {
    attempts.push(session.live);
    return { state: ["needs_driver", "build_failed", "ui_interrupted"][attempts.length - 1] };
  };
  for (const state of ["needs_driver", "build_failed", "ui_interrupted"]) {
    f.restart();
    await f.tick();
    await f.tick();
    assert.equal(await f.progress(), state);
    await f.store.write(name, { ...await f.store.read(name), updatedAt: "2000-01-01T00:00:00Z" });
  }
  f.restart();
  await f.tick();
  assert.deepEqual(attempts, [true, true, true]);
  assert.equal(await f.store.read("ui-result-" + f.key, null), null);
});

test("a busy capture desktop keeps both builds and waits without occupying another slot", async t => {
  const f = await automaticFixture(t);
  const plan = { ...f.target, runnerSha256: "c".repeat(64), pool: [7], live: { head: f.target.headOid, sha256: "d".repeat(64) } };
  await writeFile(path.join(f.store.dataDirectory, f.key + ".session.json"), JSON.stringify(plan));
  let calls = 0;
  const prepare = async () => {
    calls++;
    return { state: "busy", skill: { session: { builds: 2, nativePassed: 9, nativeRun: 9 } } };
  };
  for (const held of [true, true, false]) {
    const worker = octUiWorker(f.store, { installation, profiles: f.store.dataDirectory, prepare, busy: async () => held });
    await candidateUiTests(f.store, null, worker, installation)(f.target, null, "parent", null, f.context);
    assert.equal(calls, held ? 1 : 2);
    const name = "ui-progress-" + f.key;
    const progress = await f.store.read(name);
    assert.equal(progress.skill.session.nativePassed, 9);
    await f.store.write(name, { ...progress, updatedAt: "2000-01-01T00:00:00Z" });
  }
});

test("a crash after dispatch leaves a durable marker that prevents another run", async t => {
  const f = await automaticFixture(t);
  const host = { ...installation, workspaceRoot: f.store.dataDirectory };
  const plan = { ...f.target, runnerSha256: "c".repeat(64), pool: [7], live: { head: f.target.headOid, sha256: "d".repeat(64) } };
  await writeFile(path.join(f.store.dataDirectory, f.key + ".session.json"), JSON.stringify(plan));
  let calls = 0;
  const prepare = async ({ attempt }) => {
    calls++;
    const dir = path.join(host.workspaceRoot, "Evidence", "MyDashboard", "QtUi", attempt);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "ui-started"), "");
    throw new Error("lost connection after dispatch");
  };
  const name = "ui-progress-" + f.key;
  for (let i = 0; i < 2; i++) {
    const worker = octUiWorker(f.store, { installation: host, profiles: host.workspaceRoot, prepare });
    await candidateUiTests(f.store, null, worker, host)(f.target, null, "parent", null, f.context);
    if (!i) await f.store.write(name, { ...await f.store.read(name), state: "planning" });
  }
  assert.equal(await f.progress(), "ui_interrupted");
  assert.equal(calls, 1);
  assert.equal(await f.store.read("ui-result-" + f.key, null), null);
});

test("current builds and native checks alone never constitute a capture pass", () => {
  const target = { headOid: "a".repeat(40) }, session = { live: true, digest: "b".repeat(64) };
  const counts = { builds: 2, routes: 4, checks: 8, failures: 0, nativeCases: 9, nativeRun: 9, nativePassed: 9,
    harnessTests: 103, pending: "needs_driver" };
  const parse = changes => captureReport({ ...target, attempt: "one", digest: session.digest, scope: "offline",
    ...counts, ...changes }, session, "one", target);
  assert.deepEqual(parse({ status: "passed" }), counts);
  for (const bad of [{ builds: 3 }, { nativePassed: 10 }, { nativeRun: 8 }, { pending: "passed" },
    { digest: "changed" }, { headOid: "stale" }, { attempt: "previous" }, { scope: "live" }]) {
    assert.throws(() => parse(bad));
  }
});

test("only complete, distinct, current dual-build routes produce a session receipt", async t => {
  const f = await automaticFixture(t);
  const plan = { ...f.target, runnerSha256: "b".repeat(64), pool: [7],
    live: { head: f.target.headOid, sha256: "e".repeat(64) } };
  const file = path.join(f.store.dataDirectory, f.key + ".session.json");
  await writeFile(file, JSON.stringify(plan));
  let calls = 0;
  f.prepare = async ({ session, attempt, target }) => {
    calls++;
    const runs = ["qt-review", "qt-analysis", "web-patient", "web-analysis"].map((name, i) => ({
      name, head: target.headOid, checks: 15, created: "2026-10-12T11:53:00Z", pid: 3 + i, hwnd: 23,
      exe: i < 2 ? "VanGogh.exe" : "CaptureService.exe", sha: (i < 2 ? "a" : "b").repeat(64), trace: String(i).repeat(64),
    }));
    const parse = patch => captureReport({ headOid: target.headOid, attempt, digest: session.digest, scope: "live",
      routes: 4, checks: 8, failures: 0, builds: 2, nativeCases: 9, nativeRun: 9, nativePassed: 9, runs, ...patch },
    session, attempt, target);
    for (const row of [{ head: "old" }, { trace: runs[0].trace }, { pid: 0 }, { sha: runs[0].sha }, { name: runs[0].name }]) {
      assert.throws(() => parse({ runs: [...runs.slice(0, 3), { ...runs[3], ...row }] }));
    }
    for (const patch of [{ nativePassed: 8 }, { runs: runs.slice(1) }, { builds: 1 }, { pending: "ui_interrupted" }]) {
      assert.throws(() => parse(patch));
    }
    return { receipt: parse({}).receipt };
  };
  f.restart();
  await f.tick();
  f.restart();
  const receipt = await f.tick();
  assert.equal(receipt?.status, "passed");
  assert.equal(receipt.cases.length, 4);
  assert.equal(receipt.webBuildSha256, "b".repeat(64));
  assert.match(receipt.sessionDigest, /^[a-f0-9]{64}$/);
  assert.equal(calls, 1);
  assert.equal(f.calls, 0);
  const first = await f.store.read("ui-request-" + f.key);
  await writeFile(file, JSON.stringify({ ...plan, runnerSha256: "4".repeat(64) }));
  f.restart();
  assert.equal(await f.tick(), null);
  const next = await f.tick();
  assert.equal(next.status, "passed");
  assert.notEqual(next.sessionDigest, receipt.sessionDigest);
  assert.notEqual((await f.store.read("ui-request-" + f.key)).requestId, first.requestId);
  assert.equal(calls, 2);
  const valid = await readFile(file);
  await writeFile(file, "{");
  assert.equal(await f.tick(), null);
  await writeFile(file, valid);
  assert.equal((await f.tick()).status, "passed");
  assert.equal(calls, 2);
  await rm(file);
  assert.equal(await f.tick(), null);
  assert.equal(f.calls, 0);
});

test("a pinned capture session supersedes a generic receipt for the same PR and Head", async t => {
  const f = await automaticFixture(t);
  await f.tick();
  assert.equal((await f.tick()).status, "passed");
  await writeFile(path.join(f.store.dataDirectory, f.key + ".session.json"),
    JSON.stringify({ ...f.target, runnerSha256: "b".repeat(64) }));
  f.prepare = async ({ session }) => {
    assert.ok(session);
    return { state: "needs_driver" };
  };
  f.restart();
  assert.equal(await f.tick(), null);
  assert.equal(await f.progress(), "needs_driver");
  assert.equal(f.calls, 1);
});

test("changing an explicit desktop profile never reuses a prior verdict", async t => {
  const f = await fixture(t);
  await f.install();
  await f.poll(f.target);
  assert.equal((await f.poll(f.target)).status, "passed");
  await f.install({ slot: 3 });
  f.restart();
  assert.equal(await f.poll(f.target), null);
  assert.equal((await f.poll(f.target)).status, "passed");
  assert.equal(f.calls, 2);
});

test("a historical database diff cannot override this attempt or a resumed UI run", async t => {
  const f = await automaticFixture(t);
  const host = { ...installation, workspaceRoot: f.store.dataDirectory };
  const progress = () => readOctUiProgress(f.store, f.item, undefined, host);
  f.prepare = async ({ attempt }) => {
    const dir = path.join(host.workspaceRoot, "Evidence", "MyDashboard", "QtUi", attempt);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "precheck.json"), JSON.stringify({ ok: false, databaseChanged: true }));
    for (const stage of ["yielded", "testing"]) {
      await writeFile(path.join(dir, "stage.txt"), stage);
      assert.equal(await progress(), stage);
    }
    return { state: "needs_driver" };
  };
  await writeFile(path.join(host.workspaceRoot, f.key + ".session.json"),
    JSON.stringify({ ...f.target, runnerSha256: "d".repeat(64), pool: [7] }));
  f.restart();
  await f.tick();
  assert.equal(await progress(), "needs_driver");
  assert.equal(f.calls, 0);
  assert.equal(await f.store.read("ui-result-" + f.key, null), null);
});

test("database and sample availability are retried after a restart without generating a UI pass", async t => {
  const f = await automaticFixture(t);
  const name = "ui-progress-" + f.key;
  const states = ["needs_database", "needs_sample", "needs_driver"];
  await writeFile(path.join(f.store.dataDirectory, f.key + ".session.json"),
    JSON.stringify({ ...f.target, runnerSha256: "d".repeat(64), pool: [7] }));
  f.prepare = async () => ({ state: states.shift() });
  for (const expected of [...states]) {
    f.restart();
    await f.tick();
    await f.tick();
    assert.equal(await f.progress(), expected);
    await f.store.write(name, { ...await f.store.read(name), updatedAt: "2000-01-01T00:00:00Z" });
  }
  await f.tick();
  assert.equal(await f.progress(), "needs_driver");
  assert.equal(await f.store.read("ui-result-" + f.key, null), null);
});

test("a skill plan survives restart and never acts as a UI verdict", async t => {
  const f = await automaticFixture(t);
  const skill = { digest: "f".repeat(64), count: 4, capture: true };
  const seen = [];
  f.prepare = async input => { seen.push(input.previousSkill); return { state: "needs_cases", skill }; };
  f.restart();
  assert.equal(await f.tick(), null);
  const key = "ui-progress-" + f.key;
  await f.store.write(key, { ...await f.store.read(key), updatedAt: "2000-01-01T00:00:00Z" });
  f.restart();
  assert.equal(await f.tick(), null);
  assert.deepEqual(seen, [undefined, skill]);
  assert.equal(f.calls, 0);
});

test("a case miss retries only matching after restart, including after a transient failure", async t => {
  const f = await automaticFixture(t);
  const progress = "ui-progress-" + f.key;
  const expire = async () => f.store.write(progress, { ...await f.store.read(progress), updatedAt: "2000-01-01T00:00:00Z" });
  const retries = [];
  const prepare = f.prepare;
  f.prepare = async input => {
    retries.push(Boolean(input.matchOnly));
    if (retries.length === 1) return { state: "needs_cases" };
    if (retries.length === 2) throw new Error("temporary");
    return prepare(input);
  };
  f.restart();
  await f.tick();
  f.restart();
  await f.tick();
  assert.deepEqual(retries, [false]);
  await expire();
  await f.tick();
  assert.equal(await f.progress(), "unavailable");
  await expire();
  await f.tick();
  assert.deepEqual(retries, [false, true, true]);
  assert.equal((await f.tick()).status, "passed");
  assert.equal(f.calls, 1);
});

test("old automatic case misses are classified once on upgrade without another model request", async t => {
  const f = await automaticFixture(t);
  const attempts = [];
  f.prepare = async input => {
    attempts.push(Boolean(input.matchOnly));
    return { state: "needs_cases" };
  };
  f.restart();
  const observe = () => f.poll(f.target, null, "pr", null, { discoveryOnly: true });
  await observe();
  const key = "ui-progress-" + f.key;
  const previous = await f.store.read(key);
  delete previous.discoveryOnly;
  await f.store.write(key, previous);
  f.restart();
  await observe();
  await observe();
  assert.deepEqual(attempts, [false, true]);
  assert.equal(f.calls, 0);
});

test("an explicit plan can test an observed packaging change without a discovery receipt", async t => {
  const f = await automaticFixture(t);
  f.prepare = async () => ({ state: "not_applicable" });
  f.restart();
  await f.poll(f.target, null, "pr", null, { discoveryOnly: true });
  assert.equal(await f.progress(), "not_applicable");
  assert.equal(await f.store.read("ui-result-" + f.key), null);
  await f.install();
  await f.tick();
  assert.equal((await f.tick()).status, "passed");
  assert.equal(f.calls, 1);
});

for (const [name, change] of [
  ["missing build plan", (_, r) => { delete r.plan; }],
  ["wrong plan digest", v => { v.profileHash = "4".repeat(64); }],
  ["changed Head", (_, r) => { r.plan.value.headOid = "5".repeat(40); }],
  ["changed slot", (_, r) => { r.plan.value.slot++; }],
  ["changed region", (_, r) => { r.plan.value.region = "USA"; }],
  ["missing database binding", (_, r) => { delete r.plan.value.databaseSha256; }],
  ["weakened assertion", (_, r) => { r.plan.value.cases[1].expect[0].enabled = false; }],
  ["missing patient match", v => { delete v.cases[0].matchedSha256; }],
  ["wrong examination", v => { v.cases[1].sample = "patient-search"; }],
  ["missing examination proof", v => { delete v.cases[1].matchedSha256; }],
  ["host disabled during test", (_, r, f) => f.store.write("host", { enabled: false })],
]) test("automatic run discards " + name, async t => {
  const f = await automaticFixture(t);
  f.change = (value, receipt) => change(value, receipt, f);
  await f.tick();
  assert.equal(f.calls, 1);
  assert.equal((await f.store.read("ui-progress-" + f.key)).state, "unavailable");
  assert.equal(await f.store.read("ui-result-" + f.key), null);
});

test("a matching local plan runs once across concurrent ticks and restart, then yields a Qt receipt", async t => {
  const f = await fixture(t);
  await f.install();
  const first = f.poll(f.target);
  assert.equal(await f.poll(f.target), null);
  assert.equal(await first, null);
  f.restart();
  const result = await f.poll(f.target);
  assert.equal(result.status, "passed");
  assert.equal(result.application, "VanGogh.exe");
  assert.equal(f.calls, 1);
  assert.equal(await f.progress(), null);
  assert.equal((await f.store.read("ui-progress-" + f.key)).state, "passed");
});

test("another worker leaves the current login or test attempt alone", async t => {
  const f = await fixture(t);
  await f.install();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.change = () => { started.resolve(); return f.calls === 1 ? finish.promise : null; };
  const first = f.poll(f.target);
  await started.promise;
  try {
    const progress = await f.store.read("ui-progress-" + f.key);
    assert.equal(progress.state, "running");
    f.restart();
    assert.equal(await f.poll(f.target), null);
    assert.equal(f.calls, 1);
    assert.deepEqual(await f.store.read("ui-progress-" + f.key), progress);
  } finally {
    finish.resolve();
    await first;
  }
  assert.equal((await f.poll(f.target)).status, "passed");
});

test("loss of local configuration cannot downgrade pending Qt work or start a desktop", async t => {
  const f = await fixture(t);
  const worker = octUiWorker(f.store, { installation: null, run: assert.fail });
  const poll = candidateUiTests(f.store, null, worker, null);
  await f.poll(f.target);
  assert.equal(await poll(f.target), null);
  assert.equal(await f.store.read("ui-request-" + canonicalJsonDigest(f.target), null), null);
  await f.store.write("automatic-own-pr-ui-tests", { repository: installation.repository });
  const next = { ...f.target, headOid: "c".repeat(40) };
  assert.equal(await poll(next), null);
  const key = canonicalJsonDigest(uiTarget(next, installation));
  assert.equal((await f.store.read("ui-request-" + key)).target.kind, "qt-desktop");
  const generic = { ...next, repository: "another/qt-docs" };
  assert.equal(await poll(generic), null);
  assert.deepEqual((await f.store.read("ui-request-" + canonicalJsonDigest(generic))).target, generic);
});

test("no plan, wrong build or a different repository cannot start the desktop", async t => {
  const f = await fixture(t);
  await f.poll(f.target);
  assert.equal(await f.progress(), "needs_build");
  await f.install({ headOid: "0".repeat(40) });
  await f.poll(f.target);
  await f.poll({ ...f.target, repository: "someone/imaging" });
  assert.equal(f.calls, 0);
});

test("the server can drain a running test without holding up the next coordination tick", async t => {
  const f = await fixture(t);
  await f.install();
  const { promise, resolve } = Promise.withResolvers();
  const tasks = [];
  const schedule = operation => { const task = operation(); tasks.push(task); return task; };
  f.change = () => promise;
  assert.equal(await f.poll(f.target, null, "parent", schedule), null);
  assert.equal(await f.poll(f.target, null, "parent", schedule), null);
  assert.equal(tasks.length, 1);
  resolve();
  await Promise.all(tasks);
  assert.equal((await f.poll(f.target, null, "parent", schedule)).status, "passed");
  assert.equal(tasks.length, 1);
});

for (const [name, region, change, expected] of [
  ["domestic result", "CN", true, undefined],
  ["FDA comparison enabled", "USA", true, undefined],
  ["FDA comparison restricted", "USA", false, "passed"],
]) test("a fixed Mesh case verifies the loaded examination and region — " + name, async t => {
  const f = await fixture(t);
  await f.install({ region: "USA", cases: [{ scenario: "fixed-mesh", name: "fixed", region: "USA" }] });
  f.change = value => {
    value.runtime.region = region;
    Object.assign(value.cases[0], { name: "fixed", region, sample: "fixed-posterior-mesh", matchedSha256: "0".repeat(64),
      modes: { Single: true, Change: change, OU: false } });
  };
  assert.equal(await f.poll(f.target), null);
  assert.equal((await f.store.read("ui-result-" + f.key))?.status, expected);
});

test("busy is retried, a smoke-only run survives restart without relaunch or assignment", async t => {
  const f = await fixture(t);
  await f.install({ cases: [] });
  f.change = v => { v.state = f.calls === 1 ? "busy" : "needs_cases"; };
  await f.poll(f.target);
  assert.equal(await f.progress(), "busy");
  await f.poll(f.target);
  f.restart();
  assert.equal(await f.poll(f.target), null);
  assert.equal(f.calls, 2);
  assert.equal(await f.progress(), "needs_cases");
  assert.equal(await readOctUiProgress(f.store, { ...f.item, headRefOid: "1".repeat(40) }, undefined, installation), null);
  assert.equal(await f.store.read("ui-result-" + f.key), null);
  await f.install();
  f.change = v => { v.state = v.cases[0].status = "failed"; };
  assert.equal(await f.poll(f.target), null);
  assert.equal(await f.progress(), "failed");
  assert.equal((await f.poll(f.target)).status, "failed");
});

for (const [name, change] of [
  ["previous attempt", v => { v.attempt = "previous"; }],
  ["wrong executable", v => { v.runtime.exe_sha256 = "0".repeat(64); }],
  ["wrong head", v => { v.runtime.head = "0".repeat(40); }],
  ["unexecuted case", v => { v.cases = []; }],
  ["missing capture", v => { delete v.cases[0].screenshotSha256; }],
  ["other case", v => { v.cases[0].name = "other"; }],
  ["old profile", (v, f) => f.install({ slot: 3 })],
  ["replaced request", (v, f) => f.store.write("ui-request-" + f.key, { requestId: "changed", target: uiTarget(f.target, installation) })],
]) test("rejects " + name + " before writing a verdict", async t => {
  const f = await fixture(t);
  await f.install();
  f.change = v => change(v, f);
  assert.equal(await f.poll(f.target), null);
  assert.equal(await f.store.read("ui-result-" + f.key), null);
});

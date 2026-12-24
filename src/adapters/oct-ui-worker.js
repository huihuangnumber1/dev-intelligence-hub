import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { canonicalJsonDigest } from "../lib/canonical-json-digest.js";
import { ProcessExclusiveGuard } from "../lib/process-exclusive-guard.js";
import { uiTarget, verifiedUiReceipt } from "./candidate-ui-tests.js";
import { octHost } from "./oct-host.js";

const execute = promisify(execFile);
const runner = fileURLToPath(new URL("../../scripts/Invoke-OctUi.ps1", import.meta.url));
const digest = data => createHash("sha256").update(data).digest("hex");
const sha = /^[a-f0-9]{64}$/u;
const retryable = ["needs_cases", "login_required", "unavailable", "needs_build", "needs_sample", "needs_database",
  "needs_driver", "build_failed"];
const states = new Set([...retryable, "busy", "running", "planning", "session_failed", "native_failed", "ui_interrupted"]);
const evidenceDirectory = (installation, attempt) =>
  path.join(installation.workspaceRoot, "Evidence", "MyDashboard", "QtUi", attempt);

function matchesCase(row, expected, region) {
  if (!row || !expected || row.name !== expected.name || !sha.test(row.screenshotSha256) ||
      !["passed", "failed"].includes(row.status)) return false;
  if (expected.then || expected.view || row.steps !== undefined) {
    const plan = [expected, ...(expected.then ?? [])];
    const steps = row.steps;
    if (!Array.isArray(steps) || !steps.length || steps.length > plan.length ||
        (row.status === "passed" && steps.length !== plan.length) ||
        row.screenshotSha256 !== steps.at(-1).screenshotSha256 ||
        steps.filter(step => step.repaired).length > 1 ||
        !steps.every((step, index) => step.tab === plan[index].tab && step.view === (plan[index].view ?? "") &&
          sha.test(step.screenshotSha256) && (step.repaired === undefined || step.repaired === true) &&
          step.status === (index === steps.length - 1 ? row.status : "passed"))) return false;
  }
  if (expected.scenario === "patient-search" || expected.loadExam === true) {
    return row.sample === (expected.loadExam ? "loaded-exam" : "patient-search") &&
      row.region === region && sha.test(row.matchedSha256);
  }
  if (expected.scenario !== "fixed-mesh") return !expected.scenario;
  const modes = row.modes;
  return row.sample === "fixed-posterior-mesh" && row.region === region && expected.region === region &&
    sha.test(row.matchedSha256) && modes?.Single === true && typeof modes.Change === "boolean" &&
    typeof modes.OU === "boolean" && (row.status === "passed") ===
      (region === "USA" ? !modes.Change && !modes.OU : region === "CN" && modes.Change);
}

async function localJson(file) {
  if (path.relative(file, await realpath(file)) || (await stat(file)).size > 128 * 1024) throw new Error("Invalid local UI file");
  const data = await readFile(file);
  return { value: JSON.parse(data.toString("utf8").trimStart()), hash: digest(data) };
}

async function desktopBusy(root) {
  // The shared Windows runner locks byte zero. Opening the file alone succeeds.
  try { await readFile(path.join(root, "Runtime", "Shared", "VanGoghUiTest", "locks", "ui.lock")); }
  catch (error) { return error.code !== "ENOENT"; }
  return false;
}

async function launch({ key, requestId, hash, attempt, recipe }, installation) {
  const shell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const dir = evidenceDirectory(installation, attempt);
  if (recipe) {
    await mkdir(dir, { recursive: true });
    const input = JSON.stringify({ ...recipe, hostHash: hash });
    await writeFile(path.join(dir, "recipe.json"), input, { flag: "wx" });
    hash = digest(input);
  }
  await execute(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", runner,
    "-Key", key, "-RequestId", requestId, "-ProfileHash", hash, "-Attempt", attempt, ...(recipe ? ["-Automatic"] : [])],
  { windowsHide: true, timeout: recipe ? 7_200_000 : 1_560_000, maxBuffer: 64 * 1024, cwd: path.dirname(runner) });
  const receipt = await localJson(path.join(dir, "receipt.json"));
  if (recipe && states.has(receipt.value.state)) {
    if (receipt.value.requestId !== requestId || receipt.value.attempt !== attempt) throw new Error("Wrong Qt run");
    return { state: receipt.value.state };
  }
  if (recipe) receipt.plan = await localJson(path.join(dir, "plan.json"));
  return receipt;
}

// Resolve the same local input before scheduling, accepting a cached result,
// and dispatching a worker. Never replace a pinned session with a tab check.
async function planRevision(profiles, key, target) {
  if (!profiles) return;
  for (const type of target.pullRequest ? ["session", "profile"] : ["profile"]) {
    const file = path.join(profiles, key + (type === "session" ? ".session.json" : ".json"));
    try {
      return type + ":" + (await localJson(file)).hash;
    } catch (error) {
      if (error.code !== "ENOENT") return "invalid";
    }
  }
}

export function octUiWorker(store, { installation = octHost, run = launch, prepare, busy = desktopBusy,
  profiles = installation && path.join(installation.workspaceRoot, "Config", "MyDashboard", "QtUi") } = {}) {
  const worker = async ({ key, request, signal, context, parentTask }) => {
    const { requestId, target } = request;
    if (!installation || target.repository !== installation.repository || key !== canonicalJsonDigest(target) ||
        !/^[a-f0-9]{40}$/u.test(target.headOid) || !/^[0-9a-f-]{36}$/u.test(requestId)) return null;
    const name = "ui-progress-" + key;
    const previous = await store.read(name, null);
    let file = path.join(profiles, key + ".json");
    let hash, attempt, matchOnly, profile, host, session;
    let skill = previous?.requestId === requestId ? previous.skill : undefined;
    async function record(state) {
      if (previous?.requestId === requestId && previous.state === state && previous.hash === hash &&
          previous.sessionDigest === session?.digest && !attempt) return;
      await store.write(name, { requestId, state, hash, attempt, matchOnly, skill: skill ?? null,
        ...(session && { sessionDigest: session.digest }),
        discoveryOnly: context?.discoveryOnly === true && Boolean(host),
        ...(typeof context?.repairQa === "function" && { delegated: true }), updatedAt: new Date().toISOString() });
    }
    const revision = await planRevision(profiles, key, target);
    if (revision === "invalid" || revision !== request.planRevision) return record("unavailable");
    if (revision?.startsWith("profile:")) {
      try { ({ value: profile, hash } = await localJson(file)); }
      catch { return record("unavailable"); }
      if (revision !== "profile:" + hash) return record("unavailable");
    } else {
      if (!request.automatic || !prepare || !context) return record("needs_build");
      file = path.join(profiles, "host.json");
      try { ({ value: host, hash } = await localJson(file)); }
      catch { return record("needs_build"); }
      if (host?.enabled !== true) return record("needs_build");
      if (revision?.startsWith("session:")) {
        try {
          const plan = await localJson(path.join(profiles, key + ".session.json"));
          if (revision !== "session:" + plan.hash || plan.value?.headOid !== target.headOid || plan.value?.pullRequest !== target.pullRequest ||
              plan.value?.repository !== target.repository || !sha.test(plan.value?.runnerSha256)) return record("unavailable");
          session = { key, digest: plan.hash, runnerSha256: plan.value.runnerSha256 };
          if (plan.value.pool !== undefined) {
            if (!Array.isArray(plan.value.pool) || !plan.value.pool.length || plan.value.pool.length > 8 ||
                !plan.value.pool.every(n => Number.isInteger(n) && n >= 1 && n <= 8)) return record("unavailable");
            session.pool = plan.value.pool.map(slot => ({ slot, region: "CN" }));
          }
          if (plan.value.live) {
            if (!session.pool || plan.value.live.head !== target.headOid || !sha.test(plan.value.live.sha256)) {
              return record("unavailable");
            }
            session.live = true;
          }
        } catch { return record("unavailable"); }
      }
    }
    if (!host && (profile?.headOid !== target.headOid || !sha.test(profile.buildSha256) || !sha.test(profile.databaseSha256) ||
        !Number.isInteger(profile.slot) || profile.slot < 1 || profile.slot > 8)) return record("needs_build");
    if (previous?.requestId === requestId && previous.hash === hash && previous.sessionDigest === session?.digest) {
      // A plan without an executor can only progress when the local plan changes.
      if (session && (["session_failed", "native_failed", "ui_interrupted"].includes(previous.state) ||
          (previous.state === "needs_driver" && !session.live))) return null;
      const elapsed = Date.now() - Date.parse(previous.updatedAt);
      if (previous.state === "busy" && host && elapsed < 30000) return null;
      // Keep the current build and component results visible. Recheck the
      // actual exclusive lease in the runner before dispatching any input.
      if (session?.live && previous.state === "busy" && skill?.session?.builds === 2 &&
          await busy(installation.workspaceRoot)) return null;
      const unclassified = host && previous.state === "needs_cases" &&
        (!Object.hasOwn(previous, "skill") || (context.discoveryOnly === true && previous.discoveryOnly === undefined));
      const nowRequired = host && previous.state === "unavailable" && (
        (previous.discoveryOnly === true && context.discoveryOnly !== true) ||
        (!previous.delegated && typeof context.repairQa === "function"));
      if (!unclassified && !nowRequired && retryable.includes(previous.state) &&
          (elapsed < 900000 || (!host && !["needs_sample", "needs_database"].includes(previous.state)))) return null;
      // Keep checking the verified library after a miss, without billing another
      // generation on each retry, even across temporary host failures.
      matchOnly = ["needs_cases", "needs_driver"].includes(previous.state) || previous.matchOnly === true;
    }
    if (previous?.sessionDigest !== session?.digest) skill = undefined;
    signal?.throwIfAborted();
    // A second host process must not replace the active attempt's progress
    // while the first process is still acquiring RepoPool or waiting for login.
    const guard = new ProcessExclusiveGuard({ name: "mydashboard-qt-" + digest(path.resolve(profiles)) });
    try {
      await guard.acquire();
      signal?.throwIfAborted();
      if (session?.live && previous?.requestId === requestId && previous.sessionDigest === session.digest &&
          /^[a-f0-9-]{36}$/.test(previous.attempt)) {
        const marker = path.join(evidenceDirectory(installation, previous.attempt), "ui-started");
        // The worker may have exited after sending input but before recording
        // the outcome. Never repeat the gesture on the next scheduler tick.
        if (await stat(marker).catch(error => error.code !== "ENOENT")) {
          attempt = previous.attempt;
          return record("ui_interrupted");
        }
      }
      attempt = randomUUID();
      let recipe, catalog, checkOwner;
      if (host) {
        await record("planning");
        const selected = await prepare({ target, context, parentTask, signal, host, matchOnly, previousSkill: skill, session, attempt,
          lease: "dashboard-ui-" + key });
        skill = selected.skill ?? (session || skill?.session ? null : skill);
        if (selected.state) return record(selected.state);
        if (session?.live && selected.receipt) {
          const receipt = { ...selected.receipt, requestId, planRevision: revision };
          if (receipt.attempt !== attempt || !verifiedUiReceipt(request, receipt) ||
              (await localJson(file)).hash !== hash ||
              (await localJson(path.join(profiles, key + ".session.json"))).hash !== session.digest) return record("ui_interrupted");
          return receipt;
        }
        if (session) return record("needs_driver");
        ({ recipe, catalog, checkOwner } = selected);
        if (!recipe || recipe.headOid !== target.headOid || !recipe.cases?.length) return record("needs_cases");
      }
      signal?.throwIfAborted();
      if (checkOwner && !await checkOwner()) return record("unavailable");
      await record("running");
      const result = await run({ key, requestId, hash, attempt, recipe }, installation);
      if (result.state && states.has(result.state)) return record(result.state);
      const { value, hash: evidenceSha256, plan } = result;
      if (recipe) {
        profile = plan?.value;
        if (!profile || profile.headOid !== target.headOid || profile.region !== recipe.region ||
            profile.slot !== recipe.slot || !sha.test(profile.buildSha256) || !sha.test(profile.databaseSha256) ||
            !isDeepStrictEqual(profile.cases, recipe.cases) || !sha.test(plan.hash)) return record("unavailable");
      }
      if (value.requestId !== requestId || value.attempt !== attempt || value.profileHash !== (recipe ? plan.hash : hash) ||
          (await localJson(file)).hash !== hash) return record("unavailable");
      if (states.has(value.state) && value.state !== "running") return record(value.state);
      const cases = profile.cases;
      if (!Array.isArray(cases) || !cases.length || !Array.isArray(value.cases) ||
          !["passed", "failed"].includes(value.state) || value.cases.length !== cases.length ||
          !value.cases.every((row, index) => matchesCase(row, cases[index], profile.region)) ||
          (profile.region && value.runtime?.region !== profile.region) ||
          (value.state === "passed") !== value.cases.every(row => row.status === "passed") ||
          value.runtime?.exe_sha256 !== profile.buildSha256 || value.runtime.head !== target.headOid ||
          !value.runtime.hwnd || !value.runtime.created_utc) return record("unavailable");
      if (checkOwner && !await checkOwner()) return record("ui_interrupted");
      if (await planRevision(profiles, key, target) !== revision) return record("ui_interrupted");
      const steps = value.cases.flatMap(row => row.steps ?? []);
      return { requestId, attempt, ...(revision && { planRevision: revision }), ...(catalog ? { catalog } : {}),
        ...(steps.length && { script: { steps: steps.length, repairs: steps.filter(step => step.repaired).length } }),
        headOid: target.headOid, status: value.state, buildSha256: profile.buildSha256,
        evidenceSha256, runtime: value.runtime, cases: value.cases.map(({ name, status }) => ({ name, status })) };
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code === "PROCESS_GUARD_HELD") return null;
      return record("unavailable");
    } finally {
      await guard.close();
    }
  };
  worker.planRevision = (key, target) => planRevision(profiles, key, target);
  return worker;
}

export async function readOctUiProgress(store, item, target, installation = octHost) {
  target ??= uiTarget({ repository: item.repo, pullRequest: item.number, headOid: item.headRefOid }, installation);
  if (target.kind !== "qt-desktop") return null;
  const key = canonicalJsonDigest(target);
  const request = await store.read("ui-request-" + key, null);
  if (!request?.requestId || !request.target || canonicalJsonDigest(request.target) !== key) return null;
  const result = await store.read("ui-result-" + key, null);
  const verified = verifiedUiReceipt(request, result);
  if (verified) return verified.status === "failed" ? "failed" : null;
  const progress = await store.read("ui-progress-" + key, null);
  if (installation && target.repository === installation.repository &&
      progress?.requestId === request.requestId && (progress.state === "running" ||
        (progress.state === "planning" && progress.sessionDigest)) &&
      /^[a-f0-9-]{36}$/.test(progress.attempt)) {
    const directory = evidenceDirectory(installation, progress.attempt);
    const stage = await readFile(path.join(directory, "stage.txt"), "utf8").catch(() => "");
    if (["building", "restoring", "preparing", "yielded"].includes(stage)) return stage;
    if (await stat(path.join(directory, "login.json")).catch(() => null) &&
        !await stat(path.join(directory, "ready.json")).catch(() => null)) return "login_required";
    if (stage === "testing") return stage;
  }
  if (progress?.requestId !== request.requestId) return request.automatic === true ? "queued" : "manual_plan";
  return states.has(progress.state) || progress.state === "not_applicable" ? progress.state : "unavailable";
}

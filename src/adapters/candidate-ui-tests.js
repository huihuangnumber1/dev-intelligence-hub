import { randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { canonicalJsonDigest } from "../lib/canonical-json-digest.js";
import { octHost } from "./oct-host.js";

// VanGogh's session preflight alone has both verification flags set to false.
// Require the desktop worker's post-launch binding for the same executable.
function verifiedVanGogh(target, result) {
  const run = result.runtime;
  return run?.kind === "qt-desktop" && run.head === target.headOid &&
    typeof run.exe === "string" && path.win32.basename(run.exe).toLowerCase() === "vangogh.exe" &&
    run.exe_sha256 === result.buildSha256 && Number.isSafeInteger(run.attached_pid) && run.attached_pid > 0 &&
    run.source_build_binding_verified === true && run.running_build_binding_verified === true;
}

// Only the local desktop test worker and the host share this store. No job,
// model response, browser action or GitHub comment can supply a test result.
function desktopTarget(candidate) {
  return { ...candidate, kind: "qt-desktop", application: "VanGogh.exe", skill: "vangogh-c5-ui-test" };
}

export function uiTarget(candidate, installation = octHost) {
  return installation && candidate.repository === installation.repository ? desktopTarget(candidate) : candidate;
}

export function verifiedUiReceipt(request, result) {
  const { target } = request;
  const desktop = target.kind === "qt-desktop";
  if (request.planRevision !== undefined && (typeof request.planRevision !== "string" ||
      !/^(?:session|profile):[a-f0-9]{64}$/.test(request.planRevision))) return null;
  const session = request.planRevision?.startsWith("session:");
  if (!result || result.requestId !== request.requestId || result.headOid !== target.headOid ||
      request.planRevision !== result.planRevision ||
      (session && (!Array.isArray(result.cases) || result.sessionDigest !== request.planRevision.slice(8) ||
        !/^[a-f0-9]{64}$/.test(result.webBuildSha256) || result.webBuildSha256 === result.buildSha256 ||
        !isDeepStrictEqual(result.cases.map(row => row?.name), ["qt-review", "qt-analysis", "web-patient", "web-analysis"]))) ||
      (desktop && !verifiedVanGogh(target, result)) ||
      !["passed", "failed"].includes(result.status) || !/^[a-f0-9]{64}$/.test(result.buildSha256) ||
      !/^[a-f0-9]{64}$/.test(result.evidenceSha256) || !Array.isArray(result.cases) || !result.cases.length ||
      !result.cases.every(row => typeof row?.name === "string" && row.name.trim() && row.name.length <= 200 &&
        ["passed", "failed"].includes(row.status)) ||
      (result.status === "passed") !== result.cases.every(row => row.status === "passed")) return null;
  return { status: result.status, headOid: target.headOid, buildSha256: result.buildSha256,
    ...(session && { sessionDigest: result.sessionDigest, webBuildSha256: result.webBuildSha256 }),
    ...(desktop ? { kind: target.kind, application: target.application } : {}),
    evidenceSha256: result.evidenceSha256, cases: result.cases.map(({ name, status }) => ({ name, status })) };
}

export function candidateUiTests(store, desktopPlan, worker, installation = octHost) {
  const inFlight = new Set();
  async function poll(target, key, signal, parentTask, schedule, context) {
    const desktop = target.kind === "qt-desktop";
    const name = "ui-request-" + key;
    let request = await store.read(name, null, { signal: signal ?? undefined });
    if (request && (!isDeepStrictEqual(request.target, target) || typeof request.requestId !== "string")) return null;
    const planRevision = desktop && worker?.planRevision ? await worker.planRevision(key, target) : undefined;
    // A missing plan cannot downgrade a bound request to generic assertions.
    if (planRevision === "invalid" || (request?.planRevision && !planRevision)) return null;
    if (!request || request.planRevision !== planRevision) {
      // An advisory slot can change while the request waits. Never use it as
      // part of the candidate identity or as evidence of an actual checkout.
      const pending = { requestId: randomUUID(), target };
      if (planRevision) pending.planRevision = planRevision;
      if (request ? request.automatic === true : desktop && worker && context) pending.automatic = true;
      // The Windows worker rechecks its exact slot under the pool lock.
      // An eight-slot discovery scan can otherwise delay the entire queue.
      if (desktop && !worker && desktopPlan && parentTask) {
        try { pending.repoPool = await desktopPlan(target, parentTask, signal ?? undefined); }
        catch { signal?.throwIfAborted(); }
      }
      signal?.throwIfAborted();
      await store.write(name, pending);
      request = pending;
    }
    const result = await store.read("ui-result-" + key, null, { signal: signal ?? undefined });
    const existing = verifiedUiReceipt(request, result);
    if (existing || !desktop || !worker) return existing;
    // Stop discovery without creating a receipt or waiving a subsequent required test.
    if (context?.discoveryOnly === true && request.automatic === true && target.pullRequest) {
      const progress = await store.read("ui-progress-" + key, null);
      if (progress?.requestId === request.requestId && progress.state === "not_applicable") {
        return { status: "not_applicable", headOid: target.headOid };
      }
    }
    signal?.throwIfAborted();
    if (schedule) {
      // The server tracks the operation through shutdown and backup. A desktop
      // login can take minutes and must not hold up the next coordination cycle.
      const operation = schedule(() => execute(key, request, signal, context, parentTask));
      running.set(key, operation);
      const release = () => running.delete(key);
      operation.then(release, release);
    } else {
      await execute(key, request, signal, context, parentTask);
    }
    return null;
  }

  async function execute(key, request, signal, context, parentTask) {
    const completed = await worker({ key, request, signal, context, parentTask });
    const verified = verifiedUiReceipt(request, completed);
    if (!verified || !isDeepStrictEqual(request, await store.read("ui-request-" + key, null))) return;
    await store.write("ui-result-" + key, completed);
    const progress = await store.read("ui-progress-" + key, null);
    if (progress?.requestId === request.requestId) {
      await store.write("ui-progress-" + key, { ...progress, attempt: completed.attempt ?? progress.attempt,
        state: verified.status, updatedAt: new Date().toISOString() });
    }
  }
  const running = new Map();
  const test = async (candidate, signal, parentTask, schedule, context) => {
    signal?.throwIfAborted();
    let target = uiTarget(candidate, installation);
    if (target.kind !== "qt-desktop") {
      // Losing the host configuration must not turn a known desktop test
      // into a generic UI receipt. Older checkpoints did not carry a repo.
      const desktop = desktopTarget(candidate);
      const saved = await store.read("automatic-own-pr-ui-tests", null);
      if (saved?.repository === candidate.repository ||
          await store.read("ui-request-" + canonicalJsonDigest(desktop), null)) target = desktop;
    }
    const key = canonicalJsonDigest(target);
    if (inFlight.has(key) || running.has(key)) return null;
    inFlight.add(key);
    try { return await poll(target, key, signal, parentTask, schedule, context); } finally { inFlight.delete(key); }
  };
  if (worker?.planRevision) test.planRevision = candidate => {
    const target = uiTarget(candidate, installation);
    return worker.planRevision(canonicalJsonDigest(target), target);
  };
  return test;
}

import { readdir } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { reusableCase, smokeChecks } from "../domain/oct-ui-cases.js";
import { canonicalJsonDigest } from "../lib/canonical-json-digest.js";
import { verifiedUiReceipt } from "./candidate-ui-tests.js";
import { readOctUiProgress } from "./oct-ui-worker.js";
import { octHost } from "./oct-host.js";

function localTarget(request, key, installation) {
  const target = request?.target;
  if (target?.repository !== installation.repository || target.kind !== "qt-desktop" ||
      target.application !== "VanGogh.exe" || target.skill !== "vangogh-c5-ui-test" ||
      typeof target.headOid !== "string" || !/^[0-9a-f]{40}$/.test(target.headOid) ||
      typeof request.requestId !== "string" || !/^[a-f0-9-]{36}$/.test(request.requestId) ||
      canonicalJsonDigest(target) !== key) return null;
  if (target.pullRequest == null) {
    const source = typeof target.issue === "string" && /^github:issue:([^#]+)#[1-9]\d*$/.exec(target.issue)?.[1];
    if (!source || (source !== installation.issueRepository && source !== installation.repository)) return null;
  } else if (!Number.isSafeInteger(target.pullRequest) || target.pullRequest < 1 || target.issue != null) return null;
  return target;
}

function checkedCatalog(result, receipt) {
  if (receipt?.status !== "passed" || receipt.cases.length > 12) return [];
  const { region } = result.runtime;
  // The first FDA run predates the catalog. Only its exact built-in case has
  // a known meaning. No other free-form result name can define a future test.
  if (!Object.hasOwn(result, "catalog") && region === "USA" && receipt.cases.length === 1 &&
      receipt.cases[0].name === "FDA fixed Mesh comparison access") {
    return [reusableCase(region, { scenario: "fixed-mesh" }, [])];
  }
  if (!Array.isArray(result.catalog) || result.catalog.length !== receipt.cases.length) return [];
  const checked = [];
  for (const [index, row] of result.catalog.entries()) {
    const entry = reusableCase(region, row?.test, row?.files);
    if (!entry || !isDeepStrictEqual(entry, row) || entry.test.name !== receipt.cases[index].name) return [];
    checked.push(entry);
  }
  return checked;
}

function timestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : "";
}

// This is a read-only projection of receipts, never a second pass ledger.
async function inventory(store, requests, installation) {
  if (!installation || !store?.dataDirectory) return [];
  let entries;
  try {
    entries = await readdir(store.dataDirectory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const names = new Set(entries.filter(file => file.isFile() &&
    /^(?:ui-(request|result|progress)-[0-9a-f]{64}|automatic-own-pr-ui-tests)\.json$/.test(file.name))
    .map(file => file.name.slice(0, -5)));
  const read = async name => {
    if (!names.has(name)) return null;
    try { return await store.read(name, null); }
    catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  };
  const checkpoint = requests && await read("automatic-own-pr-ui-tests");
  const observed = checkpoint?.repository && checkpoint.repository !== installation.repository ? null : checkpoint?.heads;
  const cases = new Map();
  for (const name of names) {
    if (!name.startsWith("ui-request-")) continue;
    const key = name.slice("ui-request-".length);
    if (!requests && !names.has("ui-result-" + key)) continue;
    const request = await read(name);
    const target = localTarget(request, key, installation);
    if (!target) continue;
    const { repository, headOid, pullRequest = null } = target;
    const resultKey = "ui-result-" + key;
    const progressKey = "ui-progress-" + key;
    const [result, progress] = await Promise.all([read(resultKey), read(progressKey)]);
    const receipt = verifiedUiReceipt(request, result);
    const current = progress?.requestId === request.requestId ? progress : null;
    const updatedAt = timestamp(current?.updatedAt) || timestamp(receipt && result.runtime.created_utc);
    if (requests) {
      const snapshot = new Map([[name, request], [resultKey, result], [progressKey, progress]]);
      const stage = receipt?.status ?? await readOctUiProgress({ read: k => snapshot.get(k) }, null, target, installation) ?? "queued";
      const state = !receipt && current?.state === "running" ? "running" : stage;
      const watch = pullRequest && observed?.[pullRequest];
      // Only the observation checkpoint can retire an unfinished automatic request.
      // Older records lack the discovery flag, so require an exact stopped Head.
      const stopped = watch && request.automatic === true && !result && !["planning", "running", "not_applicable"].includes(state) &&
        (watch.headOid === headOid ? watch.stopped === true && current?.discoveryOnly !== false
          : current?.discoveryOnly === true && /^[a-f0-9]{40}$/.test(watch.headOid));
      const skill = current?.skill;
      const smoke = !stopped && !receipt && ["needs_cases", "needs_driver"].includes(stage)
        ? smokeChecks(skill?.smoke) : [];
      const selected = Number.isSafeInteger(skill?.count) && skill.count > 0 && skill.count <= 80;
      const summary = skill?.session;
      const session = !stopped && summary && ["needs_driver", "needs_database", "needs_sample", "session_failed",
        "build_failed", "native_failed", "ui_interrupted", "busy"].includes(stage) && {
        routes: summary.routes, nativeCases: summary.nativeCases, checks: summary.checks,
        failures: summary.failures, harnessTests: summary.harnessTests ?? 0,
        builds: summary.builds ?? 0, nativeRun: summary.nativeRun ?? 0, nativePassed: summary.nativePassed ?? 0,
      };
      requests.push({ repository, pullRequest, issue: target.issue ?? "", headOid, state, stage: stopped ? "stopped" : stage, updatedAt,
        ...(receipt && result.script && { script: result.script }),
        ...(smoke.length && { smoke }),
        ...(session && Object.values(session).every(n => Number.isSafeInteger(n) && n >= 0 && n <= 500) && { session }),
        ...(selected && !stopped && { skillPoints: skill.count, capture: skill.capture === true }) });
    }
    for (const entry of checkedCatalog(result, receipt)) {
      const previous = cases.get(entry.id);
      const heads = previous?.heads ?? new Set();
      heads.add(headOid);
      const latest = previous && previous.lastPassedAt > updatedAt ? previous : { entry, lastHead: headOid, lastPassedAt: updatedAt };
      const files = previous ? previous.entry.files.concat(entry.files) : entry.files;
      cases.set(entry.id, { ...latest, heads, entry: reusableCase(entry.region, latest.entry.test, files) });
    }
  }
  return [...cases.values()].sort((a, b) => b.lastPassedAt.localeCompare(a.lastPassedAt) || a.entry.id.localeCompare(b.entry.id));
}

export async function verifiedOctCases(store, installation = octHost) {
  return (await inventory(store, null, installation)).map(row => row.entry);
}

export async function octUiInventory(store, installation = octHost) {
  const requests = [];
  const rows = await inventory(store, requests, installation);
  const cases = rows.map(({ entry, heads, lastHead, lastPassedAt }) => {
    const { id, region, test, files } = entry;
    const title = test.scenario === "fixed-mesh" ? "固定 Mesh 比较模式" : test.scenario === "patient-search"
      ? "患者检索与检查匹配" : `${test.tab} 控件检查 · ${id.slice(0, 8)}`;
    const scope = test.scenario ? "按功能匹配" : `${files.length} 个相关源文件`;
    return { id, region, title, scenario: test.scenario ?? test.tab, scope, passes: heads.size, lastHead, lastPassedAt };
  });
  return { cases, requests: requests.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
}

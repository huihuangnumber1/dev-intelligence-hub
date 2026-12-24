import { normalizeReviewReadTarget } from "./review-read-target.js";
import { canonicalJsonDigest } from "../lib/canonical-json-digest.js";
import { types } from "node:util";

export const INDEPENDENT_REVIEW_PERSPECTIVES = Object.freeze([
  "correctness-state", "testing-recovery", "security-performance-concurrency",
]);

export const INDEPENDENT_REVIEW_SCHEMA = Object.freeze({
  type: "object", additionalProperties: false,
  required: ["schemaVersion", "summary", "findings", "limitations"],
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    summary: { type: "string", maxLength: 2000 },
    findings: { type: "array", maxItems: 8, items: {
      type: "object", additionalProperties: false,
      required: ["severity", "title", "path", "line", "evidence"],
      properties: {
        severity: { type: "string", enum: ["P1", "P2", "P3"] },
        title: { type: "string", maxLength: 200 },
        path: { type: "string", maxLength: 1024 },
        line: { type: "integer", minimum: 1 },
        evidence: { type: "string", maxLength: 1200 },
      },
    } },
    limitations: { type: "array", maxItems: 6, items: { type: "string", maxLength: 600 } },
  },
});

function invalid() {
  return Object.assign(new Error("Independent review evidence is invalid"), {
    code: "NATIVE_INDEPENDENT_REVIEW_INVALID", statusCode: 503,
  });
}

function exact(value, keys) {
  if (!value || types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== keys.length || keys.some(key => {
        const field = Object.getOwnPropertyDescriptor(value, key);
        return !field?.enumerable || !Object.hasOwn(field, "value");
      })) throw invalid();
  return value;
}

function text(value, maximum) {
  if (typeof value !== "string" || !value.trim() || value.length > maximum ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw invalid();
  return value;
}

export function independentReviewBinding(value) {
  exact(value, ["target", "model", "reasoningEffort", "sourceDigest"]);
  const target = normalizeReviewReadTarget(value.target);
  if (!target.feedbackSnapshot) throw invalid();
  const model = text(value.model, 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/u.test(model) ||
      value.reasoningEffort !== null && !["low", "medium", "high", "xhigh", "max", "ultra"].includes(value.reasoningEffort)) throw invalid();
  if (typeof value.sourceDigest !== "string" || !/^[a-f0-9]{64}$/u.test(value.sourceDigest)) throw invalid();
  const binding = { schemaVersion: 1, target, model, reasoningEffort: value.reasoningEffort, sourceDigest: value.sourceDigest };
  return Object.freeze({ ...binding, bindingDigest: canonicalJsonDigest(binding) });
}

// This is only the existing skill's objective size floor, never a T1/T2 verdict.
// Smaller changes still need the original model's semantic risk classification.
export function independentReviewSizeFloor(manifest, rawTarget) {
  const target = normalizeReviewReadTarget(rawTarget);
  if (!manifest || manifest.repository !== target.gitTarget.baseRepository ||
      manifest.pullRequestNumber !== target.pullRequestNumber || manifest.head !== target.gitTarget.headRefOid ||
      manifest.base !== target.gitTarget.baseRefOid || !Array.isArray(manifest.files) ||
      manifest.changedFiles !== manifest.files.length) throw invalid();
  let sourceLines = 0;
  for (const file of manifest.files) {
    if (!file || typeof file.path !== "string" || !Number.isSafeInteger(file.additions) || file.additions < 0 ||
        !Number.isSafeInteger(file.deletions) || file.deletions < 0) throw invalid();
    if (/\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|js|jsx|mjs|cjs|ts|tsx|py|rs|go|java|kt|cs|swift|sh|bash|ps1|m|mm|scala|rb|php|lua|sql|qml|vue|svelte)$/iu.test(file.path)) {
      sourceLines += file.additions + file.deletions;
      if (!Number.isSafeInteger(sourceLines)) throw invalid();
    }
  }
  return sourceLines >= 200 ? Object.freeze({ tier: "T3", basis: "source-line-count", sourceLines }) : null;
}

export function independentReviewResult(value) {
  exact(value, ["schemaVersion", "summary", "findings", "limitations"]);
  if (value.schemaVersion !== 1 || !Array.isArray(value.findings) || value.findings.length > 8 ||
      !Array.isArray(value.limitations) || value.limitations.length > 6) throw invalid();
  const findings = Array.from(value.findings).map(entry => {
    exact(entry, ["severity", "title", "path", "line", "evidence"]);
    if (!["P1", "P2", "P3"].includes(entry.severity) || !Number.isSafeInteger(entry.line) || entry.line < 1) throw invalid();
    const file = text(entry.path, 1024);
    if (file.startsWith("/") || file.includes("\\") || file.includes(":") ||
        file.split("/").some(part => !part || [".", ".."].includes(part))) throw invalid();
    return Object.freeze({ severity: entry.severity, title: text(entry.title, 200), path: file,
      line: entry.line, evidence: text(entry.evidence, 1200) });
  });
  return Object.freeze({ schemaVersion: 1, summary: text(value.summary, 2000),
    findings: Object.freeze(findings), limitations: Object.freeze(Array.from(value.limitations).map(entry => text(entry, 600))) });
}

export function sealIndependentReview({ binding, perspective, threadId, result, completedAt }) {
  if (!INDEPENDENT_REVIEW_PERSPECTIVES.includes(perspective) ||
      typeof threadId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(threadId) ||
      typeof completedAt !== "string" || !Number.isFinite(Date.parse(completedAt)) ||
      new Date(completedAt).toISOString() !== completedAt) throw invalid();
  const receipt = { schemaVersion: 1, bindingDigest: binding.bindingDigest, perspective, threadId,
    result: independentReviewResult(result), completedAt };
  return Object.freeze({ ...receipt, receiptDigest: canonicalJsonDigest(receipt) });
}

export function verifyIndependentReview(receipt, binding, perspective) {
  exact(receipt, ["schemaVersion", "bindingDigest", "perspective", "threadId", "result", "completedAt", "receiptDigest"]);
  const sealed = sealIndependentReview({ binding, perspective, threadId: receipt.threadId,
    result: receipt.result, completedAt: receipt.completedAt });
  if (receipt.schemaVersion !== 1 || receipt.bindingDigest !== binding.bindingDigest ||
      receipt.perspective !== perspective || receipt.receiptDigest !== sealed.receiptDigest) throw invalid();
  return sealed;
}

export function verifyIndependentReviewBundle(value, target) {
  exact(value, ["ready", "schemaVersion", "binding", "receipts", "bundleDigest"]);
  exact(value.binding, ["schemaVersion", "target", "model", "reasoningEffort", "sourceDigest", "bindingDigest"]);
  const binding = independentReviewBinding({ target: value.binding?.target,
    model: value.binding?.model, reasoningEffort: value.binding?.reasoningEffort, sourceDigest: value.binding?.sourceDigest });
  if (value.ready !== true || value.schemaVersion !== 1 || value.binding.schemaVersion !== 1 || value.binding.bindingDigest !== binding.bindingDigest ||
      canonicalJsonDigest(binding.target) !== canonicalJsonDigest(normalizeReviewReadTarget(target)) ||
      !Array.isArray(value.receipts) || value.receipts.length !== 3) throw invalid();
  const receipts = INDEPENDENT_REVIEW_PERSPECTIVES.map((perspective, index) =>
    verifyIndependentReview(value.receipts[index], binding, perspective));
  if (new Set(receipts.map(receipt => receipt.threadId)).size !== 3) throw invalid();
  const bundle = { schemaVersion: 1, binding, receipts: Object.freeze(receipts) };
  if (canonicalJsonDigest(bundle) !== value.bundleDigest) throw invalid();
  return Object.freeze({ ready: true, ...bundle, bundleDigest: value.bundleDigest });
}

export function sealIndependentReviewPlan({ binding, threadId, completedAt }) {
  const checked = sealIndependentReview({ binding, perspective: INDEPENDENT_REVIEW_PERSPECTIVES[0],
    threadId, completedAt, result: { schemaVersion: 1, summary: "Pinned T3 review plan", findings: [], limitations: [] } });
  const plan = { schemaVersion: 1, bindingDigest: binding.bindingDigest, tier: "T3", threadId: checked.threadId, completedAt: checked.completedAt };
  return Object.freeze({ ...plan, planDigest: canonicalJsonDigest(plan) });
}

export function verifyIndependentReviewPlan(value, binding) {
  exact(value, ["schemaVersion", "bindingDigest", "tier", "threadId", "completedAt", "planDigest"]);
  const sealed = sealIndependentReviewPlan({ binding, threadId: value.threadId, completedAt: value.completedAt });
  if (value.schemaVersion !== 1 || value.tier !== "T3" || value.bindingDigest !== binding.bindingDigest || value.planDigest !== sealed.planDigest) throw invalid();
  return sealed;
}

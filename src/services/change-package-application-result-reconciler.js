import { applicationRecord, arrayValues, boundedText, deepFreeze, normalizeReceipt, objectFields, safeInteger, SHA256 } from "../domain/change-package-application-record.js";
import { bindPort } from "./result-reconciler.js";
import { digestValue } from "../domain/code-executor-contract.js";

const MAX_ITEMS = 1_000;
const MAX_BARRIER_CYCLES = 32;
const SOURCE_ITEM_KEYS = Object.freeze([
  "confirmationId",
  "approvalBindingDigest",
  "requestedBy",
  "job",
  "packageId",
  "packageDigest",
  "workspaceId",
  "itemRevision",
  "createdAt",
  "updatedAt",
  "queueStatus",
  "executionOutcome",
  "receipt",
  "failure",
  "rejectedAt",
]);
const QUEUE_STATUSES = new Set([
  "pending",
  "executing",
  "rejected",
  "stale",
  "failed",
  "completed",
]);
const STATUS_PROJECTION = new Map([
  ["pending", "pending"],
  ["executing", "applying"],
  ["rejected", "rejected"],
  ["stale", "stale"],
  ["failed", "failed"],
]);
const EMPTY_SOURCE_DIGEST = digestValue({ sourceRevision: 0, items: [] });

export class ChangePackageApplicationResultReconcilerError extends Error {
  constructor(code, message, statusCode = 502) {
    super(message);
    this.name = "ChangePackageApplicationResultReconcilerError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function reconcilerError(code, message, statusCode = 502) {
  return new ChangePackageApplicationResultReconcilerError(
    code,
    message,
    statusCode,
  );
}

function invalidSource() {
  return reconcilerError(
    "CHANGE_PACKAGE_APPLICATION_RESULT_SOURCE_INVALID",
    "变更包应用结果来源无效",
  );
}

function invalidResult() {
  return reconcilerError(
    "CHANGE_PACKAGE_APPLICATION_RESULT_INVALID",
    "变更包应用核验结果无效",
  );
}

function resultUnavailable() {
  return reconcilerError(
    "CHANGE_PACKAGE_APPLICATION_RESULT_UNAVAILABLE",
    "变更包应用核验结果暂不可用",
    503,
  );
}

function validQueueState(item, error) {
  const {
    queueStatus,
    executionOutcome,
    receipt,
    failure,
    rejectedAt,
    updatedAt,
  } = item;
  if (queueStatus === "pending") {
    if (
      executionOutcome !== null ||
      receipt !== null ||
      failure !== null ||
      rejectedAt !== null
    ) throw error;
    return;
  }
  if (queueStatus === "executing") {
    if (
      executionOutcome !== "unknown" ||
      receipt !== null ||
      failure !== null ||
      rejectedAt !== null
    ) throw error;
    return;
  }
  if (queueStatus === "rejected") {
    if (
      executionOutcome !== null ||
      receipt !== null ||
      failure !== null ||
      rejectedAt === null ||
      rejectedAt !== updatedAt
    ) throw error;
    return;
  }
  if (queueStatus === "stale") {
    if (
      !new Set([null, "stale", "absent"]).has(executionOutcome) ||
      receipt !== null ||
      failure !== null ||
      rejectedAt !== null
    ) throw error;
    return;
  }
  if (queueStatus === "failed") {
    if (
      !new Set(["absent", "unknown"]).has(executionOutcome) ||
      receipt !== null ||
      failure === null ||
      rejectedAt !== null ||
      failure.outcome !== executionOutcome ||
      failure.at !== updatedAt
    ) throw error;
    return;
  }
  if (
    !new Set(["applied", "already"]).has(executionOutcome) ||
    receipt === null ||
    failure !== null ||
    rejectedAt !== null ||
    Date.parse(receipt.createdAt) > Date.parse(updatedAt)
  ) {
    throw error;
  }
}

function normalizeSourceItem(value, sourceRevision, error) {
  const fields = objectFields(value, SOURCE_ITEM_KEYS, error);
  const queueStatus = fields.get("queueStatus");
  if (!QUEUE_STATUSES.has(queueStatus)) throw error;
  const item = {
    ...applicationRecord(fields, error), queueStatus, executionOutcome: fields.get("executionOutcome"),
  };
  if (item.itemRevision > sourceRevision) throw error;
  validQueueState(item, error);
  return item;
}

function normalizeCheckpoint(value) {
  const error = invalidSource();
  const fields = objectFields(
    value,
    ["sourceRevision", "sourceSnapshotDigest"],
    error,
  );
  const sourceRevision = safeInteger(fields.get("sourceRevision"), 0, error);
  const sourceSnapshotDigest = boundedText(
    fields.get("sourceSnapshotDigest"),
    64,
    SHA256,
    error,
  );
  if (sourceRevision === 0 && sourceSnapshotDigest !== EMPTY_SOURCE_DIGEST) {
    throw error;
  }
  return { sourceRevision, sourceSnapshotDigest };
}

function normalizeSnapshot(value, checkpoint) {
  const error = invalidSource();
  const fields = objectFields(
    value,
    ["sourceRevision", "unchanged", "snapshotDigest", "items"],
    error,
  );
  const sourceRevision = safeInteger(fields.get("sourceRevision"), 0, error);
  const unchanged = fields.get("unchanged");
  const snapshotDigest = boundedText(
    fields.get("snapshotDigest"),
    64,
    SHA256,
    error,
  );
  if (typeof unchanged !== "boolean") throw error;
  const rawItems = arrayValues(fields.get("items"), MAX_ITEMS, error);
  if (unchanged) {
    if (
      sourceRevision !== checkpoint.sourceRevision ||
      snapshotDigest !== checkpoint.sourceSnapshotDigest ||
      rawItems.length !== 0
    ) {
      throw error;
    }
    return { sourceRevision, unchanged, snapshotDigest, items: [] };
  }
  if (
    sourceRevision <= checkpoint.sourceRevision ||
    snapshotDigest === checkpoint.sourceSnapshotDigest
  ) {
    throw error;
  }
  const items = rawItems.map((item) =>
    normalizeSourceItem(item, sourceRevision, error),
  );
  if (
    items.some(
      (item, index) =>
        index > 0 &&
        items[index - 1].confirmationId.localeCompare(item.confirmationId) >= 0,
    ) ||
    snapshotDigest !== digestValue({ sourceRevision, items })
  ) {
    throw error;
  }
  return { sourceRevision, unchanged, snapshotDigest, items };
}

function normalizeApplicationResult(value, source) {
  const error = invalidResult();
  const fields = objectFields(
    value,
    ["confirmationId", "status", "packageId", "workspaceId", "receipt"],
    error,
  );
  const receipt = normalizeReceipt(
    fields.get("receipt"),
    source.confirmationId,
    source.approvalBindingDigest,
    error,
  );
  if (
    fields.get("confirmationId") !== source.confirmationId ||
    fields.get("status") !== "applied" ||
    fields.get("packageId") !== source.packageId ||
    fields.get("workspaceId") !== source.workspaceId ||
    receipt === null ||
    receipt.id !== source.receipt.id ||
    receipt.createdAt !== source.receipt.createdAt
  ) {
    throw error;
  }
  return true;
}

function projectionEntry(item) {
  const completed = item.queueStatus === "completed";
  return {
    confirmationId: item.confirmationId,
    approvalBindingDigest: item.approvalBindingDigest,
    requestedBy: { ...item.requestedBy },
    job: { ...item.job },
    packageId: item.packageId,
    packageDigest: item.packageDigest,
    workspaceId: item.workspaceId,
    itemRevision: item.itemRevision,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    status: completed
      ? item.executionOutcome
      : STATUS_PROJECTION.get(item.queueStatus),
    receipt: item.receipt === null ? null : { ...item.receipt },
    failure: item.failure === null ? null : { ...item.failure },
    rejectedAt: item.rejectedAt,
  };
}

function constructorOptions(value) {
  return objectFields(
    value,
    ["applicationResultSource", "applicationReader", "projectionStore"],
    new TypeError("ChangePackageApplicationResultReconciler options are invalid"),
  );
}

export class ChangePackageApplicationResultReconciler {
  #readSnapshot;
  #getResult;
  #getCheckpoint;
  #applySnapshot;
  #inFlight = null;

  constructor(options = {}) {
    const fields = constructorOptions(options);
    this.#readSnapshot = bindPort(
      fields.get("applicationResultSource"),
      ["readSnapshot"],
      "applicationResultSource",
    ).readSnapshot;
    this.#getResult = bindPort(
      fields.get("applicationReader"),
      ["getResult"],
      "applicationReader",
    ).getResult;
    const projections = bindPort(
      fields.get("projectionStore"),
      ["getCheckpoint", "applySnapshot"],
      "projectionStore",
    );
    this.#getCheckpoint = projections.getCheckpoint;
    this.#applySnapshot = projections.applySnapshot;
  }

  runCycle() {
    if (this.#inFlight !== null) return this.#inFlight;
    const execution = Promise.resolve().then(() => this.#run());
    const tracked = execution.finally(() => {
      if (this.#inFlight === tracked) this.#inFlight = null;
    });
    this.#inFlight = tracked;
    return tracked;
  }

  async runThrough(sourceRevision) {
    if (
      !Number.isSafeInteger(sourceRevision) ||
      Object.is(sourceRevision, -0) ||
      sourceRevision < 1
    ) {
      throw new TypeError("sourceRevision must be a positive safe integer");
    }
    let previousRevision = -1;
    for (let attempt = 0; attempt < MAX_BARRIER_CYCLES; attempt += 1) {
      const result = await this.runCycle();
      if (result.sourceRevision >= sourceRevision) return result;
      if (result.sourceRevision <= previousRevision) throw resultUnavailable();
      previousRevision = result.sourceRevision;
    }
    throw resultUnavailable();
  }

  async #run() {
    const checkpoint = normalizeCheckpoint(await this.#getCheckpoint());
    let sourceValue;
    try {
      sourceValue = await this.#readSnapshot({
        afterRevision: checkpoint.sourceRevision,
      });
    } catch {
      throw invalidSource();
    }
    const source = normalizeSnapshot(sourceValue, checkpoint);
    if (source.unchanged) {
      return deepFreeze({
        status: "unchanged",
        sourceRevision: source.sourceRevision,
        sourceSnapshotDigest: source.snapshotDigest,
        entryCount: 0,
      });
    }

    for (const item of source.items) {
      if (item.queueStatus !== "completed") continue;
      let result;
      try {
        result = await this.#getResult(item.confirmationId);
      } catch {
        throw resultUnavailable();
      }
      normalizeApplicationResult(result, item);
    }

    const entries = source.items.map(projectionEntry);
    await this.#applySnapshot({
      sourceRevision: source.sourceRevision,
      sourceSnapshotDigest: source.snapshotDigest,
      entries,
    });
    return deepFreeze({
      status: "applied",
      sourceRevision: source.sourceRevision,
      sourceSnapshotDigest: source.snapshotDigest,
      entryCount: entries.length,
    });
  }
}

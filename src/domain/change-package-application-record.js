import { digestValue } from "./code-executor-contract.js";

export const SHA256 = /^[a-f0-9]{64}$/;
const CONFIRMATION_ID = /^confirmation-change-package-apply-[a-f0-9]{64}$/;
export const PACKAGE_ID = /^change-package-[a-f0-9]{64}$/;
const RECEIPT_ID = /^change-package-application-[a-f0-9]{64}$/;
export const SAFE_ID = /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/i;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const INVALID_CONTROL = /[\u0000\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

export function objectFields(value, expected, error) {
  if (!isPlainObject(value)) throw error;
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== expected.length ||
    expected.some((key) => !keys.includes(key)) ||
    keys.some((key) => typeof key !== "string")
  ) {
    throw error;
  }
  const fields = new Map();
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) throw error;
    fields.set(key, descriptor.value);
  }
  return fields;
}

export function arrayValues(value, maximum, error) {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > maximum ||
    Reflect.ownKeys(value).length !== value.length + 1
  ) {
    throw error;
  }
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, `${index}`);
    if (!descriptor?.enumerable || !("value" in descriptor)) throw error;
    result.push(descriptor.value);
  }
  return result;
}

export function boundedText(value, maximumBytes, pattern, error) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    INVALID_CONTROL.test(value) ||
    Buffer.byteLength(value, "utf8") > maximumBytes ||
    (pattern !== null && !pattern.test(value))
  ) {
    throw error;
  }
  return value;
}

export function safeInteger(value, minimum, error) {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < minimum) {
    throw error;
  }
  return value;
}

function timestamp(value, error) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(Date.parse(value)).toISOString() !== value
  ) {
    throw error;
  }
  return value;
}

function normalizeRequestedBy(value, error) {
  const fields = objectFields(value, ["roleId", "workItemId"], error);
  return {
    roleId: boundedText(fields.get("roleId"), 128, SAFE_ID, error),
    workItemId: boundedText(fields.get("workItemId"), 256, null, error),
  };
}

function normalizeJob(value, error) {
  const fields = objectFields(value, ["id", "revision", "recordDigest"], error);
  return {
    id: boundedText(fields.get("id"), 128, SAFE_ID, error),
    revision: safeInteger(fields.get("revision"), 1, error),
    recordDigest: boundedText(fields.get("recordDigest"), 64, SHA256, error),
  };
}

function expectedReceiptId(confirmationId, approvalBindingDigest) {
  return `change-package-application-${digestValue({
    confirmationId,
    approvalBindingDigest,
  })}`;
}

export function normalizeReceipt(value, confirmationId, approvalBindingDigest, error) {
  if (value === null) return null;
  const fields = objectFields(value, ["id", "createdAt"], error);
  const id = boundedText(fields.get("id"), 91, RECEIPT_ID, error);
  if (id !== expectedReceiptId(confirmationId, approvalBindingDigest)) {
    throw error;
  }
  return { id, createdAt: timestamp(fields.get("createdAt"), error) };
}

function normalizeFailure(value, error) {
  if (value === null) return null;
  const fields = objectFields(
    value,
    ["code", "outcome", "retryable", "at"],
    error,
  );
  const code = boundedText(fields.get("code"), 64, ERROR_CODE, error);
  const outcome = fields.get("outcome");
  const retryable = fields.get("retryable");
  if (
    !new Set(["absent", "unknown"]).has(outcome) ||
    typeof retryable !== "boolean" ||
    retryable !== (outcome === "absent")
  ) {
    throw error;
  }
  return { code, outcome, retryable, at: timestamp(fields.get("at"), error) };
}

export function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

// The confirmation queue and the persisted projection share one receipt.
export function applicationRecord(fields, error) {
  const confirmationId = boundedText(fields.get("confirmationId"), 128, CONFIRMATION_ID, error);
  const approvalBindingDigest = boundedText(fields.get("approvalBindingDigest"), 64, SHA256, error);
  const packageId = boundedText(fields.get("packageId"), 79, PACKAGE_ID, error);
  const packageDigest = boundedText(fields.get("packageDigest"), 64, SHA256, error);
  if (packageId !== "change-package-" + packageDigest) throw error;
  const createdAt = timestamp(fields.get("createdAt"), error);
  const updatedAt = timestamp(fields.get("updatedAt"), error);
  if (Date.parse(createdAt) > Date.parse(updatedAt)) throw error;
  return {
    confirmationId, approvalBindingDigest,
    requestedBy: normalizeRequestedBy(fields.get("requestedBy"), error),
    job: normalizeJob(fields.get("job"), error),
    packageId, packageDigest,
    workspaceId: boundedText(fields.get("workspaceId"), 128, SAFE_ID, error),
    itemRevision: safeInteger(fields.get("itemRevision"), 1, error),
    createdAt, updatedAt,
    receipt: normalizeReceipt(fields.get("receipt"), confirmationId, approvalBindingDigest, error),
    failure: normalizeFailure(fields.get("failure"), error),
    rejectedAt: fields.get("rejectedAt") === null ? null : timestamp(fields.get("rejectedAt"), error),
  };
}

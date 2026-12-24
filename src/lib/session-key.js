import { canonicalJsonDigest } from "./canonical-json-digest.js";

const INVALID_CONTROL = /[\u0000-\u001f\u007f]/u;
const MAX_SESSION_KEY_BYTES = 512;
const GITHUB_ENTITY_KINDS = new Set(["issue", "pull_request"]);

export function normalizeSessionKey(value, name = "sessionKey") {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    INVALID_CONTROL.test(value) ||
    Buffer.byteLength(value, "utf8") > MAX_SESSION_KEY_BYTES
  ) {
    throw new TypeError(`${name} is invalid`);
  }
  return value;
}

export function githubEntitySessionKey({ kind, repository, number } = {}) {
  if (
    !GITHUB_ENTITY_KINDS.has(kind) ||
    typeof repository !== "string" ||
    !repository.trim() ||
    INVALID_CONTROL.test(repository) ||
    Buffer.byteLength(repository, "utf8") > 256 ||
    !Number.isSafeInteger(number) ||
    number < 1
  ) {
    throw new TypeError("GitHub entity session identity is invalid");
  }
  return normalizeSessionKey(
    `github:${kind}:${repository.toLowerCase()}#${number}`,
  );
}

export function githubEventEntityKey(event) {
  const kind = event?.eventType?.startsWith("pull_request.") ? "pull_request"
    : event?.eventType?.startsWith("issue.") ? "issue" : null;
  const { repository, number } = event?.subject ?? {};
  return kind && typeof repository === "string" && repository.trim() && Number.isSafeInteger(number) && number > 0
    ? githubEntitySessionKey({ kind, repository, number }) : null;
}

// Serialize work on the same entity, but scope conversation history to the
// goal and responsibility. A new Head needs a fresh assessment, not a new developer.
export function workSessionKeys({ entityKey, roleId, goalId, headRefOid }) {
  if (entityKey === null) return {};
  const version = roleId === "pr-engineer" || roleId === "tester" ? headRefOid ?? null : null;
  const history = canonicalJsonDigest([entityKey, goalId ?? entityKey, roleId, version]);
  return { admissionEntityKey: entityKey, sessionKey: `work:${history}` };
}

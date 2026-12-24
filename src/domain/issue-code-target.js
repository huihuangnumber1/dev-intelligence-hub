import { canonicalJsonDigest } from "../lib/canonical-json-digest.js";
import { validIssueBaseline } from "./issue-delivery.js";
import { assertWorkProposalExactKeys } from "./work-proposal-contract.js";

const REPOSITORY = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

export function normalizeIssueCodeTarget(value) {
  const error = Object.assign(new TypeError("Issue code target is invalid"), { code: "ISSUE_CODE_TARGET_INVALID" });
  const delivery = Object.hasOwn(value ?? {}, "delivery");
  assertWorkProposalExactKeys(value, ["schemaVersion", "taskId", "eventId", "inputDigest", "roleId", "repository", "workspaceId", "issue", "linksDigest",
    ...(delivery ? ["delivery"] : [])], error);
  if (delivery && (value.roleId !== "developer" || !validIssueBaseline(value.delivery))) throw error;
  assertWorkProposalExactKeys(value.issue, ["repository", "number", "updatedAt"], error);
  if (value.schemaVersion !== 1 || !matches(/^work-item-[a-f0-9]{64}$/u, value.taskId) ||
      !matches(/^workflow-event-[a-f0-9]{64}$/u, value.eventId) || !matches(SHA256, value.inputDigest) ||
      !["developer", "tester"].includes(value.roleId) || !matches(REPOSITORY, value.repository) ||
      !matches(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u, value.workspaceId) || !matches(REPOSITORY, value.issue.repository) ||
      !Number.isSafeInteger(value.issue.number) || value.issue.number < 1 ||
      typeof value.issue.updatedAt !== "string" || !Number.isFinite(Date.parse(value.issue.updatedAt)) ||
      !matches(SHA256, value.linksDigest)) throw error;
  return structuredClone(value);
}

export function sameIssueCodeTarget(left, right) {
  return canonicalJsonDigest(normalizeIssueCodeTarget(left)) === canonicalJsonDigest(normalizeIssueCodeTarget(right));
}

export function codeTargetRepository(binding) {
  return binding.issueCodeTarget?.repository ?? binding.repository;
}

export function codeRepositoryScope(binding) {
  return {
    repository: codeTargetRepository(binding),
    ...(binding.issueCodeTarget ? { issueSource: binding.repository } : {}),
  };
}

// Use links only if the owner has not selected a code repository. Never
// discard an unknown second repository to turn ambiguity into a match.
export function issueRepositoryEvidence(issue, policy, trackedRepositories) {
  const fail = code => { throw Object.assign(new Error(code), { code }); };
  const configured = policy.issueCodeRepositoryBySource?.[issue.repo];
  if (configured !== undefined) {
    if (!trackedRepositories.includes(configured)) fail("ISSUE_CODE_TARGET_UNMAPPED");
    return {
      repository: configured,
      linksDigest: canonicalJsonDigest({ source: issue.repo, configured }),
    };
  }
  const references = issue.pullRequestLinks;
  if (references?.complete !== true || !Array.isArray(references.links) || references.links.length > 40) {
    fail("ISSUE_CODE_TARGET_FACTS_UNAVAILABLE");
  }
  const repositories = new Set();
  for (const link of references.links) {
    if (!link || !["mention", "formal"].includes(link.relation) || !Number.isSafeInteger(link.number) || link.number < 1 ||
        !["open", "closed", "merged"].includes(link.state) ||
        link.url !== `https://github.com/${link.repo}/pull/${link.number}`) fail("ISSUE_CODE_TARGET_FACTS_UNAVAILABLE");
    if (!policy.workspaceByRepository?.[link.repo] || !trackedRepositories.includes(link.repo)) fail("ISSUE_CODE_TARGET_UNMAPPED");
    repositories.add(link.repo);
  }
  if (repositories.size === 0) fail("ISSUE_CODE_TARGET_MISSING");
  if (repositories.size !== 1) fail("ISSUE_CODE_TARGET_AMBIGUOUS");
  const [repository] = repositories;
  return { repository, linksDigest: canonicalJsonDigest(references) };
}

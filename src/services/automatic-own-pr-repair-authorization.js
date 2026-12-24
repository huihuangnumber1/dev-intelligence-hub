import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { codeJobIdForGrant } from "../domain/code-job-contract.js";
import { samePullRequestExecutionBinding } from "../domain/pull-request-execution-binding.js";

export function automaticApprovalId(id, approvalBindingDigest, prefix = "auto-own-pr-repair-v1") {
  const digest = createHash("sha256").update(id + ":" + approvalBindingDigest).digest("hex");
  return `${prefix}-${digest.slice(0, 48)}`;
}

export function approveOwnPrAction(confirmations, item, requestPrefix) {
  return confirmations.approve(item.id, {
    requestId: automaticApprovalId(item.id, item.approvalBindingDigest, requestPrefix),
    expectedQueueRevision: item.queueRevision, expectedItemRevision: item.itemRevision,
    displayedPayloadDigest: item.displayedPayloadDigest, approvalBindingDigest: item.approvalBindingDigest,
  });
}

export async function readOwnPrPush(confirmations, record) {
  let push;
  try { push = await confirmations.get(record.pushConfirmationId); }
  catch (error) {
    if (error?.code === "CONFIRMATION_NOT_FOUND") return null;
    throw error;
  }
  if (record.status !== "pushing" || !confirmations.reconcilePush ||
      !(push.status === "executing" || (push.status === "failed" && push.failure?.outcome === "unknown"))) return push;
  const action = push.display?.payload?.action;
  if (push.kind !== "github.pull-request-push" || push.id !== record.pushConfirmationId ||
      action?.controlledCommitEvidence?.package?.job?.id !== record.jobId ||
      !samePullRequestExecutionBinding(action.inputBinding, record.inputBinding)) return push;
  return confirmations.reconcilePush(push.id);
}

const MAX_PUSH_RETRIES = 3;
export function validateOwnPrPushRetry(value) {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value?.attempt) || value.attempt < 1 || value.attempt > MAX_PUSH_RETRIES ||
      !Number.isSafeInteger(value.itemRevision) || value.itemRevision < 1) throw new Error("自动推送重试记录无效");
}

export function planOwnPrPushRetry(record, item) {
  if (item.kind !== "github.pull-request-push" || item.status !== "failed" || item.failure?.outcome !== "absent" ||
      item.failure.retryable !== true || !["GITHUB_TIMEOUT", "GITHUB_UNAVAILABLE"].includes(item.failure.code)) return null;
  const previous = record.pushRetry;
  if (previous?.itemRevision === item.itemRevision) return previous;
  if ((previous?.attempt ?? 0) >= MAX_PUSH_RETRIES) return null;
  return { attempt: (previous?.attempt ?? 0) + 1, itemRevision: item.itemRevision };
}

export function retryOwnPrPush(confirmations, item, retry) {
  const digest = createHash("sha256").update(`${item.id}:${item.approvalBindingDigest}:retry:${retry.itemRevision}`).digest("hex");
  return confirmations.retry(item.id, {
    requestId: `auto-own-pr-repair-v1-${digest.slice(0, 48)}`,
    expectedQueueRevision: item.queueRevision, expectedItemRevision: item.itemRevision,
    displayedPayloadDigest: item.displayedPayloadDigest, approvalBindingDigest: item.approvalBindingDigest,
  });
}

export function repairCommitMatchesJob({ evidence, receipt, record, grant, sourceKind, requireProfiles = false }) {
  return evidence.evidenceDigest === receipt.evidenceDigest && evidence.commit.oid === receipt.commitOid &&
    (sourceKind !== 'ci_repair' || (record.feedbackDigest === grant.executionSource?.ciEvidence?.contentDigest &&
      record.ciTriggerDigest === grant.executionSource.ciEvidence.triggerDigest)) &&
    evidence.package.job.id === record.jobId && evidence.executionSource.kind === sourceKind &&
    codeJobIdForGrant(grant) === record.jobId && evidence.package.grant.digest === grant.grantDigest &&
    evidence.package.proposal.id === grant.proposalId && evidence.package.proposal.contentDigest === grant.contentDigest &&
    evidence.workspace.id === grant.workspaceId && isDeepStrictEqual(evidence.executionSource, grant.executionSource) &&
    (!requireProfiles || grant.requiredProfiles.length > 0) && evidence.tests.profiles.length === grant.requiredProfiles.length &&
    grant.requiredProfiles.every(required => evidence.tests.profiles.some(profile => profile.id === required.id &&
      profile.configDigest === required.configDigest && profile.workspaceRevision === evidence.workspace.workspaceRevision)) &&
    samePullRequestExecutionBinding(evidence.executionSource.inputBinding, record.inputBinding);
}

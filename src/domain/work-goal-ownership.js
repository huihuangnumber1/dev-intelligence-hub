const OWNER_EVENTS = new Set(["owner_request.created", "pull_request.owner_requested", "issue.owner_requested"]);

export function hasActiveIssueWork(item) {
  if ((item.issueUpdate ?? item.event)?.source?.provider !== "github" || !item.event.eventType?.startsWith("issue.") ||
      item.currentTarget?.id !== "developer" || item.graph?.parentItemId != null ||
      !["queued", "working", "dispatch_pending", "waiting_external", "waiting_condition", "retry_wait", "paused", "waiting_user", "blocked"].includes(item.status)) return false;
  return item.status === "working" || item.activeIntentId != null ||
    item.decisionContext?.value?.kind === "code_action_proposal" || item.issueUpdate !== undefined;
}

// A local job settles one action. The Issue still needs a decision about
// delivery, repair or acceptance. Only a known test failure invites diagnosis.
export function continuesIssueGoal(event, result) {
  if (!event?.eventType?.startsWith("issue.") || result.kind !== "code_action_proposal") return false;
  return result.outcome === "succeeded" || (result.outcome === "failed" &&
    result.evidence.includes("code-job-status:failed") &&
    result.evidence.includes("verification-outcome:CODE_JOB_VERIFICATION_FAILED"));
}

export function isOwnerRequestedWork({ source, event }) {
  return source?.kind === "pull_request"
    ? source.identity?.provider === "local-owner" && source.scope?.kind === "owner_requested"
    : event?.source?.provider === "local-owner" && OWNER_EVENTS.has(event.eventType);
}

// Inputs are normalized host records. Children inherit source events, but do
// not own the admitted goal. This is a derived control view, never a permission
// supplied by a model or an actor-name override for the trusted owner channel.
export function coordinatorGoalControl({ rootTaskId, parentTaskId, event, source = null, childTaskIds = [] }) {
  if (parentTaskId !== null) return null;
  if (!isOwnerRequestedWork({ source, event })) return null;
  return Object.freeze({
    rootTaskId,
    owner: "local-owner",
    cancellableTaskIds: Object.freeze([...new Set(childTaskIds)].filter(id => id !== rootTaskId).sort()),
  });
}

export function permitsCoordinatorCancellation(control, taskId) {
  return control === null || control.cancellableTaskIds.includes(taskId);
}

export function isCoordinationOnlyRole(roleId, permissions) {
  const intents = permissions?.allowedIntents;
  return roleId === "orchestrator" && Array.isArray(intents) && intents.length > 0 &&
    intents.every(intent => ["orchestrate", "complete"].includes(intent));
}

export function coordinatorPullRequestContext(value) {
  if (value === null) return null;
  const status = { ...value };
  delete status.reviewMaterial;
  return { ...status, comments: [], reviews: [], reviewThreads: [], contextTruncated: true };
}

export function withoutInlineReviewPreview(context) {
  const pr = context.code?.pullRequest, material = pr?.reviewMaterial;
  if (!material || typeof material !== "object" || Array.isArray(material)) return context;
  return { ...context, code: { ...context.code, pullRequest: { ...pr, contextTruncated: true,
    reviewMaterial: { ...material, patch: "", patchTruncated: true, files: [], filesTruncated: true } } } };
}

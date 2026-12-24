import { isCoordinationOnlyRole, withoutInlineReviewPreview } from "./role-context-projection.js";

const KNOWN_ROLES = new Set(["orchestrator", "developer", "pr-engineer", "tester", "requirements-analyst"]);
// Choose instructions from explicit responsibilities and authorized tools.
// The prompt text can change without changing which sections are selected.
export function rolePromptSections(roleId, permissions) {
  const custom = !KNOWN_ROLES.has(roleId);
  const allowed = intent => custom || permissions.allowedIntents.includes(intent);
  return {
    coordination: roleId === "orchestrator" || allowed("orchestrate"),
    review: roleId === "pr-engineer" || allowed("propose_github_review"),
    code: allowed("propose_code_action"),
    development: custom || roleId === "developer",
    requirements: custom || roleId === "requirements-analyst",
    memory: allowed("query_memory"),
  };
}

// The coordinator delegates code assessment. Keep authoritative context intact
// for execution/freshness checks and project only the model's redundant preview.
export function roleModelContext(context, definition, permissions) {
  return isCoordinationOnlyRole(definition.id, permissions) ? withoutInlineReviewPreview(context) : context;
}

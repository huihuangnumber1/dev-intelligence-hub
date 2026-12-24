function truncateUtf8(value, maximumBytes) {
  const encoder = new TextEncoder();
  const text = String(value || "");
  if (encoder.encode(text).length <= maximumBytes) return text;
  let result = "";
  for (const character of text) {
    if (encoder.encode(result + character).length > maximumBytes) break;
    result += character;
  }
  return result;
}

export const WORK_TYPE_LABELS = Object.freeze({
  pull_request: "PR Review / 推进",
  development: "开发实现",
  testing: "测试验证",
  requirements: "需求梳理",
  general: "中枢协调拆分",
});

export function ownerWorkRequestForItem(
  item,
  { workType, priority, requestId, responsiblePerson = null },
) {
  if (!item || !["pull_request", "issue"].includes(item.kind)) {
    throw new TypeError("GitHub work item is required");
  }
  if (!Object.hasOwn(WORK_TYPE_LABELS, workType)) {
    throw new TypeError("workType is invalid");
  }
  const source = item.url || (
    item.repo && item.number
      ? `https://github.com/${item.repo}/${item.kind === "pull_request" ? "pull" : "issues"}/${item.number}`
      : ""
  );
  const assignedLogin = responsiblePerson?.login
    ? String(responsiblePerson.login)
    : "";
  const title = truncateUtf8(
    `${WORK_TYPE_LABELS[workType]}${assignedLogin ? `（负责人 @${assignedLogin}）` : ""}：${item.title || `${item.repo} #${item.number}`}`,
    256,
  );
  const description = truncateUtf8([
    `请处理 GitHub ${item.kind === "pull_request" ? "PR" : "Issue"}：${item.repo || ""} #${item.number || ""}。`,
    source ? `原始地址：${source}` : "",
    item.summary ? `当前摘要：${item.summary}` : `当前标题：${item.title || ""}`,
    assignedLogin
      ? `${workType === "testing" ? "指定测试负责人" : "指定负责人"}：@${assignedLogin}（${responsiblePerson.product || "未分类版本"}）。`
      : "",
    "基于来源的最新事实完成所选交付，并在共享任务图中留下可验证结果。",
  ].filter(Boolean).join("\n"), 12 * 1024);
  const request = {
    schemaVersion:
      item.kind === "pull_request" &&
      ["pull_request", "development", "testing"].includes(workType) &&
      !assignedLogin
        ? 2
        : item.kind === "issue"
        ? 6
        : assignedLogin ? workType === "testing" ? 3 : 4 : 1,
    requestId,
    workType,
    priority,
    title,
    description,
    acceptanceCriteria: [
      "核对来源 GitHub 项目的最新状态与上下文",
      `提交可验证的${WORK_TYPE_LABELS[workType]}结果`,
      ...(assignedLogin
        ? [`${WORK_TYPE_LABELS[workType]}结果明确交付给 @${assignedLogin}`]
        : []),
    ],
  };
  if ([2, 3, 4].includes(request.schemaVersion)) {
    request.pullRequest = { repository: item.repo, number: item.number };
  }
  if (request.schemaVersion === 6) {
    request.issue = { repository: item.repo, number: item.number };
  }
  if ([3, 4].includes(request.schemaVersion)) {
    request.responsiblePerson = {
      login: assignedLogin,
      product: String(responsiblePerson.product || "general"),
    };
  }
  return request;
}

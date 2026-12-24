export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function relativeTime(value, now = Date.now()) {
  if (!value || !Number.isFinite(Date.parse(value))) return "未知时间";
  const seconds = Math.round((now - Date.parse(value)) / 1_000);
  if (Math.abs(seconds) < 60) return "刚刚";
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

const LEDGER_STATUS_LABELS = Object.freeze({
  queued: "待领取",
  paused: "已暂停",
  working: "执行中",
  dispatch_pending: "等待派发",
  waiting_user: "等待你答复",
  waiting_condition: "等待条件",
  waiting_external: "等待处理结果",
  retry_wait: "等待重试",
  completed: "已完成",
  blocked: "已阻塞",
  cancelled: "已取消",
  superseded: "已被替代",
});

// A delivery or a queued review can advance without a human confirmation.
// Pair the reason with the current status so a pause always takes precedence.
const WORK_PROGRESS = new Map([
  ["retry_wait/system_maintenance_auto_retry", ["等待系统重试", "上一轮运行中断，系统将沿用原任务继续处理。"]],
  ["queued/review_progress", ["审查进度已保存", "PR 工程师将在下一轮继续审查当前版本。"]],
  ["queued/issue_code_target_recovered", ["已找到代码仓库", "原任务已重新排队，等待检查代码。"]],
  ["blocked/issue-code-target-missing", ["未找到代码仓库", "Issue 没有关联 PR。指定代码仓库后，首次检查会自动继续。"]],
  ["blocked/issue-code-target-ambiguous", ["关联了多个代码仓库", "指定目标仓库后，首次检查会自动继续。"]],
  ["blocked/issue-code-target-unmapped", ["代码仓库没有可用工作区", "核对跟踪列表和 Git 快照工作区，首次检查会在配置生效后继续。"]],
  ["blocked/issue-code-target-facts-unavailable", ["等待刷新 Issue", "获取到有效数据后，首次检查会自动继续。"]],
  ["blocked/issue-code-target-base-unavailable", ["无法读取目标分支", "请检查分支名、GitHub 访问和本地 Git 工作区。"]],
  ["queued/proposal_evidence_ready", ["已收到执行结果", "原任务将根据结果继续处理。"]],
  ["queued/issue_verification_failed", ["自测未通过", "原任务已重新排队，将根据失败结果排查原因。"]],
  ["queued/issue_environment_recovered", ["测试环境已恢复", "原任务已重新排队，等待重新验证。"]],
  ["waiting_external/issue_dispatch_inspect", ["已派发代码检查", "可在任务工作台查看排队和运行进度。检查结束后继续分析。"]],
  ["waiting_external/issue_dispatch_modify", ["已派发开发", "可在任务工作台查看修改和自测进度。"]],
  ["waiting_external/issue_dispatch_verify", ["已派发测试", "可在任务工作台查看执行进度和测试结果。"]],
  ["waiting_external/issue_ui_test", ["等待 UI 自测", "尚未收到当前版本的界面测试结果。通过后自动继续，失败则返回开发。"]],
  ["waiting_external/issue_self_review", ["独立自审", "正在核对本次改动和自测证据。"]],
  ["waiting_external/issue_publish", ["正在送审", "核对远端分支并创建或更新同一个 PR。"]],
  ["waiting_external/issue_publication_approval", ["等你确认发布", "自审已通过。是否允许此任务推送分支、开 PR 并送审？请在电脑上授权此工作项。"]],
  ["waiting_external/issue_review", ["等待外审", "等待评审人针对当前提交给出结论。"]],
  ["waiting_external/issue_qa", ["等待 QA", "外审已通过，等待 QA 核对当前提交的必验项。"]],
  ["waiting_external/issue_qa_incomplete", ["QA 待补测", "本次 QA 回执仍有必验项未确认，已请求补测。"]],
  ["queued/issue_repair", ["正在返修", "开发将收到当前版本的反馈，修改后重新自测并送审。"]],
  ["completed/issue_done", ["QA 已通过", "当前提交的必验项全部通过。"]],
  ["waiting_external/delivery_submitted", ["等待交付审核", "已提交交付物，等待验收结果。"]],
  ["waiting_external/intent_delivered", ["等待处理结果", "请求已送达。需要你处理的事项会列在确认中心。"]],
  ["blocked/proposal_unknown", ["执行结果待核实", "先核对上一次执行结果，避免重复操作。"]],
  ["blocked/unsupported_git_conflict", ["暂未支持这类 Git 冲突", "系统升级后会复查。PR 或目标分支有新提交后会重新检查。"]],
  ["blocked/repair_repository_untracked", ["仓库未授权自动修复", "将仓库加入跟踪范围后，系统会重新核对当前 PR 和评审意见。"]],
  ["blocked/repair_workspace_missing", ["缺少修复工作区", "绑定支持 Git 快照的工作区后，系统会自动重新检查。"]],
  ["blocked/repair_mirror_missing", ["缺少 Git 镜像", "配置目标分支和开发分支的 Git 镜像后，系统会自动重新检查。"]],
  ["queued/repair_configuration_ready", ["等待重新修复", "仓库配置已就绪，评审意见仍待处理。"]],
]);

export function workStatusPresentation(status, reason) {
  if (!Object.hasOwn(LEDGER_STATUS_LABELS, status)) {
    return { className: "unknown", label: `未知状态 · ${status}` };
  }
  const [label, next] = WORK_PROGRESS.get(`${status}/${reason}`) ?? [LEDGER_STATUS_LABELS[status]];
  return { className: status, label, next };
}

import { escapeHtml, workStatusPresentation } from "./view-format.js";

import { WORK_TYPE_LABELS, ownerWorkRequestForItem } from "./owner-work-input.js";
export { ownerWorkRequestForItem };

function option(value, selected) {
  return `<option value="${value}"${selected === value ? " selected" : ""}>${WORK_TYPE_LABELS[value]}</option>`;
}

function invalidGitHubWorkUrl() {
  return new TypeError("GitHub PR 或 Issue 地址无效");
}

export function githubWorkItemFromUrl(value) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    throw invalidGitHubWorkUrl();
  }
  if (
    url.protocol !== "https:" || url.hostname !== "github.com" || url.port ||
    url.username || url.password
  ) {
    throw invalidGitHubWorkUrl();
  }
  const match = url.pathname.match(
    /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(pull|issues)\/([1-9][0-9]*)\/?$/u,
  );
  if (!match) throw invalidGitHubWorkUrl();
  const [, owner, repository, resource, numberText] = match;
  if ([owner, repository].some((segment) =>
    segment === "." || segment === ".." || segment.length > 100
  )) {
    throw invalidGitHubWorkUrl();
  }
  const number = Number(numberText);
  if (!Number.isSafeInteger(number)) throw invalidGitHubWorkUrl();
  const repo = `${owner}/${repository}`;
  const kind = resource === "pull" ? "pull_request" : "issue";
  return {
    id: `github:${kind === "pull_request" ? "pr" : "issue"}:${repo}#${number}`,
    kind,
    repo,
    number,
    title: `${repo} #${number}`,
    url: `https://github.com/${repo}/${resource}/${number}`,
    summary: "由你通过 GitHub 地址人工加入日常任务",
  };
}

export function manualHistoricalWorkMarkup(result = null) {
  if (result) {
    return `<section class="section manual-historical-work" data-manual-historical-work-result>
      <div class="section-heading"><h2>已加入日常任务</h2><span>OWNER OVERRIDE</span></div>
      <p>${escapeHtml(result.source || "GitHub 任务")} 已进入共享任务图，将由 ${escapeHtml(result.target || "配置的岗位")} 领取。</p>
      <small>工作项 ${escapeHtml(result.workItemId || "正在接入台账")} · 请求 ${escapeHtml(result.requestId)}</small>
      <button type="button" class="secondary-button" data-manual-historical-work-reset>继续添加</button>
    </section>`;
  }
  return `<section class="section manual-historical-work">
    <div class="section-heading"><h2>人工加入历史任务</h2><span>OWNER OVERRIDE</span></div>
    <p>自动范围外的 GitHub PR 或 Issue 可以显式加入日常任务；这不会扩大自动扫描范围。</p>
    <small>PR Review、开发和测试需要 PR 处于 OPEN 状态并能读取当前 Git 目标；已关闭或已合并的 PR 可选择需求梳理或中枢协调。</small>
    <form data-manual-historical-work>
      <label class="manual-historical-work-source">GitHub 地址
        <input name="sourceUrl" type="url" required autocomplete="url" placeholder="https://github.com/org/repo/pull/123 或 /issues/123">
      </label>
      <label>交付类型
        <select name="workType">
          ${option("pull_request", "pull_request")}
          ${option("development")}
          ${option("testing")}
          ${option("requirements")}
          ${option("general")}
        </select>
      </label>
      <label>优先级
        <select name="priority">
          <option value="normal">普通</option>
          <option value="high" selected>高</option>
          <option value="urgent">紧急</option>
        </select>
      </label>
      <button class="refresh-button" type="submit">加入日常任务</button>
      <p class="manual-work-assignment-status" data-manual-historical-work-status aria-live="polite"></p>
    </form>
  </section>`;
}

export function manualWorkAssignmentMarkup(item, result = null) {
  if (!item || !["pull_request", "issue"].includes(item.kind)) return "";
  if (result) {
    return `<section class="manual-work-assignment" data-manual-work-assignment-result>
      <h3>已分配工作</h3>
      <p>请求已进入共享任务图，将由 ${escapeHtml(result.target || "配置的岗位")} 领取。</p>
      <small>工作项 ${escapeHtml(result.workItemId || "正在接入台账")} · 请求 ${escapeHtml(result.requestId)}</small>
    </section>`;
  }
  const closedPullRequest = item.kind === "pull_request" &&
    ["closed", "merged"].includes(String(item.state || "").toLowerCase());
  const selected = item.kind === "pull_request" && !closedPullRequest
    ? "pull_request" : "requirements";
  return `<section class="manual-work-assignment">
    <h3>手动分配工作</h3>
    <p>${closedPullRequest
      ? "此 PR 已关闭或已合并，可创建需求梳理或中枢协调任务。"
      : "创建真实共享任务；岗位权限、代码执行和 GitHub 写入仍受现有门禁约束。"}</p>
    <form data-manual-work-assignment>
      <label>交付类型
        <select name="workType">
          ${item.kind === "pull_request" && !closedPullRequest ? option("pull_request", selected) : ""}
          ${closedPullRequest ? "" : option("development", selected)}
          ${closedPullRequest ? "" : option("testing", selected)}
          ${option("requirements", selected)}
          ${option("general", selected)}
        </select>
      </label>
      <label>优先级
        <select name="priority">
          <option value="normal">普通</option>
          <option value="high" selected>高</option>
          <option value="urgent">紧急</option>
        </select>
      </label>
      <button class="refresh-button" type="submit">创建并分配</button>
      <p class="manual-work-assignment-status" data-manual-work-assignment-status aria-live="polite"></p>
    </form>
  </section>`;
}

export function createManualWorkAssignmentAttempts(createRequestId = () => crypto.randomUUID()) {
  const pending = new Map();
  return {
    requestFor(item, { workType, priority }) {
      const key = JSON.stringify([item.kind, item.repo, item.number, workType, priority]);
      if (!pending.has(key)) {
        pending.set(key, ownerWorkRequestForItem(item, {
          workType, priority, requestId: createRequestId(),
        }));
      }
      // Keep the whole payload, not only the ID: refreshed titles/summaries
      // must not conflict with the server's durable idempotency binding.
      return structuredClone(pending.get(key));
    },
    complete(requestId) {
      for (const [key, request] of pending) {
        if (request.requestId === requestId) pending.delete(key);
      }
    },
  };
}

async function submitAssignment(request, fetchImpl) {
  const response = await fetchImpl("/api/work/requests", {
    method: "POST",
    headers: { "content-type": "application/json", "x-mydashboard-action": "1" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `分配失败（${response.status}）`);
  return result;
}

export function createIssueSelection(attempts, start) {
  const selected = new Map();
  let all = false;
  let busy = false;
  let message = "";
  let visible = [];

  function render(items, row, days) {
    const recent = items.filter(item => item.automaticWorkEligible !== false);
    visible = all ? items : recent;
    const current = new Map(visible.map(item => [item.id, item.updatedAt]));
    for (const [id, version] of selected) {
      if (!current.has(id) || current.get(id) !== version) {
        selected.delete(id);
        message = "部分 Issue 已更新或移出列表，请重新勾选。";
      }
    }
    const disabled = busy ? " disabled" : "";
    return `<section class="section">
      <div class="section-heading"><h2>开放 Issues</h2>
        <button type="button" class="secondary-button" data-issue-scope${disabled}>${all ? `只看近 ${days} 天（${recent.length}）` : `查看全部（${items.length}）`}</button>
      </div>
      <div class="issue-actions">
        <label><input type="checkbox" data-issue-all${disabled || !visible.length ? " disabled" : ""}> 全选当前列表</label>
        <span>${all ? "全部" : `近 ${days} 天更新`} · ${visible.length} 条</span>
        <button type="button" class="refresh-button" data-issue-develop></button>
      </div>
      <p class="issue-feedback" role="status">${escapeHtml(message)}</p>
      ${visible.length ? `<div class="work-list">${visible.map(item =>
        `<div class="issue-select-row"><input type="checkbox" data-issue-select="${escapeHtml(item.id)}"
          aria-label="选择 ${escapeHtml(item.repo)} #${item.number}"${selected.has(item.id) ? " checked" : ""}${disabled}>${row(item)}</div>`
      ).join("")}</div>` : '<div class="empty">当前范围内没有开放 Issue。</div>'}
    </section>`;
  }

  function bind(container, redraw) {
    const toggle = container.querySelector("[data-issue-all]");
    const submit = container.querySelector("[data-issue-develop]");
    const boxes = container.querySelectorAll("[data-issue-select]");
    function update() {
      submit.disabled = busy || !selected.size;
      submit.textContent = busy ? "正在提交…" : `执行开发（${selected.size}）`;
      toggle.checked = selected.size > 0 && selected.size === visible.length;
      toggle.indeterminate = selected.size > 0 && !toggle.checked;
    }
    update();
    container.querySelector("[data-issue-scope]").onclick = () => {
      all = !all;
      redraw();
    };
    boxes.forEach((box, index) => {
      box.onchange = () => {
        if (box.checked) selected.set(box.dataset.issueSelect, visible[index].updatedAt);
        else selected.delete(box.dataset.issueSelect);
        update();
      };
    });
    toggle.onchange = () => {
      boxes.forEach((box, index) => {
        box.checked = toggle.checked;
        if (box.checked) selected.set(box.dataset.issueSelect, visible[index].updatedAt);
        else selected.delete(box.dataset.issueSelect);
      });
      update();
    };
    submit.onclick = async () => {
      if (busy || !selected.size) return;
      const batch = visible.filter(item => selected.has(item.id));
      busy = true;
      message = "";
      redraw();
      const failures = [];
      let existing = 0;
      for (const item of batch) {
        try {
          const request = attempts.requestFor(item, { workType: "development", priority: "high" });
          const result = start ? await start(item, request.workType, request.requestId) : await submitAssignment(request, fetch);
          if (result.deduplicated) existing++;
          attempts.complete(request.requestId);
          selected.delete(item.id);
        } catch (error) {
          failures.push(`#${item.number} ${error.message}`);
        }
      }
      busy = false;
      message = [`新建 ${batch.length - failures.length - existing} 项开发任务`,
        existing ? `${existing} 项沿用原任务` : "",
        failures.length ? `${failures.length} 项提交失败，可重试。 ${failures[0]}` : "可在工作台账查看进度",
      ].filter(Boolean).join(" · ");
      redraw();
    };
  }
  return { render, bind };
}

const ROLE_LABELS = Object.freeze({
  "pr-engineer": "PR 工程师",
  developer: "开发工程师",
  tester: "测试工程师",
  "requirements-analyst": "需求分析师",
  orchestrator: "主控调度员",
});

function retiredAssignmentProgress(progress) {
  return ["pr_source_cross_root_cutover_retired", "pr_source_authority_fenced"].includes(progress?.statusReason);
}

function historicalAssignment(record) {
  const progress = record.progress;
  return ["completed", "cancelled", "superseded"].includes(progress?.status) ||
    retiredAssignmentProgress(progress);
}

function assignmentProgressLabel(record) {
  if (record.phase !== "intaken") return "请求已保存，等待接入台账";
  const progress = record.progress;
  if (!progress) return "台账状态暂不可用";
  const reason = progress.statusReason || "";
  if (retiredAssignmentProgress(progress)) return "已停用";
  if (reason.startsWith("pr_source_cross_root_cutover_pending:")) return "等待旧任务交接";
  if (reason.startsWith("pr_source_cross_root_cutover_blocker:")) return "旧任务等待结束后交接";
  const { label, next, className } = workStatusPresentation(progress.status, reason);
  if (className === "unknown") return "状态暂不可用";
  if (next) return `${label} · ${next}`;
  return progress.status === "blocked" && reason ? `${label}（${reason}）` : label;
}

function assignmentTimesMarkup(record) {
  return [["创建于", record.createdAt], ["更新于", record.updatedAt]].flatMap(([label, value]) => {
    if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return [];
    return [`${label} <time datetime="${escapeHtml(value)}">${escapeHtml(new Date(value).toLocaleString("zh-CN", { hour12: false }))}</time>`];
  }).join(" · ");
}

function assignmentRecordMarkup(record) {
  const target = record.progress?.currentTarget?.id || record.assignment?.target?.id;
  const times = assignmentTimesMarkup(record);
  return `<p><strong>${escapeHtml(WORK_TYPE_LABELS[record.request?.workType] || "工作任务")}</strong> · ${escapeHtml(ROLE_LABELS[target] || target || "等待岗位分派")}<br>
        <span>${escapeHtml(assignmentProgressLabel(record))}</span><br>
        ${times ? `<small>${times}</small><br>` : ""}
        <small>工作项 ${escapeHtml(record.workItemId || "待生成")} · 请求 ${escapeHtml(record.requestId)}</small></p>
        ${record.phase !== "intaken" ? `<form data-manual-work-assignment-resume="${escapeHtml(record.requestId)}">
          <button class="secondary-button" type="submit">继续原分配</button>
          <p data-manual-work-assignment-status aria-live="polite"></p>
        </form>` : ""}`;
}

function assignmentHistoryMarkup(item, records) {
  if (!records.length) return manualWorkAssignmentMarkup(item);
  const current = records.filter((record) => !historicalAssignment(record));
  const history = records.filter(historicalAssignment);
  return `<section class="manual-work-assignment" data-manual-work-assignment-result>
    <h3>${records.some((record) => record.phase === "intaken") ? "已分配工作" : "分配请求已保存"}</h3>
    <h4>当前分配</h4>
    ${current.length ? current.map(assignmentRecordMarkup).join("") : "<p>当前没有进行中的分配请求。</p>"}
    ${history.length ? `<details data-assignment-history><summary>历史分配（${history.length}）</summary>${history.map(assignmentRecordMarkup).join("")}</details>` : ""}
    <p>可在左侧“工作台账”查看任务进度；已分配不代表已完成。</p>
    <details>
      <summary>另行分配工作</summary>
      <p>${item.kind === "issue" ? "同一 Issue 已有开发任务时，重复提交会返回原任务。" : "这会额外创建一个任务，请确认是否确实需要。"}</p>
      ${manualWorkAssignmentMarkup(item)}
    </details>
  </section>`;
}

async function readAssignments(item, fetchImpl) {
  const source = githubWorkItemFromUrl(item.url ||
    `https://github.com/${item.repo}/${item.kind === "pull_request" ? "pull" : "issues"}/${item.number}`);
  const records = [];
  let cursor = null;
  do {
    const query = new URLSearchParams({ sourceUrl: source.url, limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const response = await fetchImpl(`/api/work/requests?${query}`, {
      cache: "no-store", signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error("读取分配记录失败");
    const page = await response.json();
    records.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

export async function bindManualWorkAssignment(container, item, { fetchImpl = fetch, attempts } = {}) {
  if (!container || !["pull_request", "issue"].includes(item?.kind)) return;
  container.innerHTML = '<p aria-live="polite">正在读取分配记录…</p>';
  function render(records) {
    if (!container.isConnected) return;
    container.innerHTML = assignmentHistoryMarkup(item, records);
    for (const form of container.querySelectorAll("[data-manual-work-assignment], [data-manual-work-assignment-resume]")) {
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const button = form.querySelector("button[type=submit]");
        if (button.disabled) return;
        const status = form.querySelector("[data-manual-work-assignment-status]");
        button.disabled = true;
        status.textContent = "正在创建共享任务…";
        let request;
        try {
          const resumeId = form.dataset?.manualWorkAssignmentResume;
          request = resumeId
            ? records.find((record) => record.requestId === resumeId)?.request
            : attempts.requestFor(item, {
              workType: form.elements.namedItem("workType").value,
              priority: form.elements.namedItem("priority").value,
            });
          if (!request) throw new Error("原分配请求不可用，请重新打开详情");
          const result = await submitAssignment(request, fetchImpl);
          attempts.complete(request.requestId);
          render([
            { ...result, request: result.request || request },
            ...records.filter((record) => record.requestId !== result.requestId),
          ]);
        } catch (error) {
          status.textContent = `${error.message || "分配失败"}${request
            ? ` 本页重试会继续原请求（${request.requestId}）。` : ""}`;
          if (request) button.textContent = "重试原请求";
          button.disabled = false;
        }
      });
    }
  }
  try {
    render(await readAssignments(item, fetchImpl));
  } catch {
    if (!container.isConnected) return;
    container.innerHTML = `<section class="manual-work-assignment">
      <p role="status">未能读取分配记录，请重试后再分配。</p>
      <button type="button" class="secondary-button" data-manual-assignment-reload>重新读取</button>
    </section>`;
    container.querySelector("[data-manual-assignment-reload]")?.addEventListener("click", () => {
      void bindManualWorkAssignment(container, item, { fetchImpl, attempts });
    });
  }
}

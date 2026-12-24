import { canonicalJsonDigest } from "../lib/canonical-json-digest.js";

const OID = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const REPOSITORY = /^[A-Za-z0-9-]{1,39}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
const STAGES = new Set(["self_review", "publish", "review", "qa", "repair", "done"]);
const matches = (pattern, text) => typeof text === "string" && pattern.test(text);
const exact = (value, keys) => value && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const same = (left, right) => typeof left === "string" && left.toLowerCase() === right.toLowerCase();

export function hasIssueDelivery(config) {
  return config.githubActions?.enabled === true && config.workCoordination?.enabled === true &&
    Object.keys(config.workCoordination.policy?.issueDeliveryByRepository ?? {}).length > 0;
}

export function normalizeIssueDeliveryPolicy(value) {
  const scoped = Object.hasOwn(value ?? {}, "publishWorkItems");
  if (!exact(value, ["baseBranch", "reviewer", "qa", "requiredChecks", ...(scoped ? ["publishWorkItems"] : [])]) ||
      (scoped && (!Array.isArray(value.publishWorkItems) || value.publishWorkItems.length > 256 ||
        !value.publishWorkItems.every(id => matches(/^work-item-[a-f0-9]{64}$/, id)) ||
        new Set(value.publishWorkItems).size !== value.publishWorkItems.length)) ||
      !matches(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/, value.baseBranch) ||
      /(\.\.|\/\.|\/\/|\.lock(?:\/|$)|[./]$)/i.test(value.baseBranch) ||
      !matches(LOGIN, value.reviewer) || !matches(LOGIN, value.qa) || same(value.qa, value.reviewer) ||
      !Array.isArray(value.requiredChecks) || value.requiredChecks.length < 1 || value.requiredChecks.length > 32 ||
      !value.requiredChecks.every(check => matches(/^[a-z0-9][a-z0-9_.-]{0,63}$/, check)) ||
      new Set(value.requiredChecks).size !== value.requiredChecks.length) throw new TypeError("Issue 交付配置无效");
  return structuredClone(value);
}

// Only a direct workspace or an explicit tracker mapping can opt in. A link
// in an Issue cannot select a repository for automatic publication.
export function issueDeliveryRepository(policy, item) {
  if (item.kind !== "assignment" || item.currentTarget?.id !== "developer" ||
      (item.issueUpdate ?? item.event)?.source?.provider !== "github" || !item.event.eventType.startsWith("issue.")) return null;
  const source = item.event.subject.repository;
  const repository = policy?.workspaceByRepository?.[source] ? source : policy?.issueCodeRepositoryBySource?.[source];
  return repository && policy.issueDeliveryByRepository?.[repository] ? repository : null;
}

export function issueDeliveryPolicy(config, item, baseline = item.issueDelivery?.baseline) {
  const policy = config?.workCoordination?.policy;
  const repository = issueDeliveryRepository(policy, item);
  if (!repository) return null;
  const source = item.event.subject.repository;
  const value = policy.issueDeliveryByRepository[repository];
  const actor = config.githubActions?.actorAccountId;
  const workspaceId = policy.workspaceByRepository?.[repository];
  const workspace = config.codeExecutor?.workspaces?.find(entry => entry.id === workspaceId);
  const settings = normalizeIssueDeliveryPolicy(value);
  const profiles = config.codeExecutor?.requiredProfilesByWorkspace?.[workspaceId] ?? [];
  if (!matches(REPOSITORY, repository) || !matches(REPOSITORY, source) || !profiles.length ||
      profiles.some(id => !config.codeExecutor.profiles?.[id]) || config.githubActions?.enabled !== true || !matches(LOGIN, actor) || same(actor, settings.reviewer) ||
      same(actor, settings.qa) || !config.trackedRepositories?.includes(source) ||
      !config.trackedRepositories.includes(repository) || config.codeExecutor?.enabled !== true ||
      config.changePackages?.enabled !== true || workspace?.gitHeadSnapshot !== true ||
      config.workCoordination?.enabled !== true) throw new Error("ISSUE_DELIVERY_AUTHORITY_UNAVAILABLE");
  const { publishWorkItems, ...parameters } = settings;
  const binding = {
    source, repository, actor, settings: parameters,
    workspace, profiles: profiles.map(id => [id, config.codeExecutor.profiles[id]]),
    operations: policy.codeOperationsByRole?.developer ?? [],
  };
  // Keep a tested candidate when expanding its grant to the whole repository.
  // Recompute both digests from current settings. Publication always uses the live grant.
  const scopedDigest = canonicalJsonDigest({ ...binding, scoped: true });
  return { ...parameters, repository, actor, workspaceId,
    canPublish: publishWorkItems === undefined || publishWorkItems.includes(item.itemId),
    policyDigest: publishWorkItems || baseline?.policyDigest === scopedDigest ? scopedDigest : canonicalJsonDigest(binding),
  };
}

export function validIssueBaseline(value) {
  return exact(value, ["baseOid", "sourceOid", "policyDigest", "requirements"]) && matches(OID, value.baseOid) &&
    matches(OID, value.sourceOid) && matches(DIGEST, value.policyDigest) && matches(DIGEST, value.requirements);
}

export function issueRequirements(event) {
  const { title, evidenceDigest } = event.payload;
  return canonicalJsonDigest([title ?? null, evidenceDigest ?? null]);
}

export function refreshIssueDelivery(delivery, event) {
  const requirements = issueRequirements(event);
  if (requirements === delivery.baseline.requirements) return delivery;
  return repair({ ...delivery, baseline: { ...delivery.baseline, requirements } }, "Issue", "需求材料已更新，请核对验收条件并重新验证");
}

export function ownsIssuePullRequest(item, event) {
  const delivery = item.issueDelivery;
  if (!delivery || event.source.provider !== "github" || event.payload.relation !== "authored" ||
      delivery.repository !== event.subject.repository || ["cancelled", "superseded"].includes(item.status)) return false;
  if (delivery.number !== null) return delivery.number === event.subject.number;
  const git = event.payload.gitTarget;
  return delivery.stage === "publish" && git?.headRepository === delivery.repository &&
    git.headRefName === issueDeliveryBranch(item) && git.headRefOid === delivery.baseline.sourceOid;
}

function branchIssueNumber(name) {
  if (typeof name !== "string" || name.length > 80) return undefined;
  return /^mydashboard\/issue-([1-9]\d{0,15})(?:-[a-z0-9]+)*$/.exec(name)?.[1];
}

export function isIssueDeliveryBranch(name) {
  return matches(/^mydashboard\/issue-[a-f0-9]{24}$/, name) || Boolean(branchIssueNumber(name));
}

function issueTopic(title, summary) {
  const text = (title ?? "").normalize("NFKC").toLowerCase()
    .replace(/\[epic\s*merge\]/g, "")
    .replace(/https?:\/\/\S+|[a-z0-9]{24,}/g, " ");
  const keywords = text.match(/[a-z][a-z0-9]+/g) ?? [];
  if (keywords.length < 2 && matches(/^[a-z][a-z0-9]{0,15}(?: [a-z][a-z0-9]{0,15}){1,5}$/i, summary) && summary.length <= 40) {
    return summary.toLowerCase().replaceAll(" ", "-");
  }
  return keywords.slice(0, 6).join("-").slice(0, 40).replace(/-$/, "");
}

export function issueDeliveryBranch(item, summary) {
  if (!matches(/^work-item-[a-f0-9]{64}$/, item.itemId)) throw new TypeError("Invalid delivery task");
  const delivery = item.issueDelivery;
  // Older deliveries may already have a remote draft, even without a recorded PR number.
  if (delivery && !Object.hasOwn(delivery, "branch")) return "mydashboard/issue-" + item.itemId.slice(10, 34);
  const number = item.event.subject.number;
  if (!Number.isSafeInteger(number) || number < 1) throw new TypeError("Invalid Issue number");
  if (!delivery) {
    const topic = issueTopic((item.issueUpdate ?? item.event).payload.title, summary);
    return "mydashboard/issue-" + number + (topic ? "-" + topic : "");
  }
  if (branchIssueNumber(delivery.branch) !== String(number)) throw new TypeError("Invalid Issue branch");
  return delivery.branch;
}

export function normalizeIssueDelivery(value) {
  const named = Object.hasOwn(value ?? {}, "branch");
  if (!exact(value, ["stage", "repository", "baseline", "jobId", "headOid", "number", "feedback", "approvalId", ...(named ? ["branch"] : [])]) ||
      (named && !branchIssueNumber(value.branch)) ||
      !STAGES.has(value.stage) || !matches(REPOSITORY, value.repository) || !validIssueBaseline(value.baseline) ||
      !matches(/^code-job-[a-f0-9]{55}$/, value.jobId) ||
      (value.headOid !== null && !matches(OID, value.headOid)) ||
      (value.number !== null && (!Number.isSafeInteger(value.number) || value.number < 1)) ||
      (value.number === null) !== (value.headOid === null) ||
      typeof value.feedback !== "string" || Buffer.byteLength(value.feedback) > 4096 ||
      (value.approvalId !== null && !matches(/^[A-Za-z0-9_=-]{1,160}$/, value.approvalId)) ||
      (["qa", "done"].includes(value.stage) !== (value.approvalId !== null)) ||
      (["review", "qa", "done"].includes(value.stage) && value.headOid !== value.baseline.sourceOid)) {
    throw new TypeError("Invalid Issue delivery");
  }
  return structuredClone(value);
}

export function startIssueReview(item, target, result, summary) {
  if (!target?.delivery || result.outcome !== "succeeded") return null;
  const jobs = result.evidence.filter(value => value.startsWith("code-job:"));
  if (jobs.length !== 1 || !result.evidence.includes("code-job-status:completed") ||
      target.taskId !== item.itemId || item.currentTarget.id !== "developer") throw new Error("ISSUE_DELIVERY_JOB_MISMATCH");
  return refreshIssueDelivery(normalizeIssueDelivery({
    stage: "self_review", repository: target.repository, baseline: target.delivery,
    ...(!item.issueDelivery || item.issueDelivery.branch ? { branch: issueDeliveryBranch(item, summary) } : {}),
    jobId: jobs[0].slice(9), headOid: item.issueDelivery?.headOid ?? null, number: item.issueDelivery?.number ?? null,
    feedback: "", approvalId: null,
  }), item.issueUpdate ?? item.event);
}

function repair(delivery, source, body) {
  const feedback = String(body ?? "").trim().slice(0, 1000);
  return { ...delivery, stage: "repair", approvalId: null, feedback: source + " · " + (feedback || "请核对当前版本的评审意见") };
}

export function issueUiResult(delivery, oid, result) {
  if (result?.headOid === oid && result.status === "passed") return delivery;
  if (result?.headOid === oid && result.status === "failed") {
    return repair({ ...delivery, baseline: { ...delivery.baseline, sourceOid: oid } },
      "UI 自测", result.cases.filter(row => row.status === "failed").map(row => row.name).join("、"));
  }
  return delivery.feedback === "awaiting_ui" ? null : { ...delivery, feedback: "awaiting_ui" };
}

export function emptyIssueChange(delivery, report) {
  const outcome = typeof report?.outcome === "string" ? report.outcome : "";
  return repair(delivery, "没有代码变更",
    "本轮没有生成候选提交。请沿用原目标、已有答复和调查结论继续处理，先核对代码和已有证据。仅在业务规则确实无法判断时提出具体问题。不要为进入自审而提交无关改动。 " + outcome);
}

function lastDecision(reviews, login, oid) {
  const latest = reviews.filter(review => same(review.author, login) && review.headOid === oid &&
    ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state) && Number.isFinite(Date.parse(review.submittedAt)))
    .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt)).at(-1);
  return latest?.state === "DISMISSED" ? undefined : latest;
}

// Only host observations arrive here. Assignment, CI and a model's "complete"
// do not constitute an external verdict.
export function observeIssueReviews(delivery, settings, facts) {
  if (!["review", "qa"].includes(delivery.stage) || facts.state !== "open" || facts.draft !== false ||
      facts.number !== delivery.number || facts.headOid !== delivery.headOid || !same(facts.author, settings.actor) ||
      facts.baseBranch !== settings.baseBranch || facts.complete !== true) return {};
  const verdict = lastDecision(facts.reviews, settings.reviewer, facts.headOid);
  if (verdict?.state === "CHANGES_REQUESTED") return { next: repair(delivery, "外审", verdict.body) };
  if (!verdict) return { requestReviewer: settings.reviewer,
    next: delivery.stage === "review" ? null : { ...delivery, stage: "review", approvalId: null, feedback: "" } };
  const current = { ...delivery, stage: "qa", approvalId: verdict.id, feedback: "" };
  const changed = delivery.approvalId !== verdict.id;
  const qa = lastDecision(facts.reviews, settings.qa, facts.headOid);
  if (!qa || Date.parse(qa.submittedAt) <= Date.parse(verdict.submittedAt)) {
    return { next: changed || delivery.feedback ? current : null, requestReviewer: settings.qa };
  }
  if (qa.state === "CHANGES_REQUESTED") return { next: repair(delivery, "QA", qa.body) };
  const passed = new Set();
  for (const line of String(qa.body).split(/\r?\n/)) {
    const check = /^- \[x\] ([a-z0-9_.-]+)$/i.exec(line.trim());
    if (check) passed.add(check[1]);
  }
  const missing = settings.requiredChecks.filter(name => !passed.has(name));
  if (missing.length) {
    const feedback = "QA " + qa.id + " · 缺少 " + missing.join(", ");
    return !changed && delivery.feedback === feedback ? {} : { next: { ...current, feedback }, requestReviewer: settings.qa };
  }
  return { next: changed ? current : { ...delivery, stage: "done", feedback: "QA · " + qa.id } };
}

export function selfReviewResult(delivery, oid, review) {
  if (delivery.stage !== "self_review" || !matches(OID, oid) || oid === delivery.baseline.sourceOid ||
      !["approve", "request_changes"].includes(review?.verdict) || typeof review.summary !== "string" ||
      !review.summary.trim()) throw new Error("ISSUE_SELF_REVIEW_INVALID");
  const candidate = { ...delivery, feedback: "", baseline: { ...delivery.baseline, sourceOid: oid } };
  return review.verdict === "approve" ? { ...candidate, stage: "publish" } : repair(candidate, "自审", review.summary);
}

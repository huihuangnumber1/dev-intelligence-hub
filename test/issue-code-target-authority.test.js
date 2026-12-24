import assert from "node:assert/strict";
import test from "node:test";
import { normalizeWorkflowEvent } from "../src/domain/workflow-events.js";
import { normalizeBoundWorkProposal } from "../src/domain/work-proposal-contract.js";
import { createCodeActionProposalConfirmationPlan } from "../src/domain/code-action-proposal-confirmation.js";
import { normalizeCodeJobGrant } from "../src/domain/code-job-contract.js";
import { IssueCodeTargetAuthority } from "../src/services/issue-code-target-authority.js";
import { IssueDeliveryService } from "../src/services/issue-delivery-service.js";
import { planIssueDelivery } from "../src/services/work-ledger-item-commands.js";
import { candidateUiTests } from "../src/adapters/candidate-ui-tests.js";
import { IssueDeliveryTransport } from "../src/adapters/issue-delivery-transport.js";
import { createCredentialLease } from "../src/lib/github-credential-source.js";
import { issueDeliveryPolicy, normalizeIssueDeliveryPolicy } from "../src/domain/issue-delivery.js";
import { createWorkIntentPolicy } from "../src/services/work-intent-policy.js";
import { CodeJobGrantFactory } from "../src/services/code-job-grant-factory.js";
import { AutomaticLocalCodeAuthorization } from "../src/services/automatic-local-code-authorization.js";
import { issueDeliveryBranch, issueRequirements, observeIssueReviews, ownsIssuePullRequest, refreshIssueDelivery } from "../src/domain/issue-delivery.js";

function fixture() {
  const now = "2026-11-10T04:00:00.000Z";
  const event = normalizeWorkflowEvent({ schemaVersion: 1, eventType: "issue.updated", occurredAt: now,
    source: { provider: "github", scopeId: "dashboard" },
    subject: { id: "github:issue:acme/product#13503", repository: "acme/product", number: 13503 },
    payload: { title: "Fix analysis", state: "open", updatedAt: now } });
  const item = { itemId: `work-item-${"a".repeat(64)}`, assignmentId: "workflow-assignment-source", event,
    inputDigest: "b".repeat(64), source: null, sourceQuarantine: null, kind: "assignment", status: "dispatch_pending",
    currentTarget: { type: "role", id: "developer" } };
  const links = [{ repo: "acme/software", number: 25, state: "merged", relation: "mention", title: "Implementation",
    url: "https://github.com/acme/software/pull/25" }];
  const issue = { id: event.subject.id, kind: "issue", repo: "acme/product", number: 13503, state: "open", updatedAt: now,
    pullRequestLinks: { complete: true, links } };
  const snapshot = { refreshedAt: now, sourceStatus: { githubIssues: { ok: true, stale: false } }, items: [issue] };
  const config = { trackedRepositories: ["acme/product", "acme/software", "acme/frontend"],
    employees: { roles: { developer: { enabled: true, permissions: { allowedIntents: ["propose_code_action"] } } } },
    workCoordination: { enabled: true, policy: { codeActionRoles: ["developer"], codeOperationsByRole: { developer: ["inspect", "modify", "verify"] },
      workspaceByRepository: { "acme/software": "software", "acme/frontend": "frontend" } } },
    codeExecutor: { enabled: true, workspaces: [{ id: "software", gitHeadSnapshot: true }, { id: "frontend", gitHeadSnapshot: true }] } };
  const configurationReader = { readActive: async () => ({ configuration: config }) };
  const ledger = { readItemForReconciliation: async () => item };
  const authority = new IssueCodeTargetAuthority({ configurationReader, ledger, store: { read: async () => snapshot }, clock: () => now });
  const policy = createWorkIntentPolicy({ codeActionRoles: ["developer"],
    workspaceByRepository: config.workCoordination.policy.workspaceByRepository });
  const inputAuthorityVerifier = { verify: value => value, verifyIssueCodeTarget: authority.verify.bind(authority) };
  const grantFactory = new CodeJobGrantFactory({ policyVersion: 1,
    workspaceByRepository: config.workCoordination.policy.workspaceByRepository,
    executorAuthority: { workspaces: [{ id: "software", capabilities: ["git_head_snapshot"], writablePaths: ["src"], excludePaths: [],
      requiredProfiles: [{ id: "tests", configDigest: "d".repeat(64) }], authorityDigest: "c".repeat(64) }] },
    codeActionRoles: ["developer"], codeOperationsByRole: { developer: ["inspect", "modify", "verify"] },
    taskBrainByRole: { developer: { provider: "ollama", model: "test", remoteData: { requirements: false, code: false, memory: false } } },
    brainProviders: { ollama: { kind: "ollama", baseUrl: "http://127.0.0.1:11434" } }, inputAuthorityVerifier });
  const makeProposal = async (operation = "inspect") => {
    const target = await authority.resolve(item, operation);
    const bound = policy.bind({ context: { assignmentId: item.assignmentId, workItemId: item.itemId, roleId: "developer", event,
      inputBinding: null, issueCodeTarget: target }, intent: { schemaVersion: 1, type: "propose_code_action", operation,
      summary: "Inspect implementation", reason: "Locate existing fix", objective: "Inspect the current configured snapshot", acceptanceCriteria: ["Report actual baseline"], evidence: [] } });
    const { intentId, ...content } = bound;
    return normalizeBoundWorkProposal({ proposalId: intentId, ...content });
  };
  return { authority, item, issue, snapshot, config, links, grantFactory, makeProposal, configurationReader, ledger };
}

test("only an explicit mapping can publish, and a changed profile or revoked mapping invalidates the grant", async () => {
  const { item, config, authority } = fixture();
  const policy = config.workCoordination.policy;
  config.githubActions = { enabled: true, actorAccountId: "robot" };
  config.changePackages = { enabled: true };
  config.codeExecutor.profiles = { tests: { command: "test" } };
  config.codeExecutor.requiredProfilesByWorkspace = { software: ["tests"] };
  policy.issueDeliveryByRepository = { "acme/software": { baseBranch: "main", reviewer: "alice", qa: "bob", requiredChecks: ["unit"] } };
  let reads = 0;
  authority.issueTransport = { readBase() { reads++; return "a".repeat(40); } };
  assert.equal((await authority.resolve(item)).delivery, undefined);
  assert.equal(reads, 0);
  policy.issueCodeRepositoryBySource = { "acme/product": "acme/software" };
  const delivery = policy.issueDeliveryByRepository["acme/software"];
  delivery.publishWorkItems = [item.itemId];
  const target = await authority.resolve(item, "modify");
  delete delivery.publishWorkItems;
  assert.deepEqual(await authority.verify(target, "modify"), target);
  assert.equal(issueDeliveryPolicy(config, { ...item, itemId: "work-item-" + "d".repeat(64) }).canPublish, true);
  delivery.reviewer = "carol";
  await assert.rejects(authority.verify(target, "modify"), { code: "ISSUE_CODE_TARGET_SOURCE_CHANGED" });
  delivery.reviewer = "alice";
  config.codeExecutor.profiles.tests.command = "different";
  await assert.rejects(authority.verify(target, "modify"), { code: "ISSUE_CODE_TARGET_SOURCE_CHANGED" });
  delete policy.issueDeliveryByRepository;
  await assert.rejects(authority.verify(target, "modify"), { code: "ISSUE_CODE_TARGET_SOURCE_CHANGED" });
  assert.equal(reads, 1);
});

test("a publication grant follows an exact work item and cannot send another task to GitHub", async () => {
  const { item, config } = fixture();
  const policy = config.workCoordination.policy;
  config.githubActions = { enabled: true, actorAccountId: "robot" };
  config.changePackages = { enabled: true };
  config.codeExecutor.profiles = { tests: { command: "test" } };
  config.codeExecutor.requiredProfilesByWorkspace = { software: ["tests"] };
  policy.issueCodeRepositoryBySource = { "acme/product": "acme/software" };
  const rule = { baseBranch: "main", reviewer: "alice", qa: "bob", requiredChecks: ["unit"], publishWorkItems: [] };
  policy.issueDeliveryByRepository = { "acme/software": rule };
  for (const invalid of [null, ["*"], [item.itemId, item.itemId]]) {
    assert.throws(() => normalizeIssueDeliveryPolicy({ ...rule, publishWorkItems: invalid }));
  }
  const original = issueDeliveryPolicy(config, item);
  assert.equal(original.canPublish, false);
  item.status = "waiting_external";
  item.activeIntentId = null;
  item.issueDelivery = { stage: "publish", repository: "acme/software", baseline: { sourceOid: "c".repeat(40) } };
  let writes = 0;
  const service = new IssueDeliveryService({
    ledger: { intake: async () => {}, listItems: async () => ({ items: [item], nextCursor: null }),
      readItemForReconciliation: async () => item, advanceIssueDelivery: async ({ delivery }) => { item.issueDelivery = delivery; } },
    authority: { deliveryContext: async task => ({ config, settings: issueDeliveryPolicy(config, task) }) },
    transport: { publish: async request => { await request.beforeWrite(); writes++; return { number: 20, headOid: "c".repeat(40) }; },
      observe: async () => { writes++; } },
  });
  rule.publishWorkItems.push("work-item-" + "f".repeat(64));
  assert.equal((await service.runCycle({})).advanced, 0);
  assert.equal(writes, 0);
  rule.publishWorkItems.push(item.itemId);
  assert.equal(issueDeliveryPolicy(config, item).policyDigest, original.policyDigest);
  assert.equal((await service.runCycle({})).advanced, 1);
  assert.equal(writes, 1);
  rule.publishWorkItems.length = 0;
  assert.equal((await service.runCycle({})).advanced, 0);
  assert.equal(writes, 1);
});

test("OCT requires a running Qt VanGogh build, excluding browser, component and preflight results", async () => {
  const files = new Map();
  const target = { repository: "acme/desktop-app", headOid: "a".repeat(40), pullRequest: 7 };
  const run = candidateUiTests({ read: async key => files.get(key), write: async (key, value) => files.set(key, value) },
    null, null, { repository: target.repository });
  assert.equal(await run(target), null);
  const [[name, request]] = files;
  assert.equal(request.target.skill, "vangogh-c5-ui-test");
  assert.equal(request.target.kind, "qt-desktop");
  const buildSha256 = "b".repeat(64);
  const runtime = { kind: "qt-desktop", head: target.headOid, exe: "C:/build/VanGogh.exe", exe_sha256: buildSha256,
    attached_pid: 22, source_build_binding_verified: true, running_build_binding_verified: true };
  const result = { requestId: request.requestId, headOid: target.headOid, buildSha256, evidenceSha256: "c".repeat(64),
    status: "passed", cases: [{ name: "load", status: "passed" }] };
  const key = name.replace("ui-request-", "ui-result-");
  for (const change of [{ kind: "browser" }, { kind: "offscreen" }, { exe: "GuiTest.exe" }, { attached_pid: null },
    { head: "d".repeat(40) }, { exe_sha256: "e".repeat(64) }, { source_build_binding_verified: false },
    { running_build_binding_verified: false }]) {
    files.set(key, { ...result, runtime: { ...runtime, ...change } });
    assert.equal(await run(target), null);
  }
  files.set(key, { ...result, runtime });
  assert.equal((await run(target)).application, "VanGogh.exe");
});

test("background UI can start before or after its own waiting update, but no other change", async () => {
  const { item, config, issue } = fixture();
  const job = { jobId: "code-job-" + "1".repeat(55), operation: "modify", status: "completed", workspaceId: "software",
    requestedBy: { roleId: "developer", workItemId: item.itemId }, proposalId: "proposal", grantDigest: "grant",
    requiredProfiles: [], memoryProjection: { recordId: "report" } };
  Object.assign(item, { status: "waiting_external", activeIntentId: null, revision: 3, attempt: 1,
    ownerId: null, leaseId: null, leaseUntil: null, availableAt: null,
    decisionContext: { referenceId: "proposal", value: { evidence: ["memory:report"] } },
    issueDelivery: { stage: "self_review", jobId: job.jobId, repository: "acme/software", number: null,
      headOid: null, approvalId: null, feedback: "", baseline: { baseOid: "a".repeat(40), sourceOid: "b".repeat(40),
        policyDigest: "c".repeat(64), requirements: issueRequirements(item.event) } } });
  const receipt = { packageId: "package", packageDigest: "digest" };
  let current = item, beforeUi, beforePublish;
  const service = new IssueDeliveryService({
    ledger: { intake: async () => {}, listItems: async () => ({ items: [structuredClone(current)] }),
      readItemForReconciliation: async () => structuredClone(current),
      advanceIssueDelivery: async input => {
        current = planIssueDelivery({ state: { items: [current] }, input, clock: () => "2026-11-10T04:01:00.000Z" }).result;
      } },
    authority: { deliveryContext: async () => structuredClone({ config, issue,
      settings: { workspaceId: "software", requiredChecks: ["ui"], actor: "robot" } }) },
    codeJobReader: { getDetail: async () => ({ job, changePackage: { status: "ready", receipt } }) },
    packageReader: { get: async () => ({ ...receipt, job: { id: job.jobId }, grant: { digest: job.grantDigest },
      proposal: { id: job.proposalId }, workspace: { id: "software", workspaceRevision: "rev" },
      changes: { created: [], modified: [{ path: "Source/Page.cpp" }], deleted: [] } }) },
    transport: { prepare: async request => { beforePublish = request.beforeWrite; return { oid: "d".repeat(40) }; },
      publish: assert.fail }, review: assert.fail,
    uiTest: async (target, signal, parent, schedule, context) => {
      assert.equal(context.sourceRepository, "acme/product");
      assert.equal(target.repository, "acme/software");
      beforeUi = context.beforeWrite;
      await beforeUi();
      return null;
    },
  });
  assert.deepEqual(await service.runCycle({}), { advanced: 1, pending: 0 });
  assert.equal(current.issueDelivery.feedback, "awaiting_ui");
  await beforeUi();
  const stale = { code: "ISSUE_DELIVERY_STALE" };
  await assert.rejects(beforePublish(), stale);
  const waiting = current;
  for (const change of [
    row => row.revision++,
    row => { row.status = "blocked"; },
    row => { row.activeIntentId = "other"; },
    row => { row.issueDelivery.feedback = "awaiting_owner"; },
    row => { row.issueDelivery.stage = "publish"; },
    row => { row.issueDelivery.baseline.sourceOid = "e".repeat(40); },
    row => { row.issueDelivery.baseline.requirements = "f".repeat(64); },
  ]) {
    current = structuredClone(waiting);
    change(current);
    await assert.rejects(beforeUi(), stale);
  }
  current = waiting;
  issue.title = "Changed";
  await assert.rejects(beforeUi(), stale);
  delete issue.title;
  config.codeExecutor.enabled = false;
  await assert.rejects(beforeUi(), stale);
});

test("an investigation that changed no files returns to its Issue without creating a test or PR", async () => {
  const { item } = fixture();
  item.status = "waiting_external";
  item.activeIntentId = null;
  item.decisionContext = { referenceId: "proposal", value: { evidence: ["memory:report"] } };
  const baseline = { sourceOid: "a".repeat(40) };
  item.issueDelivery = { stage: "self_review", jobId: "job", baseline, repository: "acme/software" };
  const job = { jobId: "job", status: "completed", operation: "modify", workspaceId: "software",
    requestedBy: { roleId: "developer", workItemId: item.itemId }, proposalId: "proposal", grantDigest: "grant",
    requiredProfiles: ["preflight"], memoryProjection: { recordId: "report" } };
  const receipt = { packageId: "package", packageDigest: "digest" };
  const service = new IssueDeliveryService({
    ledger: { intake: async () => {}, listItems: async () => ({ items: [item], nextCursor: null }),
      advanceIssueDelivery: async ({ delivery }) => { item.issueDelivery = delivery; } },
    authority: { deliveryContext: async () => { throw new Error("GitHub offline"); } },
    codeJobReader: { getDetail: async () => ({ job, changePackage: { status: "ready", receipt },
      terminalDetail: { completionReport: { workspaceRevision: "rev", outcome: "investigation only" } } }) },
    packageReader: { get: async () => ({ ...receipt, job: { id: "job" }, grant: { digest: "grant" },
      proposal: { id: "proposal" }, workspace: { id: "software", workspaceRevision: "rev" },
      changes: { created: [], modified: [], deleted: [] }, passedProfiles: [{ id: "preflight" }] }) },
    transport: { prepare: assert.fail, publish: assert.fail }, uiTest: assert.fail, review: assert.fail,
  });
  assert.deepEqual(await service.runCycle({ localOnly: true }), { advanced: 1, pending: 0 });
  assert.equal(item.issueDelivery.stage, "repair");
  assert.deepEqual(item.issueDelivery.baseline, baseline);
  assert.match(item.issueDelivery.feedback, /investigation only/);
  item.issueDelivery.stage = "publish";
  assert.deepEqual(await service.runCycle({ localOnly: true }), { advanced: 0, pending: 0 });
});

test("repair reads the sealed modify job after verification and rejects unrelated jobs or commits", async () => {
  const { item } = fixture();
  const job = { jobId: "modify", operation: "modify", status: "completed", workspaceId: "software",
    requestedBy: { roleId: "developer", workItemId: item.itemId }, proposalId: "original", grantDigest: "grant",
    requiredProfiles: ["regression"] };
  item.issueDelivery = { stage: "repair", jobId: job.jobId, baseline: { sourceOid: "candidate" } };
  item.decisionContext = { referenceId: "later-verification" };
  const receipt = { packageId: "package", packageDigest: "digest" };
  let reads = 0, checks = 0;
  const service = new IssueDeliveryService({
    authority: { deliveryContext: async () => ({ settings: { workspaceId: job.workspaceId } }) },
    codeJobReader: { getDetail: async () => ({ job, changePackage: { status: "ready", receipt } }) },
    packageReader: { get: async () => {
      reads++;
      return { ...receipt, job: { id: job.jobId }, grant: { digest: job.grantDigest }, proposal: { id: job.proposalId },
        workspace: { id: job.workspaceId, workspaceRevision: "verified" },
        passedProfiles: [{ id: "regression", actionId: "run", attemptNumber: 1, configDigest: "config",
          artifacts: { output: { sha256: "hash", path: "private" } } }] };
    } },
    transport: { hasPackage: async ({ delivery }, id) => {
      checks++;
      return delivery.baseline.sourceOid === "candidate" && id === receipt.packageId;
    } },
  });
  const result = await service.repairReceipt(item);
  assert.equal(result.workspaceRevision, "verified");
  assert.equal(result.passedProfiles[0].actionId, "run");
  assert.ok(!JSON.stringify(result).includes("private"));
  item.issueDelivery.baseline.sourceOid = "different";
  assert.equal(await service.repairReceipt(item), null);
  job.requestedBy.workItemId = "another-task";
  assert.equal(await service.repairReceipt(item), null);
  assert.deepEqual([reads, checks], [2, 2]);
});

test("Issue branches use a bounded topic and stay on the same Issue after edits", () => {
  const { item } = fixture();
  const name = (title, summary) => issueDeliveryBranch({ ...item, issueUpdate: { payload: { title } } }, summary);
  const prefix = "mydashboard/issue-13503";
  assert.equal(name("[EpicMerge] Mosaic 拼接后，切换到 CVV 没有 colorbar"), prefix + "-mosaic-cvv-colorbar");
  assert.equal(name("关闭校正后显示异常", "Calibration display fix"), prefix + "-calibration-display-fix");
  assert.equal(name("DICOM 文件上传时退出", "DICOM upload on exit"), prefix + "-dicom-upload-on-exit");
  assert.equal(name("上传 DICOM 文件"), prefix + "-dicom");
  assert.equal(name(".. / @{ ☃ https://example.org/private"), prefix);
  for (const summary of [undefined, "中文摘要", "中文 fix", "main/other", "foo..bar", "a".repeat(80)]) {
    assert.equal(name("界".repeat(100), summary), prefix);
  }
  item.issueDelivery = { branch: name("Mesh 切换 Change 后 Load 无响应") };
  assert.equal(name("New title"), prefix + "-mesh-change-load");
  for (const branch of ["main", "mydashboard/issue-135030-other", prefix + "/other", prefix + "-bad..ref", prefix + "-中文"]) {
    assert.throws(() => issueDeliveryBranch({ ...item, issueDelivery: { branch } }), /Invalid Issue branch/);
  }
});

test("an in-flight Issue PR has one owner and revised acceptance invalidates the pending delivery", () => {
  const { item } = fixture();
  const repository = "acme/software", sourceOid = "a".repeat(40);
  const baseline = { sourceOid, requirements: issueRequirements(item.event) };
  const delivery = item.issueDelivery = { repository, stage: "publish", baseline, number: null };
  const gitTarget = { headRepository: repository, headRefName: issueDeliveryBranch(item), headRefOid: sourceOid };
  assert.equal(gitTarget.headRefName, "mydashboard/issue-" + "a".repeat(24));
  const event = { source: { provider: "github" }, subject: { repository, number: 17 }, payload: { relation: "authored", gitTarget } };
  assert.equal(ownsIssuePullRequest(item, event), true);
  gitTarget.headRefName = "other";
  assert.equal(ownsIssuePullRequest(item, event), false);
  Object.assign(delivery, { number: 17, stage: "qa", approvalId: "42" });
  assert.equal(ownsIssuePullRequest(item, event), true);
  assert.equal(refreshIssueDelivery(delivery, item.event), delivery);
  const updated = refreshIssueDelivery(delivery, { payload: { ...item.event.payload, evidenceDigest: "b".repeat(64) } });
  assert.equal(updated.stage, "repair");
  assert.equal(updated.approvalId, null);
});

test("only a complete, later QA approval for this Head closes the Issue", () => {
  const headOid = "a".repeat(40), number = 17;
  const settings = { actor: "robot", baseBranch: "main", reviewer: "alice", qa: "bob", requiredChecks: ["unit", "ui"] };
  const delivery = { stage: "qa", headOid, number, approvalId: "1", feedback: "" };
  const review = { id: "1", state: "APPROVED", headOid, author: "alice", submittedAt: "2026-12-01T10:00:00Z" };
  const qa = { ...review, id: "2", author: "bob", submittedAt: "2026-12-01T11:00:00Z", body: "- [x] ui\n- [x] unit" };
  const observe = (reviews, item = delivery) => observeIssueReviews(item, settings,
    { number, headOid, state: "open", draft: false, complete: true, author: "robot", baseBranch: "main", reviews });
  for (const change of [{ author: "other" }, { headOid: "b".repeat(40) }, { submittedAt: review.submittedAt }]) {
    assert.equal(observe([review, { ...qa, ...change }]).requestReviewer, "bob");
  }
  const partial = [review, { ...qa, body: "- [x] unit\n- [ ] ui" }];
  const incomplete = observe(partial);
  assert.equal(incomplete.next.stage, "qa");
  assert.deepEqual(observe(partial, incomplete.next), {});
  assert.equal(observe([review, qa, { ...review, state: "DISMISSED", submittedAt: qa.submittedAt }]).next.stage, "review");
  assert.equal(observe([review, qa]).next.stage, "done");
});

test("a later commit invalidates old review and QA approvals even if the provider returns the new SHA", async () => {
  const headOid = "a".repeat(40);
  const repository = "acme/software", repo = { full_name: repository };
  const delivery = { number: 17, stage: "qa", approvalId: "1", headOid };
  const settings = { actor: "robot", baseBranch: "main", reviewer: "alice", qa: "bob", requiredChecks: ["ui"] };
  const approval = { id: 1, user: { login: "alice" }, commit_id: headOid, state: "APPROVED", submitted_at: "2026-12-01T10:00:00Z" };
  const votes = [approval, { ...approval, id: 2, user: { login: "bob" }, submitted_at: "2026-12-01T11:00:00Z", body: "- [x] ui" }];
  const pr = { number: 17, draft: false, state: "open", user: { login: "robot" }, requested_reviewers: [],
    head: { sha: headOid, ref: "feature", repo }, base: { ref: "main", repo } };
  const commit = { sha: headOid, committer: { date: "2026-12-01T11:15:00Z" } };
  const writes = [];
  const transport = new IssueDeliveryTransport({ acquire: () => createCredentialLease("fixture") }, async (url, options) => {
    if (options.body) writes.push(JSON.parse(options.body));
    const value = url.endsWith("/user") ? pr.user : url.includes("/reviews?") ? votes :
      url.endsWith("/git/commits/" + headOid) ? commit : pr;
    return { ok: true, json: async () => value };
  });
  const observe = () => transport.observe({ repository, delivery, settings, config: { githubActions: {} },
    branch: "feature", beforeWrite: async () => {} });
  assert.equal((await observe()).stage, "review");
  assert.deepEqual(writes, [{ reviewers: ["alice"] }]);
  commit.sha = "e".repeat(40);
  await assert.rejects(observe(), { code: "ISSUE_REVIEWS_INCOMPLETE" });
  assert.equal(writes.length, 1);
  commit.sha = headOid;
  commit.committer.date = "2026-12-01T09:00:00Z";
  assert.equal((await observe()).stage, "done");
  votes.push(approval);
  await assert.rejects(observe(), { code: "ISSUE_REVIEWS_INCOMPLETE" });
  assert.equal(writes.length, 1);
});

for (const origin of ["linked", "configured"]) test(`issue with ${origin} repository retains its identity through read-only approval`, async () => {
  const f = fixture();
  if (origin === "configured") {
    f.config.workCoordination.policy.issueCodeRepositoryBySource = { "acme/product": "acme/software" };
    f.issue.pullRequestLinks = null;
  }
  const proposal = await f.makeProposal();
  assert.equal(proposal.binding.repository, "acme/product");
  assert.equal(proposal.binding.issueCodeTarget.repository, "acme/software");
  assert.equal(proposal.binding.inputBinding, null);
  const authorization = await f.grantFactory.create(proposal);
  const grant = normalizeCodeJobGrant(authorization.grant);
  assert.deepEqual(grant.writablePaths, []);
  assert.deepEqual(await f.grantFactory.verify(grant), grant);
  const plan = createCodeActionProposalConfirmationPlan(proposal, authorization);
  assert.deepEqual(plan.display.payload.action.grant.issueCodeTarget, proposal.binding.issueCodeTarget);
  const pending = { id: "confirmation-inspection", kind: "local.code-job-create", status: "pending",
    requestedBy: grant.requestedBy, approvalBindingDigest: "a".repeat(64), display: { payload: plan.display.payload } };
  const approvals = [];
  const automatic = new AutomaticLocalCodeAuthorization({ specialized: { approveCodeJob: async value => value },
    configurationReader: f.configurationReader, ledger: f.ledger, grantVerifier: f.grantFactory,
    roleStateReader: { read: async () => ({ enabled: true, paused: false }) },
    confirmations: { approve: async (id, request) => { approvals.push(request); return { ...pending, status: "completed" }; } } });
  // No PR-only automatic repair flag is configured in this fixture.
  assert.equal((await automatic.approveCodeJob(pending)).status, "completed");
  assert.match(approvals[0].requestId, /^auto-issue-inspection-v1-/u);
  if (origin === "configured") {
    delete f.config.workCoordination.policy.issueCodeRepositoryBySource;
    f.issue.pullRequestLinks = { complete: true, links: f.links };
    await assert.rejects(f.grantFactory.verify(grant));
  }
});

test("an explicit Issue target cannot fall back to a PR when the configured destination loses authority", async () => {
  const f = fixture();
  f.config.workCoordination.policy.issueCodeRepositoryBySource = { "acme/product": "acme/frontend" };
  const target = await f.authority.resolve(f.item);
  assert.equal(target.repository, "acme/frontend");
  f.config.trackedRepositories = ["acme/product", "acme/software"];
  await assert.rejects(f.authority.resolve(f.item), { code: "ISSUE_CODE_TARGET_UNMAPPED" });
});

test("a directly mapped Issue still requires tracking, an active role and code authority", async () => {
  const f = fixture();
  f.config.workCoordination.policy.workspaceByRepository["acme/product"] = "software";
  f.authority.store.read = () => assert.fail("direct dispatch does not infer a target from links");
  f.config.workCoordination.policy.codeOperationsByRole.developer = ["modify"];
  assert.equal(await f.authority.resolve(f.item, "modify"), null);
  await assert.rejects(f.authority.resolve(f.item, "verify"), { code: "ISSUE_CODE_TARGET_SOURCE_INVALID" });
  f.authority.roleStateReader = { read: async () => ({ enabled: true, paused: true }) };
  await assert.rejects(f.authority.resolve(f.item, "modify"), { code: "ISSUE_CODE_TARGET_SOURCE_INVALID" });
  f.authority.roleStateReader = null;
  f.config.trackedRepositories = [];
  await assert.rejects(f.authority.resolve(f.item, "modify"), { code: "ISSUE_CODE_TARGET_SOURCE_INVALID" });
});

test("multiple PRs in one code repository select a workspace, not a PR or branch", async () => {
  const f = fixture();
  f.links.push({ ...f.links[0], number: 26, state: "open", title: "Design", url: "https://github.com/acme/software/pull/26" });
  const target = await f.authority.resolve(f.item);
  assert.equal(target.repository, "acme/software");
  assert.equal(Object.hasOwn(target, "pullRequestNumber"), false);
});

test("missing, mixed, incomplete and stale issue target facts never choose a workspace", async t => {
  for (const [name, change, code] of [
    ["no links", f => { f.links.length = 0; }, "ISSUE_CODE_TARGET_MISSING"],
    ["two mapped repositories", f => { f.links.push({ ...f.links[0], repo: "acme/frontend", url: "https://github.com/acme/frontend/pull/25" }); }, "ISSUE_CODE_TARGET_AMBIGUOUS"],
    ["unmapped second repository", f => { f.links.push({ ...f.links[0], repo: "acme/unknown", url: "https://github.com/acme/unknown/pull/25" }); }, "ISSUE_CODE_TARGET_UNMAPPED"],
    ["partial links", f => { f.issue.pullRequestLinks.complete = false; }, "ISSUE_CODE_TARGET_FACTS_UNAVAILABLE"],
    ["stale snapshot", f => { f.snapshot.refreshedAt = "2026-11-09T04:00:00Z"; }, "ISSUE_CODE_TARGET_FACTS_UNAVAILABLE"],
    ["changed issue", f => { f.issue.updatedAt = "2026-11-10T03:59:00Z"; }, "ISSUE_CODE_TARGET_SOURCE_CHANGED"],
  ]) await t.test(name, async () => {
    const f = fixture(); change(f);
    await assert.rejects(f.authority.resolve(f.item), error => error.code === code);
  });
});

test("issued grants are rechecked against source, links, mapping and task state before further actions", async t => {
  for (const [name, change] of [
    ["link changed", f => { f.links[0].state = "closed"; }],
    ["issue closed", f => { f.issue.state = "closed"; }],
    ["task cancelled", f => { f.item.status = "cancelled"; }],
    ["input changed", f => { f.item.inputDigest = "e".repeat(64); }],
    ["mapping changed", f => { f.config.workCoordination.policy.workspaceByRepository["acme/software"] = "frontend"; }],
  ]) await t.test(name, async () => {
    const f = fixture();
    const { grant } = await f.grantFactory.create(await f.makeProposal());
    change(f);
    await assert.rejects(f.grantFactory.verify(grant));
  });
});

for (const origin of ["linked", "configured"]) test(`issue modify with ${origin} repository still needs confirmation`, async () => {
  const f = fixture();
  if (origin === "configured") {
    f.config.workCoordination.policy.issueCodeRepositoryBySource = { "acme/product": "acme/software" };
    f.config.workCoordination.policy.codeOperationsByRole.developer = ["modify"];
    f.links.length = 0;
  }
  const proposal = await f.makeProposal("modify");
  const authorization = await f.grantFactory.create(proposal);
  const plan = createCodeActionProposalConfirmationPlan(proposal, authorization);
  const pending = { kind: "local.code-job-create", status: "pending", requestedBy: authorization.grant.requestedBy, display: { payload: plan.display.payload } };
  const automatic = new AutomaticLocalCodeAuthorization({ specialized: { approveCodeJob: async value => value } });
  assert.equal(await automatic.approveCodeJob(pending), pending);
  f.config.workCoordination.policy.codeOperationsByRole.developer = ["inspect"];
  await assert.rejects(f.grantFactory.verify(authorization.grant));
});

function failedInspection(f) {
  Object.assign(f.item, { status: "blocked", statusReason: "intent_failed", activeIntentId: null, leaseId: null,
    decisionContext: null, revision: 4, updatedAt: f.snapshot.refreshedAt, graph: { deliveries: [] } });
  const box = { itemId: f.item.itemId, inputDigest: f.item.inputDigest, dispatchBinding: null, status: "failed",
    requestedBy: { roleId: "developer" },
    intent: { type: "propose_code_action", operation: "inspect" }, updatedAt: f.item.updatedAt,
    outcome: { details: { code: "policy-denied" } } };
  const boxes = [box], history = [];
  Object.assign(f.ledger, {
    listItems: async () => ({ items: f.item.status === "blocked" ? [structuredClone(f.item)] : [], nextCursor: null }),
    listOutbox: async () => ({ items: boxes, nextCursor: null }),
    transition: async command => {
      assert.equal(command.expectedRevision, f.item.revision);
      history.push(command);
      f.item.status = command.toStatus; f.item.revision += 1;
    },
  });
  return { box, boxes, history };
}

test("a repaired Windows launcher resumes the same Issue once, only after proved inspection cleanup", async () => {
  const f = fixture(), { history, box } = failedInspection(f);
  const jobId = "code-job-" + "d".repeat(55);
  f.item.issueUpdate = f.item.event;
  f.item.statusReason = "proposal_failed";
  f.item.decisionContext = { source: "proposal", outcome: "failed", referenceId: "proposal-1",
    value: { kind: "code_action_proposal", evidence: ["code-job:" + jobId, "code-job-status:failed"] } };
  box.status = "delivered";
  const job = { jobId, status: "failed", operation: "inspect", proposalId: "proposal-1", subject: f.item.event.subject,
    requestedBy: { roleId: "developer", workItemId: f.item.itemId } };
  f.authority.readJob = async () => job;
  f.authority.settledVerificationReader = { read: async () => null };
  assert.equal((await f.authority.recoverBlocked()).requeued, 0);
  f.authority.settledVerificationReader.read = async () => ({ jobId, reason: "launcher_path_cleanup_confirmed" });
  job.operation = "modify";
  assert.equal((await f.authority.recoverBlocked()).requeued, 0);
  job.operation = "inspect";
  assert.equal((await f.authority.recoverBlocked()).requeued, 1);
  assert.equal(history[0].reason, "issue_environment_recovered");
  assert.equal(history[0].details.downstreamRef, jobId);
  assert.equal((await f.authority.recoverBlocked()).requeued, 0);
});

test("a first pre-binding inspection failure recovers once with a new decision and retained history", async () => {
  const f = fixture(), { box, history } = failedInspection(f);
  assert.deepEqual(await f.authority.recoverBlocked(), { requeued: 1 });
  assert.equal(f.item.status, "queued");
  assert.equal(history[0].reason, "issue_code_target_recovered");
  assert.match(history[0].details.evidenceRefs[0], /^issue-code-target:[a-f0-9]{64}$/u);
  assert.equal(box.status, "failed");
  assert.deepEqual(await f.authority.recoverBlocked(), { requeued: 0 });
  assert.equal(history.length, 1);
});

test("a missing target wakes once after a direct mapping or explicit code repository is added", async t => {
  for (const direct of [true, false]) await t.test(direct ? "direct" : "separate issue tracker", async () => {
    const f = fixture(), { box, history } = failedInspection(f);
    box.outcome.details.code = "issue-code-target-missing";
    f.links.length = 0;
    assert.deepEqual(await f.authority.recoverBlocked(), { requeued: 0 });
    const policy = f.config.workCoordination.policy;
    if (direct) policy.workspaceByRepository["acme/product"] = "software";
    else policy.issueCodeRepositoryBySource = { "acme/product": "acme/software" };
    f.snapshot.sourceStatus.githubIssues.stale = true;
    assert.deepEqual(await f.authority.recoverBlocked(), { requeued: 0 });
    f.snapshot.sourceStatus.githubIssues.stale = false;
    policy.codeOperationsByRole.developer = ["modify"];
    assert.deepEqual(await f.authority.recoverBlocked(), { requeued: 0 });
    policy.codeOperationsByRole.developer = ["inspect"];
    assert.deepEqual(await f.authority.recoverBlocked(), { requeued: 1 });
    assert.equal(f.item.status, "queued");
    assert.equal(box.status, "failed");
    assert.deepEqual(await f.authority.recoverBlocked(), { requeued: 0 });
    assert.equal(history.length, 1);
  });
});

test("recovery leaves uncertain, repeated, changed, delivered and unresolved work untouched", async t => {
  for (const [name, change] of [
    ["unknown dispatch", (f, r) => { r.box.status = "unknown"; }],
    ["sealed dispatch", (f, r) => { r.box.dispatchBinding = { boundIntent: {} }; }],
    ["earlier proposal", (f, r) => { r.boxes.push({ ...r.box, status: "delivered" }); }],
    ["changed task input", (f, r) => { r.box.inputDigest = "e".repeat(64); }],
    ["old issue version", f => { f.issue.updatedAt = "2026-10-01T04:00:00Z"; }],
    ["no target", f => { f.links.length = 0; }],
    ["existing delivery", f => { f.item.graph.deliveries.push({ deliveryId: "existing" }); }],
    ["PR source", f => { f.item.event = { ...f.item.event, eventType: "pull_request.updated" }; }],
    ["role disabled", f => { f.config.employees.roles.developer.enabled = false; }],
  ]) await t.test(name, async () => {
    const f = fixture(), r = failedInspection(f); change(f, r);
    assert.deepEqual(await f.authority.recoverBlocked(), { requeued: 0 });
    assert.equal(r.history.length, 0);
  });
});

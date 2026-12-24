import { canonicalJsonDigest } from "../lib/canonical-json-digest.js";
import { hasActiveIssueWork } from "../domain/work-goal-ownership.js";
import { issueDeliveryPolicy, issueRequirements } from "../domain/issue-delivery.js";
import { issueRepositoryEvidence, normalizeIssueCodeTarget, sameIssueCodeTarget } from "../domain/issue-code-target.js";
import { currentWorkItemEvent, currentWorkItemInputBinding } from "./work-ledger-pr-source.js";
import { DEFAULT_ISSUE_ACTIVE_WINDOW_DAYS } from "../domain/prioritizer.js";
import { OperationQueue } from "../lib/operation-queue.js";

const ACTIVE = new Set(["queued", "working", "dispatch_pending", "waiting_external", "waiting_condition", "retry_wait"]);
const fail = code => { throw Object.assign(new Error(code), { code }); };

// The issue remains the source of authority. Links select a configured local
// repository snapshot; they never authorize an action on a referenced PR.
export class IssueCodeTargetAuthority {
  #recovery = new OperationQueue();
  #recoveryCursor = null;

  constructor({ store, configurationReader, ledger, taskRuns = null, roleStateReader = null, issueTransport = null,
    readJob, settledVerificationReader, clock = () => new Date(), maximumAgeMs = 15 * 60_000 }) {
    Object.assign(this, { store, configurationReader, ledger, taskRuns, roleStateReader, issueTransport,
      readJob, settledVerificationReader, clock, maximumAgeMs });
  }

  async resolve(item, operation = "inspect") {
    return (await this.#resolve(item, operation, false))?.target ?? null;
  }

  async deliveryContext(item) {
    if (!item.issueDelivery) fail("ISSUE_CODE_TARGET_SOURCE_INVALID");
    const { issue, config, settings } = await this.#resolve(item, "modify", false);
    if (item.issueDelivery.stage === "self_review") {
      const reviewer = await this.roleStateReader?.read("pr-engineer");
      if (reviewer?.enabled !== true || reviewer.paused !== false ||
          config.employees.roles["pr-engineer"]?.enabled !== true) fail("ISSUE_REVIEWER_UNAVAILABLE");
    }
    return { config, settings, issue: { title: issue.title, description: issue.description, latestComment: issue.latestComment } };
  }

  async #resolve(item, operation, recovering, sealed = null) {
    const event = currentWorkItemEvent(item);
    if (!event?.eventType?.startsWith("issue.") || currentWorkItemInputBinding(item) !== null ||
        !ACTIVE.has(item.status) || !["developer", "tester"].includes(item.currentTarget?.id) ||
        item.sourceQuarantine != null) fail("ISSUE_CODE_TARGET_SOURCE_INVALID");
    const config = (await this.configurationReader.readActive())?.configuration;
    const role = config?.employees?.roles?.[item.currentTarget.id];
    const policy = config?.workCoordination?.policy;
    const direct = policy?.workspaceByRepository?.[event.subject.repository];
    const delivery = issueDeliveryPolicy(config, item, item.issueDelivery?.baseline ?? sealed);
    if (item.issueDelivery && !delivery) fail("ISSUE_CODE_TARGET_SOURCE_CHANGED");
    const operations = policy?.codeOperationsByRole?.[item.currentTarget.id];
    if (config?.codeExecutor?.enabled !== true || config.workCoordination?.enabled !== true ||
        !config.trackedRepositories?.includes(event.subject.repository) || role?.enabled !== true ||
        !role.permissions?.allowedIntents?.includes("propose_code_action") ||
        !policy?.codeActionRoles?.includes(item.currentTarget.id) ||
        !operations?.includes(operation)) fail("ISSUE_CODE_TARGET_SOURCE_INVALID");
    if (!direct && !policy.issueCodeRepositoryBySource?.[event.subject.repository] &&
        !operations.includes("inspect")) fail("ISSUE_CODE_TARGET_SOURCE_INVALID");
    if (this.roleStateReader) {
      const state = await this.roleStateReader.read(item.currentTarget.id);
      if (state?.enabled !== true || state.paused !== false) fail("ISSUE_CODE_TARGET_SOURCE_INVALID");
    }
    // A normal same-repository action uses the existing workspace grant.
    // Waking a blocked inspection still needs fresh source and pause checks.
    if (direct && !recovering && !delivery) return null;
    const snapshot = await this.store.read("snapshot", null);
    const health = snapshot?.sourceStatus?.githubIssues;
    const age = new Date(this.clock()).getTime() - Date.parse(snapshot?.refreshedAt);
    if (health?.ok !== true || health.stale === true || !Number.isFinite(age) || age < -60_000 || age > this.maximumAgeMs) {
      fail("ISSUE_CODE_TARGET_FACTS_UNAVAILABLE");
    }
    const matches = snapshot.items?.filter(entry => entry.id === event.subject.id && entry.kind === "issue") ?? [];
    const issue = matches.length === 1 ? matches[0] : null;
    const updatedAt = (item.issueUpdate ?? event).payload.updatedAt;
    if (!issue || issue.repo !== event.subject.repository || issue.number !== event.subject.number || issue.state !== "open" ||
        (updatedAt && issue.updatedAt !== updatedAt)) fail("ISSUE_CODE_TARGET_SOURCE_CHANGED");
    const activeDays = config.githubRead?.issueActiveWindowDays ?? DEFAULT_ISSUE_ACTIVE_WINDOW_DAYS;
    const issueAge = new Date(this.clock()).getTime() - Date.parse(issue.updatedAt);
    if (!Number.isFinite(issueAge) || issueAge < -60_000 ||
        (issueAge > activeDays * 86_400_000 && !hasActiveIssueWork(item))) fail("ISSUE_CODE_TARGET_SOURCE_CHANGED");
    let control = item;
    const visited = new Set();
    while (control) {
      if (visited.has(control.itemId) || visited.size >= 100 || !ACTIVE.has(control.status)) fail("ISSUE_CODE_TARGET_SOURCE_INVALID");
      visited.add(control.itemId);
      if (this.taskRuns?.get) {
        let run;
        try { run = await this.taskRuns.get("work-item", control.itemId); }
        catch (error) { if (error?.code !== "TASK_RUN_NOT_FOUND") throw error; }
        if (run && (run.mode !== "active" || run.pendingCommand !== null || run.stopUnconfirmed === true)) fail("ISSUE_CODE_TARGET_SOURCE_INVALID");
      }
      if (!control.graph?.parentItemId) break;
      control = await this.ledger.readItemForReconciliation({ itemId: control.graph.parentItemId });
      if (!control) fail("ISSUE_CODE_TARGET_SOURCE_INVALID");
    }
    const { repository, linksDigest } = direct
      ? { repository: issue.repo, linksDigest: canonicalJsonDigest({ direct }) }
      : issueRepositoryEvidence(issue, policy, config.trackedRepositories);
    const workspaceId = policy.workspaceByRepository?.[repository];
    const workspace = config.codeExecutor?.workspaces?.find(entry => entry.id === workspaceId);
    if (!workspace || (!direct && workspace.gitHeadSnapshot !== true)) fail("ISSUE_CODE_TARGET_UNMAPPED");
    let baseline;
    if (delivery) {
      if (!this.issueTransport || delivery.repository !== repository || (item.issueDelivery && item.issueDelivery.repository !== repository)) {
        fail("ISSUE_CODE_TARGET_UNMAPPED");
      }
      if (item.issueDelivery) baseline = item.issueDelivery.baseline;
      else {
        let baseOid = sealed?.baseOid;
        if (!baseOid) {
          try { baseOid = await this.issueTransport.readBase({ repository, config, settings: delivery }); }
          catch { fail("ISSUE_CODE_TARGET_BASE_UNAVAILABLE"); }
        }
        baseline = { baseOid, sourceOid: baseOid, policyDigest: delivery.policyDigest, requirements: issueRequirements(item.issueUpdate ?? event) };
      }
      if (baseline.policyDigest !== delivery.policyDigest) fail("ISSUE_CODE_TARGET_SOURCE_CHANGED");
    }
    const target = normalizeIssueCodeTarget({ schemaVersion: 1, taskId: item.itemId, eventId: event.eventId,
      inputDigest: item.inputDigest, roleId: item.currentTarget.id, repository, workspaceId,
      issue: { repository: issue.repo, number: issue.number, updatedAt: issue.updatedAt },
      ...(baseline ? { delivery: baseline } : {}),
      linksDigest });
    return { target, config, issue, settings: delivery };
  }

  async verify(value, operation = "inspect") {
    const target = normalizeIssueCodeTarget(value);
    const item = await this.ledger.readItemForReconciliation({ itemId: target.taskId });
    const current = item ? await this.#resolve(item, operation, false, target.delivery) : null;
    if (current === null || !sameIssueCodeTarget(target, current.target)) fail("ISSUE_CODE_TARGET_SOURCE_CHANGED");
    return target;
  }

  // A settled, read-only inspection may resume after the Windows launcher
  // fix only with matching audit and cleanup records. Never replay the job.
  async #recoveredInspection(item) {
    const decision = item.decisionContext;
    if (!this.settledVerificationReader || decision?.source !== "proposal" || decision.outcome !== "failed" ||
        decision.value?.kind !== "code_action_proposal" || !hasActiveIssueWork(item)) return null;
    const jobs = decision.value.evidence.filter(ref => ref.startsWith("code-job:"));
    if (jobs.length !== 1 || !decision.value.evidence.includes("code-job-status:failed")) return null;
    const jobId = jobs[0].slice(9);
    const job = await this.readJob?.(jobId);
    if (job?.status !== "failed" || job.operation !== "inspect" || job.proposalId !== decision.referenceId ||
        job.requestedBy.workItemId !== item.itemId || job.requestedBy.roleId !== item.currentTarget.id ||
        job.subject.id !== item.event.subject.id) return null;
    const proof = await this.settledVerificationReader.read({ jobId, job });
    return proof?.reason === "launcher_path_cleanup_confirmed" && proof.jobId === jobId ? proof : null;
  }

  recoverBlocked({ limit = 5 } = {}) {
    return this.#recovery.enqueue(async () => {
      if (!this.ledger.listItems || !this.ledger.listOutbox || !this.ledger.transition) return { requeued: 0 };
      const page = await this.ledger.listItems({ status: "blocked", limit: 100,
        ...(this.#recoveryCursor === null ? {} : { cursor: this.#recoveryCursor }) });
      this.#recoveryCursor = page.nextCursor;
      let requeued = 0;
      for (const item of page.items) {
        if (requeued >= limit) break;
        if (item.activeIntentId !== null || item.leaseId !== null || item.graph?.deliveries?.length > 0 ||
            !currentWorkItemEvent(item)?.eventType?.startsWith("issue.")) continue;
        const proof = item.statusReason === "proposal_failed" ? await this.#recoveredInspection(item) : null;
        if (!proof && (item.statusReason !== "intent_failed" || item.decisionContext !== null)) continue;
        const boxes = await this.ledger.listOutbox({ itemId: item.itemId, limit: 100 });
        if (boxes.nextCursor !== null || boxes.items.some(box => ["pending", "dispatching", "unknown"].includes(box.status))) continue;
        const codeBoxes = boxes.items.filter(box => box.intent.type === "propose_code_action");
        const failed = codeBoxes[0];
        const failureCode = failed?.outcome?.details?.code;
        if (!proof && (codeBoxes.length !== 1 || failed.status !== "failed" || failed.dispatchBinding !== null || failed.inputDigest !== item.inputDigest ||
            failed.requestedBy?.roleId !== item.currentTarget?.id ||
            failed.intent.operation !== "inspect" || failed.updatedAt !== item.updatedAt ||
            !["policy-denied", "policy-binding-invalid", "workspace-not-mapped", "issue-code-target-missing",
              "issue-code-target-ambiguous", "issue-code-target-unmapped", "issue-code-target-facts-unavailable",
              "issue-code-target-base-unavailable"].includes(failureCode))) continue;
        try {
          const { target } = await this.#resolve({ ...item, status: "dispatch_pending" }, "inspect", true);
          const latest = await this.ledger.readItemForReconciliation({ itemId: item.itemId });
          if (latest?.revision !== item.revision || latest.status !== "blocked" || latest.inputDigest !== item.inputDigest) continue;
          await this.ledger.transition({ itemId: item.itemId, expectedRevision: item.revision, leaseId: null,
            actorId: "issue-code-target-recovery", toStatus: "queued",
            reason: proof ? "issue_environment_recovered" : "issue_code_target_recovered",
            details: proof ? { code: "ISSUE_TEST_ENVIRONMENT_RECOVERED", downstreamRef: proof.jobId,
              evidenceRefs: [`inspection-cleanup:${canonicalJsonDigest(proof)}`] }
              : { code: "ISSUE_CODE_TARGET_RECOVERED", evidenceRefs: [`issue-code-target:${canonicalJsonDigest(target)}`] } });
          requeued += 1;
        } catch (error) {
          if (!error?.code?.startsWith("ISSUE_CODE_TARGET_") && !["WORK_LEDGER_REVISION_CONFLICT", "WORK_LEDGER_TRANSITION_INVALID"].includes(error?.code)) throw error;
        }
      }
      return { requeued };
    });
  }
}

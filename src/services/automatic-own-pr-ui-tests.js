import { isDeepStrictEqual } from "node:util";
import { normalizePullRequestGitTarget } from "../domain/git-tool-contract.js";
import { isIssueDeliveryBranch } from "../domain/issue-delivery.js";
import { hasPrBuildBlocker } from "../domain/pr-responsibility.js";
import { AUTOMATIC_OWN_PR_REPAIR_STATE_KEY } from "./automatic-own-pr-repair.js";

const checkpoint = "automatic-own-pr-ui-tests";
const sameLogin = (login, actor) => typeof login === "string" && login.toLowerCase() === actor;

function candidate(item, actor, repository) {
  if (item?.kind !== "pull_request" || item.repo !== repository || item.relation !== "authored" ||
      item.state !== "open" || item.isDraft !== false || !sameLogin(item.currentUser, actor) ||
      !sameLogin(item.author, actor) || !Number.isSafeInteger(item.number) ||
      item.number < 1 || item.gitTargetAvailable !== true || !/^[a-f0-9]{40}$/.test(item.headRefOid)) return null;
  let gitTarget;
  try { gitTarget = normalizePullRequestGitTarget(item.gitTarget); } catch { return null; }
  if (!sameLogin(gitTarget.sourceAccountId, actor) || gitTarget.baseRepository !== repository ||
      gitTarget.headRepository !== repository || gitTarget.headRefOid !== item.headRefOid ||
      isIssueDeliveryBranch(gitTarget.headRefName)) return null;
  return gitTarget;
}

// Only the GitHub snapshot supplies targets. The checkpoint records observations,
// never executable input. A pending Head is polled through the same receipt as
// AutomaticOwnPrHandoff, including after a shutdown between request and result.
export class AutomaticOwnPrUiTests {
  #running = null;

  constructor({ store, configurationReader, uiTest, repository }) {
    Object.assign(this, { store, configurationReader, uiTest, repository });
  }

  runCycle({ signal, runOperation } = {}) {
    return this.#running ??= this.#run(signal, runOperation).finally(() => { this.#running = null; });
  }

  async #run(signal, runOperation) {
    signal?.throwIfAborted();
    const { repository } = this;
    if (!repository) return;
    const config = (await this.configurationReader.readActive())?.configuration;
    const policy = config?.workCoordination?.policy;
    const actor = config?.githubActions?.actorAccountId?.toLowerCase();
    if (!actor || config.githubActions.enabled !== true || config.githubRead?.enabled === false ||
        config.codeExecutor?.enabled !== true || config.workCoordination?.enabled !== true ||
        !config.trackedRepositories?.includes(repository) || !policy?.workspaceByRepository?.[repository] ||
        !policy.issueDeliveryByRepository?.[repository]?.requiredChecks?.includes("ui")) return;

    const snapshot = await this.store.read("snapshot");
    const status = snapshot?.sourceStatus?.githubPullRequests;
    const at = Date.parse(snapshot?.refreshedAt);
    if (status?.ok !== true || status.complete !== true || status.stale !== false || status.enabled === false ||
        !Number.isFinite(at) || !Array.isArray(snapshot.items) ||
        snapshot.items.some(item => item.kind === "pull_request" && !sameLogin(item.currentUser, actor))) return;
    const saved = await this.store.read(checkpoint);
    const previous = saved?.actor === actor && (saved.repository ?? repository) === repository ? saved : null;
    if (previous && at < previous.at) return;
    const { published } = await this.store.read(AUTOMATIC_OWN_PR_REPAIR_STATE_KEY, { published: [] });
    const repaired = (number, oid) => published.find(row =>
      row.repository === repository && row.number === number && row.commitOid === oid);
    const heads = { ...previous?.heads };
    const visible = new Set(snapshot.items.filter(item => item.kind === "pull_request" && item.repo === repository)
      .map(item => item.number));
    for (const [number, prior] of Object.entries(heads)) {
      if (prior.pending && !visible.has(Number(number)) && !repaired(Number(number), prior.headOid)) {
        heads[number] = { headOid: prior.headOid, pending: false, stopped: true };
      }
    }
    const pending = [];
    for (const item of snapshot.items) {
      const gitTarget = candidate(item, actor, repository);
      if (!gitTarget) continue;
      const { number, headRefOid: headOid } = item;
      const repair = repaired(number, headOid);
      const prior = previous?.heads?.[number];
      // Wait for the durable review record when a clean conflict push is first observed.
      if (!repair && item.reviewRepairProgress?.status === "handoff") continue;
      const selfAssigned = Array.isArray(item.assignees) && item.assignees.every(login => sameLogin(login, actor));
      // Only the reviewed handoff can delegate UI preparation for a QA owner.
      if (item.reviewRepairProgress?.status === "handoff" && !selfAssigned) continue;
      const available = Array.isArray(item.assignees) && (repair || selfAssigned);
      const planRevision = await this.uiTest?.planRevision?.({ repository, pullRequest: number, headOid });
      if (planRevision === "invalid") continue;
      const due = Boolean(previous && available && (prior?.headOid !== headOid || prior.pending || prior.stopped ||
        (planRevision && prior.planRevision !== planRevision)));
      // Keep the checkpoint while intake is pending. Once accepted, run UI
      // alongside independent review using the same request as handoff.
      const delivery = repair?.reviewDelivery;
      if (due && repair && (config.githubActions.automaticOwnPrRepair !== true || hasPrBuildBlocker(item) ||
          delivery?.status !== "completed" || delivery.roleId !== "pr-engineer" || !delivery.workItemId ||
          delivery.request?.internalReview?.headRefOid !== headOid)) continue;
      heads[number] = { headOid, pending: due, ...(planRevision && { planRevision }) };
      if (due) pending.push({ item, gitTarget, reviewId: delivery?.workItemId });
    }
    signal?.throwIfAborted();
    const next = { actor, repository, at, heads };
    if (!isDeepStrictEqual(previous, next)) await this.store.write(checkpoint, next);
    let changed = false;
    const errors = [];
    for (const { item, gitTarget, reviewId } of pending) {
      signal?.throwIfAborted();
      const { number: pullRequest, headRefOid: headOid, title, author, currentUser } = item;
      try {
        const result = await this.uiTest({ repository, pullRequest, headOid }, signal,
          reviewId ?? `pr-${pullRequest}-${headOid}`, runOperation, { title, gitTarget, author, currentUser, discoveryOnly: !reviewId });
        if (result?.headOid === headOid && ["passed", "failed", "not_applicable"].includes(result.status)) {
          heads[pullRequest].pending = false;
          changed = true;
        }
      } catch (error) {
        signal?.throwIfAborted();
        errors.push(error);
      }
    }
    if (changed) await this.store.write(checkpoint, next);
    if (errors.length) throw new AggregateError(errors, "PR UI test dispatch failed");
  }
}

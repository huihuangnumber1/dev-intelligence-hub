import { isDeepStrictEqual } from 'node:util';
import { automaticReviewEligibility } from '../domain/automatic-review-policy.js';
import { pullRequestGitTargetFromEvent } from '../domain/git-tool-contract.js';
import { normalizeWorkflowEvent } from '../domain/workflow-events.js';
import { hasAppliedScopeExit } from './work-ledger-pr-source.js';

// Complete host snapshots can reconnect a returning PR to its last accepted
// Head. Emit ordinary causal input, then lifecycle reentry; ledger cutover still
// owns settlement, current authority and whether the root may resume.
export class AutomaticReviewReentryReader {
  #cursors = new Map();

  constructor({ ledger, account, github = null, automaticReview = true, automaticOwnPrRepair = false }) {
    Object.assign(this, { ledger, account, github, automaticReview, automaticOwnPrRepair });
  }

  async read({ events }) {
    const current = new Map(events.filter(event => event.source.provider === 'github' &&
      ((this.automaticReview && automaticReviewEligibility({ ...event.payload, kind: 'pull_request' }, this.account, event.occurredAt) === null) ||
        this.#ownRepairEvent(event)))
      .map(event => [event.subject.id, event]));
    if (current.size === 0) return [];
    const recovered = [];
    const roles = ['pr-engineer', ...(this.automaticOwnPrRepair ? ['developer', 'orchestrator'] : [])];
    for (const roleId of roles) {
      const readPage = () => this.ledger.listItems({ roleId, ...(roleId !== 'developer' ? { status: 'blocked' } : {}),
        order: 'newest', limit: 100, ...(this.#cursors.has(roleId) ? { cursor: this.#cursors.get(roleId) } : {}) });
      let page;
      try { page = await readPage(); }
      catch (error) {
        if (!this.#cursors.has(roleId) || error?.code !== 'WORK_LEDGER_CURSOR_INVALID') throw error;
        this.#cursors.delete(roleId);
        page = await readPage();
      }
      if (page.nextCursor == null) this.#cursors.delete(roleId);
      else this.#cursors.set(roleId, page.nextCursor);
      for (const item of page.items) {
      const source = item.source, previous = source?.current?.event;
      // A former review source may have handed responsibility to coordination
      // before leaving scope. Its immutable provenance, not its last assignee,
      // still supplies the original Head lineage for a verified own repair.
      if (roleId === 'orchestrator' && source?.identity?.targetRoleId !== 'pr-engineer') continue;
      const pendingSettlement = roleId === 'developer' && item.status === 'blocked' &&
        item.statusReason === 'pr_source_left_scope_pending_settlement';
      const settledBridge = roleId === 'developer' && item.decisionContext === null &&
        ((item.status === 'queued' && item.statusReason === 'pr_source_cutover_activated') ||
          (item.status === 'blocked' && item.statusReason === 'pr_source_authority_fenced'));
      if (item.kind !== 'source_root' || !(pendingSettlement || settledBridge ||
          (item.status === 'blocked' && item.statusReason === 'pr_source_left_scope')) ||
          item.currentTarget?.id !== roleId || item.ownerId !== null || item.leaseId !== null ||
          item.activeIntentId !== null || item.sourceQuarantine !== null || item.graph.deliveries.length !== 0 ||
          source?.scope?.kind !== 'automatic' || source.scope.active !== false || source.pendingRevision !== null) continue;
      if (previous?.eventType !== 'pull_request.left_scope' && !hasAppliedScopeExit(source)) continue;
      const event = current.get(previous.subject.id);
      if (roleId === 'orchestrator' && (!event || !this.#ownRepairEvent(event))) continue;
      const resumeCurrent = roleId === 'developer' && !pendingSettlement && item.decisionContext === null &&
        event?.payload.headRefOid === source.current.headRefOid;
      if (!event || event.source.scopeId !== previous.source.scopeId ||
          event.subject.repository !== previous.subject.repository || event.subject.number !== previous.subject.number ||
          Date.parse(event.occurredAt) <= Date.parse(previous.occurredAt) ||
          Date.parse(event.occurredAt) < Date.parse(source.revisions.at(-1).occurredAt) ||
          (!resumeCurrent && event.payload.headRefOid === source.current.headRefOid)) continue;
      const before = pullRequestGitTargetFromEvent(previous), after = pullRequestGitTargetFromEvent(event);
      if (!before || !after || !['provider', 'sourceAccountId', 'baseRepository']
        .every(key => before[key] === after[key]) || after.sourceAccountId.toLowerCase() !== this.account.toLowerCase()) continue;
      if (roleId === 'developer' && !this.#ownRepairEvent(event)) continue;
      if (this.#ownRepairEvent(event) && (!await this.#verifyOwnRepair(event, after) ||
          typeof this.ledger.canReconnectOwnPullRequest !== 'function' ||
          !await this.ledger.canReconnectOwnPullRequest({ itemId: item.itemId, expectedRevision: item.revision, event }))) continue;
      const latest = await this.ledger.readItemForReconciliation({ itemId: item.itemId });
      if (!isDeepStrictEqual(latest, item)) continue;
      if (!resumeCurrent) recovered.push(normalizeWorkflowEvent({ schemaVersion: 1, eventType: 'pull_request.updated',
        occurredAt: event.occurredAt, source: event.source, subject: event.subject,
        payload: { ...event.payload, automaticScopeReentry: item.itemId,
          changedFields: ['headRefOid'], previousHeadRefOid: source.current.headRefOid } }));
      // Preserve the old unknown decision until normal cutover has authenticated
      // the exact confirmation, job stop and memory receipt. Lifecycle activation
      // must not replace the pending input that this settlement requires.
      if (!pendingSettlement) recovered.push(normalizeWorkflowEvent({ schemaVersion: 1, eventType: 'pull_request.created',
        occurredAt: event.occurredAt, source: event.source, subject: event.subject,
        payload: { ...event.payload, automaticScopeReentry: item.itemId } }));
      }
    }
    return recovered;
  }

  #ownRepairEvent(event) {
    const payload = event.payload;
    return this.automaticOwnPrRepair && payload.relation === 'authored' &&
      payload.author?.toLowerCase() === this.account.toLowerCase() &&
      payload.state === 'open' && payload.isDraft === false &&
      payload.actionState === 'action_now' && ['resolve_conflict', 'address_review'].includes(payload.nextAction) && payload.gitTargetAvailable === true;
  }

  async #verifyOwnRepair(event, target) {
    if (typeof this.github?.readPullRequestRoleHandoffFacts !== 'function') return false;
    try {
      const facts = await this.github.readPullRequestRoleHandoffFacts({ repository: event.subject.repository,
        number: event.subject.number, account: this.account });
      return facts.state === 'open' && facts.isDraft === false &&
        facts.author.toLowerCase() === this.account.toLowerCase() && isDeepStrictEqual(facts.gitTarget, target) &&
        isDeepStrictEqual(facts.assignees.map(login => login.toLowerCase()).sort(),
          (event.payload.assignees ?? []).map(login => login.toLowerCase()).sort());
    } catch {
      return false;
    }
  }
}

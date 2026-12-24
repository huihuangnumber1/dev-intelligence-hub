import { isDeepStrictEqual } from 'node:util';
import { automaticTestingOwner } from '../domain/automatic-review-policy.js';
import { hasPrBuildBlocker } from '../domain/pr-responsibility.js';
import { internalReviewEvidence, isInternalRepairReviewEvent } from '../domain/internal-repair-review.js';
import { canonicalJsonDigest } from '../lib/canonical-json-digest.js';
import { AUTOMATIC_OWN_PR_REPAIR_STATE_KEY, normalizeAutomaticOwnPrRepairState } from './automatic-own-pr-repair.js';
import { currentWorkItemEvent, currentWorkItemExecutionBinding, currentWorkItemInputBinding } from './work-ledger-pr-source.js';

const sameLogin = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

// Each reviewer contributes their latest decision only. An approval on an
// older revision can identify the reviewer, but can never approve this Head.
function originalReviewer(facts, owners, returningFromQa) {
  return facts.reviewDecisions.filter(row =>
    (row.state === 'CHANGES_REQUESTED' || (returningFromQa && row.state === 'APPROVED' &&
      row.reviewedHeadRefOid !== facts.headRefOid)) &&
    owners.some(login => sameLogin(login, row.author)) && !sameLogin(row.author, facts.author))
    .sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt))[0]?.author;
}

export class AutomaticOwnPrHandoff {
  #running = null;
  #afterId = null;
  #cursor = null;

  constructor({ store, configurationReader, ledger, github, assignee, roleStateReader,
    codeJobReader, uiTest, productByRepository = {}, bindingReader = { read: currentWorkItemExecutionBinding } }) {
    for (const [port, methods] of [[store, ['read', 'write']], [configurationReader, ['readActive']],
      [ledger, ['listItems', 'readItemForReconciliation', 'readPullRequestExecutionContext']],
      [github, ['readOwnPullRequestHandoff']], [assignee, ['assignAssignee']], [roleStateReader, ['read']],
      [codeJobReader, ['get']], [bindingReader, ['read']]]) {
      if (methods.some(method => typeof port?.[method] !== 'function')) throw new TypeError('Invalid own PR handoff port');
    }
    Object.assign(this, { store, configurationReader, ledger, github, assignee, roleStateReader, codeJobReader, bindingReader, uiTest, productByRepository });
  }

  runCycle({ signal = null, limit = 2, runOperation } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new TypeError('Invalid handoff cycle limit');
    if (this.#running) return this.#running;
    const running = this.#run(signal, limit, runOperation).finally(() => { if (this.#running === running) this.#running = null; });
    this.#running = running;
    return running;
  }

  async #completedWork() {
    try {
      return await this.ledger.listItems({ status: 'completed', limit: 100,
        ...(this.#cursor ? { cursor: this.#cursor } : {}) });
    } catch (error) {
      if (!this.#cursor || error?.code !== 'WORK_LEDGER_CURSOR_INVALID') throw error;
      this.#cursor = null; this.#afterId = null;
      return this.ledger.listItems({ status: 'completed', limit: 100 });
    }
  }

  // The modify job belongs to the pre-push revision. The published commit and
  // its delivered internal review identify the revision eligible for handoff.
  async #reviewedRepair(root, binding, item, actor) {
    const event = currentWorkItemEvent(root);
    const target = binding.gitTarget;
    if (!isInternalRepairReviewEvent(event) || root.source.scope.kind !== 'internal_review' ||
        root.statusReason !== 'intent_delivered' || root.activeIntentId !== null ||
        root.source.pendingRevision !== null || root.sourceQuarantine !== null ||
        binding.rootItemId !== root.itemId || binding.headRefOid !== item.headRefOid ||
        !sameLogin(target?.sourceAccountId, actor) || !item.gitTarget ||
        !['baseRepository', 'baseRefName', 'headRepository', 'headRefName', 'headRefOid']
          .every(key => item.gitTarget[key] === target[key])) return false;
    const metadata = event.payload.internalReview;
    const state = normalizeAutomaticOwnPrRepairState(await this.store.read(AUTOMATIC_OWN_PR_REPAIR_STATE_KEY));
    const publication = state.published.find(row => row.repository === item.repo && row.number === item.number &&
      row.commitOid === item.headRefOid && row.confirmationId === metadata.publicationConfirmationId);
    const delivery = publication?.reviewDelivery;
    if (delivery?.status !== 'completed' || delivery.workItemId !== root.itemId ||
        !isDeepStrictEqual(delivery.request.internalReview, metadata)) return false;
    const [box] = (await this.ledger.listOutbox({ itemId: root.itemId, order: 'newest', limit: 1 })).items;
    return box?.status === 'delivered' && box.requestedBy?.roleId === 'pr-engineer' &&
      box.itemId === root.itemId && box.inputDigest === root.inputDigest &&
      isDeepStrictEqual(box.sourceBinding, currentWorkItemInputBinding(root)) &&
      box.intent.type === 'complete' && box.intent.outcome === 'done' &&
      internalReviewEvidence(metadata).every(ref => box.intent.evidence.includes(ref));
  }

  async #verified(root, binding) {
    const decision = root.decisionContext;
    if (decision?.source !== 'proposal' || decision.outcome !== 'succeeded' ||
        decision.value?.kind !== 'code_action_proposal') return false;
    const evidence = decision.value.evidence;
    if (!Array.isArray(evidence)) return false;
    const jobs = evidence.filter(value => typeof value === 'string' && /^code-job:code-job-[a-f0-9]{55}$/.test(value));
    if (jobs.length !== 1 || !evidence.includes('code-job-status:completed')) return false;
    const job = await this.codeJobReader.get(jobs[0].slice(9));
    // The worker admits completed verify only after every grant profile passes.
    // Match the memory receipt consumed by the successful proposal settlement.
    return job?.operation === 'verify' && job.status === 'completed' && job.terminalResult?.kind === 'completed' &&
      job.requestedBy?.workItemId === root.itemId && job.requestedBy.roleId === 'developer' &&
      job.proposalId === decision.referenceId && isDeepStrictEqual(job.inputBinding, binding) &&
      typeof job.memoryProjection?.recordId === 'string' && evidence.includes(`memory:${job.memoryProjection.recordId}`);
  }

  async #stillCurrent(root, binding, config, item) {
    const current = await this.ledger.readItemForReconciliation({ itemId: root.itemId });
    if (current?.status !== 'completed' || current.source?.scope?.active !== true || current.revision !== root.revision ||
        current.currentTarget?.id !== root.currentTarget.id || current.inputDigest !== root.inputDigest ||
        !isDeepStrictEqual(this.bindingReader.read(current), binding) ||
        !isDeepStrictEqual(current.decisionContext, root.decisionContext)) return false;
    const role = await this.roleStateReader.read('pr-engineer');
    return role?.enabled === true && role.paused === false &&
      isDeepStrictEqual((await this.configurationReader.readActive())?.configuration, config) &&
      (root.currentTarget.id !== 'pr-engineer' ||
        await this.#reviewedRepair(current, binding, item, config.githubActions.actorAccountId));
  }

  // GitHub adds the reviewer and removes QA in two independent requests.
  // Only a recorded attempt for this reviewed publication can resume a pair.
  async #qaTransfer(root, item, facts, owners, destination) {
    if (root.currentTarget.id !== 'pr-engineer' || item.reviewRepairProgress.headRefOid !== item.headRefOid) return null;
    const identity = { repository: item.repo, number: item.number, actor: item.author.toLowerCase() };
    const key = 'own-pr-qa-return-' + canonicalJsonDigest(identity);
    const previous = await this.store.read(key, null);
    const qa = facts.assignees.find(login => !sameLogin(login, destination) && !sameLogin(login, item.author) &&
      owners?.some(owner => sameLogin(owner, login)));
    const intent = qa && { ...identity, head: item.headRefOid, review: root.itemId, digest: root.inputDigest,
      publication: currentWorkItemEvent(root).payload.internalReview.publicationConfirmationId,
      from: qa.toLowerCase(), to: destination.toLowerCase() };
    const resuming = facts.assignees.length === 2 && facts.assignees.some(login => sameLogin(login, destination)) &&
      isDeepStrictEqual(previous, intent);
    if (previous && !resuming) await this.store.write(key, null);
    if (!qa || (facts.assignees.length !== 1 && !resuming)) return null;
    return { key, intent, qa, resuming };
  }

  async #assign(request, transfer, signal) {
    if (!transfer) return this.assignee.assignAssignee(request, { signal });
    const { key, intent, resuming } = transfer;
    // Persist only after the adapter verifies the actor, current owner and Head.
    // A failed initial read must never authorize removal from a manual pair.
    const beforeQaAdd = async () => {
      signal?.throwIfAborted();
      await this.store.write(key, intent);
    };
    try {
      await this.assignee.assignAssignee(request, { signal, resumeQa: resuming, ...(!resuming && { beforeQaAdd }) });
    } catch (error) {
      if (resuming && error?.code === 'GITHUB_HANDOFF_OWNER_CHANGED') await this.store.write(key, null);
      throw error;
    }
    await this.store.write(key, null);
  }

  async #run(signal, limit, runOperation) {
    const result = { assigned: 0, already: 0, pending: 0 };
    signal?.throwIfAborted();
    const config = structuredClone((await this.configurationReader.readActive())?.configuration);
    if (config?.githubActions?.enabled !== true || config.githubActions.automaticOwnPrRepair !== true ||
        config.githubActions.assignAfterAutomaticReview === false) return result;
    const role = await this.roleStateReader?.read('pr-engineer');
    if (role?.enabled !== true || role.paused !== false) return result;
    const snapshot = await this.store.read('snapshot', null);
    if (snapshot?.sourceStatus?.githubPullRequests?.ok !== true) return result;
    const actor = config.githubActions.actorAccountId;
    const policy = config.workCoordination?.policy;
    const page = await this.#completedWork();
    const roots = page.items;
    const unique = new Map();
    for (const root of roots) {
      const event = currentWorkItemEvent(root);
      const item = snapshot.items.find(item => item.kind === 'pull_request' &&
        item.repo === event?.subject?.repository && item.number === event?.subject?.number);
      if (root.kind !== 'source_root' || root.status !== 'completed' || root.source?.scope?.active !== true ||
          (root.currentTarget?.id !== 'developer' &&
            !(root.currentTarget?.id === 'pr-engineer' && isInternalRepairReviewEvent(event))) ||
          !item || item.state !== 'open' || item.relation !== 'authored' || !sameLogin(item.author, actor) ||
          hasPrBuildBlocker(item) || item.ciStatus === 'PENDING' ||
          !config.trackedRepositories.includes(item.repo) || item.headRefOid !== event.payload.headRefOid) continue;
      const key = `${item.repo}#${item.number}`;
      if (root.currentTarget.id === 'pr-engineer' || !unique.has(key)) unique.set(key, { root, item });
    }
    const candidates = [...unique.values()];
    const start = candidates.findIndex(c => c.root.itemId === this.#afterId) + 1;
    if (start + limit >= candidates.length) { this.#cursor = page.nextCursor; this.#afterId = null; }
    for (const { root, item } of [...candidates.slice(start), ...candidates.slice(0, start)].slice(0, limit)) {
      this.#afterId = root.itemId;
      try {
        signal?.throwIfAborted();
        const binding = this.bindingReader.read(root);
        if (!binding || binding.repository !== item.repo || binding.pullRequestNumber !== item.number ||
            binding.headRefOid !== item.headRefOid) continue;
        if (root.currentTarget.id === 'pr-engineer') {
          if (!await this.#reviewedRepair(root, binding, item, actor)) continue;
        } else {
          if (!await this.#verified(root, binding)) continue;
          const context = await this.ledger.readPullRequestExecutionContext(binding);
          if (!isDeepStrictEqual(context.inputBinding, binding) || !sameLogin(context.author, actor)) continue;
        }
        const facts = await this.github.readOwnPullRequestHandoff({ repository: item.repo, number: item.number, account: actor }, { signal });
        if (facts.state !== 'open' || facts.isDraft !== false || !sameLogin(facts.author, actor) ||
            hasPrBuildBlocker(facts) || facts.ciStatus === 'PENDING' ||
            facts.headRefOid !== item.headRefOid || !Array.isArray(facts.assignees) || !Array.isArray(facts.reviewDecisions)) continue;
        if (facts.reviewDecisions.some(r => r.state === 'CHANGES_REQUESTED' && r.reviewedHeadRefOid === item.headRefOid)) continue;
        const reviewer = automaticTestingOwner(item, policy?.reviewOwnersByProduct, this.productByRepository);
        if (!reviewer) continue;
        const owners = policy.reviewOwnersByProduct[reviewer.product];
        const humanApproved = facts.reviewDecision === 'APPROVED' && facts.reviewDecisions.some(r =>
          r.state === 'APPROVED' && r.reviewedHeadRefOid === item.headRefOid &&
          !sameLogin(r.author, actor) && owners.some(login => sameLogin(login, r.author)));
        const returningFromQa = !humanApproved && item.reviewRepairProgress?.status === 'handoff';
        const destination = humanApproved
          ? automaticTestingOwner(item, policy.testingOwnersByProduct, this.productByRepository)?.login
          : originalReviewer(facts, owners, returningFromQa) || reviewer.login;
        if (!destination || sameLogin(destination, actor)) continue;
        const transfer = returningFromQa
          ? await this.#qaTransfer(root, item, facts, policy.testingOwnersByProduct?.[reviewer.product], destination) : null;
        if (returningFromQa && !transfer) continue;
        const knownOwners = [actor, destination, transfer?.qa, ...(humanApproved ? owners : [])];
        if (facts.assignees.some(login => !knownOwners.some(owner => sameLogin(owner, login)))) continue;
        const expectedOwner = transfer?.qa || facts.assignees.find(login => sameLogin(login, actor)) ||
          facts.assignees.find(login => owners.some(owner => sameLogin(owner, login)));
        const already = facts.assignees.length === 1 && sameLogin(facts.assignees[0], destination);
        if (!already && !expectedOwner) continue;
        if (already) { result.already++; continue; }
        if (policy.issueDeliveryByRepository?.[item.repo]?.requiredChecks?.includes("ui")) {
          // In-process only. No serialized UI request can grant delegated execution.
          const repairQa = async (target, current, task) => transfer && !transfer.resuming && task === root.itemId &&
            target.repository === item.repo && target.pullRequest === item.number && target.headOid === item.headRefOid &&
            isDeepStrictEqual(current, facts) && await this.#stillCurrent(root, binding, config, item);
          const ui = await this.uiTest?.({ repository: item.repo, pullRequest: item.number, headOid: item.headRefOid },
            signal, root.itemId, runOperation, { title: item.title, gitTarget: item.gitTarget ?? binding.gitTarget,
              author: item.author, currentUser: item.currentUser, ...(transfer && { repairQa }) });
          if (ui?.headOid !== item.headRefOid || ui.status !== "passed") {
            result.pending++;
            result.lastError = ui?.status === 'failed' ? 'OWN_PR_UI_TEST_FAILED' : 'OWN_PR_UI_TEST_REQUIRED';
            continue;
          }
        }
        const latestFacts = await this.github.readOwnPullRequestHandoff({ repository: item.repo, number: item.number, account: actor }, { signal });
        if (!isDeepStrictEqual(latestFacts, facts)) continue;
        if (!await this.#stillCurrent(root, binding, config, item)) continue;
        signal?.throwIfAborted();
        await this.#assign({ actorAccountId: actor, repository: item.repo,
          pullRequestNumber: item.number, expectedHeadOid: item.headRefOid,
          expectedAssigneeLogin: expectedOwner, assigneeLogin: destination }, transfer, signal);
        result.assigned++;
      } catch (error) {
        signal?.throwIfAborted();
        result.pending += 1;
        result.lastError = error?.code || 'OWN_PR_HANDOFF_UNAVAILABLE';
      }
    }
    return result;
  }
}

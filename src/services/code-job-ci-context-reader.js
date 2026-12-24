import { normalizePullRequestExecutionBinding, samePullRequestExecutionBinding } from '../domain/pull-request-execution-binding.js';
import { createPullRequestReadIdentity } from '../domain/pull-request-read-facts.js';
import { normalizeCiRepairEvidence } from '../domain/ci-repair-evidence.js';
import { currentWorkItemEvent, currentWorkItemExecutionBinding } from './work-ledger-pr-source.js';
import { isOwnerRequestedCiRepairEvent } from './ci-repair-context-reader.js';

const ACTIVE = new Set(['queued', 'working', 'dispatch_pending', 'retry_wait', 'waiting_condition', 'waiting_external']);
const loginMatches = (left, right) => typeof left === 'string' && typeof right === 'string' && left.toLowerCase() === right.toLowerCase();

// Discovery for an already approved read-only job. This port supplies observations,
// never a repair execution source or permission to write, verify or publish.
export class CodeJobCiContextReader {
  constructor({ ledger, configurationReader, roleStateReader, taskRuns, ciRepairContextReader }) {
    if ((typeof ledger?.readPullRequestTaskContext !== 'function' &&
        (typeof ledger?.readItemForReconciliation !== 'function' || typeof ledger?.readPullRequestExecutionContext !== 'function')) ||
        typeof configurationReader?.readActive !== 'function' || typeof roleStateReader?.read !== 'function' ||
        (typeof taskRuns?.readExecutionControls !== 'function' && typeof taskRuns?.get !== 'function') ||
        typeof ciRepairContextReader?.read !== 'function') throw new TypeError('CI inspection context ports are invalid');
    this.ledger = ledger; this.configuration = configurationReader; this.roles = roleStateReader;
    this.runs = taskRuns; this.ci = ciRepairContextReader;
    Object.freeze(this);
  }

  async #target({ inputBinding, requestedBy }, signal) {
    signal?.throwIfAborted();
    if (requestedBy?.roleId !== 'developer' || typeof requestedBy.workItemId !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,199}$/u.test(requestedBy.workItemId)) return null;
    const binding = normalizePullRequestExecutionBinding(inputBinding);
    if (binding.schemaVersion !== 2) return null;
    const config = (await this.configuration.readActive())?.configuration;
    signal?.throwIfAborted();
    if (config?.githubActions?.enabled !== true || config.githubActions.automaticOwnPrRepair !== true ||
        !config.trackedRepositories?.includes(binding.repository) ||
        !loginMatches(binding.gitTarget.sourceAccountId, config.githubActions.actorAccountId)) return null;
    const role = await this.roles.read('developer');
    if (role?.enabled !== true || role.paused !== false) return null;
    const snapshot = typeof this.ledger.readPullRequestTaskContext === 'function'
      ? await this.ledger.readPullRequestTaskContext({ inputBinding: binding, itemId: requestedBy.workItemId }, { signal }) : null;
    if (typeof this.ledger.readPullRequestTaskContext === 'function' && snapshot === null) return null;
    const context = snapshot ?? await this.ledger.readPullRequestExecutionContext(binding);
    if (!samePullRequestExecutionBinding(context?.inputBinding, binding)) return null;
    const items = new Map(snapshot?.ancestors.map(item => [item.itemId, item]) ?? []);
    if (snapshot) items.set(snapshot.root.itemId, snapshot.root);
    const bindingOf = item => snapshot ? item.inputBinding : currentWorkItemExecutionBinding(item);
    const read = async id => {
      if (snapshot && !items.has(id)) return null;
      if (!items.has(id)) items.set(id, await this.ledger.readItemForReconciliation({ itemId: id }));
      return items.get(id);
    };
    const root = await read(binding.rootItemId), task = await read(requestedBy.workItemId);
    if (!root || !task || root.kind !== 'source_root' || root.graph?.parentItemId !== null ||
        root.source?.kind !== 'pull_request' || root.source.scope?.active !== true || root.source.pendingRevision !== null ||
        root.sourceQuarantine !== null || task.sourceQuarantine !== null ||
        task.currentTarget?.type !== 'role' || task.currentTarget.id !== 'developer' ||
        !samePullRequestExecutionBinding(bindingOf(root), binding) ||
        !samePullRequestExecutionBinding(bindingOf(task), binding)) return null;
    let current = task; const seen = new Set(), chain = [];
    while (current) {
      if (seen.has(current.itemId) || seen.size >= 64 || !ACTIVE.has(current.status) || current.sourceQuarantine !== null ||
          !samePullRequestExecutionBinding(bindingOf(current), binding)) return null;
      seen.add(current.itemId);
      chain.push(current.itemId);
      if (current.itemId === root.itemId) break;
      if (typeof current.graph?.parentItemId !== 'string') return null;
      current = await read(current.graph.parentItemId);
    }
    if (current?.itemId !== root.itemId) return null;
    if (typeof this.runs.readExecutionControls === 'function') {
      const values = await this.runs.readExecutionControls(chain.map(taskId => ({ kind: 'work-item', taskId })), { signal });
      if (!Array.isArray(values) || values.length !== chain.length) return null;
      for (const [index, value] of values.entries()) {
        if (value?.kind !== 'work-item' || value.taskId !== chain[index]) return null;
        const run = value.control;
        if (run && (run.mode !== 'active' || run.pendingCommand !== false || run.stopUnconfirmed !== false ||
            run.phase === 'unknown' || run.receiptPhase === 'unknown' || run.terminalStatus != null)) return null;
      }
    } else for (const taskId of chain) {
      let run;
      try { run = await this.runs.get('work-item', taskId); }
      catch (error) { if (error?.code !== 'TASK_RUN_NOT_FOUND') throw error; }
      if (run && (run.mode !== 'active' || run.pendingCommand !== null || run.stopUnconfirmed === true ||
          run.phase === 'unknown' || run.receipt?.phase === 'unknown' || run.terminalStatus != null)) return null;
    }
    const event = snapshot?.event ?? currentWorkItemEvent(root);
    const authored = root.source.scope.kind === 'automatic' && event?.source?.provider === 'github' &&
      event.payload?.relation === 'authored' && event.payload.nextAction === 'fix_ci';
    const owner = root.source.scope.kind === 'owner_requested' && isOwnerRequestedCiRepairEvent(event);
    if ((!authored && !owner) || root.source.identity?.provider !== event.source.provider ||
        root.source.identity.scopeId !== event.source.scopeId) return null;
    // Generic PR grant validation may accept same-Head history. CI discovery must
    // instead match the exact current event, input revision and full Git target.
    createPullRequestReadIdentity({ executionBinding: binding, event });
    signal?.throwIfAborted();
    return { inputBinding: binding, event };
  }

  async verify(request, { signal } = {}) {
    return await this.#target(request, signal) !== null;
  }

  async read(request, { signal, observe } = {}) {
    const stage = async (name, read) => {
      const started = performance.now(), report = state => { try { observe?.({ stage: name, state,
        elapsedMs: Math.max(0, Math.round(performance.now() - started)) }); } catch { /* Observation is not authority. */ } };
      report('started');
      try { const value = await read(); report('completed'); return value; }
      catch (error) { report('failed'); throw error; }
    };
    const target = await stage('local_before', () => this.#target(request, signal));
    if (target === null) return null;
    const captured = await stage('ci_capture', () => this.ci.read(target, signal ? { signal } : {}));
    signal?.throwIfAborted();
    if (captured === null || await stage('local_after', () => this.#target(request, signal)) === null) return null;
    return { inputBinding: target.inputBinding, ciEvidence: normalizeCiRepairEvidence(captured.ciEvidence) };
  }
}

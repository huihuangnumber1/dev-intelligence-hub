import { OperationQueue } from '../lib/operation-queue.js';
import { hasIncompleteReadPause, stoppedCodeJobRun } from './code-job-read-recovery.js';
import { hasUnadmittedProtocolRead, MODEL_QUEUE_TIMEOUT, stoppedCodeJobQueueTimeout } from './code-job-protocol-recovery.js';

const NATIVE_BUSY = 'STRUCTURED_PROVIDER_BUSY';
const NATIVE_PAUSES = new Map(['STRUCTURED_PROVIDER_RESPONSE_INVALID', 'CODE_BRAIN_COMPLETION_NOT_READY', 'CODE_ARTIFACT_READ_INCOMPLETE', MODEL_QUEUE_TIMEOUT, NATIVE_BUSY]
  .map(code => [`等待人工处理（${code}）`, code]));

export function recoverableNativePauseCode(job) {
  const code = NATIVE_PAUSES.get(job?.execution?.pause?.reason) ?? null;
  return job?.status === 'paused' && job.execution?.pause?.from === 'active' &&
    (job.execution.pendingAction === null || (code === 'STRUCTURED_PROVIDER_RESPONSE_INVALID' && hasUnadmittedProtocolRead(job))) &&
    job.execution.actionAdmission === null && job.execution.uncertainty === null ? code : null;
}

function stoppedRun(proof, job, rejectedResume = false) {
  const receipt = proof?.receipt;
  const started = Date.parse(receipt?.modelStartedAt);
  const finished = Date.parse(receipt?.finishedAt);
  const paused = Date.parse(job.execution.pause.at);
  const created = Date.parse(job.createdAt);
  const code = rejectedResume ? 'STRUCTURED_PROVIDER_PROCESS_FAILED' : recoverableNativePauseCode(job);
  if (code === MODEL_QUEUE_TIMEOUT) return stoppedCodeJobQueueTimeout(job, proof) &&
    Number.isFinite(paused) && finished <= paused;
  const failure = receipt?.nativeFailure;
  const began = rejectedResume ? Date.parse(receipt?.registeredAt) : started;
  const matched = rejectedResume ? receipt?.modelStartedAt === null && receipt.session === null &&
    failure?.kind === 'rpc_error' && failure.method === 'thread/resume' && failure.code === -32600
    : receipt?.session?.transport === 'app-server';
  return matched && code !== null && proof?.mode === 'active' && proof.active === false && proof.pendingCommand === null &&
    proof.stopUnconfirmed !== true && typeof proof.runId === 'string' && proof.runId.length > 0 &&
    proof.runId === receipt?.runId && receipt?.kind === 'code-job' && receipt.taskId === job.jobId &&
    receipt.roleId === job.grant.requestedBy.roleId && receipt.phase === 'failed' &&
    receipt.outcomeCode === code && receipt.stopConfirmed === true &&
    [began, finished, paused, created].every(Number.isFinite) && created <= began && began <= finished && finished <= paused;
}

function rejectedInspection(job) {
  const e = job.execution;
  return job.status === 'paused' && job.grant?.operation === 'inspect' && e?.pause?.from === 'active' &&
    e.pause.reason === '等待人工处理（STRUCTURED_PROVIDER_PROCESS_FAILED）' && e.turn === 0 &&
    e.observations?.length === 0 && e.pendingAction === null && e.actionAdmission === null && e.uncertainty === null;
}

// An unstarted busy reservation cannot certify an earlier owner's stop. Its
// checkpoint may resume only while the provider holds certified entity exclusion.
function unstartedBusyRun(proof, job) {
  const receipt = proof?.receipt;
  const times = [job.createdAt, receipt?.registeredAt, receipt?.finishedAt, job.execution.pause?.at].map(Date.parse);
  return proof?.mode === 'active' && proof.active === false && proof.pendingCommand === null &&
    proof.stopUnconfirmed !== true && proof.kind === 'code-job' && proof.taskId === job.jobId &&
    proof.roleId === job.grant.requestedBy.roleId && typeof proof.runId === 'string' && proof.runId.length > 0 &&
    receipt?.runId === proof.runId && receipt.kind === 'code-job' && receipt.taskId === job.jobId &&
    receipt.roleId === proof.roleId && receipt.phase === 'failed' && receipt.outcomeCode === NATIVE_BUSY &&
    receipt.modelStartedAt === null && receipt.session === null && receipt.eventCount === 0 &&
    times.every(Number.isFinite) && times.every((time, index) => index === 0 || times[index - 1] <= time);
}

// Runs independently of long model/build execution. It restores an existing
// checkpoint; normal worker execution still verifies its current grant.
export class AutomaticCodeJobPauseRecovery {
  #queue = new OperationQueue();
  #cursor = null;

  constructor({ jobs, taskRuns, eligibility }) {
    this.jobs = jobs;
    this.taskRuns = taskRuns;
    this.eligibility = eligibility;
    for (const [port, methods] of [[jobs, ['listPaused', 'getForWorker', 'resume']], [taskRuns, ['get']], [eligibility, ['canRecover']]]) {
      if (methods.some(name => typeof port?.[name] !== 'function')) throw new TypeError('automatic code job recovery port is invalid');
    }
  }

  async #recoverBusyPause(job, signal) {
    if (typeof this.eligibility.withNativeQuiescence !== 'function') return false;
    const proof = await this.taskRuns.get('code-job', job.jobId);
    if (!unstartedBusyRun(proof, job) || await this.eligibility.canRecover(job) !== true) return false;
    signal?.throwIfAborted();
    const fenced = await this.eligibility.withNativeQuiescence(job, async () => {
      const current = await this.jobs.getForWorker(job.jobId);
      if (current.revision !== job.revision || recoverableNativePauseCode(current) !== NATIVE_BUSY) return false;
      const latest = await this.taskRuns.get('code-job', job.jobId);
      if (!unstartedBusyRun(latest, current) || latest.runId !== proof.runId ||
          await this.eligibility.canRecover(current) !== true) return false;
      const finalProof = await this.taskRuns.get('code-job', job.jobId);
      signal?.throwIfAborted();
      if (!unstartedBusyRun(finalProof, current) || finalProof.runId !== proof.runId) return false;
      await this.jobs.resume({ jobId: current.jobId, expectedRevision: current.revision });
      return true;
    }, { signal });
    return fenced?.executed === true && fenced.result === true;
  }

  runCycle({ limit = 10, signal = null } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return Promise.reject(new TypeError('automatic code job recovery limit is invalid'));
    return this.#queue.enqueue(async () => {
      signal?.throwIfAborted();
      const page = await this.jobs.listPaused({ limit, afterSequence: this.#cursor });
      this.#cursor = page.items.at(-1)?.sequence ?? null;
      const result = { scanned: page.items.length, resumed: 0, settled: 0, waiting: 0, failed: 0, outcomes: [] };
      for (const candidate of page.items) {
        signal?.throwIfAborted();
        try {
          const job = await this.jobs.getForWorker(candidate.jobId);
          let status = 'waiting';
          const hostReadPause = hasIncompleteReadPause(job) && typeof this.eligibility.canReplanUnstartedWrite === 'function';
          const rejected = rejectedInspection(job) && typeof this.eligibility.canSettleSupersededInspection === 'function';
          const pauseCode = recoverableNativePauseCode(job);
          if (pauseCode === NATIVE_BUSY) {
            if (await this.#recoverBusyPause(job, signal)) status = 'resumed';
          } else if (pauseCode !== null || hostReadPause || rejected) {
            const stopped = value => hostReadPause ? stoppedCodeJobRun(value, job, job.execution.pause.at) : stoppedRun(value, job, rejected);
            const eligible = () => rejected ? this.eligibility.canSettleSupersededInspection(job)
              : hostReadPause ? this.eligibility.canReplanUnstartedWrite(job) : this.eligibility.canRecover(job);
            const proof = await this.taskRuns.get('code-job', job.jobId);
            if (stopped(proof) && await eligible() === true) {
              const latestProof = await this.taskRuns.get('code-job', job.jobId);
              signal?.throwIfAborted();
              if (stopped(latestProof) && latestProof.runId === proof.runId) {
                const change = { jobId: job.jobId, expectedRevision: job.revision };
                if (rejected) {
                  await this.jobs.fail({ ...change, result: { schemaVersion: 1, code: 'CODE_INSPECTION_SUPERSEDED',
                    message: '模型启动前会话恢复失败，PR 已更新，结束旧版本的只读检查。' } });
                  status = 'settled';
                } else {
                  await this.jobs.resume(change);
                  status = 'resumed';
                }
              }
            }
          }
          result[status]++;
          result.outcomes.push({ jobId: candidate.jobId, status });
        } catch (error) {
          signal?.throwIfAborted();
          result.failed++;
          result.outcomes.push({ jobId: candidate.jobId, status: 'failed', code: error?.code ?? 'CODE_JOB_PAUSE_RECOVERY_UNAVAILABLE' });
        }
      }
      return result;
    });
  }
}

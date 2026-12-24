import { createHash } from 'node:crypto';
import { normalizeCiRepairEvidence } from '../domain/ci-repair-evidence.js';
import { normalizePullRequestExecutionBinding, samePullRequestExecutionBinding } from '../domain/pull-request-execution-binding.js';
import { jenkinsBuildMaterialDigest, MAX_CI_CONSOLE_DOCUMENT_BYTES } from '../domain/jenkins-build-material.js';
import { beginCodeReadSession, createCodeReadContext, pageCodeReadText } from '../lib/code-read-context.js';
import { OperationQueue } from '../lib/operation-queue.js';
import { CODE_JOB_ACTIONS_BY_OPERATION } from '../domain/code-job-contract.js';

const fail = code => Object.assign(new Error('Bound CI material is unavailable'), { code });
const sourceId = digest => `ci-log:${digest}`;

const CAPTURE_BUDGET_MS = 60_000;
const CONTROL_BUDGET_MS = 5_000;

async function boundedContextRead(read, signal, timeoutMs = CONTROL_BUDGET_MS) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const boundedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let timeout, onAbort, timedOut = false;
  try {
    return await Promise.race([Promise.resolve().then(() => read(boundedSignal)), new Promise((_, reject) => {
      timeout = setTimeout(() => { timedOut = true; const error = fail('CODE_READ_CI_CONTEXT_UNAVAILABLE'); controller.abort(error); reject(error); }, timeoutMs);
      onAbort = () => reject(boundedSignal.reason);
      boundedSignal.addEventListener('abort', onAbort, { once: true });
      if (boundedSignal.aborted) onAbort();
    })]);
  } catch {
    signal?.throwIfAborted();
    throw Object.assign(fail('CODE_READ_CI_CONTEXT_UNAVAILABLE'), { timedOut });
  } finally { clearTimeout(timeout); if (onAbort) boundedSignal.removeEventListener('abort', onAbort); }
}

// CI documents never enter the workspace read map or its write authorization.
// Only immutable copies matching the already approved CI evidence are served.
export class CodeJobCiMaterialReader {
  #readMaterial;
  #contextSource;
  constructor({ materialSource, inspectionContextSource = null }) {
    if (typeof materialSource?.readMaterial !== 'function') throw new TypeError('CI material source is invalid');
    this.#readMaterial = materialSource.readMaterial.bind(materialSource);
    if (inspectionContextSource !== null && (typeof inspectionContextSource.read !== 'function' ||
        typeof inspectionContextSource.verify !== 'function')) throw new TypeError('CI inspection context source is invalid');
    this.#contextSource = inspectionContextSource === null ? null : Object.freeze({
      read: inspectionContextSource.read.bind(inspectionContextSource), verify: inspectionContextSource.verify.bind(inspectionContextSource) });
  }

  open({ job, verifyCurrent }) {
    if (typeof verifyCurrent !== 'function' || job?.grant?.executionSource?.kind !== 'ci_repair' ||
        !job.grant.allowedActions?.includes('read_text')) throw fail('CODE_READ_CI_NOT_AUTHORIZED');
    const jobId = job.jobId;
    if (typeof jobId !== 'string' || jobId.length < 1 || jobId.length > 256 || /[\u0000-\u001f\u007f]/u.test(jobId)) {
      throw fail('CODE_READ_CI_NOT_AUTHORIZED');
    }
    const binding = normalizePullRequestExecutionBinding(job.grant.inputBinding);
    if (!samePullRequestExecutionBinding(binding, normalizePullRequestExecutionBinding(job.grant.executionSource.inputBinding)) ||
        job.grant.repository !== binding.repository) throw fail('CODE_READ_CI_NOT_AUTHORIZED');
    const evidence = normalizeCiRepairEvidence(job.grant.executionSource.ciEvidence);
    return this.#scope(job, binding, evidence, verifyCurrent, 'ci_repair');
  }

  async openInspection({ job, verifyCurrent }, { signal } = {}) {
    if (this.#contextSource === null || job?.grant?.operation !== 'inspect' ||
        job.grant.requestedBy?.roleId !== 'developer' || job.grant.executionSource != null ||
        job.grant.inputBinding?.kind !== 'pull_request' || job.grant.inputBinding.schemaVersion !== 2) return null;
    if (typeof verifyCurrent !== 'function' || !job.grant.allowedActions?.includes('read_text') ||
        job.grant.allowedActions.some(action => !CODE_JOB_ACTIONS_BY_OPERATION.inspect.includes(action)) ||
        typeof job.jobId !== 'string' || !job.jobId || job.jobId.length > 256 || /[\u0000-\u001f\u007f]/u.test(job.jobId)) {
      throw fail('CODE_READ_CI_NOT_AUTHORIZED');
    }
    const binding = normalizePullRequestExecutionBinding(job.grant.inputBinding);
    if (job.grant.repository !== binding.repository) throw fail('CODE_READ_CI_NOT_AUTHORIZED');
    const request = { inputBinding: binding, requestedBy: { ...job.grant.requestedBy } };
    await verifyCurrent(signal); signal?.throwIfAborted();
    let captured, captureElapsedMs, currentStage = 'context_capture';
    const started = performance.now(), stages = [];
    const observe = value => {
      if (!['local_before', 'ci_capture', 'local_after'].includes(value?.stage) ||
          !['started', 'completed', 'failed'].includes(value.state) ||
          !Number.isSafeInteger(value.elapsedMs) || value.elapsedMs < 0 || stages.length >= 6) return;
      currentStage = value.stage; stages.push({ stage: value.stage, state: value.state, elapsedMs: value.elapsedMs });
    };
    try {
      captured = await boundedContextRead(signal => this.#contextSource.read(request, { signal, observe }), signal, CAPTURE_BUDGET_MS);
      captureElapsedMs = Math.max(0, Math.round(performance.now() - started));
    } catch (error) {
      const elapsedMs = Math.max(0, Math.round(performance.now() - started));
      signal?.throwIfAborted(); await verifyCurrent(signal);
      const limitation = { code: 'CODE_READ_CI_CONTEXT_UNAVAILABLE', stage: currentStage,
        timedOut: error.timedOut === true, elapsedMs, budgetMs: CAPTURE_BUDGET_MS };
      return Object.freeze({ state: () => ({ coverage: 'requested_documents', documents: [],
        limitations: [{ ...limitation }] }),
        verify: verifyCurrent, read: async () => { throw fail('CODE_READ_CI_NOT_AUTHORIZED'); },
        readIdentity: () => null, assertComplete() {}, close() {} });
    }
    signal?.throwIfAborted(); await verifyCurrent(signal);
    if (captured === null) return null;
    if (!samePullRequestExecutionBinding(binding, normalizePullRequestExecutionBinding(captured.inputBinding))) {
      throw fail('CODE_READ_CI_INTEGRITY_FAILED');
    }
    const current = async signal => {
      signal?.throwIfAborted(); await verifyCurrent(signal);
      if (await boundedContextRead(signal => this.#contextSource.verify(request, { signal }), signal) !== true) {
        throw fail('CODE_READ_CI_NOT_AUTHORIZED');
      }
      await verifyCurrent(signal);
      signal?.throwIfAborted();
    };
    // The capture port checks local authority again after its remote read. Avoid
    // repeating that optional lookup and extending initial discovery's deadline.
    return this.#scope(job, binding, normalizeCiRepairEvidence(captured.ciEvidence), current, 'host_verified_inspection',
      { elapsedMs: captureElapsedMs, budgetMs: CAPTURE_BUDGET_MS, stages });
  }

  #scope(job, binding, evidence, verifyCurrent, provenance, capture = null) {
    const jobId = job.jobId;
    if (evidence.repository !== binding.repository || evidence.number !== binding.pullRequestNumber ||
        evidence.headRefOid !== binding.headRefOid || evidence.headRefName !== binding.gitTarget.headRefName) {
      throw fail('CODE_READ_CI_NOT_AUTHORIZED');
    }
    const reports = new Map(evidence.diagnostics.filter(report => report.state === 'available' &&
      typeof report.materialDigest === 'string').map(report => [sourceId(report.materialDigest), report]));
    const limitations = evidence.diagnostics.filter(report => report.state !== 'available' ||
      typeof report.materialDigest !== 'string').map(report => ({ check: report.check,
      code: report.state === 'available' ? 'CODE_READ_CI_REFERENCE_UNAVAILABLE' : 'CODE_READ_CI_DIAGNOSTICS_UNAVAILABLE' }));
    const opened = new Map();
    const queue = new OperationQueue();
    const controller = new AbortController();
    let closed = false, identity = null;
    const active = async signal => {
      signal?.throwIfAborted();
      if (closed) throw fail('CODE_READ_SESSION_REVOKED');
      await verifyCurrent(signal);
      signal?.throwIfAborted();
      if (closed) throw fail('CODE_READ_SESSION_REVOKED');
    };
    const fullyRead = entry => {
      try { entry.reader.assertComplete(); return true; } catch { return false; }
    };
    return Object.freeze({
      state: () => ({ coverage: 'requested_documents', ...(provenance === 'host_verified_inspection'
        ? { provenance, evidenceDigest: evidence.contentDigest, capture: structuredClone(capture) } : {}),
        limitations: limitations.map(value => ({ ...value })), documents: [...reports].map(([path, report]) => {
        const entry = opened.get(path);
        return { path, sourceVersion: report.materialDigest, buildNumber: report.buildNumber,
          ...(provenance === 'host_verified_inspection' ? { check: report.check } : {}),
          headRefOid: binding.headRefOid, readOnly: true, fetched: Boolean(entry),
          consoleHasReplacementCharacters: report.consoleHasReplacementCharacters ?? null,
          ...(entry ? { bytes: entry.bytes, sha256: entry.sha256, fullyRead: fullyRead(entry) } : { fullyRead: false }) }; }) }),
      read: ({ path, offset, length, sourceVersion }, { signal } = {}) => queue.enqueue(async () => {
        signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        if (typeof path !== 'string' || !/^ci-log:[a-f0-9]{64}$/u.test(path) || !reports.has(path)) throw fail('CODE_READ_CI_NOT_AUTHORIZED');
        if (!Number.isSafeInteger(offset) || offset < 0 || Object.is(offset, -0) ||
            (length !== undefined && (!Number.isSafeInteger(length) || length < 1 || length > 48000))) {
          throw fail('CODE_READ_ARGUMENT_INVALID');
        }
        const report = reports.get(path);
        if ((sourceVersion !== undefined && sourceVersion !== report.materialDigest) ||
            (offset !== 0 && sourceVersion !== report.materialDigest)) throw fail('CODE_READ_REVISION_INVALID');
        await active(signal);
        let entry = opened.get(path);
        if (!entry) {
          let material;
          try {
            material = await this.#readMaterial({ repository: binding.repository, headRefOid: binding.headRefOid,
              headRefName: binding.gitTarget.headRefName, buildUrl: report.buildUrl, materialDigest: report.materialDigest }, { signal });
          } catch (error) {
            signal?.throwIfAborted();
            throw fail(error?.code === 'JENKINS_MATERIAL_CHANGED' ? 'CODE_READ_CI_MATERIAL_CHANGED'
              : error?.code === 'JENKINS_RESPONSE_TOO_LARGE' ? 'CODE_READ_CI_TOO_LARGE' : 'CODE_READ_CI_UNAVAILABLE');
          }
          await active(signal);
          if (typeof material?.content !== 'string' || material.repository !== binding.repository ||
              material.headRefOid !== binding.headRefOid || material.headRefName !== binding.gitTarget.headRefName ||
              material.buildUrl !== report.buildUrl || material.buildNumber !== report.buildNumber ||
              material.materialDigest !== report.materialDigest || material.result !== report.result || material.building !== false ||
              material.checkout?.matched !== true || material.checkout.sha !== binding.headRefOid ||
              material.checkout.branch !== binding.gitTarget.headRefName ||
              !Number.isSafeInteger(material.bytes) || material.bytes < 0 || material.bytes > MAX_CI_CONSOLE_DOCUMENT_BYTES ||
              Buffer.byteLength(material.content, 'utf8') !== material.bytes ||
              createHash('sha256').update(material.content, 'utf8').digest('hex') !== material.sha256 ||
              jenkinsBuildMaterialDigest({ ...material, console: material.content }) !== report.materialDigest) {
            throw fail('CODE_READ_CI_INTEGRITY_FAILED');
          }
          const key = `ci-material/${report.materialDigest}.txt`;
          const context = createCodeReadContext({ jobId, workspaceRevision: report.materialDigest,
            documents: [{ path: key, actionId: `ci-${report.materialDigest}`, bytes: material.bytes,
              sha256: material.sha256, content: material.content }] });
          entry = { context, reader: beginCodeReadSession(context, { signal }), key,
            content: material.content, bytes: material.bytes, sha256: material.sha256 };
          opened.set(path, entry);
        }
        await active(signal);
        const fields = { path, sourceVersion: report.materialDigest, sourceKind: 'ci_log', readOnly: true,
          materialDigest: report.materialDigest, sha256: entry.sha256, bytes: entry.bytes,
          consoleHasReplacementCharacters: report.consoleHasReplacementCharacters ?? null };
        // Bound the complete public envelope, including identity fields, before
        // recording only the range actually returned through read_source.
        const page = pageCodeReadText(entry.content, fields, offset, length);
        entry.reader.readDocument(entry.key, offset, Math.max(1, page.text.length));
        identity = { path, sha256: entry.sha256, totalLength: page.totalLength };
        return page;
      }),
      readIdentity: () => identity,
      ...(provenance === 'host_verified_inspection' ? { verify: active } : {}),
      assertComplete: () => { for (const entry of opened.values()) entry.reader.assertComplete(); },
      close: () => { closed = true; controller.abort(fail('CODE_READ_SESSION_REVOKED'));
        for (const entry of opened.values()) { entry.reader.revoke(); entry.reader.close(); } opened.clear(); },
    });
  }
}

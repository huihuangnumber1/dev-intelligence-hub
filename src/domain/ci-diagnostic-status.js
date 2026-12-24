import { canonicalJsonDigest } from '../lib/canonical-json-digest.js';

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const STATES = new Set(['available', 'building', 'version_mismatch']);
const RESULTS = new Set([null, 'SUCCESS', 'FAILURE', 'UNSTABLE', 'ABORTED', 'NOT_BUILT']);
const ERRORS = new Set(['JENKINS_AUTH_REQUIRED', 'JENKINS_CONNECTION_UNAVAILABLE',
  'JENKINS_RESPONSE_TOO_LARGE', 'JENKINS_DIAGNOSTICS_UNAVAILABLE']);
const RUN_KEYS = ['check', 'state', 'buildNumber', 'result', 'checkoutMatched', 'materialDigest',
  'failureCount', 'failureDetailsAvailable', 'failuresTruncated', 'consoleHasReplacementCharacters'];
const invalid = () => new TypeError('CI diagnostic status is invalid');
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));

export function normalizeCiDiagnosticStatus(value) {
  if (!exact(value, ['schemaVersion', 'repository', 'headRefOid', 'reports', 'contentDigest']) ||
      value.schemaVersion !== 1 || typeof value.repository !== 'string' ||
      !/^[\w.-]+\/[\w.-]+$/u.test(value.repository) || typeof value.headRefOid !== 'string' || !SHA.test(value.headRefOid) ||
      !Array.isArray(value.reports) || value.reports.length > 3 ||
      Reflect.ownKeys(value.reports).length !== value.reports.length + 1) throw invalid();
  for (const report of value.reports) {
    if (typeof report?.check !== 'string' || report.check.length < 1 || Buffer.byteLength(report.check) > 512 ||
        /[\u0000-\u001f\u007f]/u.test(report.check)) throw invalid();
    if (report.state === 'unavailable') {
      if (!exact(report, ['check', 'state', 'code']) ||
          !ERRORS.has(report.code)) throw invalid();
      continue;
    }
    if (!STATES.has(report.state) || !exact(report, RUN_KEYS) ||
        !Number.isSafeInteger(report.buildNumber) || report.buildNumber < 1 ||
        !RESULTS.has(report.result) || typeof report.checkoutMatched !== 'boolean' ||
        report.checkoutMatched !== (report.state !== 'version_mismatch') ||
        typeof report.materialDigest !== 'string' || !DIGEST.test(report.materialDigest) || !Number.isSafeInteger(report.failureCount) ||
        report.failureCount < 0 || report.failureCount > 12 ||
        ['failureDetailsAvailable', 'failuresTruncated', 'consoleHasReplacementCharacters']
          .some(key => typeof report[key] !== 'boolean')) throw invalid();
  }
  const { contentDigest, ...core } = value;
  if (Buffer.byteLength(JSON.stringify(value)) > 4096 || canonicalJsonDigest(core) !== contentDigest) throw invalid();
  return structuredClone(value);
}

// Explicit projection: no console excerpts, failure names, code or timestamps.
// The stable digest records material changes, rather than each observation time.
export function projectCiDiagnosticStatus(value) {
  const reports = value.reports.map(report => report.state === 'unavailable'
    ? { check: report.check, state: report.state, code: report.code }
    : { check: report.check, state: report.state, buildNumber: report.buildNumber,
      result: report.result, checkoutMatched: report.checkout.matched, materialDigest: report.materialDigest,
      failureCount: report.failures.length, failureDetailsAvailable: report.failures.length > 0 || Boolean(report.failureSummary),
      failuresTruncated: report.failuresTruncated, consoleHasReplacementCharacters: report.consoleHasReplacementCharacters });
  const core = { schemaVersion: 1, repository: value.repository, headRefOid: value.headRefOid, reports };
  return normalizeCiDiagnosticStatus({ ...core, contentDigest: canonicalJsonDigest(core) });
}

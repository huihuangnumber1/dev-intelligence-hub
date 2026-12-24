import { canonicalJsonDigest } from '../lib/canonical-json-digest.js';

export const MAX_CI_CONSOLE_DOCUMENT_BYTES = 8 * 1024 * 1024;
export const MAX_CI_CONSOLE_WIRE_BYTES = 2 * 1024 * 1024;

// Keep the original v1 digest payload identical for existing approved evidence.
export function jenkinsBuildMaterialDigest({ repository, headRefOid, buildUrl, buildNumber,
  checkout, building, result, console: text }) {
  return canonicalJsonDigest({ domain: 'mydashboard-jenkins-build-material/v1', repository, headRefOid,
    buildUrl, buildNumber, checkout, building, result, console: text });
}

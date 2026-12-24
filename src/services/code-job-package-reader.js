import { createHash } from 'node:crypto';
import { types as utilTypes } from 'node:util';
import { normalizeChangePackageId, normalizeChangePackageManifest, normalizeChangePackagePath } from '../domain/change-package-contract.js';
import { normalizePullRequestExecutionBinding } from '../domain/pull-request-execution-binding.js';
import { samePullRequestGitTarget } from '../domain/git-tool-contract.js';
import { CodeExecutionPolicy } from '../domain/code-execution-policy.js';
import { digestValue } from '../domain/code-executor-contract.js';
import { beginCodeReadSession, createCodeReadContext } from '../lib/code-read-context.js';

const MAXIMUM_SESSION_BYTES = 64 * 1024 * 1024;
const MAXIMUM_PACKAGES = 64;
const MAXIMUM_DOCUMENTS = 10_000;

function failure(code = 'CODE_PACKAGE_READ_INVALID') {
  return Object.assign(new Error(code), { code });
}

function field(value, key) {
  if (!value || typeof value !== 'object' || utilTypes.isProxy(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw failure();
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw failure();
  return descriptor.value;
}

function plainData(value, depth = 0, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (depth > 24 || utilTypes.isProxy(value) || seen.has(value)) throw failure();
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype) &&
      Object.getPrototypeOf(value) !== null) throw failure();
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw failure();
    plainData(descriptor.value, depth + 1, seen);
  }
  seen.delete(value);
}

function binding(value) {
  plainData(value);
  const normalized = normalizePullRequestExecutionBinding(value);
  if (normalized.schemaVersion !== 2) throw failure('CODE_PACKAGE_SOURCE_NOT_ALLOWED');
  return normalized;
}

function port(value, name) {
  let owner = value;
  while (owner && !utilTypes.isProxy(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, name);
    if (descriptor) {
      if (typeof descriptor.value !== 'function') break;
      return descriptor.value.bind(value);
    }
    owner = Object.getPrototypeOf(owner);
  }
  throw new TypeError(`Package reader requires ${name}`);
}

function request(value) {
  plainData(value);
  const keys = Object.keys(value ?? {});
  if (!keys.includes('packageId') || !keys.includes('document') || !keys.includes('offset') ||
      keys.some(key => !['packageId', 'document', 'path', 'offset', 'length', 'sourceVersion'].includes(key)) ||
      !['manifest', 'file'].includes(value.document) ||
      !Number.isSafeInteger(value.offset) || value.offset < 0 || Object.is(value.offset, -0) ||
      (value.length !== undefined && (!Number.isSafeInteger(value.length) || value.length < 1 || value.length > 48_000)) ||
      (value.document === 'manifest' && Object.hasOwn(value, 'path')) ||
      (value.document === 'file' && !Object.hasOwn(value, 'path')) ||
      (value.sourceVersion !== undefined && (typeof value.sourceVersion !== 'string' || !/^[a-f0-9]{64}$/.test(value.sourceVersion)))) throw failure();
  if (value.offset !== 0 && value.sourceVersion === undefined) throw failure('CODE_READ_REVISION_INVALID');
  return { packageId: normalizeChangePackageId(value.packageId), document: value.document,
    ...(value.document === 'file' ? { path: normalizeChangePackagePath(value.path) } : {}),
    offset: value.offset, ...(value.length === undefined ? {} : { length: value.length }),
    ...(value.sourceVersion === undefined ? {} : { sourceVersion: value.sourceVersion }) };
}

function digest(content) {
  return createHash('sha256').update(content).digest('hex');
}

// This port exposes immutable repository outputs, never arbitrary host files.
// The worker retains current grant verification and supplies the bound job;
// package IDs in model text alone cannot establish a different root or target.
export class CodeJobPackageReader {
  #getPackage;
  #readFile;
  #getDetail;
  #workspacePolicies;

  constructor({ packageReader, codeJobReader, workspaceAuthority }) {
    this.#getPackage = port(packageReader, 'get');
    this.#readFile = port(packageReader, 'readFile');
    this.#getDetail = port(codeJobReader, 'getDetail');
    plainData(workspaceAuthority);
    const workspaces = field(workspaceAuthority, 'workspaces');
    if (!Array.isArray(workspaces)) throw new TypeError('Package reads require current workspace policy');
    this.#workspacePolicies = new Map(workspaces.map(workspace => [field(workspace, 'id'),
      new CodeExecutionPolicy({ excludePaths: field(workspace, 'excludePaths') })]));
  }

  open({ job, verifyCurrent }) {
    if (typeof verifyCurrent !== 'function') throw new TypeError('Package reads require current authority verification');
    const grant = field(job, 'grant');
    const current = binding(field(grant, 'inputBinding'));
    const actions = field(grant, 'allowedActions');
    plainData(actions);
    if (!Array.isArray(actions) || !actions.includes('read_text')) throw failure('CODE_PACKAGE_SOURCE_NOT_ALLOWED');
    const jobId = field(job, 'jobId');
    const workspaceId = field(grant, 'workspaceId');
    const pathPolicy = this.#workspacePolicies.get(workspaceId);
    if (!pathPolicy) throw failure('CODE_PACKAGE_SOURCE_NOT_ALLOWED');
    const documents = new Map();
    const packages = new Map();
    let bytes = 0;
    let closed = false;
    let lastReadIdentity = null;
    const assertActive = signal => {
      signal?.throwIfAborted();
      if (closed) throw failure('CODE_PACKAGE_READ_REVOKED');
    };
    const checkedManifest = async (packageId, signal) => {
      assertActive(signal);
      await verifyCurrent(signal);
      assertActive(signal);
      let supplied;
      try { supplied = await this.#getPackage(packageId, { signal }); }
      catch (error) {
        if (error?.code === 'CHANGE_PACKAGE_NOT_FOUND') throw failure('CODE_PACKAGE_SOURCE_NOT_ALLOWED');
        throw error;
      }
      assertActive(signal);
      plainData(supplied);
      const manifest = normalizeChangePackageManifest(supplied);
      if (manifest.packageId !== packageId) throw failure('CODE_PACKAGE_SOURCE_NOT_ALLOWED');
      let detail;
      try { detail = await this.#getDetail({ jobId: manifest.job.id, limit: 1 }); }
      catch (error) {
        if (error?.code === 'CODE_JOB_NOT_FOUND') throw failure('CODE_PACKAGE_SOURCE_NOT_ALLOWED');
        throw error;
      }
      assertActive(signal);
      let sourceBinding;
      try {
        const source = field(detail, 'job');
        sourceBinding = binding(field(source, 'inputBinding'));
        const delivered = field(detail, 'changePackage');
        const receipt = field(delivered, 'receipt');
        if (field(source, 'status') !== 'completed' || field(source, 'jobId') !== manifest.job.id ||
            field(source, 'grantDigest') !== manifest.grant.digest ||
            field(source, 'proposalId') !== manifest.proposal.id || field(source, 'proposalContentDigest') !== manifest.proposal.contentDigest ||
            field(source, 'workspaceId') !== workspaceId || manifest.workspace.id !== workspaceId ||
            current.rootItemId !== sourceBinding.rootItemId || current.workKey !== sourceBinding.workKey ||
            current.repository !== sourceBinding.repository || current.pullRequestNumber !== sourceBinding.pullRequestNumber ||
            !samePullRequestGitTarget(current.gitTarget, sourceBinding.gitTarget) ||
            field(delivered, 'status') !== 'ready' || field(receipt, 'packageId') !== packageId ||
            field(receipt, 'packageDigest') !== manifest.packageDigest) throw failure('CODE_PACKAGE_SOURCE_NOT_ALLOWED');
      } catch { throw failure('CODE_PACKAGE_SOURCE_NOT_ALLOWED'); }
      await verifyCurrent(signal);
      assertActive(signal);
      return { manifest, sourceBinding };
    };
    const openPackage = async (input, signal) => {
      const { packageId } = input;
      const checked = await checkedManifest(packageId, signal);
      const { manifest, sourceBinding } = checked;
      const files = [...manifest.changes.created, ...manifest.changes.modified];
      // A configuration may tighten exclusions after an older package was
      // sealed. Neither its contents nor its path/hash inventory bypass the
      // current workspace policy. Deny this package before exposing metadata.
      try { for (const entry of [...files, ...manifest.changes.deleted]) pathPolicy.assertAccessible(entry.path); }
      catch { throw failure('CODE_PACKAGE_SOURCE_NOT_ALLOWED'); }
      const selected = input.document === 'file' ? files.find(file => file.path === input.path) : null;
      if (input.document === 'file' && selected === undefined) throw failure('CODE_PACKAGE_DOCUMENT_NOT_FOUND');
      const manifestText = input.document === 'manifest' ? JSON.stringify({ manifest, historicalInputBinding: sourceBinding }) : null;
      const selectedVersion = digestValue({ packageId, document: input.document === 'manifest' ? 'manifest' : `file:${input.path}`,
        sha256: input.document === 'manifest' ? digest(Buffer.from(manifestText)) : selected.blob.sha256 });
      if (input.sourceVersion !== undefined && input.sourceVersion !== selectedVersion) throw failure('CODE_READ_REVISION_INVALID');
      const existing = packages.get(packageId);
      if (existing) {
        if (existing.packageDigest !== checked.manifest.packageDigest) throw failure('CODE_PACKAGE_SOURCE_NOT_ALLOWED');
      }
      const key = input.document === 'manifest' ? 'manifest' : `file:${input.path}`;
      if (existing?.entries.has(key)) return existing;
      if ((!existing && packages.size >= MAXIMUM_PACKAGES) || documents.size >= MAXIMUM_DOCUMENTS) throw failure('CODE_PACKAGE_READ_LIMIT');
      let text = manifestText;
      if (selected) {
        pathPolicy.assertAccessible(selected.path);
        assertActive(signal);
        await verifyCurrent(signal);
        assertActive(signal);
        const content = await this.#readFile({ packageId, path: selected.path });
        assertActive(signal);
        if (!Buffer.isBuffer(content) || content.length !== selected.blob.bytes || digest(content) !== selected.blob.sha256) {
          throw failure('CODE_PACKAGE_CONTENT_CORRUPTED');
        }
        if (content.includes(0)) throw failure('CODE_PACKAGE_NON_TEXT_DOCUMENT');
        try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content); }
        catch { throw failure('CODE_PACKAGE_NON_TEXT_DOCUMENT'); }
        if (!Buffer.from(text, 'utf8').equals(content)) throw failure('CODE_PACKAGE_CONTENT_CORRUPTED');
      }
      const documentBytes = Buffer.byteLength(text);
      if (bytes + documentBytes > MAXIMUM_SESSION_BYTES) throw failure('CODE_PACKAGE_READ_LIMIT');
      await verifyCurrent(signal);
      assertActive(signal);
      // Internal document IDs stay bounded independently of a valid 1024-byte
      // repository path; no synthetic path enters the workspace proof map.
      const path = `package-doc-${digestValue({ packageId, document: key })}`;
      const readContext = createCodeReadContext({ jobId, workspaceRevision: manifest.workspace.workspaceRevision,
        documents: [{ path, actionId: digestValue({ packageId, document: key }), content: text,
          bytes: documentBytes, sha256: digest(Buffer.from(text)) }] });
      const reader = beginCodeReadSession(readContext);
      const entry = { path, sha256: digest(Buffer.from(text)), version: selectedVersion, reader };
      const opened = existing ?? { packageDigest: manifest.packageDigest, entries: new Map() };
      opened.entries.set(key, entry);
      documents.set(`${packageId}/${key}`, entry);
      packages.set(packageId, opened);
      bytes += documentBytes;
      return opened;
    };
    return Object.freeze({
      read: async (value, { signal } = {}) => {
        const input = request(value);
        assertActive(signal);
        const opened = await openPackage(input, signal);
        const entry = opened.entries.get(input.document === 'manifest' ? 'manifest' : `file:${input.path}`);
        if (!entry) throw failure('CODE_PACKAGE_DOCUMENT_NOT_FOUND');
        if ((input.offset !== 0 && input.sourceVersion !== entry.version) ||
            (input.sourceVersion !== undefined && input.sourceVersion !== entry.version)) throw failure('CODE_READ_REVISION_INVALID');
        await verifyCurrent(signal);
        assertActive(signal);
        // Only an admitted page returned to the caller contributes coverage.
        const page = entry.reader.readDocument(entry.path, input.offset, input.length);
        const { path: _privateDocumentPath, ...projection } = page;
        const path = input.path ?? 'manifest.json';
        lastReadIdentity = { path, sha256: entry.sha256, totalLength: page.totalLength };
        return { packageId: input.packageId, document: input.document, path,
          sourceVersion: entry.version, ...projection };
      },
      readIdentity: () => lastReadIdentity,
      state: () => ({ coverage: 'requested_documents', packages: [...packages.keys()], documents: [...documents.entries()].map(([id, entry]) => {
        let fullyRead = true;
        try { entry.reader.assertComplete([entry.path]); } catch { fullyRead = false; }
        return { id, fullyRead };
      }) }),
      assertComplete: () => {
        assertActive();
        for (const entry of documents.values()) entry.reader.assertComplete();
      },
      close: () => {
        closed = true;
        for (const entry of documents.values()) { entry.reader.revoke(); entry.reader.close(); }
        packages.clear(); documents.clear();
        lastReadIdentity = null;
      },
    });
  }
}

import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { StateStore } from "../lib/state-store.js";
import { OperationQueue } from "../lib/operation-queue.js";
import { parseJsonWithUniqueKeys } from "../lib/strict-json.js";
import { canonicalJsonDigest } from "../lib/canonical-json-digest.js";

const queues = new Map();
const MAX_BYTES = 128 * 1024;
function invalid() {
  return Object.assign(new Error("Independent review receipts require maintenance"), {
    code: "NATIVE_INDEPENDENT_REVIEW_STORE_INVALID", statusCode: 503,
  });
}

// The provider prepares this private directory with its existing ACL manager.
// Receipts are immutable; StateStore supplies atomic rename and durable writes.
export class NativeIndependentReviewStore {
  constructor({ root }) {
    if (typeof root !== "string" || !path.isAbsolute(root)) throw invalid();
    this.root = path.resolve(root);
    this.store = new StateStore(this.root);
    const identity = process.platform === "win32" ? this.root.toLowerCase() : this.root;
    if (!queues.has(identity)) queues.set(identity, new OperationQueue());
    this.queue = queues.get(identity);
  }

  #file(name) {
    if (typeof name !== "string" || !/^review-[a-f0-9]{64}-(?:tier-plan|correctness-state|testing-recovery|security-performance-concurrency)$/u.test(name)) throw invalid();
    return path.join(this.root, `${name}.json`);
  }

  async #read(name, signal) {
    signal?.throwIfAborted();
    const file = this.#file(name);
    let handle;
    try {
      const before = await lstat(file, { bigint: true });
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(MAX_BYTES) ||
          path.relative(this.root, await realpath(file)) !== path.basename(file)) throw invalid();
      handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const opened = await handle.stat({ bigint: true });
      if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1n || opened.size !== before.size) throw invalid();
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const after = await handle.stat({ bigint: true });
      if (bytesRead > MAX_BYTES || BigInt(bytesRead) !== opened.size || after.size !== opened.size ||
          after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs || after.nlink !== 1n) throw invalid();
      signal?.throwIfAborted();
      const value = parseJsonWithUniqueKeys(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead)));
      if (!value || Object.getPrototypeOf(value) !== Object.prototype) throw invalid();
      return value;
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code === "ENOENT") return null;
      throw invalid();
    } finally { await handle?.close(); }
  }

  read(name, fallback = null, { signal } = {}) {
    return this.queue.enqueue(async () => await this.#read(name, signal) ?? fallback);
  }

  write(name, value, { signal } = {}) {
    return this.queue.enqueue(async () => {
      signal?.throwIfAborted();
      this.#file(name);
      if (Buffer.byteLength(JSON.stringify(value)) > MAX_BYTES - 1) throw invalid();
      const existing = await this.#read(name, signal);
      if (existing !== null) {
        if (canonicalJsonDigest(existing) !== canonicalJsonDigest(value)) throw invalid();
        return;
      }
      await this.store.write(name, value);
      if (canonicalJsonDigest(await this.#read(name)) !== canonicalJsonDigest(value)) throw invalid();
    });
  }
}

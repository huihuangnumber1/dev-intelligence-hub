import { canonicalJsonDigest } from "../lib/canonical-json-digest.js";
import { parseJsonWithUniqueKeys } from "../lib/strict-json.js";
import { INDEPENDENT_REVIEW_PERSPECTIVES, independentReviewBinding,
  sealIndependentReview, verifyIndependentReview } from "../domain/independent-review-contract.js";

// One fresh root per employee decision keeps the existing decision/lease budget.
// The caller checkpoints genuine progress and resumes with the next reviewer.
export class IndependentReviewCoordinator {
  constructor({ store, runReviewer, clock = () => new Date() }) {
    if (typeof store?.read !== "function" || typeof store?.write !== "function" ||
        typeof runReviewer !== "function" || typeof clock !== "function") throw new TypeError("Independent review dependencies are invalid");
    Object.assign(this, { store, runReviewer, clock });
  }

  async advance(input, { signal = null, excludedThreadIds = [] } = {}) {
    const binding = independentReviewBinding(input);
    if (!Array.isArray(excludedThreadIds) || excludedThreadIds.length > 2 || excludedThreadIds.some(value =>
      typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value))) throw new TypeError("Independent review exclusions are invalid");
    const receipts = [];
    for (const perspective of INDEPENDENT_REVIEW_PERSPECTIVES) {
      signal?.throwIfAborted();
      const key = `review-${binding.bindingDigest}-${perspective}`;
      const retained = await this.store.read(key, null, { signal });
      if (retained !== null) {
        const verified = verifyIndependentReview(retained, binding, perspective);
        if (excludedThreadIds.includes(verified.threadId) || receipts.some(receipt => receipt.threadId === verified.threadId)) throw Object.assign(
          new Error("Independent reviewers share a native thread"), { code: "NATIVE_INDEPENDENT_REVIEW_INVALID" });
        receipts.push(verified);
        continue;
      }
      const completed = await this.runReviewer({ binding, perspective, signal });
      signal?.throwIfAborted();
      if (completed?.readComplete !== true || completed?.processStopped !== true ||
          completed.sourceDigest !== binding.sourceDigest ||
          excludedThreadIds.includes(completed.threadId) ||
          completed.bindingDigest !== binding.bindingDigest ||
          receipts.some(receipt => receipt.threadId === completed.threadId)) throw Object.assign(
        new Error("Independent reviewer did not produce isolated complete evidence"), { code: "NATIVE_INDEPENDENT_REVIEW_INVALID" });
      const receipt = sealIndependentReview({ binding, perspective, threadId: completed.threadId,
        result: parseJsonWithUniqueKeys(completed.text), completedAt: new Date(this.clock()).toISOString() });
      await this.store.write(key, receipt, { signal });
      signal?.throwIfAborted();
      return Object.freeze({ ready: false, completed: receipts.length + 1,
        bindingDigest: binding.bindingDigest, receiptDigest: receipt.receiptDigest });
    }
    if (new Set(receipts.map(receipt => receipt.threadId)).size !== 3) throw Object.assign(
      new Error("Independent reviewers share a native thread"), { code: "NATIVE_INDEPENDENT_REVIEW_INVALID" });
    const bundle = { schemaVersion: 1, binding, receipts: Object.freeze(receipts) };
    return Object.freeze({ ready: true, ...bundle, bundleDigest: canonicalJsonDigest(bundle) });
  }
}

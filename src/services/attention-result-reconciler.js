import { bindPort, ResultReconciler } from "./result-reconciler.js";

export class AttentionResultReconciler extends ResultReconciler {
  constructor({ attentionConsumer, attentionMaintenance = null, ledger } = {}) {
    const { readOutbox } = bindPort(attentionConsumer, ["readOutbox"], "attentionConsumer");
    const { applyAttentionBatch } = bindPort(ledger, ["applyAttentionBatch"], "ledger");
    const archive = attentionMaintenance === null ? null : bindPort(
      attentionMaintenance, ["archiveRetired"], "attentionMaintenance",
    ).archiveRetired;
    super(ledger, "attention", readOutbox, async (batch, limit) => {
      const result = await applyAttentionBatch(batch);
      await attentionMaintenance?.retrySystemQuestions?.({ limit });
      await archive?.();
      return result;
    });
  }
}

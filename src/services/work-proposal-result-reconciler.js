import { bindPort, ResultReconciler } from "./result-reconciler.js";

// The producer has already verified the job, grant and memory receipt. The
// ledger verifies the persisted result digest, sequence and intent binding.
// Looking the job up again here could stall unrelated results after archival.
export class WorkProposalResultReconciler extends ResultReconciler {
  constructor({ proposalConsumer, ledger } = {}) {
    const { readResultBatch } = bindPort(proposalConsumer, ["readResultBatch"], "proposalConsumer");
    const { applyProposalBatch } = bindPort(ledger, ["applyProposalBatch"], "ledger");
    super(ledger, "proposal", readResultBatch, applyProposalBatch);
  }
}

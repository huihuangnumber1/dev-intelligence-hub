import { issueDeliveryBranch } from "../domain/issue-delivery.js";
import { selectOctRepoSlot } from "../domain/oct-repo-slot.js";
import { projectSlots } from "./oct-session-skills.js";
import { octHost } from "./oct-host.js";

const oid = /^[a-f0-9]{40}$/;

// Only a local operator can start provisioning. Paths and revisions come
// from the configured source and the current delivery, never an Issue body.
export function octRepositoryPlan(config, items, number, inventory, installation = octHost) {
  if (!installation) throw new Error("OCT host not configured");
  const { repository, issueRepository } = installation;
  const policy = config.workCoordination.policy;
  const id = policy.workspaceByRepository[repository];
  const source = config.codeExecutor.workspaces.find(row => row.id === id && row.gitHeadSnapshot);
  const matches = items.filter(item => item.event?.subject?.number === number && item.kind === "assignment" &&
    item.event.subject.repository === issueRepository && item.currentTarget?.id === "developer" &&
    item.issueDelivery?.repository === repository && ["queued", "waiting_user", "waiting_external"].includes(item.status));
  if (matches.length !== 1 || !source || policy.issueCodeRepositoryBySource?.[issueRepository] !== repository) {
    throw new Error("No unique active OCT development target");
  }
  const [{ itemId, issueDelivery: { baseline } }] = matches;
  const branch = issueDeliveryBranch(matches[0]);
  if (!oid.test(baseline.sourceOid) || !oid.test(baseline.baseOid)) throw new Error("Invalid OCT revision");
  const slots = projectSlots(inventory, repository, baseline.sourceOid, itemId);
  const { slot, action } = selectOctRepoSlot(slots, null, itemId);
  if (action !== "initialize" && !(action === "reuse" && slots[slot - 1].sameTask &&
    slots[slot - 1].registered === "released")) throw new Error("No empty or released task slot");
  return { slot, action, itemId, branch, source: source.sourceRoot, head: baseline.sourceOid, base: baseline.baseOid };
}

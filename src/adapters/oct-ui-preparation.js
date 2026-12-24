import { readFileSync } from "node:fs";
import { githubEntitySessionKey, workSessionKeys } from "../lib/session-key.js";
import { caseSchema, packagingOnly, selectOctCases, smokeChecks } from "../domain/oct-ui-cases.js";
import { canonicalJsonDigest } from "../lib/canonical-json-digest.js";
import { inspectPool, projectSlots } from "./oct-session-skills.js";
import { readOctUiSkill, runCaptureSession, skillCoverage } from "./oct-ui-skill.js";
import { verifiedOctCases } from "./oct-ui-inventory.js";
import { octHost } from "./oct-host.js";

const same = (login, actor) => typeof login === "string" && login.toLowerCase() === actor;
const oid = /^[a-f0-9]{40}$/;
const smokeSkill = readFileSync(new URL("../skills/pr-smoke-test/SKILL.md", import.meta.url), "utf8");
const planner = canonicalJsonDigest({ smokeSkill, caseSchema });

// Only production capture paths mandate a driver. A PR title or an inventory
// keyword alone cannot make an unrelated change require a capture session.
function requiresCaptureDriver(files) {
  return files.some(file =>
    /^(?:Projects\/Services\/CaptureService\/|Source\/(?:Systems|GUI)\/Capture\/)/i.test(file) ||
    /^Source\/(?:GUI|Systems)\/(?:.*\/)?(?:ClientCentralWidget(?:Impl)?|Capture(?:Service\w*|FlowController|Page|Runtime|System|WebSocketServer))\.(?:cpp|h|ui)$/i.test(file));
}

export function selectBuildSlot(slots, approvals, region) {
  const bound = slots.filter(row => row.sameTask && row.registered !== "released");
  const available = (bound.length ? bound : slots).filter(row => row.registered === "released" &&
    row.directory === "repository" && row.sameRepository && row.changed === false && row.processesObserved === false &&
    approvals.some(it => it.slot === row.slot && it.region === region));
  return available.find(row => row.matchingHead) ?? available.find(row => row.sameTask) ?? available[0];
}

async function inspectApprovedSlots(approvals, target, task, signal, lease, installation) {
  const rows = await inspectPool(installation.workspaceRoot, signal ?? undefined);
  if (lease && rows.some(row => row.registry?.parent_task === lease && row.registry.state !== "released")) return [];
  return projectSlots(rows, installation.repository, target.headOid, task);
}

// The model may propose visible control assertions. Only the host selects
// repository, commit, slot, executable, commands, database and evidence.
export function octUiPreparation({ store, github, config, generate, installation = octHost,
  inspect = inspectApprovedSlots, history = verifiedOctCases, readSkill = readOctUiSkill, runSession = runCaptureSession }) {
  return async ({ target, context, parentTask, signal, host, lease, matchOnly = false, previousSkill, session, attempt }) => {
    const denied = { state: "unavailable" };
    if (!installation) return denied;
    const { repository } = installation;
    const actor = config.githubActions.actorAccountId?.toLowerCase();
    const policy = config.workCoordination.policy;
    const workspace = config.codeExecutor.workspaces.find(row => row.id === policy.workspaceByRepository[repository]);
    if (!actor || target.repository !== repository || !oid.test(target.headOid) ||
        !config.trackedRepositories.includes(repository) || config.codeExecutor.enabled !== true ||
        !policy.issueDeliveryByRepository[repository]?.requiredChecks?.includes("ui") ||
        !Array.isArray(host.slots) || !same(host.account, actor) || !workspace || workspace.sourceRoot !== host.sourceRoot) return denied;
    const pr = target.pullRequest;
    let { title, files, diff, baseOid } = context;
    const kind = pr ? "pull_request" : "issue";
    const number = pr ?? context.number;
    const source = pr ? repository : context.sourceRepository ?? repository;
    if (!Number.isSafeInteger(number) || number < 1) return denied;
    if (pr) {
      const git = context.gitTarget;
      if (!same(context.author, actor) || !same(context.currentUser, actor) || !same(git?.sourceAccountId, actor) ||
          git.headRepository !== repository || git.baseRepository !== repository || git.headRefOid !== target.headOid ||
          !oid.test(git.baseRefOid)) return denied;
      const current = await github.loadReviewContext({ repo: repository, number,
        url: "https://github.com/" + repository + "/pull/" + number, gitTarget: git,
        currentUser: context.currentUser, headRefOid: target.headOid }, { signal, includePatch: true, completeFiles: true });
      if (current.headRefOid !== target.headOid || current.gitTarget?.headRepository !== repository ||
          !Array.isArray(current.files) || !current.files.length || current.changedFiles !== current.files.length) return denied;
      if (!session && context.discoveryOnly === true && packagingOnly(current)) return { state: "not_applicable" };
      files = current.files.map(f => f.path);
      title = current.title;
      diff = current.patch;
      baseOid = git.baseRefOid;
    } else if ((source !== repository && source !== installation.issueRepository) || !config.trackedRepositories.includes(source) ||
        (policy.issueCodeRepositoryBySource?.[source] ?? source) !== repository ||
        target.issue !== "github:issue:" + source + "#" + number || !target.jobId || !target.packageId ||
        !same(context.actor, actor) || typeof context.beforeWrite !== "function") return denied;
    if (!oid.test(baseOid) || !Array.isArray(files) || !files.length || files.some(file => typeof file !== "string")) return denied;
    const coverage = skillCoverage(await readSkill(installation.workspaceRoot, signal), title, files);
    let skill = coverage?.summary;
    async function currentOwner() {
      const facts = await github.readOwnPullRequestHandoff({ repository, number, account: config.githubActions.actorAccountId }, { signal });
      if (facts.state !== "open" || facts.isDraft !== false || !same(facts.author, actor) ||
          facts.headRefOid !== target.headOid || !Array.isArray(facts.assignees)) return false;
      if (context.repairQa !== undefined) {
        return facts.assignees.length === 1 && typeof context.repairQa === "function" &&
          await context.repairQa(target, facts, parentTask) === true;
      }
      return facts.assignees.every(login => same(login, actor));
    }
    if (context.repairQa !== undefined && !session && (!pr || !await currentOwner())) return denied;
    // A session plan or a preflight alone cannot satisfy desktop testing.
    // Do not fall back to an unrelated generated tab assertion for this PR.
    if (session) {
      // A pinned per-commit plan is more specific than title/path keyword matches.
      if (!pr || !await currentOwner()) return denied;
      let slot;
      if (session.pool) {
        const slots = await inspect(session.pool, target, parentTask, signal, lease, installation);
        slot = selectBuildSlot(slots, session.pool, "CN")?.slot;
        if (!slot) return { state: "busy", skill };
        if (!await currentOwner()) return denied;
      }
      const { pending = "needs_driver", receipt, ...report } = await runSession(installation.workspaceRoot, session, attempt, target, signal, slot);
      if (receipt && session.live && slot && !report.failures) {
        if (!await currentOwner()) return { state: "ui_interrupted" };
        return { receipt, skill: { ...skill, session: report } };
      }
      return { state: report.failures ? "session_failed" : pending,
        skill: { ...skill, session: report } };
    }
    // Generic tab assertions and past examples cannot certify a live route.
    const driverOnly = requiresCaptureDriver(files) || files.some(path =>
      /^(?:Source|Projects|Web|Frontend|src)\/.*\.(?:[jt]sx?|vue|svelte|html|css)$/i.test(path));
    const key = canonicalJsonDigest({ head: target.headOid, baseOid, title: title ?? "", files });
    const replan = (previousSkill !== undefined && previousSkill?.planner !== planner) ||
      (skill && skill.digest !== previousSkill?.digest) || (previousSkill?.program && previousSkill.program.key !== key);
    if (!replan && previousSkill) skill = previousSkill;
    const brain = config.employees?.roles?.tester?.taskBrain;
    const suggest = (!matchOnly || replan) && brain && generate ? async input => {
      const entityKey = githubEntitySessionKey({ kind, repository: source, number });
      const request = { brain, signal, dataClasses: ["requirements", "code"], schema: caseSchema,
        ...workSessionKeys({ entityKey, roleId: "tester", goalId: "qt-ui-cases", headRefOid: target.headOid }),
        messages: [
          { role: "system", content: smokeSkill + "\nReturn smoke in Chinese (each field up to 180 characters). Choose USA for FDA, otherwise CN. " +
            (driverOnly ? "Return cases=[] for this Web or capture path." :
              "Compile each Qt smoke check to one case with a short English name and exact English control labels. Only use source-backed labels. Set view to an empty string unless a known Analysis page is required. Use then for consecutive observations on the same exam, including the return step. If any required action or assertion cannot be represented, keep smoke and return cases=[].") },
          { role: "user", content: JSON.stringify({ title: input.title, files: input.files, diff: input.diff,
            ...(coverage && { skill: "vangogh-c5-ui-test", definitionsOnly: coverage.points,
              limits: "Use relevant expectations only. Capture, hardware, save and backup workflows require their own driver. Do not substitute a tab check or a historical result." }) }) },
        ] };
      let proposed;
      const response = await generate(request);
      try { proposed = JSON.parse(response); }
      catch {
        signal?.throwIfAborted();
        // Invalid syntax has not dispatched any UI. Ask once for a clean serialization.
        const messages = [...request.messages, { role: "user", content:
          "The script was not valid JSON. Re-emit only a JSON object matching the supplied schema. Keep the same actions and expected business outcomes." }];
        const retry = await generate({ ...request, messages });
        try { proposed = JSON.parse(retry); } catch { proposed = null; }
      }
      const smoke = smokeChecks(proposed?.smoke);
      skill = { ...skill, planner, smoke };
      if (Array.isArray(proposed?.smoke) && (proposed.smoke.some(row => row?.surface !== "Qt") ||
          proposed.smoke.length > (proposed.cases?.length ?? 0))) return null;
      return proposed;
    } : null;
    // Revalidate the same script after a busy slot, login, build wait or restart.
    // The slot and ownership are always resolved again below.
    const saved = !driverOnly && skill?.program?.key === key ? skill.program : null;
    const catalog = await selectOctCases({ title: title ?? "", files, diff: diff ?? "",
      previous: driverOnly || saved ? [] : await history(store, installation),
      suggest: saved ? () => saved : suggest, signal, driverOnly });
    if (driverOnly) return { state: "needs_driver", skill };
    if (!catalog.length) return { state: "needs_cases", ...(skill && { skill }) };
    const region = catalog[0].region;
    if (skill?.planner && catalog.length <= 6 && catalog.every(row => !row.test.scenario)) {
      skill = { ...skill, program: { key, region, cases: catalog.map(row => row.test) } };
    }
    const slots = await inspect(host.slots.filter(row => row.region === region), target, parentTask, signal, lease, installation);
    const selected = selectBuildSlot(slots, host.slots, region);
    if (!selected) return { state: host.slots.some(row => row.region === region) ? "busy" : "needs_build", skill };
    if (pr) {
      if (!await currentOwner()) return denied;
    } else await context.beforeWrite();
    signal?.throwIfAborted();
    return { catalog, ...(skill && { skill }), ...(context.repairQa && { checkOwner: currentOwner }),
      recipe: { headOid: target.headOid, baseOid, pullRequest: pr ?? null, region,
      slot: selected.slot, cases: catalog.map(row => row.test) } };
  };
}

import { locateGit } from "../test-support/locate-git.js";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { createApplication } from "../src/composition-root.js";
import { ownerWorkRequestForItem } from "../public/manual-work-assignment.js";
import { IssueDeliveryTransport } from "../src/adapters/issue-delivery-transport.js";
import { BinaryExecFileRunner } from "../src/adapters/git-object-snapshotter.js";
import { BrainRouter } from "../src/services/brain-router.js";
import { reviewIssueChange } from "../src/services/issue-delivery-service.js";
import { createCredentialLease } from "../src/lib/github-credential-source.js";
import { launchTestBrowser } from "../test-support/validation-browser.js";
import { digestValue } from "../src/domain/code-executor-contract.js";
import { StateStore } from "../src/lib/state-store.js";
import { createWorkProposalRuntime } from "../src/work-proposal-runtime.js";
import { beginCodeExecutionSession, isCodeExecutionContext } from "../src/lib/code-execution-context.js";

const execFile = promisify(execFileCallback);
const PROFILE_IMAGE =
  "node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32";
const PROFILE = Object.freeze({
  kind: "node-test",
  image: PROFILE_IMAGE,
  timeoutMs: 30_000,
});
const ORIGINAL_SOURCE = "export const value = 1;\n";
const UPDATED_SOURCE = "export const value = 2;\n";
const REPAIRED_SOURCE = UPDATED_SOURCE + "export const doubled = value * 2;\n";

class TestGuard {
  async acquire() {}

  run(operation) {
    return operation();
  }

  async close() {}
}

class FastSandbox {
  constructor() {
    this.runs = [];
  }

  getProfileFingerprint(profileId) {
    return profileId === "node-tests" ? digestValue(PROFILE) : null;
  }

  async run(request) {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = await execFile(process.execPath, ["--test", "--test-reporter=tap", "value.test.mjs"], {
      cwd: request.workspacePath, windowsHide: true, timeout: PROFILE.timeoutMs, env,
    }).catch(error => {
      if (error.code !== 1 || !error.stdout?.includes("not ok")) throw error;
      return error;
    });
    const exitCode = result.code ?? 0;
    this.runs.push(structuredClone({
      profileId: request.profileId,
      executionId: request.executionId,
      actionId: request.actionId,
      exitCode,
    }));
    return {
      exitCode,
      signal: null,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: 1,
      imageId: `sha256:${"a".repeat(64)}`,
      profileFingerprint: digestValue(PROFILE),
      timedOut: false,
    };
  }

  async cleanup() {}
}

function guardFactory() {
  return new TestGuard();
}

function fixedBrain({ continuous = false, delivery = false } = {}) {
  return {
    calls: [],
    ...(continuous ? { describe: () => ({ supportsCodeExecution: true, supportsCodeReading: true }) } : {}),
    async decide(input, authorization) {
      await authorization.beforeGenerate();
      this.calls.push(structuredClone(input));
      const verify = input.task.operation === "verify";
      const repair = input.task.objective.includes("Diagnose the regression");
      const iteration = this.calls.length;
      const version = n => UPDATED_SOURCE + "export const increment = n => " +
        (delivery?.feature ? "Number(n) + " + n : [null, "2", "(n || 1) + 1", "n + 1", "1 + n", "Number(n) + 1"][n]) + ";\n";
      const actions = [
        ...verify ? [] : [
          { type: "read_text", path: "src/app.js" },
          { type: "write_text", path: "src/app.js", content: delivery ? version(iteration) : repair ? REPAIRED_SOURCE : UPDATED_SOURCE },
        ],
        { type: "run_profile" },
        { type: "complete", outcome: verify ? "verified" : "fixed", evidence: ["node-tests"] },
      ];
      const decide = (action) => ({ schemaVersion: 1, confidence: 100, summary: "Check exported values", reason: "Requested behavior", action });
      if (continuous) {
        assert.equal(isCodeExecutionContext(input.codeExecutionContext), true);
        const tools = beginCodeExecutionSession(input.codeExecutionContext);
        try {
          if (!verify) {
            const page = await tools.invoke("read_source", { path: "src/app.js", offset: 0 });
            const expected = delivery && iteration > 1 ? version(iteration - 1) : repair ? UPDATED_SOURCE : ORIGINAL_SOURCE;
            assert.equal(page.text, expected);
            assert.equal(page.nextOffset, null);
            if (delivery && !delivery.feature && iteration === 1) {
              await tools.invoke("perform_action", { decision: decide({ ...actions[1], content: "export const value = 0;\n" }) });
              await tools.invoke("perform_action", { decision: decide({ type: "run_profile" }) });
              assert.equal((await tools.invoke("get_state", {})).capabilities.requiredProfilesRemaining, 1);
              await tools.invoke("read_source", { path: "src/app.js", offset: 0 });
            }
            await tools.invoke("perform_action", { decision: decide(actions[1]) });
          }
          assert.equal((await tools.invoke("get_state", {})).capabilities.requiredProfilesRemaining, 1);
          await tools.invoke("perform_action", { decision: decide(actions.at(-2)) });
          assert.equal((await tools.invoke("get_state", {})).capabilities.requiredProfilesRemaining, 0);
          return decide(actions.at(-1));
        } finally {
          await tools.close();
        }
      }
      const action = actions[input.turn - 1];
      assert.ok(action, "the code job requested an unexpected extra brain turn");
      return { action };
    },
  };
}

function approvalRequest(item, requestId) {
  return {
    requestId,
    expectedQueueRevision: item.queueRevision,
    expectedItemRevision: item.itemRevision,
    displayedPayloadDigest: item.displayedPayloadDigest,
    approvalBindingDigest: item.approvalBindingDigest,
  };
}

function fixedDeveloperWorker(feature) {
  return {
    roleId: "developer",
    workerId: "fixed-u4-developer",
    results: [],
    async view() {
      return { enabled: true, paused: false };
    },
    async decide({ item, context }) {
      if (item.event.eventType === "issue.owner_requested") assert.equal(context.requirements.deliveryRepository, "acme/repo");
      if (context.code?.issueDelivery?.stage === "repair") {
        if (this.interruptNextRepair) {
          this.interruptNextRepair = false;
          throw new Error("Temporary developer interruption before any repair action");
        }
        const { issueDelivery, issueReceipt } = context.code;
        assert.equal(issueReceipt.oid, issueDelivery.baseline.sourceOid);
        assert.equal(issueReceipt.jobId, issueDelivery.jobId);
        assert.match(issueReceipt.packageId, /^change-package-[a-f0-9]{64}$/);
        assert.match(issueReceipt.workspaceRevision, /^[a-f0-9]{64}$/);
        assert.ok(issueReceipt.passedProfiles.length > 0);
        assert.ok(issueReceipt.passedProfiles.every(profile => profile.id && profile.actionId));
        this.results.push(context.code.issueDelivery.feedback);
      } else if (item.decisionContext) {
        this.results.push(context.code.decisionContext);
        this.failure = context.code.failedExecution;
        const verify = item.decisionContext.outcome === "succeeded";
        const objective = verify ? "Verify the applied change." : "Diagnose the regression and fix its cause.";
        return {
          schemaVersion: 1, confidence: 100, summary: objective,
          intent: {
            schemaVersion: 1, type: "propose_code_action", operation: verify ? "verify" : "modify",
            objective, summary: objective, reason: item.decisionContext.value.summary,
            acceptanceCriteria: ["The fixed node test profile passes."],
            evidence: item.decisionContext.value.evidence,
          },
        };
      }
      return {
        schemaVersion: 1,
        confidence: 100,
        summary: "A controlled local code change is required.",
        intent: {
          schemaVersion: 1,
          type: "propose_code_action",
          summary: feature ? "Add increment button" : "Update the exported value safely.",
          reason: "The requested behavior requires value two.",
          operation: "modify",
          objective: "Change the exported value from one to two.",
          acceptanceCriteria: ["The fixed node test profile passes."],
          evidence: ["src/app.js still exports one."],
        },
      };
    },
  };
}

function workflowEvent(occurredAt) {
  return {
    schemaVersion: 1,
    eventType: "issue.created",
    occurredAt,
    source: { provider: "github", scopeId: "acme/repo" },
    subject: {
      id: "github:issue:acme/repo#17",
      repository: "acme/repo",
      number: 17,
    },
    payload: {
      number: 17,
      title: "Use the corrected exported value",
    },
  };
}

function workflowRule() {
  return {
    id: "u4-issue-to-developer",
    source: "root",
    enabled: true,
    priority: 100,
    fallback: false,
    condition: {
      op: "globAny",
      path: "eventType",
      patterns: ["issue.*"],
    },
    targets: [{ type: "role", id: "developer" }],
    onMatch: "stop",
  };
}

function expectedProposalPayload() {
  return {
    operation: "modify",
    objective: "Change the exported value from one to two.",
    acceptanceCriteria: ["The fixed node test profile passes."],
    evidence: ["src/app.js still exports one."],
    summary: "Update the exported value safely.",
    reason: "The requested behavior requires value two.",
  };
}

async function initializeCheckout(git, sourceRoot) {
  const run = (...args) =>
    execFile(git, ["-C", sourceRoot, ...args], { windowsHide: true });
  await run("init");
  await run("config", "user.email", "u4-e2e@example.invalid");
  await run("config", "user.name", "U4 E2E");
  await run("add", ".");
  await run("commit", "-m", "fixture");
}

function applicationConfig(sourceRoot, git) {
  return {
    refreshMinutes: 10,
    trackedRepositories: ["acme/repo"],
    prResponsibility: {},
    brain: { enabled: false },
    dingtalk: { enabled: false },
    githubActions: { enabled: false },
    workflowRouting: {
      schemaVersion: 1,
      enabled: true,
      maxHops: 8,
      rules: [workflowRule()],
    },
    workCoordination: {
      enabled: true,
      intakeLimit: 10,
      workLimit: 10,
      dispatchLimit: 10,
      attentionLimit: 10,
      proposalLimit: 10,
      conditionLimit: 10,
      codeJobLimit: 10,
      codeJobMemoryLimit: 10,
      codeJobMaximumTurns: 10,
      codeJobObservationLimit: 10,
      leaseDurationMs: 30_000,
      resolveTimeoutMs: 2_000,
      decisionTimeoutMs: 2_000,
      maxAttempts: 3,
      retryBaseMs: 1_000,
      retryMaxMs: 2_000,
      factMaximumAgeMs: 60_000,
      policy: {
        version: 1,
        capabilityRoles: {},
        githubReviewRoles: [],
        codeActionRoles: ["developer"],
        codeOperationsByRole: { developer: ["modify", "verify"] },
        workspaceByRepository: { "acme/repo": "dashboard" },
      },
    },
    memory: {
      enabled: true,
      maximumRecords: 1_000,
      maximumStateBytes: 8 * 1024 * 1024,
    },
    codeExecutor: {
      enabled: true,
      docker: {
        executable: process.execPath,
        host: "npipe:////./pipe/u4-e2e-unused",
      },
      workspaces: [
        {
          id: "dashboard",
          sourceRoot,
          writablePaths: ["src"],
        },
      ],
      profiles: { "node-tests": PROFILE },
      requiredProfilesByWorkspace: { dashboard: ["node-tests"] },
    },
    changePackages: {
      enabled: true,
      gitCommand: git,
      gitTimeoutMs: 10_000,
    },
    brainProviders: {
      ollama: {
        kind: "ollama",
        baseUrl: "http://127.0.0.1:11434",
      },
    },
    employees: {
      prReviewer: { enabled: false },
      roles: {
        developer: {
          enabled: true,
          permissions: { allowedIntents: ["propose_code_action"] },
          brain: {
            provider: "ollama",
            model: "fixed-e2e-brain",
            remoteData: { requirements: false, code: false, memory: false },
          },
          taskBrain: {
            provider: "ollama",
            model: "fixed-e2e-brain",
            remoteData: { requirements: false, code: false, memory: false },
          },
        },
      },
    },
  };
}

async function setupIssue(t, continuous, delivery = null) {
  const git = locateGit();
  if (!git) {
    t.skip("git is required for the disposable checkout application boundary");
    return;
  }

  const root = await mkdtemp(path.join(tmpdir(), "code-job-e2e-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "checkout");
  await mkdir(path.join(sourceRoot, "src"), { recursive: true });
  await writeFile(path.join(sourceRoot, "src", "app.js"), ORIGINAL_SOURCE);
  const testPath = path.join(sourceRoot, "value.test.mjs");
  const valueTest = `import test from "node:test";
import assert from "node:assert/strict";
import * as app from "./src/app.js";
test("value", () => assert.equal(app.value, 2));
`;
  await writeFile(path.join(sourceRoot, "package.json"), '{"type":"module"}');
  await writeFile(testPath, valueTest);
  await initializeCheckout(git, sourceRoot);

  const store = new StateStore(path.join(root, "state"));
  const sandbox = new FastSandbox();
  const brain = fixedBrain({ continuous, delivery });
  const developerWorker = fixedDeveloperWorker(delivery?.feature);
  let proposalRuntime;
  let now = Date.now();
  const clock = () => new Date(now);
  const config = applicationConfig(sourceRoot, git);
  if (delivery) {
    config.githubActions = { enabled: true, actorAccountId: "robot", enabledActions: [], tokenEnv: "FIXTURE_TOKEN", ghCommand: process.execPath };
    config.workCoordination.policy.issueDeliveryByRepository = { "acme/repo": {
      baseBranch: "main", reviewer: "alice", qa: "bob", requiredChecks: ["unit", "ui"],
      ...(delivery.feature ? { publishWorkItems: [] } : {}),
    } };
    config.codeExecutor.gitCommand = git;
    config.codeExecutor.workspaces[0].gitHeadSnapshot = true;
    config.employees.roles["pr-engineer"] = { enabled: true, taskBrain: config.employees.roles.developer.taskBrain };
    const { stdout } = await execFile(git, ["-C", sourceRoot, "rev-parse", "HEAD"], { windowsHide: true });
    delivery.baseOid = stdout.trim();
    delivery.remote = path.join(root, "remote.git");
    await execFile(git, ["clone", "--bare", "--no-hardlinks", sourceRoot, delivery.remote], { windowsHide: true });
    await writeFile(path.join(sourceRoot, "src", "app.js"), "// private uncommitted edit\n");
  }
  const start = () => createApplication({
    config,
    githubCredentialSourceFactory: () => ({ acquire: assert.fail }),
    store,
    codeExecutorDependencies: {
      runtimeRoot: path.join(root, "code-executor"),
      sourceBaseRoot: root,
      sandbox,
    },
    changePackageRuntimeDependencies: {
      dataDirectory: path.join(root, "change-package-state"),
      packageRoot: path.join(root, "change-packages"),
      createGuard: guardFactory,
      clock,
    },
    codeJobRuntimeDependencies: {
      dataDirectory: path.join(root, "code-job-state"),
      createGuard: guardFactory,
      clock,
    },
    confirmationRuntimeDependencies: {
      dataDirectory: path.join(root, "confirmation-state"),
      createGuard: guardFactory,
      clock,
    },
    workflowRoutingDependencies: { createGuard: guardFactory, clock },
    ownerWorkRequestDependencies: { createGuard: guardFactory, clock },
    workLedgerDependencies: { createGuard: guardFactory, clock },
    attentionInboxDependencies: { createGuard: guardFactory, clock },
    workProposalDependencies: {
      createGuard: guardFactory,
      clock,
      idFactory: () => `lease-${now}`,
    },
    memoryRuntimeDependencies: { createGuard: guardFactory },
    workCoordinationDependencies: { clock, workers: [developerWorker], issueTransport: delivery },
    prEngineerExclusiveGuardFactory: guardFactory,
    configuredWorkforceFactory: () => ({
      employees: (delivery ? ["developer", "pr-engineer"] : ["developer"]).map(id => ({
        id,
        roleView: developerWorker.view,
        view: developerWorker.view,
        run: assert.fail,
        control: assert.fail,
      })),
      reviewIssue: delivery?.review,
      workers: [],
    }),
    codeJobBrainDirectoryFactory: () => brain,
    workProposalRuntimeFactory: async (options) => {
      proposalRuntime = await createWorkProposalRuntime(options);
      return proposalRuntime;
    },
  });
  let application = await start();
  t.after(() => application.close());

  const openedAt = clock().toISOString();
  const issue = { kind: "issue", id: "github:issue:acme/repo#17", repo: "acme/repo", number: 17, state: "open",
    title: delivery?.feature ? "新增递增按钮" : "Increment misreads a numeric input",
    description: "Increment should add one to a numeric input, including zero.",
    relation: "assigned", author: "octocat", assignees: ["robot"], createdAt: openedAt, updatedAt: openedAt, labels: [] };
  async function refresh() {
    const snapshot = { refreshedAt: clock().toISOString(), sourceStatus: { githubIssues: { ok: true } }, items: [issue] };
    await store.write("snapshot", snapshot);
    return application.workflowRouting.ingestSnapshot({ snapshot });
  }
  const runCycle = async ({ includeWork = false } = {}) => {
    if (delivery) assert.deepEqual((await refresh()).assignments, []);
    if (delivery) {
      const jobs = [];
      await application.codeJobExecution.runCycle({}, operation => {
        const task = operation();
        jobs.push(task);
        return task;
      });
      await Promise.all(jobs);
    }
    const result = await application.workCoordination.runCycle({
      trigger: "u4:e2e",
      includeWork,
      ...(includeWork ? { roleId: "developer" } : {}),
    });
    now += 60_000;
    return result;
  };

  if (delivery) {
    assert.deepEqual((await refresh()).assignments, []);
    const selected = await application.ownerWorkRequests.submit(ownerWorkRequestForItem(issue, {
      requestId: crypto.randomUUID(), workType: "development", priority: "high",
    }));
    assert.deepEqual(selected.assignment.target, { type: "role", id: "developer" });
  } else {
    const routed = await application.workflowRouting.ingest({ event: workflowEvent(openedAt) });
    assert.deepEqual(routed.assignments.map(({ target }) => target), [{ type: "role", id: "developer" }]);
  }
  const staged = await runCycle({ includeWork: true });
  assert.equal(staged.stages.work.result.staged, 1);
  assert.equal(staged.stages.dispatch.result.delivered, 1);
  return { application, store, sandbox, brain, developerWorker, proposalRuntime, runCycle, sourceRoot, git, valueTest, testPath,
    async changeRequirement() {
      issue.updatedAt = clock().toISOString();
      issue.description = "Increment should add two to a numeric input, including zero.";
      assert.equal((await refresh()).assignments.length, 1);
    },
    async restart({ autoPublish = false } = {}) {
      await application.close();
      if (autoPublish) delete config.workCoordination.policy.issueDeliveryByRepository["acme/repo"].publishWorkItems;
      application = await start();
      return application;
    } };
}

for (const continuous of [false, true]) test(`${continuous ? "continuous native turn" : "code action confirmation"} repairs and retests a failing Issue with exactly-once package application`, async (t) => {
  const fixture = await setupIssue(t, continuous);
  if (!fixture) return;
  const { application, store, sandbox, brain, developerWorker, proposalRuntime, runCycle, sourceRoot, git, valueTest, testPath } = fixture;
  let ledgerItem = (await application.workLedgerView.listItems()).items[0];
  assert.equal(ledgerItem.status, "waiting_external");
  assert.equal(ledgerItem.currentTarget.id, "developer");
  const workItemId = ledgerItem.itemId;

  await runCycle();
  const createQueue = await application.confirmationQueue.next();
  assert.equal(createQueue.pendingCount, 1);
  assert.equal(createQueue.item.kind, "local.code-job-create");
  const displayedGrant = createQueue.item.display.payload.action.grant;
  assert.deepEqual(
    Object.fromEntries(
      Object.keys(expectedProposalPayload()).map((key) => [
        key,
        displayedGrant[key],
      ]),
    ),
    expectedProposalPayload(),
  );
  const created = await application.confirmationQueue.approve(
    createQueue.item.id,
    approvalRequest(createQueue.item, "approve-code-job-u4-e2e"),
  );
  assert.equal(created.status, "completed");
  const jobId = created.receipt.id;
  assert.equal(
    await readFile(path.join(sourceRoot, "src", "app.js"), "utf8"),
    ORIGINAL_SOURCE,
  );

  let job = await application.codeJobReader.get(jobId);
  for (let cycle = 0; cycle < 8 && job.status !== "completed"; cycle += 1) {
    await runCycle();
    job = await application.codeJobReader.get(jobId);
  }
  assert.equal(job.status, "completed");
  assert.equal(job.requestedBy.workItemId, workItemId);
  assert.ok(job.memoryProjection);
  assert.equal(brain.calls.length, continuous ? 1 : 4);
  assert.equal(sandbox.runs.length, 1);
  assert.equal(
    await readFile(path.join(sourceRoot, "src", "app.js"), "utf8"),
    ORIGINAL_SOURCE,
  );

  const detail = await application.codeJobReader.getDetail({ jobId });
  assert.deepEqual(
    detail.observations.map(({ actionType }) => actionType),
    ["read_text", "write_text", "run_profile", "complete"],
  );
  assert.equal(detail.changePackage.status, "ready");
  const packageId = detail.changePackage.receipt.packageId;
  await application.memoryProjector.runCycle();
  const memory = await application.memorySearch.search({ q: "代码任务已完成" });
  const completedMemory = memory.items.find(
    ({ source }) => source.kind === "code_job",
  );
  assert.notEqual(completedMemory, undefined);
  assert.equal(completedMemory.repository, "acme/repo");
  // Proposal execution precedes code completion and memory projection within a
  // cycle, so delivery is reconciled on the following cycle.
  await runCycle();
  const proposalResults = await proposalRuntime.consumer.readResultBatch();
  assert.equal(proposalResults.items.length, 1);
  assert.equal(proposalResults.items[0].outcome, "succeeded");
  assert.ok(
    proposalResults.items[0].evidence.includes(
      `memory:${job.memoryProjection.recordId}`,
    ),
  );
  ledgerItem = (await application.workLedgerView.listItems()).items[0];
  assert.equal(ledgerItem.itemId, workItemId);
  assert.equal(ledgerItem.status, "queued");
  assert.equal(ledgerItem.statusReason, "proposal_evidence_ready");
  assert.equal(ledgerItem.activeIntentId, null);
  assert.equal(ledgerItem.decisionContext.source, "proposal");
  assert.equal(ledgerItem.decisionContext.outcome, "succeeded");
  assert.ok(ledgerItem.decisionContext.value.evidence.includes(`code-job:${jobId}`));

  const applyQueued = await application.changePackageApplicationRequester.request({
    packageId,
    requestedBy: { roleId: "developer", workItemId },
  });
  assert.equal(applyQueued.status, "pending");
  assert.equal(
    await readFile(path.join(sourceRoot, "src", "app.js"), "utf8"),
    ORIGINAL_SOURCE,
  );
  const applyRequest = approvalRequest(
    applyQueued,
    "approve-change-package-u4-e2e",
  );
  const applied = await application.confirmationQueue.approve(
    applyQueued.id,
    applyRequest,
  );
  assert.equal(applied.status, "completed");
  assert.equal(
    await readFile(path.join(sourceRoot, "src", "app.js"), "utf8"),
    UPDATED_SOURCE,
  );
  const repeated = await application.confirmationQueue.approve(
    applyQueued.id,
    applyRequest,
  );
  assert.deepEqual(repeated.receipt, applied.receipt);
  assert.equal(repeated.queueRevision, applied.queueRevision);
  assert.equal(repeated.itemRevision, applied.itemRevision);
  assert.equal(
    await readFile(path.join(sourceRoot, "src", "app.js"), "utf8"),
    UPDATED_SOURCE,
  );
  const durableApplications = await store.read(
    "change-package-applications",
    null,
  );
  assert.equal(durableApplications.applications.length, 1);
  assert.equal(durableApplications.applications[0].status, "applied");
  assert.deepEqual(
    await application.changePackageApplicationReader.getResult(applyQueued.id),
    {
      confirmationId: applyQueued.id,
      status: "applied",
      packageId,
      workspaceId: "dashboard",
      receipt: applied.receipt,
    },
  );

  await runCycle();
  const applicationProjection =
    await application.changePackageApplicationStatusReader.getForJob(jobId);
  assert.equal(applicationProjection.status, "applied");
  assert.deepEqual(applicationProjection.receipt, applied.receipt);

  // A newly reported case is absent from the initial development profile.
  await writeFile(testPath, valueTest + 'test("regression", () => assert.equal(app.doubled, 4));\n');
  await execFile(git, ["-C", sourceRoot, "commit", "-am", "fixture delivery and regression case"], { windowsHide: true });
  await runCycle({ includeWork: true });
  assert.deepEqual(developerWorker.results, [ledgerItem.decisionContext]);
  await runCycle();
  const verification = (await application.confirmationQueue.next()).item;
  assert.equal(verification.display.payload.action.grant.operation, "verify");
  const verified = await application.confirmationQueue.approve(verification.id, approvalRequest(verification, "verify-u4-e2e"));
  assert.equal(verified.status, "completed");
  for (let cycle = 0; cycle < 8; cycle += 1) {
    await runCycle();
    ledgerItem = (await application.workLedgerView.listItems()).items[0];
    if (ledgerItem.status === "queued") break;
  }
  assert.equal(ledgerItem.itemId, workItemId);
  assert.equal(ledgerItem.statusReason, "issue_verification_failed");
  assert.ok(ledgerItem.decisionContext.value.evidence.includes(`code-job:${verified.receipt.id}`));
  await runCycle({ includeWork: true });
  assert.deepEqual(developerWorker.results[1], ledgerItem.decisionContext);
  assert.equal(developerWorker.failure?.jobId, verified.receipt.id);
  assert.equal(developerWorker.failure.failureCode, "CODE_JOB_VERIFICATION_FAILED");
  assert.equal(developerWorker.failure.testSummary.failed, 1);
  assert.equal(developerWorker.failure.testSummary.passed, 1);
  await runCycle();
  const repair = (await application.confirmationQueue.next()).item;
  assert.equal(repair.requestedBy.workItemId, workItemId);
  assert.equal(repair.display.payload.action.grant.operation, "modify");
  assert.match(repair.display.payload.action.grant.objective, /Diagnose the regression/);
  assert.equal(sandbox.runs.length, 2);
  assert.equal((await store.read("change-package-applications", null)).applications.length, 1);

  async function executeProposal(item, requestId) {
    const approval = await application.confirmationQueue.approve(item.id, approvalRequest(item, requestId));
    assert.equal(approval.status, "completed");
    const id = approval.receipt.id;
    for (let cycle = 0; cycle < 10; cycle += 1) {
      await runCycle();
      ledgerItem = (await application.workLedgerView.listItems()).items[0];
      if (ledgerItem.status === "queued") break;
    }
    const job = await application.codeJobReader.get(id);
    assert.equal(job.status, "completed", JSON.stringify(job.terminalResult));
    assert.equal(ledgerItem.itemId, workItemId);
    assert.equal(ledgerItem.statusReason, "proposal_evidence_ready");
    assert.ok(ledgerItem.decisionContext.value.evidence.includes(`code-job:${id}`));
    return id;
  }

  const repaired = await executeProposal(repair, "approve-repair-u4-e2e");
  const repairPackage = (await application.codeJobReader.getDetail({ jobId: repaired })).changePackage;
  const applyRepair = await application.changePackageApplicationRequester.request({
    packageId: repairPackage.receipt.packageId, requestedBy: { roleId: "developer", workItemId },
  });
  const repairApplied = await application.confirmationQueue.approve(applyRepair.id, approvalRequest(applyRepair, "apply-repair-u4-e2e"));
  assert.equal(repairApplied.status, "completed", JSON.stringify(repairApplied.failure));
  assert.equal(await readFile(path.join(sourceRoot, "src", "app.js"), "utf8"), REPAIRED_SOURCE);
  await runCycle();
  await runCycle({ includeWork: true });
  await runCycle();
  const retest = (await application.confirmationQueue.next()).item;
  assert.equal(retest.display.payload.action.grant.operation, "verify");
  const retested = await executeProposal(retest, "retest-u4-e2e");
  assert.notEqual(retested, verified.receipt.id);
  assert.equal((await application.codeJobReader.get(verified.receipt.id)).status, "failed");
  assert.deepEqual(sandbox.runs.map(run => run.exitCode), [0, 1, 0, 0]);
  assert.equal((await store.read("change-package-applications", null)).applications.length, 2);
});

for (const feature of [false, true]) test(feature
  ? "enabling repository publication resumes a tested feature and keeps QA revisions on the original Issue and PR"
  : "one Issue survives self-review, external and QA returns, restart and a lost PR creation response", async t => {
  const published = new Set(), requested = [], runner = new BinaryExecFileRunner();
  let created = 0, reviews = 0, restart = false, pr;
  const browser = await launchTestBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  async function uiPasses(source, numeric = false) {
    const page = await browser.newPage();
    try {
      await page.setContent('<input type="number" value="3"><button>Increment</button><output></output>');
      await page.addScriptTag({ type: "module", content: source +
        'document.querySelector("button").onclick = () => document.querySelector("output").value = increment(document.querySelector("input").' +
          (numeric ? "valueAsNumber" : "value") + ")" });
      await page.getByRole("button").click();
      const expected = feature && published.size > 0 ? "5" : "4";
      return (await page.locator("output").textContent()) === expected;
    } finally { await page.close(); }
  }
  const request = async (url, { body }) => {
    const route = new URL(url).pathname.replace("/repos/acme/repo", "");
    const data = body && JSON.parse(body);
    const ok = value => ({ ok: true, json: async () => value });
    if (route === "/user") return ok({ login: "robot" });
    if (route === "/git/ref/heads/main") return ok({ object: { sha: transport.baseOid } });
    if (route === "/pulls" && !data) return ok(pr ? [pr] : []);
    if (route === "/pulls") {
      created++;
      const repo = { full_name: "acme/repo" };
      pr = { number: 31, state: "open", draft: false, user: { login: "robot" }, requested_reviewers: [],
        head: { ref: data.head, sha: [...published].at(-1), repo }, base: { ref: data.base, repo } };
      if (feature) return ok(pr);
      restart = true;
      throw Object.assign(new Error(), { code: "RESPONSE_LOST" });
    }
    if (route === "/pulls/31") return ok(pr);
    if (route === "/git/commits/" + pr.head.sha) {
      return ok({ sha: pr.head.sha, committer: { date: "2026-12-01T11:00:00Z" } });
    }
    if (route === "/pulls/31/requested_reviewers") {
      requested.push(...data.reviewers);
      pr.requested_reviewers = data.reviewers.map(login => ({ login }));
      return ok(pr);
    }
    assert.equal(route, "/pulls/31/reviews");
    const approved = { id: 1, commit_id: pr.head.sha, user: { login: "alice" }, submitted_at: "2026-12-01T12:00:00Z", state: "APPROVED" };
    const owner = pr.requested_reviewers[0]?.login;
    if (!owner) return ok([]);
    if (!feature && published.size === 1) return ok([{ ...approved, state: "CHANGES_REQUESTED", body: "input case" }]);
    if (owner === "alice") return ok([approved]);
    const source = (await execFile(fixture.git, ["--git-dir=" + transport.remote, "show", pr.head.sha + ":src/app.js"], { windowsHide: true })).stdout;
    const passed = await uiPasses(source);
    return ok([approved, { ...approved, id: 2, user: { login: "bob" }, submitted_at: "2026-12-01T13:00:00Z",
      state: passed ? "APPROVED" : "CHANGES_REQUESTED", body: passed ? "- [x] unit\n- [x] ui" : "UI case" }]);
  };
  // All Git network operations are redirected to a disposable bare repository.
  const transport = new IssueDeliveryTransport({ acquire: () => createCredentialLease("fixture") }, request, {
    async run(input) {
      const args = input.args.map(arg => arg === "https://github.com/acme/repo.git" ? transport.remote : arg);
      assert.equal(args.some(arg => arg.startsWith("https:")), false);
      const result = await runner.run({ ...input, args: ["-c", "protocol.file.allow=always", ...args] });
      if (args.includes("push") && result.exitCode === 0) {
        const sha = args.at(-1).split(":")[0];
        published.add(sha);
        if (pr) { pr.head.sha = sha; pr.requested_reviewers = []; }
      }
      return result;
    },
  });
  const router = new BrainRouter({ providers: [{ id: "ollama", remote: false, async generate({ messages }) {
    const { issue, candidate, passedProfiles, evidence, diff } = JSON.parse(messages[1].content);
    assert.match(issue.description, feature && reviews ? /add two/ : /add one/);
    assert.match(diff, /increment/);
    assert.equal(candidate.baseOid, transport.baseOid);
    assert.equal(evidence.ui.status, "passed");
    assert.equal(evidence.ui.headOid, candidate.oid);
    assert.match(candidate.oid, /^[a-f0-9]{40}$/);
    assert.match(candidate.packageId, /^change-package-[a-f0-9]{64}$/);
    assert.match(candidate.workspaceRevision, /^[a-f0-9]{64}$/);
    assert.ok(candidate.commitTrailers.includes("Change-package: " + candidate.packageId));
    assert.ok(candidate.commitTrailers.includes("Tested-workspace: " + candidate.workspaceRevision));
    assert.equal(evidence.developerReport.outcome, "fixed");
    assert.equal(evidence.developerReport.workspaceRevision, candidate.workspaceRevision);
    assert.ok(evidence.changes.modified.some(change => change.path === "src/app.js"));
    assert.ok(passedProfiles.length > 0);
    for (const profile of passedProfiles) {
      assert.ok(candidate.commitTrailers.includes("Passed-profile: " + profile.id + " " + profile.actionId));
      const run = evidence.runs.find(entry => entry.actionId === profile.actionId);
      assert.equal(run.revision, candidate.workspaceRevision);
      assert.equal(run.exitCode, 0);
      assert.match(profile.outputSha256, /^[a-f0-9]{64}$/);
      assert.match(profile.configDigest, /^[a-f0-9]{64}$/);
      assert.ok(profile.actionId && profile.attemptNumber > 0);
    }
    return JSON.stringify(++reviews === 1 && !feature ? { verdict: "request_changes", summary: "boundary case" } : { verdict: "approve", summary: "checked" });
  } }] });
  transport.feature = feature;
  transport.review = input => reviewIssueChange(router, input);
  const fixture = await setupIssue(t, true, transport);
  if (!fixture) return;
  let app = fixture.application;
  const [{ itemId }] = (await app.workLedgerView.listItems()).items;
  let item, approved = false, retryObserved = false;
  fixture.developerWorker.interruptNextRepair = !feature;
  const tested = new Set();
  for (let i = 0; i < 70; i++) {
    const result = await fixture.runCycle({ includeWork: ["queued", "retry_wait"].includes(item?.status) });
    const error = result.stages.issue_delivery?.result.lastError;
    if (restart) {
      assert.equal(error, "RESPONSE_LOST");
      app = await fixture.restart();
      restart = false;
    } else assert.equal(error, undefined);
    const rows = (await app.workLedgerView.listItems()).items;
    assert.equal(rows.length, 1);
    [item] = rows;
    if (item.status === "retry_wait" && !fixture.developerWorker.interruptNextRepair) retryObserved = true;
    assert.equal(item.itemId, itemId);
    assert.notEqual(item.status, "blocked", JSON.stringify(item.decisionContext));
    if (item.statusReason === "issue_ui_test") {
      const names = (await readdir(fixture.store.dataDirectory)).filter(name => name.startsWith("ui-request-"));
      const name = names.find(name => !tested.has(name));
      assert.ok(name);
      const { requestId, target } = await fixture.store.read(name.slice(0, -5));
      const { headOid } = target;
      assert.equal(target.jobId, item.issueDelivery.jobId);
      assert.equal(published.has(headOid), false);
      const source = (await execFile(fixture.git, ["-C", fixture.sourceRoot, "show", headOid + ":src/app.js"], { windowsHide: true })).stdout;
      const status = await uiPasses(source, true) ? "passed" : "failed";
      const sha = text => createHash("sha256").update(text).digest("hex");
      const record = { requestId, headOid, status, buildSha256: sha(source), evidenceSha256: sha(source + status),
        cases: [{ name: "numeric click", status }] };
      const key = name.slice(0, -5).replace("ui-request-", "ui-result-");
      if (!tested.size) {
        await fixture.store.write(key, { ...record, headOid: "f".repeat(40), status: "passed", cases: [{ name: "old", status: "passed" }] });
        app = await fixture.restart();
        await fixture.runCycle();
        assert.equal(reviews, 0);
        assert.equal(created, 0);
        assert.equal(published.size, 0);
      }
      await fixture.store.write(key, record);
      tested.add(name);
    }
    if (feature && !approved && item.issueDelivery?.stage === "publish") {
      assert.equal(item.statusReason, "issue_publication_approval");
      await fixture.runCycle();
      assert.equal(published.size, 0);
      assert.equal(created, 0);
      assert.deepEqual(requested, []);
      app = await fixture.restart({ autoPublish: true });
      approved = true;
    }
    if (feature && item.issueDelivery?.stage === "qa" && published.size === 1) await fixture.changeRequirement();
    if (item.status === "completed") break;
  }
  assert.equal(item.status, "completed", JSON.stringify(item));
  assert.equal(approved, feature);
  if (!feature) assert.ok(retryObserved, "the interrupted repair must wait for its retry");
  assert.equal(item.statusReason, "issue_done");
  assert.equal(item.issueDelivery.number, 31);
  assert.equal(pr.head.ref, feature ? "mydashboard/issue-17-add-increment-button" : "mydashboard/issue-17-increment-misreads-numeric-input");
  assert.equal(item.issueDelivery.branch, pr.head.ref);
  if (feature) assert.match(fixture.developerWorker.results[0], /需求材料已更新/);
  else assert.deepEqual(fixture.developerWorker.results, ["UI 自测 · numeric click", "自审 · boundary case", "外审 · input case", "QA · UI case"]);
  assert.equal(tested.size, feature ? 2 : 5);
  assert.equal(reviews, feature ? 2 : 4);
  assert.equal(published.size, feature ? 2 : 3);
  assert.equal(created, 1);
  assert.deepEqual(fixture.sandbox.runs.map(run => run.exitCode), feature ? [0, 0] : [1, 0, 0, 0, 0, 0]);
  assert.deepEqual(requested, feature ? ["alice", "bob", "alice", "bob"] : ["alice", "alice", "bob", "alice", "bob"]);
  assert.equal(await readFile(path.join(fixture.sourceRoot, "src", "app.js"), "utf8"), "// private uncommitted edit\n");
  await fixture.runCycle();
  assert.equal((await app.confirmationQueue.next()).pendingCount, 0);
});

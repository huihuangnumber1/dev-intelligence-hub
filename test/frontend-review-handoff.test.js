import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as routing from "../public/review-handoff-routing.js";

test("the author sees the actual problem even when QA owns the next review", () => {
  for (const [nextAction, problem] of [["resolve_conflict", /冲突/], ["fix_ci", /失败的检查/]]) {
    const status = routing.prLifecycleStatus({ relation: "authored", nextAction, assignees: ["qa"] });
    assert.equal(status.stage, "self_fix");
    assert.match(status.title, problem);
    assert.match(status.nextStep, /原分支/);
  }
});

test("a delegated repair shows the actual assignee and only recognizes approval of this commit", () => {
  const item = { relation: "authored", nextAction: "wait_assignee", reviewRepairProgress: { status: "handoff" },
    headRefOid: "new", reviewDecision: "APPROVED", assignees: ["reviewer"],
    reviewDecisions: [{ state: "APPROVED", reviewedHeadRefOid: "old" }] };
  assert.equal(routing.prLifecycleStatus(item).stage, "external_review");
  assert.equal(routing.prLifecycleStatus(item).nextOwner, "reviewer");
  item.reviewDecisions[0].reviewedHeadRefOid = "new";
  item.assignees = ["qa"];
  assert.equal(routing.prLifecycleStatus(item).stage, "testing");
  assert.equal(routing.prLifecycleStatus(item).nextOwner, "qa");
});

test("a PR waiting on native UI shows the actual blocker before reviewer assignment", () => {
  const reason = "修复已推送，Qt 窗口验证成功，仍缺本次修复的业务用例";
  const status = routing.prLifecycleStatus({ relation: "authored", nextAction: "wait_ui_test", actionReasons: [reason] });
  assert.equal(routing.prLifecycleStageLabel(status.stage), "UI 自测");
  assert.equal(status.nextStep, reason);
  assert.doesNotMatch(status.title, /Reviewer/);
});

test("missing cases do not look like a running Qt test or a reviewer assignment", () => {
  const item = { relation: "authored", nextAction: "wait_ui_test", reviewRepairProgress: { ui: "needs_cases" } };
  const status = routing.prLifecycleStatus(item);
  assert.match(status.title, /待补充/);
  assert.match(status.nextStep, /重新匹配新增用例/);
  assert.match(status.nextStep, /任务工作台/);
  assert.equal(routing.prLifecycleStatus({ ...item, reviewRepairProgress: { ui: "testing" } }).nextOwner, "桌面测试执行器");
});

const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
function appFunction(name) {
  const start = app.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, name);
  const rest = app.slice(start);
  const next = rest.search(/\n(?:async )?function /);
  return next < 0 ? rest : rest.slice(0, next);
}
function context(extra = {}) {
  return vm.createContext({
    ...routing,
    activeConfigurationDocument: () => ({}),
    escapeHtml: (value) => String(value).replaceAll("<", "&lt;"),
    confirmationHistoryStatuses: [["completed"], ["failed"]],
    confirmationHistoryKinds: [["github.work-proposal-review"]],
    confirmationHistoryStatusLabel: (value) => value,
    confirmationHistoryKindLabel: (value) => value,
    relativeTime: (value) => value,
    ...extra,
  });
}
const handoff = (status) => ({
  selection: { workType: "testing", responsiblePerson: { login: "tester-one", product: "qt" } },
  requestId: "12345678-1234-4234-8234-123456789abc",
  acceptedRequestId: "approve-request-42",
  status, attempts: status === "pending" ? 0 : 1,
  diagnosticCode: status === "retrying" ? "ROLE_PAUSED" : null,
  workItemId: status === "completed" ? "work-testing-42" : null,
  roleId: status === "completed" ? "tester" : null,
});
const historyItem = (status) => ({
  id: "review-42", kind: "github.work-proposal-review", status: "completed",
  requestedBy: { roleId: "pr-engineer", workItemId: "work-42" },
  title: "Review", summary: "Reviewed", createdAt: "2026-09-08T00:00:00Z", updatedAt: "2026-09-08T00:00:00Z",
  reviewHandoff: handoff(status),
});

test("failed Review static handoffs do not bind absent controls", () => {
  for (const saved of [undefined, handoff("pending")]) {
    const item = { ...historyItem("pending"), status: "failed", reviewHandoff: saved };
    const sandbox = context({ item });
    vm.runInContext(["reviewHandoffStatusText", "reviewHandoffMarkup", "bindReviewHandoffControls"].map(appFunction).join("\n"), sandbox);
    const markup = sandbox.reviewHandoffMarkup("COMMENT", item);
    assert.match(markup, /class="review-handoff"/);
    assert.doesNotMatch(markup, /data-review-handoff/);
    sandbox.confirmationContent = { querySelector: () => ({ querySelector: () => null }) };
    assert.doesNotThrow(() => sandbox.bindReviewHandoffControls(item));
  }
});

test("history normalization preserves and renders every durable handoff phase", () => {
  const sandbox = context();
  vm.runInContext(["normalizedConfirmationHistoryItems", "reviewHandoffStatusText", "confirmationHistoryItemMarkup"].map(appFunction).join("\n"), sandbox);
  for (const [status, expected] of [["pending", "服务端正在分配"], ["retrying", "ROLE_PAUSED"], ["completed", "work-testing-42"]]) {
    const [item] = sandbox.normalizedConfirmationHistoryItems([historyItem(status)]);
    assert.equal(item.reviewHandoff?.status, status);
    assert.match(sandbox.confirmationHistoryItemMarkup(item), new RegExp(expected));
  }
  const forged = historyItem("completed");
  forged.reviewHandoff.selection.responsiblePerson.login = "<script>";
  assert.equal(sandbox.normalizedConfirmationHistoryItems([forged])[0].reviewHandoff, undefined);
});

test("pending handoff controls still bind and change the visible owner fields", () => {
  const controls = new Map();
  for (const name of ["handoff", "testing-owner", "testing-product", "testing-person", "external-owner", "external-product", "external-person"]) {
    controls.set(`[data-review-${name}]`, {
      value: name === "handoff" ? "testing" : "qt",
      dataset: { reviewResponsibleKind: "external_reviewer" },
      events: {},
      addEventListener(type, callback) { this.events[type] = callback; },
    });
  }
  const sandbox = context({ confirmationContent: { querySelector: () => ({ querySelector: (name) => controls.get(name) }) } });
  vm.runInContext(appFunction("bindReviewHandoffControls"), sandbox);
  sandbox.bindReviewHandoffControls({});
  assert.equal(controls.get("[data-review-testing-owner]").hidden, false);
  assert.equal(controls.get("[data-review-external-owner]").hidden, true);
  controls.get("[data-review-handoff]").value = "pull_request";
  controls.get("[data-review-handoff]").events.change();
  assert.equal(controls.get("[data-review-testing-owner]").hidden, true);
  assert.equal(controls.get("[data-review-external-owner]").hidden, false);
});

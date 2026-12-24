import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { escapeHtml, relativeTime } from "../public/view-format.js";

const [html, app, styles] = await Promise.all([
  readFile(new URL("../public/index.html", import.meta.url), "utf8"),
  readFile(new URL("../public/app.js", import.meta.url), "utf8"),
  readFile(new URL("../public/styles.css", import.meta.url), "utf8"),
]);

test("automation test library is a first-class navigation view", () => {
  assert.match(html, /data-view="automation-tests"/u);
  assert.match(html, />自动化测试库</u);
  assert.match(app, /"automation-tests": "自动化测试库"/u);
  assert.match(app, /automationTestsView/u);
});

test("test library cards disclose reuse bindings, versions, and immutable source", () => {
  assert.match(app, /asset\.version/u);
  assert.match(app, /requiredProfilesByWorkspace/u);
  assert.match(app, /workspaceByRepository/u);
  assert.match(app, /查看受版本保护的脚本/u);
  assert.match(app, /data-automation-test-source/u);
  assert.match(app, /activeAutomationTestSource/u);
  assert.match(app, /code\.textContent = activeAutomationTestSource/u);
  assert.match(app, /runtimeEffective\?\.configuration/u);
  assert.match(app, /已保存，等待重启/u);
  assert.match(app, /本页卡片仅表示当前运行时实际执行的配置/u);
  assert.doesNotMatch(app, /<pre><code>\$\{escapeHtml\(asset\.source\)\}/u);
  assert.match(styles, /\.automation-test-library/u);
  assert.match(styles, /\.automation-test-card/u);
});

test("desktop cases, request stages and script results are distinct even without configuration", () => {
  const source = app.slice(app.indexOf("function qtUiInventoryView("), app.indexOf("function plainRecord("));
  const render = vm.runInNewContext(`${source}\nautomationTestsView`, {
    escapeHtml, relativeTime, configurationLoadError: "", hasConfigurationState: () => false,
  });
  const output = render({
    cases: [{ title: "Mesh <img>", passes: 2, region: "USA", scope: "Analysis", lastHead: "a".repeat(40) }],
    requests: [
      { repository: "org/repo", pullRequest: 42, state: "running", stage: "building", headOid: "b".repeat(40) },
      { repository: "org/repo", issue: "github:issue:org/repo#56", state: "login_required" },
      { repository: "org/<script>", state: "needs_sample" },
      { repository: "org/repo", pullRequest: 57, stage: "not_applicable" },
      { repository: "org/repo", pullRequest: 58, stage: "manual_plan" },
      { repository: "org/repo", pullRequest: 59, state: "needs_cases", stage: "stopped" },
      { repository: "org/repo", pullRequest: 60, stage: "needs_cases", skillPoints: 42, capture: true },
      { repository: "org/repo", pullRequest: 61, stage: "needs_driver",
        session: { routes: 4, checks: 8, failures: 0, nativeCases: 9, harnessTests: 103 } },
      { repository: "org/repo", pullRequest: 62, state: "running", stage: "yielded" },
      { repository: "org/repo", pullRequest: 63, stage: "needs_database" },
      { repository: "org/repo", pullRequest: 65, stage: "needs_driver",
        smoke: [{ surface: "Web", setup: "记录 A", action: "切换记录", expected: "显示 B <img>" }] },
      { repository: "org/repo", pullRequest: 66, stage: "passed", script: { steps: 3, repairs: 1 } },
      { repository: "org/repo", pullRequest: 64, stage: "busy",
        session: { routes: 4, checks: 8, failures: 0, builds: 2, nativeCases: 9, nativeRun: 9, nativePassed: 9 } },
    ],
  });
  for (const label of ["PR #42", "编译中", "Issue #56", "需在本机登录", "缺少样本",
    "冒烟用例 · 1 条未执行", "待接入实测", "切换记录", "显示 B &lt;img&gt;",
    "脚本已执行 3 步 · 自动修正定位并复测 1 次",
    "仅打包或 CI · Qt UI 不适用", "旧请求 · 待手动提供计划", "可复用 UI 用例", "通过 2 次",
    "历史请求 · 已停止观察", "USA · Analysis", "aaaaaaaa", "bbbbbbbb", "读取受控脚本",
    "Qt 测试技能 · 参考 42 个功能点", "历史记录仅供核对", "等待采集实测", "源码检查 8/8 通过",
    "测试脚本离线验证 103 项通过", "9 项组件测试、4 条采集流程待执行",
    "构建 2/2 完成", "Qt 组件测试 9/9 通过 · 4 条采集流程待执行", "等待桌面空闲 · 自动继续",
    "已让出窗口 · 等待自动继续", "等待测试库可用 · 自动复查"]) {
    assert.ok(output.includes(label), label);
  }
  assert.doesNotMatch(output, /<script>|<img>|a{40}|b{40}/);
  assert.match(render({ cases: [], requests: [] }), /暂无 Qt 自测请求/);
});

test("inventory loading falls back on old hosts and ignores stale responses", async () => {
  const source = app.slice(app.indexOf("async function loadQtUiInventory("), app.indexOf("async function loadConfiguration("));
  const panel = {};
  const context = vm.createContext({
    configurationRequestSequence: 2, currentView: "automation-tests", content: { querySelector: () => panel },
    configurationFetch: async () => ({ ok: false, status: 404 }), escapeHtml,
  });
  const renderer = app.slice(app.indexOf("function qtUiInventoryView("), app.indexOf("function automationTestsView("));
  const load = vm.runInContext(`${renderer}\n${source}\nloadQtUiInventory`, context);
  const signal = new AbortController().signal;
  await load(2, signal);
  assert.match(panel.innerHTML, /当前服务未提供/);
  context.configurationFetch = async () => Response.json({ cases: [], requests: [] });
  await load(1, signal);
  assert.match(panel.innerHTML, /当前服务未提供/);
  await load(2, signal);
  assert.match(panel.innerHTML, /暂无 Qt 自测请求/);
});

test("test library badges follow the active runtime even while a saved update awaits restart", () => {
  const source = app.slice(
    app.indexOf("function activeConfigurationDocument()"),
    app.indexOf("function plainRecord(value)"),
  ) + app.slice(
    app.indexOf("function plainRecord(value)"),
    app.indexOf("function hasConfigurationState()"),
  );
  const asset = {
    kind: "node-script",
    image: "node:22",
    timeoutMs: 30_000,
    asset: { title: "Smoke", description: "Checks runtime", version: 1, source: "" },
  };
  const configuration = (enabled) => ({
    codeExecutor: {
      enabled,
      profiles: { smoke: asset },
      requiredProfilesByWorkspace: { dashboard: ["smoke"] },
    },
    workCoordination: { policy: { workspaceByRepository: {} } },
  });
  const context = {
    configurationState: {
      runtimeEffective: { activeVersion: 1, configuration: configuration(false) },
    },
    hasConfigurationState: () => true,
    storedActiveConfiguration: () => ({ version: 2, configuration: configuration(true) }),
    escapeHtml: (value) => String(value),
  };
  vm.createContext(context);
  vm.runInContext(`${source}\nthis.render = automationTestsView;`, context);

  const disabled = context.render();
  assert.match(disabled, /执行器已关闭/u);
  assert.doesNotMatch(disabled, /<span class="status-pill status-active">自动执行<\/span>/u);
  assert.match(disabled, /配置 v2 已保存，等待重启/u);

  context.configurationState.runtimeEffective.configuration = configuration(true);
  context.storedActiveConfiguration = () => ({ version: 2, configuration: configuration(false) });
  assert.match(context.render(), /<span class="status-pill status-active">自动执行<\/span>/u);
});

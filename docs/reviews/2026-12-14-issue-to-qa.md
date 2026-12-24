# 上一里程碑复核记录

2026-12-14 · 源码基线 `39aae85c7e3c6a9c0929589d1a8a611855a54915`（2026-11-26）

主评审与三位同伴分别核对了任务推进、模型与会话、PR 审查和 QA。以下记录旧版行为与迁移风险。[下一里程碑的目标架构](../plans/2026-12-14-issue-to-qa.md)单独定义。

## 优先修复的断点

### 1. 让新 Issue 在尚无 PR 时也能开工

- [目标仓库选择](../../src/services/issue-code-target-authority.js#L35)在 Issue 仓库没有直接工作区时，依赖已有 PR 引用推断代码仓库。新问题可能根本没有 PR，因而在查根因前就遇到 `ISSUE_CODE_TARGET_MISSING`。允许预先配置 Issue 来源到代码仓库的明确映射。目标不唯一时只询问一次，记录本次选择，条件满足后唤醒原任务。引用不能授予写权限。
- **配置修正后也要能继续。** [直接映射返回空值](../../src/services/issue-code-target-authority.js#L37)，[自动恢复却跳过空值](../../src/services/issue-code-target-authority.js#L127)。复用现有恢复逻辑，明确区分“已直接映射”和“仍无目标”，重新核实来源、权限与任务版本后，只唤醒尚未派发的检查任务一次。
- [派发入口](../../src/services/work-intent-dispatcher.js#L1388)对所有 Issue 代码操作调用同一解析器。[解析器](../../src/services/issue-code-target-authority.js#L27)在判断直接映射之前要求 `inspect`。直接映射按[实际操作授权](../../src/services/work-intent-policy.js#L562)，推断路径保留自动只读限制。保留来源、岗位、暂停、仓库与工作区检查，明确跟踪范围。不要靠给每个岗位增加权限修复测试。
- [当前输入](../../src/adapters/github-adapter.js#L51)只取末条评论。分析时按需补取影响复现或验收的讨论，区分原始证据和模型推断。不要用新增一次人工审批代替缺失的事实。

### 2. 持续跟踪同一目标，不能因一次刷新丢单

- [Issue 搜索](../../src/adapters/github-adapter.js#L1221)只取最近更新的 1,000 条分配给当前账号的开放项。[刷新](../../src/services/refresh-service.js#L635)按请求成功标为健康，[快照比较](../../src/domain/workflow-snapshot-events.js#L510)把消失项标为离开范围。[账本](../../src/services/work-ledger-issue-lifecycle.js#L172)可据此取消工作、拒收待验交付。复用 PR 搜索的分窗思路，无法确认完整时保留可信记录，单独核查缺失项。对真实撤权立即停止写入。
- [同岗重新派发](../../src/services/work-ledger-service.js#L2579)可能替换原任务树，[活跃窗口清理](../../src/services/work-ledger-issue-lifecycle.js#L278)也会结束旧任务。时间窗口只用于发现新工作。已接单的目标稳定保留，评论在检查点吸收，验收条件改变时仅重做受影响的部分。PR 换 Head 时旧版本的审查和测试证据保留为历史，不能直接验收新版。

### 3. 接通开发、审查、修复与 QA

- [现有 PR 动作](../../src/domain/pull-request-external-action.js#L39)面向已有 PR。补上首次交付路径，优先核对并关联现有 PR。创建分支、首次推送和新建 PR 需要明确的仓库与分支范围，可按目标撤销。请求结果未知先查远端，不能重复创建。
- [内部复审测试](../../test/automatic-own-pr-repair-pipeline.test.js#L1859)证明发现缺陷后开发重新排队。[自动修复入口](../../src/services/automatic-own-pr-repair.js#L317)有特定的外部反馈、CI 和冲突来源，不能据此推断普通内部复审打回后一定能再次推送。让宿主将具体缺陷和当前版本关联，复用既有开发作业与推送授权，一直测到第二次复审通过。
- [外部审查交接](../../src/services/review-handoff-reconciler.js#L102)允许仅改派人员就完成交接。[自有 PR 交接](../../src/services/automatic-own-pr-handoff.js#L98)还会核验当前 Head 的外部批准。保留两者的权限区别。明确配置 QA 负责人，缺人时显示待交接原因；策略允许单独发布时，补交接不得重复发布 Review。
- [测试闭环仍有缺口](../OPEN_FOLLOWUPS.md#L50)。基于现有任务图关联同一目标、验收条件、PR、提交、测试范围和结果。外部 QA 要有可核验的结果回传入口，自动测试要有真实执行收据。测试失败保留原报告，创建关联开发任务，再对修复版复测。按目标、版本、失败证据去重，迟到的旧结果不能覆盖当前结论。


## 模型和会话的取舍

1. **简单任务由主模型连续完成。** 复用现有[连续执行](../../src/services/code-job-worker-service.js#L959)。保留岗位作为职责和授权边界，按需要交接。明确显示实际选用的[岗位模型](../../src/services/configured-role-employee.js#L625)，缺配置集中提示，不能静默换模型或扩大数据权限。
2. **一个目标共享事实，开发和审查隔离思路。** 同一开发目标持续复用会话，独立审查用新上下文读取当前材料。若沿用现有实现，优先调整[历史会话隔离键](../../src/services/brain-router.js#L213)，保留[实体调度键](../../src/lib/model-admission-identity.js#L4)、账号和数据授权边界。先保持同 PR 串行，等取消、重启、并发写隔离都有证据后再评估只读并发。
3. **进度与故障分开。** 原生 T3 对每个完成的[独立审查检查点](../../src/adapters/native-codex-brain-provider.js#L641)走[延迟重试](../../src/services/proactive-work-loop.js#L2543)。落盘后释放租约和模型槽位，下一步立即可调度，真实故障才退避。只复用相同授权和版本下的不可变材料，保留独立阅读记录、反馈和写前版本校验。
4. **按风险决定复核成本。** [技能](../../src/skills/dih-pr-review/SKILL.md#L37)对 T2 已要求两名代理，[宿主](../../src/domain/independent-review-contract.js#L65)还对特定原生路径按 200 行强制 T3。先用相同历史 PR 对比漏报、误报、模型调用与总耗时，再同步调整技能、分级和收据。低风险单审，高风险保留独立复核。

## 基线复核记录

在上述提交上用 Node.js 26.13.1 和模拟传输运行 16 个定向测试文件，705 项中 704 项通过，1 项失败。未执行真实 GitHub 写入或实际 QA 验收。

- [U12 Issue 用例](../../test/u12-production-issue-end-to-end.test.js#L892)预期开发确认数为 1，实际为 0。夹具已配置直接工作区，跟踪列表为空，开发仅有 `modify`，测试仅有 `verify`。仅补跟踪仍失败，补充 `inspect` 后通过。这是定位实验，不建议以增加权限代替修正。该测试手工注入事件，即使通过也不能证明从采集到 QA 全程可用。
- 用[首次检查失败夹具](../../test/issue-code-target-authority.test.js#L129)做内存对照。对同样的 `issue-code-target-missing`，补充唯一有效 PR 链接后重新排队 1 次，补充直接工作区映射后重新排队 0 次，仍为 `blocked`。
- 离线构造 1,000 条开放且分配给自己的 Issue，再在列表首部加入一条。两次搜索都返回 1,000 条，原末项仍开放，却产生了 `issue.left_scope`。该实验验证了事件误判，未对真实任务执行取消。

在仓库根目录复跑定向测试

```powershell
$suites = @(
    'github-adapter', 'workflow-snapshot-events', 'issue-code-target-authority',
    'code-job-grant-factory', 'configured-role-employee', 'brain-router',
    'independent-review-coordinator', 'work-continuation-scheduler',
    'automatic-local-code-authorization', 'automatic-own-pr-handoff',
    'automatic-own-pr-repair-pipeline', 'automatic-review-publisher',
    'pr-lifecycle-routing', 'review-handoff-reconciler', 'review-handoff-recovery',
    'u12-production-issue-end-to-end'
)
$files = $suites | ForEach-Object { "test/$_.test.js" }
node --test --test-concurrency=2 --test-reporter=tap @files
```

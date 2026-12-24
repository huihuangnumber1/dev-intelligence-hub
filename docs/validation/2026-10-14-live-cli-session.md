# 实时 CLI 会话验收

## 变更

- Windows 原生登录默认接入 Codex app-server；`exec` 保留为显式兼容方式。
- 点击运行任务查看绑定线程、当前回合和实时输出；补充要求通过 `turn/steer` 送入同一回合。
- 代码任务在模型步骤之间继续显示在只读“后台作业”组，不把排队任务显示为运行。
- 复用 Windows Job Object 监管双向 stdin、超时、取消和子进程清理；保留原登录、配置及会话。
- 修正 Review 修复任务的写范围判断：配置目录允许其内部文件，冲突处理仍只允许精确文件。

## 证据

| 验证 | 结果 |
| --- | --- |
| 任务、HTTP、岗位、代码执行、原生会话等相关测试 | 602 通过；该次运行早于最终默认通道切换 |
| 最终原生通道与写范围集成测试 | 262 通过，1 个平台跳过，0 失败 |
| 最终 RPC、策略、任务详情及浏览器聚焦测试 | 38 通过 |
| 写范围回归与 broker/executor 链路 | 263 通过，1 个平台跳过，0 失败 |
| 双向 Windows 进程监管 | 19 通过；真实子进程连续收发两条中文消息，退出后其后代已回收 |

真实模型为本机 Codex CLI 0.162.1、`gpt-6.1-sol / high`，版本仅记录验收环境，不作为启动条件。

`app-server-live-d094a429-227f-44d6-b7b1-3e3c68718148/receipt.json`：

- 当前回合接受微调，实际结果为 `steered-same-turn`。
- 重建 provider 后恢复同一线程，结果为 `resumed-original-thread`。
- 原 `config.toml` SHA256 前后相同。

`app-server-review-ad7ebf98-f2d1-48eb-8e6b-64923ef24324/`：

- 使用合成 PR、本地只读 GitHub fixture 和真实模型，不向 GitHub 写入。
- 完整读取必需技能、manifest、diff，识别预置数组越界问题并返回 request_changes。
- 观察到三个线程、8 条 `subAgentActivity` 事件、两名独立审查员的结果及 MCP 读取活动。
- 关闭临时读取端点后，继续恢复同一线程成功。
- 原采集脚本只识别旧式 collab spawn，导致其 `ok` 字段为 false；补充核验使用实际 `subAgentActivity` 和线程事件，不改写原收据。

私有收据根目录为 `<workspace>/.task-run-test-tmp/testing-foundation`。早期失败收据均保留：严格配置校验拒绝旧字段，以及错误关闭 code-mode host 导致工具不可用，已分别修正；没有把失败运行计为通过。

## 审查与限制

三个独立简化审查已完成，采纳 1 项效率建议：后台详情不再重复读取同一代码任务。补充了过期/缺失 steer 回执、未知完成状态及启动前失败的验证。移动端与桌面 Chromium 验证无横向溢出，并保留草稿、光标与输出滚动位置。

Code review: skipped (ce-code-review unavailable)。本会话此前正式 CE 流程因缺少 jq、清理动作被自动审批拒绝而终止，遗留证据保留；本轮完成显式差异检查及上述独立审查。未声称完整 CE 审查完成。

没有配置 lint/typecheck 命令；执行语法及 diff 检查。T3、多机远程桌面及真实 OCT 编译/界面测试不在上述模型通道验收结果内。

用户已接手 #24723 的修复，系统提交了取消该代码作业的请求；不以它继续测试，也不恢复其自动写入。后续使用另一条 PR 核验业务链路，通道验收不等于真实 PR 修复已完成。

## 部署核验（2026-10-14）

- 15:17:51（北京时间）受管服务启动，源码提交 `371ff5699e`，PID 19356，端口 4173。第一次停止因临时未取得匹配 liveness 被拒绝；重新核实身份后正常停止和启动，未强杀或恢复失败快照。
- 系统就绪、维护模式 open；`/api/task-runs` 返回 200，包含后台作业组。配置版本仍为 39，`config.json` SHA256 仍为 `D1654D61C39622430ECBB7BB7B5C5436B20C9EBF09D5AFAA0A25EDAA9C46A225`。
- 15:29 观察到生产任务 `requirements-analyst` 的真实会话：`live:true`、transport `app-server`、绑定当前 thread/turn，正在生成判断。
- 额外真实模型中断验收通过：`app-server-interrupt-bfa3ef1b-9a16-45c5-abc7-4aa205037c2d/receipt.json`。暂停后收到 interrupted 回合、受管进程清理完成、Registry 进入 paused，私有运行目录只保留 sessions。
- #24723 的代码作业已进入 cancelled，根任务为 blocked / proposal_rejected；未产生本轮修复提交。
- 改用 #24232 测试，所有者请求 `e2508afc-625c-439f-81f3-099df2be8264` 已持久入账到开发岗位。HTTP 客户端 45 秒等待超时，但请求最终 intaken；未重复提交。该 PR 的旧任务交接仍被 `pr_source_cross_root_cutover_pending` 阻塞，不能将入账称为已执行或已修复。

## 备用 PR 的交接修复

- #24232 旧代码提案在进入确认队列前因授权变化失效，结果保留了精确的未启动证据；来源切换漏认此分支，导致新开发请求被旧根挡住。
- 仅认可 `code_action_proposal`、`downstreamRef:null` 和精确的 `authorization_changed` / 对应 proposal 证据，同时保留最新持久事件、摘要、版本及无活动意图检查。已有确认、可能运行的作业及不完整证据继续阻塞。
- 聚焦验证：切换单元及来源测试 36/36，通过来源切换相关服务集成测试 27/27。只读真实状态规划从有 blocker 变为可应用；该规划未写入生产状态。部署后的真实推进结果另行记录。

### 真实业务验证结果

- 15:37:33 受管服务启动修复提交 `822df6d608`，PID 45432；就绪检查通过，配置版本及文件摘要保持不变。
- 15:44:40 正常来源对账退休 #24232 旧根、激活新的所有者请求；15:50:03 被开发岗位领取。观察到原生 app-server 线程 `01a1381c-0105-7800-9f98-26dbb37d67e2`、回合 `01a13965-6cfa-7cb0-9cbb-ed1c41c5ba84`。
- 模型认为当前补丁已经包含迟到入队和页面生命周期保护，提出 `verify`，没有重复改代码。准备发送生产微调时该回合已结束，因此没有发送，也不将其计为生产同回合微调通过；前述独立真实模型验收仍是微调证据。
- 按本次备用 PR 测试授权确认了只读验证任务：允许读取、搜索和固定 `oct-repository-preflight`，可写路径为空。代码任务 `code-job-256d121754fe0589c8123104e05b1f4128d6cf1bfe1d300f163d593` 在 turn 0 失败，结果为 `GIT_HEAD_UNAVAILABLE`，没有执行测试或代码动作。
- 执行仓库缺少目标提交 `413be939195eeee05d38c2ee02549c6673f5c137`；已通过不写 FETCH_HEAD、不更新引用的 fetch 补齐，并通过 `cat-file -t` 确认为 commit。旧失败收据保留。重试验证请求为 `e1fd4f38-0fd1-4340-94ec-f37962d6c798`；尚不能称为验证通过。
- 发现历史 #24723 PR 工程师任务也在运行后，通过当前 run/revision 控制取消；根任务已为 `cancelled / owner_task_run_cancel`。原 #24723 自动代码任务仍为 cancelled。
- 本轮启动至备用任务进入模型约 13 分钟，存在明显的刷新和队列等待。已验证真实模型分析及提案派发，尚未验证完整编译、真实病例或无阻碍的开发测试闭环。

### 取消任务导致整批入账失败

重试请求返回 `OWNER_WORK_REQUEST_LEDGER_REJECTED`。纯内存重放真实台账及分配流，确认来源切换尝试把已取消的 #24723 任务 revision 11 改为 12，终态校验因此拒绝整批事件，连带阻挡 #24232。修复保持已取消任务不变：跨来源只保留阻塞，同来源后续观测记为 `pr_source_ignored / ignored_cancelled_source`。不放宽终态校验、不把取消视为允许重新执行。新增回归先失败后通过；切换、生命周期等相关测试 47/47，真实批次内存重放已成功推进游标并创建 #24232 的 queued 重试任务。生产部署结果另行核验。

修复提交 `ec6b3cf16f` 已受管部署，系统就绪、维护模式 open，配置文件摘要不变。16:17:15 重试原请求返回 `deduplicated:true / intaken`，工作项 `work-item-e369e5f64d839ebcac521451f689b7ad217d15182c6fe64a391cd59c12d18142` 为 queued、尝试 0 次；台账游标已从 6970 推进至 6976。#24723 已取消根任务仍为 revision 11，未改写或复活。此时重试尚未执行，不能称为完整验证通过。

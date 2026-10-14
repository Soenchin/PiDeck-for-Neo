# 长会话继续对话后的 OOM：状态统计漏网路径

日期：2026-10-06。后续于 `docs/long-session-s0-s3-validation.md`；这是新增缺陷的验证记录，不是整应用无崩溃保证。

## 现场与证据边界

- 用户在开发版打开大型生图会话，继续询问图片数量，报告两次工具操作后应用退出。
- 终端包含 PID 24296、约 1,823 MiB 存活堆、连续 last-resort Mark-Compact，以及开发进程退出码 -36861。用户提供的片段没有完整 fatal stack，也没有 PID → 进程身份记录。
- 开发日志确认新的 `Recent messages read from session index` 已执行，最近 104 条消息加载成功，随后 prompt RPC 成功。不能把这次退出描述为「仍在运行旧的历史读取器」。
- 最新日志没有对应主进程/Pi PID；指定时段的 Windows Application 事件查询没有返回匹配崩溃记录，因此没有据此确定 PID 24296 的进程归属。
- 源码确认 `tool_execution_start/end` 各异步调用 `emitRuntimeState`，后者调用 `getRuntimeState`。此前该接口仍经 `createCacheHitStatsReader` 对整份 JSONL 做 `readFile(..., utf8)` + split + JSON.parse；缓存只有已完成结果，没有合并进行中的统计请求。工具事件、消息追加会触发重新读取和并发放大。
- 隔离回放在真实 `AgentManager.getRuntimeState` 边界复现了堆 OOM。但没有复现用户完整模型/工具操作和 Electron 进程退出，不能把这个缺陷当作唯一已证实退出原因。

## 修复

1. `cacheHitStats.ts` 改为纯标量累积器：仅保留 latest、rateSum、sampleCount、messageChars；不缓存正文、图片或全部命中率数组。保留小文本快照的纯函数兼容入口，删除无界生产文件统计读取器。
2. `SessionDisplayIndex` 在现有单行解析过程中同步累积统计，统计属于同一文件版本、预算、LRU、并发合并和串行扫描生命周期。追加构建拷贝旧累积器，重写/残行/快照重试重建统计。
3. `SessionHistoryReader.readCacheHitStats` 从共享索引返回统计；状态刷新不另建索引、不再全文件字符串读取。
4. `AgentManager` 统一使用该入口。缺失、持续变化或超预算的历史使可选统计不可用并记录警告，不使健康 runtime 查询失效。
5. 保持统计口径：全物理历史、所有角色文本、带 usage 的 assistant 算术平均、最后有效 assistant 命中率；不悄悄改成仅活动分支。展示仍只沿活动父链。
6. 无新增 IPC、依赖、设置或 UI。共享索引在既有 dispose 中清理，没有第二套统计缓存。

## 复现与回归

`tests/runtimeStateHistoryStability.test.mjs` 从真实 AgentManager 边界验证：
- 6 MiB 图片历史的并发状态/展示读取在禁止整文件字符串读取的 IO 预算下仍返回正确统计，且共用一次扫描；该用例修改生产代码前失败。
- 追加后更新，以及等长重写并恢复 mtime 后仍失效旧统计。
- 两次模拟工具的真实 start/end 事件导致四次完整 runtime state 推送，统计刷新正确、工具终态正确，仅进行一次合并追加扫描。没有实际执行工具。
- 文件不可读时健康 runtime 状态仍可查询。

既有 `cacheHitStats.test.mjs` 保留纯函数数值口径断言；文件测试迁移到真实共享读取器，覆盖热缓存、不同行文件、重写、不可读后恢复、弃用分支/无 id 旧消息和残行补全。测试初写的 undefined/null 预期及事件订阅 API 错误只是夹具问题，不当作产品复现证据。

最终验证：
- `npm run typecheck`：通过。
- `npm test`：2,252/2,252，通过；0 失败、0 跳过。
- 状态统计 + 双工具事件专项：19/19，通过。
- 先前有界历史/重载用例与本次统计用例的联合检查通过。
- `git diff --check`：通过。

## 受限 Node 回放

命令：

```text
node scripts/benchmark-session-state.mjs --session <session.jsonl> --concurrency 3
```

脚本在独立 Node 子进程加载真实 AgentManager，替换两个状态 RPC 为小响应。默认 V8 old-space 上限 512 MiB、90 秒超时、有限输出缓冲；不启动 Electron/Pi、不调用工具或模型、不写会话。V8 上限不约束 native buffers/整个进程 RSS。

本次文件为 450,824,267 字节，比 S0–S3 审计时增加了用户后续对话，不能拿旧哈希当作本次文件哈希。

| 同一受限回放 | 修复前 | 修复后独立复跑 |
|---|---:|---:|
| 三个并发状态请求 | exit 134，heap OOM | exit 0 |
| 单个状态请求 | exit 134，heap OOM | 未另测单请求（并发三请求已通过） |
| RSS 高水位 | 未获得成功完成统计 | 264 MiB |
| 冷统计 | OOM，未完成 | 1,807 ms |
| 热统计 | 未执行 | 1 ms |
| 最大事件循环延迟 | 未获得成功完成统计 | 26 ms |
| 索引扫描 | 未获得成功完成统计 | 1 次，450,824,267 字节 |
| assistant usage 样本 | 未完成 | 899 |
| 平均 / latest 命中率 | 未完成 | 90.0094% / 92.9132% |

另一遍并发全量测试时的回放也通过，RSS 高水位 267 MiB、冷读取 2,471 ms；此前独立复跑为 285 MiB / 1,880 ms。表格采用最终脚本的独立复跑，不把不同测量混成单一结果。毫秒值不是 CI 阈值或完整应用性能承诺。

回放前后会话 SHA256 一致：`223d13a600caeb1d5fb5e399e72d1621934ec8f8cbabe06bc3cfffeca1704522`。

原始日志：`X:/CC/diagnostics/pideck-runtime-state-20261006/`，包含 baseline 单/三请求 OOM、失败回归、修后回放、哈希和最终门禁输出。私有会话/图片未复制进仓库。

## 下一次人工验收与剩余风险

- 本轮没有启动、关闭或重启应用，没有构建或打包；运行中的应用不会自动装入这些主进程源码修改。
- 用新进程加载修改后，再在备份/副本会话中重复询问图片数量的同类操作；分别检查两次工具完成、最终回复、继续下一轮和压缩。
- 真正的 Pi 会话装载/模型请求、renderer 图片与实时结果、扫描/复制/导出/SessionFileEditor 的其他全量路径仍不由这条修复保证。不要因隔离回放通过就宣称所有闪退已修复。
- 大文件追加仍需完整旧前缀哈希 IO；这次复用消除了第二份统计全读/解析，但没有消除此正确性成本。
- 重试时可使用已有 `PIDECK_MEMORY_PROFILE=1` 记录 Electron 主/渲染进程；该监视器不包含任意 Node Pi 子进程，需要额外进程树记录才能关联 PID。
- 原有 `Package-PiDeck-Dev.bat` 和 `DailySummaryTask.ts` 修改保持不变；本轮未提交、未推送。

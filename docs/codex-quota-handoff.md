# Codex 账户限额接入

## 当前实现

PiDeck 的上下文圆环弹出面板会在 `openai-codex` provider 下显示账户级 5 小时与每周限额。它们独立于当前会话 context token。

- `resources/extensions/pi-deck-codex-quota.ts` 在 pi RPC 扩展进程内复用 `ctx.modelRegistry.getProviderAuth("openai-codex")`，请求 `https://chatgpt.com/backend-api/wham/usage`。
- 通过 JWT 的 `https://api.openai.com/auth.chatgpt_account_id` 请求当前账号数据；按 `limit_window_seconds` 区分 5h（18000 秒）和周（604800 秒），不依赖 primary/secondary 槽位。
- 仅经 `pideck.codexQuota` 专用 `setStatus` 发送白名单限额字段。主进程验证 RPC payload 后放入对应 AgentRuntime，并通过现有 runtime state 推送给 renderer。
- 启动、模型切换、agent settled 时刷新；每个 pi 进程按账号缓存 60 秒，无后台定时轮询。请求超时 12 秒、禁止重定向；切模型或关闭 session 时 abort，并用 generation 防止过期响应回写。
- 不适用 provider 时清空状态。未登录、接口失败或响应格式不支持时显示不可用态，不伪造 0%。
- UI 无可见限额标题：5 小时倒计时格式为 `X h Y min`，周限额为 `X d Y h`；右侧显示剩余百分比，进度条也表示剩余量。
- 英文与简体中文文案均在 `src/renderer/src/i18n/`；额度 UI 独立于上下文 token 统计。

## 关键文件

| 文件 | 职责 |
|---|---|
| `resources/extensions/pi-deck-codex-quota.ts` | 复用 pi Codex 登录态并查询限额 |
| `src/main/extensions/builtInExtensions.ts` | 注册为 PiDeck 内置扩展 |
| `src/main/pi/codexQuota.ts` | 验证并缩减扩展传来的 RPC 状态 |
| `src/main/pi/AgentManager.ts` | 接收专用 status key、维护 runtime 快照并推送 |
| `src/shared/types/agent.ts` | 共享额度状态契约 |
| `src/renderer/src/components/session/CodexQuotaRows.tsx` | 两个限额条目与剩余量进度条 |
| `src/renderer/src/components/session/SessionContextMeter.tsx` | 在 Codex 会话上下文面板中挂载额度组件 |
| `tests/codexQuota.test.mjs` | 响应解析、RPC 边界、扩展行为及 UI 契约测试 |

## 接口与注意事项

数据源为 ChatGPT Codex 使用的内部 endpoint，不是稳定公开 API，服务端响应结构将来可能改变。解析失败时 UI 应继续显示不可用，不应假定额度为零。

正式扩展不读写 `auth.json` 或 `~/.codex/auth.json`，也不记录 token、账号 ID、邮箱、原始响应或异常对象。不要加入第三方 `pi-usage-limits` 依赖；它不适用于 PiDeck RPC 模式。

## 验证

至少运行：

```bash
npm run typecheck
npm test
npm run build
```

隔离的 pi RPC smoke 已验证当前 Codex 登录态能实际取得并传回 5 小时及周窗口；手动界面视觉检查应在最终构建后进行。

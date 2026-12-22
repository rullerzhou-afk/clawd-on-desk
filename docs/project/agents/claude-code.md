# Claude Code

This document holds the Claude Code integration constraints that were previously embedded in the root `AGENTS.md`.

## Constraints

- Claude Code / CodeBuddy 的阻塞式权限审批走 `POST /permission` HTTP hook；普通状态事件走 command hook（CodeBuddy command hook 对所有事件输出 `{}`，不做工具或权限决定）
- Claude 桌面版（Code 分页）靠 hook 环境里的 `CLAUDE_CODE_ENTRYPOINT=claude-desktop` 识别（hook 只转发合法 token，服务端校验并记在会话上）：桌面 App 为每个打开过的会话常驻一个 `claude` 进程，所以 idle 超过「会话超时」的桌面版会话会被删除，HUD 和 Dashboard 里都不再有；有未处理完的 Claude 卡片、未响的提问提醒，或可回复的 Telegram 完成映射时先保留。点 HUD 那一行不会重新计时，发下一条消息时会重新出现
- 注册 Claude Code statusLine 默认只接管空槽或自己的槽（marker `claude-statusline.js`）；本机 Settings 显式开启采集遇到第三方槽时，必须经共存确认并复核原槽指纹，使用 `--local-chain` 和独立的 `clawd-statusline-local-chain.json` 保存/恢复完整原对象。启动/自动修复不得自行取得第三方槽；恢复记录缺失、损坏或不匹配时 fail closed 并保留现场。远程部署仍用 profile 的 `chainStatusline` opt-in 和既有 `--chain` sidecar，不与本机记录混用。订阅配额通过 `metadata_only` POST 进入 session-independent `updateAccountQuota` per-source store；不要把 quota 塞进 `updateSession` opts，也不要以 session 存活作为摄入前提

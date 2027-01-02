# State-Only Hook Agents

This document holds the WorkBuddy, Grok Build, OpenClaw, Antigravity CLI and TraeCode integration constraints that were previously embedded in the root `AGENTS.md`.

## WorkBuddy

- WorkBuddy 通过当前 `~/.workbuddy-ai/settings.json`（旧版兼容 `~/.workbuddy/settings.json`）的 Claude Code 兼容 command hooks 做 **state + Notification only** 集成：不注册 `/permission`，审批始终留在 WorkBuddy 原生沙箱与 GUI；无 `session_id` 的事件返回合法 stdout 后直接丢弃。当前只支持 macOS/Windows 桌面应用，没有已验证的 Linux/WSL CLI；不要把裸 `Electron` 当 WorkBuddy 进程。

## Grok Build

- Grok Build（agent id `grok-build`）通过 `<GROK_HOME 或 ~/.grok>/hooks/clawd-on-desk.json` 的 Claude Code 兼容 command hooks 做 **local / main-session / state + Notification only** 集成（Phase 1）：stdin 为 camelCase（`sessionId` / `toolName`），`hookEventName` 是 camelCase key + snake_case value，`hook_event_name` 是 snake_case key + PascalCase value。**逐 handler 的 `env` 结构化 marker `CLAWD_GROK_HOOK=v1` 是唯一所有权凭据**；文件名/substring（含 `grok-hook.js.backup`）只用于诊断告警，永不授权改写或删除。安装/卸载只增删含该 marker 的 handler，保留 unknown 顶层键、其他 event、foreign matcher group 与 sibling handler；没有 marker 的既有文件一律原样拒绝。`SessionEnd` 不写 `timeout`（继承 Grok 1.5s teardown），其余事件 5s。Windows 用 `windowsWrapper:"portable"` 形态，不得用 `&` / `-EncodedCommand` / 自造 `shell` 字段。Grok 没有 `PermissionRequest`，不注册 `/permission`，adapter 始终输出 `{}`。子代理事件（`subagentType`）直接丢弃；不注册 `SubagentStart` / `SubagentStop`。Grok 默认会扫 `~/.claude/settings.json`，所以 `clawd-hook.js` / `cursor-hook.js` / `auto-start.js` 只在非空官方 `GROK_HOOK_EVENT` 下直接退出，`GROK_HOME` / `GROK_SESSION_ID` / 无关 `GROK_*` 不得触发。`Stop` 只有精确 `reason === "end_turn"` 且无 background task / session cron / `stopHookActive` 才算完成，其余由 adapter 本地判定；`channel_closed` / `shutdown` 等 session-end 形态的 Stop 在 fence 之前丢弃。turn 顺序由 `src/grok-turn-fence.js` 的 bounded in-memory fence 仲裁（晚到旧 turn、重复 terminal、continuation Stop、Stop→StopCancelled 纠正）。不进入 subagent / WSL / Remote SSH / startup recovery / terminal focus / quota / context / recap turn 指标。`~/.grok/hooks/clawd.json` 是未发布的 PR preview 路径，只做 warning，不得自动接管或删除。

## OpenClaw

- OpenClaw 通过 `~/.openclaw/openclaw.json` plugin 路径做 state-only 集成；Phase 1 不做 permission bubble / terminal focus，主要支持本地 `openclaw tui --local`

## Antigravity CLI

- Antigravity CLI (agy) 通过 `~/.gemini/config/hooks.json` 做 **state-only** hook 集成（PreInvocation / PostToolUse / PostInvocation / Stop），**不注册 PreToolUse**，也没有 `SessionEnd` 事件。agy LLM 会主动调内置 `ask_permission` 工具，触发 agy 自己的 5 选项 native menu（含 "Persist to settings.json" 持久白名单），Clawd 不插手权限决策也不双层确认。`agents/antigravity-cli.js` `capabilities.permissionApproval` / `interactiveBubble` 均为 false。Antigravity 桌面端（IDE / App）共用常驻宿主 / `language_server` 进程、`agentPid` 为空，因此无 `agentPid` 的本机空闲会话在超过 `sessionStaleMs` 且无仍可回复的 Telegram 完成映射时按 `antigravity-idle-timeout` 清理；带 `agentPid` 的终端 `agy` CLI 会话维持通用进程存活清理规则。

## TraeCode

- TraeCode (Trae CN) 通过 `~/.trae-cn/hooks.json` 做 **hook-only / state-only** 集成。Windows command 必须保持 `windowsWrapper:"encoded"`：Trae 的 Windows Sandbox 会把 hook 命令作为 `trae-sandbox.exe --command-line` 的单个原生参数再次转发，普通引号或 `portable` 形态会在含空格路径处拆分；外层必须保持无引号的 PowerShell `-EncodedCommand`，POSIX 则继续使用普通 quoted command。该约束不适用于经 POSIX shell 执行 Windows hook 的 agent（如 Qoder / QwenWork）。

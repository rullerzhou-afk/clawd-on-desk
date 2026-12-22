# Kiro CLI, Kiro IDE, And KiroCrew

This document holds the Kiro CLI, Kiro IDE (`kiro-desktop`) and KiroCrew integration constraints and gotchas that were previously embedded in the root `AGENTS.md`.

## Constraints

- Kiro 的 `sessionId="default"` 会复用；session alias key 必须按 cwd scope 区分，同时保留旧 `local|kiro-cli|default` 只读 fallback

## High-Risk Gotchas

- Kiro CLI 没有 global hooks，只能注入到 `~/.kiro/agents/*.json`
- Kiro IDE（`kiro-desktop`）与 Kiro CLI、KiroCrew 是独立集成。全局 hooks 在 `~/.kiro/hooks/clawd-on-desk.json`，只在受信任工作区运行。所有权仅认精确两 token 的 Node + `kiro-desktop-hook.js` basename，marker 子串仅作诊断。stdout 必须零字节，Windows 命令使用 `windowsWrapper:"none"`。等确认只来自本机 `messages.jsonl`，未决账本与卡片分离，投影保留 canonical 会话原状态。账本用加入时的 pendingSince 限制单条等待最多 24 小时，读取时惰性清理并复用 state 既有过期清理节奏。卡片只读、无自动过期，去 Kiro／知道了只关卡面，解决记录或生命周期边界清账本。启动监视器须同时已安装且启用，首次历史基线不补提醒。Windows／Linux 尚未真机验证。
- KiroCrew（`agentId: kirocrew`）仅用 `~/.kiro/crew/hooks.json` 的 AgentSpawn / UserPromptSubmit / PostToolUse / Stop 四个 state-only gateway events；不注册 PreToolUse 或 `/permission`。只有精确两 token Node + `kirocrew-hook.js` 命令（含本 PR 的 Windows `cmd /d /s /c` 预览形态）证明 Clawd 所有权，marker 子串不得授权更新或卸载。配置路径尊重 `KIROCREW_HOME`；payload 的 gateway cwd 不可信，不送入 Clawd。安装且启用后，startup 才自动同步 hooks。Install/Uninstall 必须 single-shot 持有 gateway.lock、POSIX KiroCrew home-directory anchor 与 hooks.json.lock（Windows 仅文件 locks）覆盖检查到原子写；遇锁明确失败，不能 busy-spin。hooks.json 新写入及已有文件收紧为 owner-only（POSIX 0600；Windows 在 payload 写入前设置 owner-only DACL）。store helper 仅用于本机安装/维护；事件 bridge 仍是纯 Node hook，KiroCrew 不进入 Remote SSH `HOOK_FILES`。

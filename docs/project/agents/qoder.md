# Qoder And Qoder CN

This document holds the Qoder / Qoder CN integration constraints that were previously embedded in the root `AGENTS.md`.

## Constraints

- Qoder / Qoder CN 共用 `qoder` agent，通过 `~/.qoder/settings.json` / `~/.qoder-cn/settings.json` 做 **state-only** hook 集成；各自尊重 `QODER_CONFIG_DIR` / `QODERCN_CONFIG_DIR`，同步所有已初始化目录，不创建缺失版本目录，卸载/cleanup 覆盖两版且只移除 Clawd entries，Doctor 不得让健康的一版掩盖另一版故障。Clawd 只把 `PermissionRequest` / `PermissionDenied` 当 notification 观察，**不替 Qoder 做权限决策**，hook stdout 恒为 `{}`；Windows command 必须保持 `windowsWrapper:"portable"`。session id 命名空间是 `qoder:<raw>`；启动恢复只认 CLI `qodercli` / `qoder-cli` / `qoderclicn`，不认闲置 IDE / CN 桌面进程；本机 JSONL 会话标题由 `src/qoder-session-title.js` 低频异步增量读取，通过 `updateSessionMetadata` 更新；SessionEnd / 禁用 / 退出取消旧读取，远端与 WSL 路径不在本机读取。2026-10-18 已核对 Windows CN runtime 1.1.69 的真实 SessionStart / UserPromptSubmit / Stop hooks，用户确认开启 Clawd Qoder 接入后任务状态恢复；macOS/Linux CN 未实测
  新版桌面端由 `src/qoder-desktop-sessions.js` 从 `com.qoder.app.stable` / `com.qodercn.app.stable` 的 `main.sqlite` 只读获取标题、上下文用量和委派、归档、删除状态。首个事件查库，SessionStart 读新鲜值，未确认委派时在 Stop / Notification 前复查，轮询只为到期条目开库。SQLite 的 `busy_timeout` 为 0。读库失败时沿用两秒窗口内的已知结果，窗口外按未知处理。明确的 `extra_json.delegationParent` 才会按委派隐藏子行，已知归档或删除也独立隐藏。委派关系跨轮询窗口保留，假定上游不会撤销委派或复用同一会话 ID，读到明确不带委派标记的行时会撤销缓存。归档与删除证据按两秒缓存，子会话结束或缓存过期后的工作事件先复查再更新父任务的子任务计数和 juggling。父任务完成时照常提示。本次运行中在桌面库查到且仍有记录的本机会话（禁用 Qoder 会清空记录，超限会淘汰最旧记录），闲置超过会话超时后撤行（`qoder-desktop-idle-timeout`），有活跃委派子任务时保留父行，终端 qodercli 仍按通用进程规则清理，因为它不写桌面库。Windows 已实测标题和用量，macOS/Linux 的数据库路径仍为推断。

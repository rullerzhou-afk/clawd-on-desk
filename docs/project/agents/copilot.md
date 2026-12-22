# Copilot CLI

This document holds the Copilot CLI integration notes that were previously embedded in the root `AGENTS.md`.

## 自动同步与 Session HUD

Copilot CLI 同步走 `<COPILOT_HOME 或 ~/.copilot>/hooks/hooks.json`，marker-based 增量合并只接管含 `copilot-hook.js` 标记的条目，用户其他 entry / 其他 `hooks/*.json` 文件原样保留；hooks.json 或 `settings.json` 顶层 `disableAllHooks: true` 时 doctor 报 warning（不挂 Fix 按钮）。只发了 `sessionStart`、还没动作的 Copilot 会话（终端刚开、恢复会话，或 VS Code 内置 Copilot 被认领到第一条提问之前）不进 Session HUD（Dashboard 照常列出），有提问、工具调用、Stop、审批或待输入提醒后才会进入；等审批时重复的 `sessionStart` 不会重新藏起。Copilot 的结束事件是小写 `sessionEnd`，状态机和 `SessionEnd` 一样处理：正常结束删行，不在表里的 ID 不建行。VS Code 内置 Copilot 的预热会话要等用户第一次发消息才发 `sessionStart`，隐藏的内部会话退出时只发 `sessionEnd`；以前小写 `sessionEnd` 会给这种没出现过的 ID 建一行 idle，HUD 里的 Copilot 空行就是这样来的（2026-11-15 macOS 真机，VS Code 内置 Copilot）。详见 `docs/guides/copilot-setup.md`。

## Constraints

- Copilot CLI hooks 走按需自动同步：`hooks/copilot-install.js` 在本地启动仅当 Copilot CLI 已安装且已启用时调用；远端由 Settings Remote SSH deploy controller 调用。路径解析尊重 `COPILOT_HOME` env（trimmed 非空才生效，否则 fallback 到 `~/.copilot`）；`hooks/copilot-hook.js` 的 session-state resolver 同样走 env

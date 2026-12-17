# CodeBuddy

This document holds the CodeBuddy integration constraints that were previously embedded in the root `AGENTS.md`.

## Constraints

- CodeBuddy PermissionRequest hook 的所有权只认本机 managed URL 或 marker `clawd-on-desk.permission.v1`；纯 `name:"clawd"` 不能触发改写/删除。裸 CLI 和 WSL 默认 preserve，Settings/startup/repair 必须显式传 local/custom permission target
- CodeBuddy IDE 会话（hook payload `client: "CodeBuddyIDE"`）在 macOS / Windows 本机返回 `codebuddy-ide` 目标；点击时按会话记录的进程链核验正在运行的 CodeBuddy（macOS bundle 或 Windows 安装目录下的 `resources\app\product.json`），支持 `/conversation/open` 的构建用深链跳到对话。macOS 否则激活该 bundle；Windows 没有单独的应用激活，直接走既有的按 PID 窗口聚焦；都失败退回终端聚焦。Windows 可从 harness 路径向上定位安装目录；harness 退出而 sourcePid 存活时按会话超时退场，不立即删。Linux、WSL、远程走原有路径；Telegram 直发对 IDE 会话退回剪贴板

# Pi And OMP

This document holds the Pi and OMP (oh-my-pi) integration constraints that were previously embedded in the root `AGENTS.md`.

## Constraints

- Pi 通过 `~/.pi/agent/extensions/clawd-on-desk` 的 global extension 推送状态；Clawd 对 Pi 是 **state-only**，不接管权限、不弹权限气泡，也不把 Pi 的默认 YOLO 流程改成手动确认
- OMP (oh-my-pi) 通过 `~/.omp/agent/extensions/clawd-on-desk` 的 global extension 推送状态，agent id `omp`，对 Clawd 同样是 **state-only**。它是 Pi 的 fork（包名 `@oh-my-pi/pi-coding-agent`），所以 `hooks/omp-extension.ts` 刻意与 `hooks/pi-extension.ts` 保持逐行对齐（只差 package import、core import 与函数名），进程树遍历与终端识别不得各自漂移；OMP 独有的差异全部收在 `hooks/omp-extension-core.js`。**完成必须走 `session_stop` 候选 + 终态 `agent_end` 提交的两阶段协议** —— `session_stop` 先保留主会话边界，OMP 再汇总所有 extension 的续跑请求；只有后续 `agent_end.willContinue !== true` 才向 Clawd 发完成。不得直接把任一事件单独映射为完成：仅用 `agent_end` 会把 subagent/调度边界误报为完成，仅用 `session_stop` 则会早于 extension 续跑判定。`session_switch` / `session_branch` 要为被切走的旧 session 补发一条合成 `SessionEnd`，否则 Clawd 会留下一条再也不会有人上报的活动行。session id 命名空间是 `omp:<raw>`，且必须始终带 `session_title`（多个交互式会话合法地共用同一个 cwd，缺标题会让列表和跳转目标无法区分）。安装器遇到社区桥接 `~/.omp/agent/extensions/clawd-on-desk-omp.ts` 时必须 fail closed 跳过：两者上报同一批事件，同时存在会双发。当前 `assets/source/agent-icons/omp.png` 是 `fallback: true` 的占位 π 字形，不是 OMP 官方品牌素材，拿到授权素材后应替换

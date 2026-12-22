# Core Files

This document holds the per-file responsibility table that was previously embedded in the root `AGENTS.md` under `## Core Files`.

## Responsibility Table

| File | Responsibility |
|------|------|
| `src/main.js` | Electron composition root：生命周期、上下文组装与各 runtime / IPC 注册器接线 |
| `src/server.js` + `src/server-route-state.js` + `src/server-route-permission.js` | HTTP 服务、端口发现、`/state` / `/permission` 路由 |
| `src/agent-runtime-main.js` + `src/integration-sync.js` | local monitor / official hook 仲裁、Codex turn fence、按 gate 的集成同步 |
| `src/state.js` | 状态机、多会话合并、优先级、自动回退、睡眠/DND |
| `src/renderer.js` | 动画切换、SVG 预加载、眼球追踪渲染 |
| `src/permission.js` + `src/permission-automation-policy.js` + `src/session-automation-coordinator.js` | 权限气泡、自动化策略、per-session 授权与决策回包；远程 client 由 `main.js` 注入 |
| `src/pet-window-runtime.js` + `src/floating-window-runtime.js` + `src/topmost-runtime.js` | 双窗口 owner、浮层重排、z-order / fullscreen / focusability |
| `src/update-bubble.js` | 更新气泡创建、测高、跟随桌宠定位，避让 HUD / permission stack |
| `src/dashboard.js` + `src/dashboard-renderer.js` | Sessions Dashboard 唯一 owner：会话列表、别名编辑、终端跳转、几何持久化，以及同一页面的临时键盘模式 |
| `src/dashboard-host.js` | Dashboard 普通宿主的平台封装：darwin/win32 用 `BaseWindow + WebContentsView`（无 `ready-to-show`），Linux 保留 `BrowserWindow` |
| `src/dashboard-quick-mode.js` | 完整 Dashboard 的 1–9 键盘模式（**macOS/Windows only**）：quick 宿主、opacity/input parking、轮次栅栏与冻结数字映射；Windows 显式取消与页面失效的来源恢复在 `src/quick-select-origin-focus.js`，quick 宿主的退出清理挂在 `before-quit` |
| `src/session-hud.js` + `src/session-hud-renderer.js` | 点击桌宠后展开的会话 HUD（可固定常显）、折叠行、点击跳转 |
| `src/session-status-summary.js` + `src/session-status-badge-geometry.js` + `src/session-status-badge-renderer.js` | 按需显示等待输入或未查看完成的提醒标记，完成时显示来源工具 |
| `src/session-alias.js` | session alias key 规范化、TTL pruning、Kiro cwd scope |
| `src/theme-loader.js` + `src/theme-runtime.js` | stateless 主题加载/消毒与唯一 active-theme owner；`waitForThemeReloadSettled` 完成信号 |
| `src/official-theme-catalog.js` / `-download.js` / `-installer.js` / `-main.js` | 官方可下载主题：严格 catalog/cache、Electron `net.request` 流式下载、受限流式 ZIP 解压与 marker-before-rename、main owner/IPC/共享 `theme` lock |
| `src/quota-balance.js` | geometry / Orbit / Dashboard 共用的余额 bucket 可展示判定 |
| `src/quota-credential-store.js` | Kimi / DeepSeek 主进程共享的 safeStorage 加解密、凭据身份与私有原子 JSON 写入 |
| `src/deepseek-balance-credential-store.js` | DeepSeek key 的独立路径、kind 和错误码；不读取其他应用凭据 |
| `src/deepseek-balance-client.js` + `src/deepseek-balance-normalizer.js` | 官方余额接口、限时限量响应与预付余额油表规则 |
| `src/deepseek-balance-runtime.js` | 默认关闭的本机五分钟轮询 owner、睡眠/退出取消、凭据绑定与油表持久化 |
| `src/prefs.js` | 偏好 schema、load/save/migrate/validate，设置持久化入口 |
| `src/settings-actions*.js` + `src/settings-effect-router.js` | 设置 validators / commands / pre-commit gates 与 post-commit runtime effects |
| `src/settings-controller.js` | 设置系统唯一写入者 |
| `src/settings-store.js` | 不可变 snapshot store |
| `src/settings-ui-core.js` + `src/settings-renderer.js` + `src/settings-tab-*.js` | Settings shared UI state、侧栏/tab shell 与各页逻辑 |
| `src/menu.js` | 托盘 / 右键菜单，串起设置、Dashboard、mini mode、更新入口 |
| `src/mini.js` | 极简模式入场、滑动、peek、状态映射 |
| `src/tick.js` | 主循环、鼠标轮询、眼球和 idle/sleep 逻辑 |
| `src/drag-position.js` | 拖拽落点规范化与跨显示器钳制 |
| `src/visible-margins.js` | 可视角色边距与 edge pinning 规则 |
| `src/updater.js` | Git 模式 / `electron-updater` 双路径更新逻辑 |
| `src/focus.js` | 终端聚焦 |
| `src/hit-renderer.js` + `src/hit-geometry.js` | 输入窗口命中、拖拽、连击反应 |
| `src/remote-ssh-runtime.js` | Remote SSH tunnel/ingress 状态机、ordinary health probe、serialized readiness 与重连 |
| `src/remote-ssh-stdio-transport.js` + `hooks/remote-ssh-stdio-bridge.js` | `ssh -R` 被拒绝时的 profile TCP bridge、multiplex stream、心跳与协作式关闭；远端 bundle 由 `scripts/build-remote-ssh-stdio-bridge.js` 生成 |
| `src/remote-ssh-transport.js` + `src/remote-ssh-transport-coordinator.js` | effective transport inspection、pre-spawn admission、target ownership、drain barrier 与 quarantine |
| `src/remote-ssh-deploy.js` | Deploy / Repair、身份事务、lease/fencing、wrapper、cleanup 与远端 Codex monitor mutation |
| `src/remote-ssh-identity.js` + `src/remote-ssh-layout.js` + `src/remote-ssh-ingress.js` | 身份/布局真相与 profile 专属、nonce 校验的本地 ingress |
| `src/remote-ssh-node.js` + `src/remote-ssh-shell-detect.js` + `src/remote-ssh-local-config.js` | 远端 Node/ shell 探测与本机 SSH config 入口 |
| `src/remote-ssh-profile.js` | Remote SSH profile schema、校验、默认值和持久化规范化 |
| `src/remote-ssh-ipc.js` | Remote SSH runtime / deploy / monitor orchestration、intent policy、IPC 状态与进度广播 |
| `src/remote-ssh-quote.js` | Remote SSH 终端命令与跨平台 shell quoting helper |
| `agents/registry.js` | agent 注册表 |
| `agents/codex-log-monitor.js` | Codex JSONL fallback 轮询 |
| `agents/gemini-log-monitor.js` | legacy Gemini session JSON 轮询器；当前 Gemini hook-only 路径不启动 |
| `hooks/dsh-install.js` | DeepSeek Harness immutable managed bridge generation、ownership verify、web 与 desktop 两个 profile 的安装 / 修复 / 卸载编排 |
| `hooks/kiro-desktop-install.js` | Kiro IDE 全局 hooks 注册、两 token basename 所有权与保守卸载 |
| `hooks/kiro-desktop-hook.js` | Kiro IDE 静默状态桥接，stdout 始终零字节 |
| `agents/kiro-desktop-log-monitor.js` | 本机 messages.jsonl 增量读取、基线与重写检测 |
| `src/approval-reminder-session.js` | 仅依赖 registry 的本机确认提醒会话分类 |
| `src/kiro-desktop-interactions.js` | 独立未决确认账本，完整 execution/tool/round 键 |
| `src/kiro-desktop-reminder.js` + `src/kiro-desktop-runtime.js` | 只读卡片生命周期、监视器与账本接线、canonical 会话键 |
| `hooks/kirocrew-install.js` + `hooks/kirocrew-store.js` | KiroCrew state-only gateway hooks、upstream-compatible mutation locks and atomic private store writes |
| `hooks/kirocrew-hook.js` + `hooks/kirocrew-command.js` | KiroCrew state bridge and exact command-shape ownership classifier |
| `hooks/dsh-notices.js` | DeepSeek Harness 常驻提示的存储与规则（按 profile 的 `notices-<profile>.json`） |
| `hooks/clawd-hook.js` + `hooks/copilot-hook.js` | Claude Code / Copilot CLI 状态上报脚本 |
| `hooks/install.js` | Claude hook 注册 / 卸载 |
| `hooks/auto-start.js` | Claude `SessionStart` 自动拉起 Clawd 的 hook |
| `hooks/codex-hook.js` / `hooks/codex-install.js` | Codex official hooks 状态与权限审批、安装 / 卸载 |
| `hooks/cursor-install.js` / `gemini-install.js` / `antigravity-install.js` / `kiro-install.js` / `kimi-install.js` / `qwen-code-install.js` / `codewhale-install.js` / `codebuddy-install.js` / `workbuddy-install.js` / `opencode-install.js` / `pi-install.js` / `openclaw-install.js` / `hermes-install.js` / `qoder-install.js` / `qoderwork-install.js` / `reasonix-install.js` | 各 agent 集成安装逻辑 |
| `hooks/opencode-family-managed-generation.js` | OpenCode 用户可写托管 generation（canonicalizer、bundle/manifest、stage/promote、target owner record、target-scoped lock）；纯 Node 内置依赖，不进入 Remote SSH `HOOK_FILES` |
| `hooks/opencode-family-entry-ownership.js` | OpenCode-family plugin entry 的 string/tuple 解析、跨平台路径等价、所有权分类与重复/options 冲突规划（纯逻辑、可注入 fs） |
| `hooks/opencode-family-install.js` / `hooks/opencode-family-jsonc.js` | 家族注册器：`managedMaterialization:true` 走托管 generation 事务 + 共享 entry planner；`false` 保持 legacy broad-basename register/unregister。MiMo 桌面端（`verifyPluginOwner`）遇到路径和当前安装不同的同名条目，还要核对归属：目录里 `package.json` 的 name 是 `clawd-mimocode-plugin`，或者目录已不存在且上一级是 `hooks`；其余同名条目视为第三方、原样保留，体检使用同一条规则 |
| `src/doctor-detectors/opencode-managed-inspector.js` | managed OpenCode Doctor inspector（ownership/manifest/生成结构、Fix policy、masked supplementary warning）；接受注入 fs |
| `hooks/workbuddy-hook.js` | WorkBuddy state + Notification command hook；无 session_id 时返回合法 stdout 后丢弃事件 |
| `hooks/grok-hook.js` / `hooks/grok-install.js` | Grok Build state + Notification command hook；写入 `<GROK_HOME 或 ~/.grok>/hooks/clawd-on-desk.json`；`env` marker `CLAWD_GROK_HOOK=v1` 所有权；无 session id 时丢弃；不注册 `/permission` |
| `hooks/zcode-hook.js` / `hooks/zcode-install.js` | ZCode 状态 + 阻塞式 PermissionRequest hooks（`hookSpecificOutput` 决定 / `{}` 无决定）、`hooks.events.*` 按事件超时增量注册与 Claude-imported Clawd hook 清理 |
| `hooks/qoder-hook.js` | Qoder state-only 状态上报脚本（Phase 1，stdout 恒为 `{}`） |
| `hooks/minimax-hook.js` / `hooks/minimax-install.js` | MiniMax Code state-only 本地插件：整目录 install/uninstall（`<MINIMAX_DATA_DIR 或 MAVIS_DATA_DIR 或 ~/.minimax>/plugins/clawd-state/`），CLAUDE 格式 hooks + exec-form args，10 事件无 PermissionRequest/Notification，`.clawd-managed.json` 结构化所有权凭据、fail closed |
| `hooks/codex-remote-monitor.js` | 远程 Codex JSONL 轮询并通过 SSH 隧道回传（含 token_count 订阅配额的 metadata_only 上报） |
| `hooks/claude-statusline.js` / `hooks/antigravity-statusline.js` | 各 CLI statusline 适配器：渲染状态行 + 把订阅配额（rate_limits）以 metadata_only POST 上报；Claude 版支持远程部署（`CLAWD_REMOTE=1` 前缀）与 `--chain` 串联模式（原 statusLine 对象保存在 `~/.claude/hooks/clawd-statusline-chain.json`，卸载时恢复） |
| `extensions/vscode/extension.js` | VS Code / Cursor 终端 tab 聚焦辅助扩展 |

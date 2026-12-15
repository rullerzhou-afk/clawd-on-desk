# AGENTS.md

This file is the entry point for coding agents working in this repository. Keep it short and operational. Durable architecture lives in `docs/project/`; `docs/plans/` and `docs/investigations/` are historical evidence unless this file explicitly links them.

## Project Overview

Clawd 是一个 Electron 桌宠：通过 hook、日志轮询、plugin 和 extension 感知 AI coding agent 的工作状态，并播放像素风动画。当前支持 Claude Code、Codex CLI、Copilot CLI、Gemini CLI、Antigravity CLI (agy)、Cursor Agent、CodeBuddy、WorkBuddy、Grok Build、Kiro CLI、KiroCrew、Kiro IDE、Kimi Code CLI (Kimi-CLI)、Qwen Code、ZCode、CodeWhale、opencode、MiMo Code、Pi、OMP (oh-my-pi)、OpenClaw、Hermes Agent、Qoder、QoderWork、QwenWork (千问办公)、Reasonix、DeepSeek Harness、TraeCode (Trae CN)、MiniMax Code；内置 Clawd / Calico / Cloudling 三套主题，支持用户主题，并可经 Settings 从独立 `rullerzhou-afk/clawd-themes` 仓库下载可选官方主题（Hash Sage、Whale-chan，external theme 权限、可卸载）；平台覆盖 Windows、macOS、Linux，UI 支持 en / zh / zh-TW / ko / ja / pt-BR / es。

## Common Commands

```bash
npm start
npm run build                  # default Windows package
npm run build:win:x64
npm run build:win:arm64
npm run build:win:all
npm run build:mac
npm run build:linux
npm run build:all
npm install
npm test
npm run verify:electron
npm run verify:release
npm run audit:assets
npm run audit:pr-history-assets
npm run audit:native-package -- --app-root <extracted-app-root> --target <target-id>
npm run create-theme

npm run install:claude-hooks
npm run uninstall:claude-hooks
npm run install:cursor-hooks
npm run install:gemini-hooks
npm run install:antigravity-hooks
npm run install:kiro-hooks
npm run install:kiro-desktop-hooks
npm run uninstall:kiro-desktop-hooks
npm run install:kirocrew-hooks
npm run uninstall:kirocrew-hooks
npm run install:kimi-hooks
npm run install:qwen-hooks
npm run install:zcode-hooks
npm run uninstall:zcode-hooks
npm run install:codewhale-hooks
npm run uninstall:codewhale-hooks
npm run install:pi-extension
npm run uninstall:pi-extension
npm run install:omp-extension
npm run uninstall:omp-extension
npm run install:openclaw-plugin
npm run uninstall:openclaw-plugin
npm run install:hermes-plugin
npm run uninstall:hermes-plugin
npm run install:qoder-hooks
npm run uninstall:qoder-hooks
npm run install:qoderwork-hooks
npm run uninstall:qoderwork-hooks
npm run install:qwenwork-hooks
npm run uninstall:qwenwork-hooks
npm run install:reasonix-hooks
npm run uninstall:reasonix-hooks
npm run install:workbuddy-hooks
npm run uninstall:workbuddy-hooks
npm run install:grok-hooks
npm run uninstall:grok-hooks
npm run install:dsh
npm run uninstall:dsh
npm run install:codex-hooks
npm run uninstall:codex-hooks
npm run install:codex-debug-hooks
npm run uninstall:codex-debug-hooks
npm run install:mimocode-plugin
npm run uninstall:mimocode-plugin
node hooks/codebuddy-install.js
node hooks/opencode-install.js

bash test-demo.sh [seconds]
bash test-mini.sh [seconds]
bash test-macos.sh
bash test-oneshot-gate.sh [state] [seconds]
```

新安装默认只把 Claude Code 和 Codex 标记为已安装并启用；其他 agent 默认未安装、未启用。正常启动时，Clawd 只会为 `integrationInstalled=true` 且 `enabled=true` 的 agent 自动同步 Claude / Codex / Copilot / Gemini / Antigravity / Cursor / CodeBuddy / WorkBuddy / Grok Build / Kiro CLI / KiroCrew / Kiro IDE / Kimi / Qwen / ZCode / CodeWhale / Qoder / QoderWork / QwenWork / Reasonix / TraeCode / MiniMax Code hooks、opencode / MiMo Code / OpenClaw / Hermes plugins 和 Pi / OMP extensions。Settings Agent 页的 Install 会安装并启用该集成；Uninstall 会卸载 Clawd 管理的 hook/plugin/extension，并同时把该 agent 设为未安装、未启用。单独关闭 enabled 只会跳过启动同步并屏蔽事件/权限入口，不卸载用户已有 hooks / plugins / extensions；重新启用未安装 agent 只打开事件入口，不会写本机集成文件。手动安装命令主要用于调试、重装或远程部署。
Settings 注册的自定义 HTTP Agent 是独立模型：`customApplications` 是注册真相，对应 `agents[customId]` 必须显式保持 `integrationInstalled=false`。注册只分配 ID 和状态入口，不安装 hook、不观察进程；v1 仅允许已注册且启用的 ID 向 `/state` 上报，`/permission` 永远不提供决定。删除或伪造的 `custom-` ID 必须直接拒绝，不能降级成 Claude Code subagent。

## Read These Docs

- `docs/project/agent-runtime-architecture.md`：运行时架构、模块边界、启动与数据流、多 agent、permission bubble、终端聚焦和自动同步
- `docs/project/theme-state-ui.md`：状态机、主题系统、settings、mini mode、素材规则、平台限制、待落地 UI 决策
- `docs/project/release-process.md`：发版 checklist、release note 核对、tag 触发 GitHub 打包和资产确认
- `docs/guides/copilot-setup.md`：Copilot CLI 自动同步说明、`COPILOT_HOME` 兼容性、手动配置备选模板
- `docs/guides/dsh-setup.md`：DeepSeek Harness web profile 与桌面版的实验性 plugin 集成状态与普通审批集成
- `docs/guides/codebuddy-native-interactions.md`：CodeBuddy 普通 HTTP 审批、原生答题/计划反馈、精确会话信任与支持/验证边界
- `docs/guides/state-mapping.md`：状态 → 动画权威表
- `docs/guides/guide-theme-creation.md`：主题作者指南
- `docs/guides/setup-guide.md`：安装、远程 SSH、各 agent 接入
- `docs/guides/custom-agent-http.md`：自定义 HTTP Agent 的 state-only 接入合约和动态端口发现
- `docs/guides/known-limitations.md`：用户向已知限制
- `docs/guides/recap.md`：本地小结的指标口径、coverage、时区/DST、隐私存储与产品红线
- `docs/guides/codex-wsl-clarification.md`：Codex / WSL 路径与 Node 说明
- `docs/guides/guide-remote-ssh.md`：Remote SSH 用户流程、Codespaces 单会话 transport 与共享主机边界
- `docs/guides/telegram-approval.md` / `docs/guides/feishu-lark-remote-approval.md`：远程审批设置与失败回退语义
- `docs/guides/roam-fence.md`：自由漫游与可选围栏
- `docs/project/core-files.md`：`src/`、`agents/`、`hooks/` 各文件的职责表；查某个文件负责什么之前先读
- `docs/project/remote-ssh.md`：改 Remote SSH（`src/remote-ssh-*.js`、`hooks/remote-ssh-stdio-bridge.js`、`src/remote-ssh-deploy.js` 的 `HOOK_FILES`）之前先读
- `docs/project/agents/claude-code.md`：改 Claude Code / Claude 桌面版集成（agent id `claude-code`，`hooks/clawd-hook.js`、`hooks/install.js`、`hooks/claude-statusline*.js`）之前先读
- `docs/project/agents/codebuddy.md`：改 CodeBuddy 集成（agent id `codebuddy`，`agents/codebuddy.js`、`hooks/codebuddy-*.js`）之前先读
- `docs/project/agents/copilot.md`：改 Copilot CLI 集成（agent id `copilot-cli`，`agents/copilot-cli.js`、`hooks/copilot-*.js`）之前先读
- `docs/project/agents/codex.md`：改 Codex 集成（agent id `codex`，`agents/codex*.js`、`hooks/codex-*.js`）之前先读
- `docs/project/agents/opencode-family.md`：改 OpenCode / MiMo Code 集成（agent id `opencode`、`mimocode`，`agents/opencode*.js`、`hooks/opencode-*`）之前先读
- `docs/project/agents/pi-omp.md`：改 Pi / OMP 集成（agent id `pi`、`omp`，`hooks/pi-*`、`hooks/omp-*`）之前先读
- `docs/project/agents/deepseek-harness.md`：改 DeepSeek Harness 集成（agent id `deepseek-harness`，`agents/deepseek-harness.js`、`hooks/dsh-*.js`）之前先读
- `docs/project/agents/qwen.md`：改 Qwen Code / QwenWork 集成（agent id `qwen-code`、`qwenwork`，`agents/qwen*.js`、`hooks/qwen-*`、`hooks/qwenwork-*`）之前先读
- `docs/project/agents/kiro.md`：改 Kiro CLI / Kiro IDE / KiroCrew 集成（agent id `kiro-cli`、`kiro-desktop`、`kirocrew`，`agents/kiro*.js`、`hooks/kiro-*`、`hooks/kirocrew-*`）之前先读
- `docs/project/agents/zcode.md`：改 ZCode 集成（agent id `zcode`，`agents/zcode.js`、`hooks/zcode-*.js`）之前先读
- `docs/project/agents/qoder.md`：改 Qoder / Qoder CN 集成（agent id `qoder`，`agents/qoder.js`、`hooks/qoder-*.js`、`src/qoder-*.js`）之前先读
- `docs/project/agents/state-only-hooks.md`：改 WorkBuddy / Grok Build / OpenClaw / Antigravity CLI / TraeCode 集成（agent id `workbuddy`、`grok-build`、`openclaw`、`antigravity-cli`、`traecode`，`hooks/workbuddy-*.js`、`hooks/grok-*.js`、`hooks/openclaw-install.js`、`hooks/antigravity-*.js`、`hooks/traecode-*.js`）之前先读
- `docs/project/agents/minimax.md`：改 MiniMax Code 集成（agent id `minimax`，`agents/minimax.js`、`hooks/minimax-*.js`）之前先读
- `docs/project/agents/kimi-code.md`：改 Kimi Code 集成（agent id `kimi-cli`，`agents/kimi-cli.js`、`hooks/kimi-*.js`）之前先读

## Runtime Summary

- HTTP hook / plugin 主路径：`src/server.js` → `src/server-route-state.js` → `src/agent-runtime-main.js` → `src/state.js` → IPC；本地 JSONL monitor 直接进入 `agent-runtime-main`，不经过 HTTP server
- 权限主路径：`src/server-route-permission.js` → `src/permission.js`；本地 bubble、显式 permission automation 与可选 Telegram / 飞书 Lark 远程审批都可能产生真实决定
- 桌宠的渲染/输入双窗口由 `src/pet-window-runtime.js` 统一创建和定位；浮层排序与 topmost 行为在 `src/floating-window-runtime.js` / `src/topmost-runtime.js`
- `src/state.js` 生成的 session snapshot 是 Dashboard、HUD/Orbit 与可选通知/presence/mobile consumer 的共享合约，改字段必须检查所有消费者
- `src/integration-sync.js` 为已安装且启用的 agent 异步同步 hooks / plugins / extensions；Codex official hooks 为 primary，JSONL 轮询保留为 fallback
- Claude hook 恢复由 `src/claude-settings-watcher.js` 的目录 watcher + 低频只读巡检共同负责；repair 统一经过 `src/claude-hook-operations.js` 队列并复验，连续失败转 `manual-fix-required`。完整 gate、阈值与 source-missing 语义见 `docs/project/agent-runtime-architecture.md`
- `src/agent-gate.js` 控制各 agent 的安装意图、启用状态、权限气泡开关和 wait-for-input notification 子开关
- 设置系统主链路是 `src/prefs.js` → `src/settings-controller.js`（唯一写入者）→ `src/settings-store.js`；`settings-actions*` 负责校验和 pre-commit gates，`settings-effect-router.js` 负责 post-commit runtime effects 与广播
- 启动时还会尝试自动安装 VS Code / Cursor terminal-focus extension，并初始化 updater
- Remote SSH 通过 effective transport inspection 区分 ordinary parallel SSH 与 serialized transport；后者由 target-scoped coordinator 编排。远程部署只走 Settings，`scripts/remote-deploy.sh` 已 fail-fast 停用

## Core Files

更细的背景见 `docs/project/agent-runtime-architecture.md` 和 `docs/project/theme-state-ui.md`。

完整的文件职责表（`src/`、`agents/`、`hooks/` 各文件负责什么）在 `docs/project/core-files.md`。

## Constraints

只涉及某个具体 agent 的约束已挪到 `Read These Docs` 列出的 `docs/project/agents/*.md`，Remote SSH 细则在 `docs/project/remote-ssh.md`；改动对应集成前先读。

- `agents/registry.js` 的 capabilities 是权限、subagent、session-end 等路由/gate 的权威来源；不得另写名单代替 capability 判定。但 permission automation eligibility 由更窄的 `isKnownPermissionAgent()` 显式判定（`KNOWN_PERMISSION_AGENTS` + explicit opencode-family membership），不得从 `permissionApproval` 自动派生或合并回 registry capabilities
- 小结的指标能力例外地只认 `src/recap-metrics.js` 的显式逐 Agent 口径，不得从 registry capabilities 或标准化 event 名推导。只统计已通过 gate、Codex source/replay fence、subagent 与完成仲裁的 accepted activity；DND 继续记录且不切 coverage，suspend/退出/关闭记录才切。`null` 是不支持，绝不能渲染或汇总成 `0`
- 小结持久层固定为 `~/.clawd/recap-v1/` 下 14 个本地日的最小 HMAC 小票与 400 个本地日的 daily/coverage；不得落 prompt/回复/命令/工具内容、路径/项目、原始 event/session/profile/turn/tool ID，不得增加网络、导出或分享。首版不做 Token、金额、模型、推理强度、Skill、人的工作/编码时长、streak、峰值/最长项、排行榜或生产力评分
- permission automation（off / auto-tools / unattended）和 per-session grant 会在 bubble 渲染前产生真实 allow/answer。agent/family eligibility 是显式白名单；工具分类则因 mode/adapter 而异：auto-tools 对 Claude/Qwen 的未知 built-in fail closed，但其他已知 adapter 不都使用逐工具白名单，unattended 还会有意自动放行可作 Allow/Deny 的未知请求。新增 agent、工具或交互类型必须审查 policy + tests，不能从 `permissionApproval` 推导资格或笼统假设“未知请求都会 defer”
- Telegram / 飞书 Lark 与本地 bubble 是并行决策通道。远程通道超时、断连、未配置或发送失败不得产生远程决定，更不得转成 deny；有本地 bubble 时请求继续 pending，只有 remote-only 且所有可用 client 都无决定时，整体请求才 no-decision 并回到 agent 原生流程
- hook 脚本只允许依赖 Node 内置模块，以及同目录 `hooks/` 下、且登记在 `src/remote-ssh-deploy.js` 的 `HOOK_FILES` 部署清单中的纯 Node helper（如 `server-config.js` / `shared-process.js` / `json-utils.js` / `codex-originator.js` / `codex-subagent-fields.js` / `context-usage.js` / `state-payload-size.js` / `quota-bucket.js` / `claude-rate-limits.js` / `codex-rate-limits.js` / `antigravity-context-usage.js`）；manifest-consistency 测试强制检查依赖闭包，新增 helper 必须登记
- CJS hook 脚本需要稳定终端 PID 时，必须复用 `hooks/shared-process.js` 的 `createPidResolver()` 及其 lifecycle context；不要复制进程树 walk 或用 `process.ppid` 简化。`getStablePid()` 只是 opencode-family plugin 的内部 resolver
- 本地 HTTP 只监听 `127.0.0.1`：runtime 端口 → 23333–23337 → 服务端私有动态端口提示 → 系统分配端口；EACCES / EADDRINUSE 有界回退。`address().port` 是实际端口，动态端口必须成功写入 `~/.clawd/runtime.json` 才发布/同步。`local-server-port.json` 只作重启提示、退出保留；initServer 默认不读写它，仅 main.js 注入。客户端接受合法 runtime 端口，扫描仍只限五个 legacy 端口；Remote SSH identity/profile 固定端口约束不变。
- 范围外本地 HTTP 审批使用精确 `/permission/clawd-on-desk` 所有权标记（不是认证）；任意范围外普通 `/permission` 不归 Clawd 所有。远端 ingress 不接受此本地路径。独立 Linux home 的 WSL 无法发现 Windows 动态端口，Pair 提前明确报错；Windows Node interop 使用 Windows runtime 不受此发现限制。
- Mobile Preview 是独立的 LAN listener，候选范围为 `0.0.0.0:23334-23338`；它不写 `runtime.json`，不得把该范围误写成 hook / custom-agent HTTP ingress 范围
- 自定义 HTTP Agent 的 sender 必须读取 `~/.clawd/runtime.json`，不能把 23333 写死；注册不等于已连接。custom v1 只支持 `/state`，不支持 `/permission`
- 注册 Claude Code hook 必须 marker-scoped merge：只可更新/删除含 `clawd-hook.js` / `auto-start.js` marker 的 Clawd-owned entry，不得整体覆盖数组或改动无 marker 的用户 entry
- 禁用 agent 不应卸载 hooks / plugins / extensions：只停止对应 monitor、清理 session / bubble、让 HTTP hook 入口快速 fallback；重新启用未安装 agent 不触发本机 integration sync。卸载集成必须走 Settings Agent 页的 Uninstall / 对应 uninstall 命令，并同时清掉 `integrationInstalled`
- Windows NSIS release 必须产出明确架构的 x64 / ARM64 安装包：`win.artifactName` 保留 `${arch}`，`nsis.buildUniversalInstaller` 保持 `false`
- 每个 release target 只能保留一个匹配目标架构的 Koffi `koffi.node`；`afterPack` 只允许剪裁 `app.asar.unpacked` 的物理文件，禁止重写 `app.asar`，并必须通过完整 native inventory audit（唯一常设例外是 electron-builder 管理的 Windows ia32 `resources/elevate.exe`）
- 资源路径统一用 `path.join(__dirname, ...)`
- 需要编辑发布素材时，先复制到 `assets/source/` 再改，不要直接改工作素材来源不明的文件
- `assets/source/cloudling-pointer-bridge/` 是 Cloudling 指针桥素材的保留源文件目录；运行时逻辑已内联进主题 SVG，不要把这个 source 目录当临时文件清理
- 主题状态、sleep/DND、mini mode、状态映射的细节在 `docs/project/theme-state-ui.md`
- Settings 体系里，store 是唯一真相，controller 是唯一写入者；不要绕开 `settings-controller.js`

## Testing

- 本机验证 Clawd 改动优先 `npm start` 跑仓库版本：它与已安装版共用 `%APPDATA%\clawd-on-desk` 和单实例锁，必须先退出已安装实例；改过 `hooks/dsh-clawd-bridge` 还要 `node hooks/dsh-install.js --repair` 装出新 generation，并**重启 DeepSeek Harness 桌面版**（运行中的宿主不会热加载插件，只有重启后才跑新代码）
- 自动化测试使用 Node 内置 test runner：`npm test`
- `test/*.test.js` 覆盖核心 unit/contract、installer、route、UI/runtime 与 Remote SSH transport/coordinator/identity；部分 fixture 会启动 Node、shell 或 Git Bash 子进程，缺少依赖时可能 skip，不能把全套结果概括成纯逻辑或等价真机验证
- Remote SSH 真机矩阵与记录在 `scripts/manual/README.md`；Windows OpenSSH + Codespaces stdio 边界及 ordinary-host V15 release gate 不能从 unit tests 互相推断，无法执行时必须明确记录 pending / residual risk
- Windows Terminal 真机、GUI smoke 与清理必须假定多个 tab/window 共享进程：不得按 PID/进程名 `taskkill`、`Stop-Process` 或宽泛终止共享 WindowsTerminal、Codex、`cmd.exe`、`ssh.exe`、OpenConsole、conhost。共享测试终端优先在明确 test-owned session 内 `exit`；独立测试 carrier/window 只有 SID/profile、映像/命令行、OS start identity 与父链充分证明归属后才可受控结束，并单列为 controlled termination，不得扩大到共享终端或 SSH 树。无法证明 ownership 就保留现场并请用户手动关闭
- 当前开发环境是 Windows-first；macOS 特定路径无法在这里手动 QA，改到 mac 逻辑时要用 code-review-first 的方式说明行为变化和残余风险
- 涉及 Claude Code hook payload 的改动（尤其 `/permission`、`permission_suggestions`、`updatedPermissions`、elicitation 输入）至少用一次真实 Claude Code 验证；`curl` 自编 payload 不够
- 透明窗口、托盘、真实拖拽、跨平台前台聚焦等 Electron 行为仍以手动验证为主

## High-Risk Gotchas

只涉及某个具体 agent 的 gotcha 已挪到 `Read These Docs` 列出的 `docs/project/agents/*.md`（Codex、Kiro、OpenCode 等）；改动对应集成前先读。

- `src/pet-window-runtime.js` 的 `hitWin` 在 Windows 有原生 activation controller 时必须以 Electron `focusable:false` 创建，并只用 `src/win-hit-window-activation.js` 切换 `WS_EX_NOACTIVATE`；controller / Koffi 不可用时回退到旧的 `focusable:true` 构造以保住桌面点击与拖拽，但该降级不提供全屏防抢焦点保证。不得在运行时改回 `BrowserWindow.setFocusable(false)`，其 `Focus(false)` 副作用会打断前台全屏应用。Linux 保持 non-focusable；macOS 保持既有构造后 `setFocusable(false)` 路径
- Linux/X11 上桌宠 render window 是 sticky 窗口（#979），必须带 ICCCM `WM_HINTS` input=False（`src/linux-x11-input-hint.js`，在 `createRenderWindow()` 里写入）：否则它一旦获得焦点，mutter 会把它排到所有工作区 MRU 的最前面，之后每次切换工作区都把键盘焦点交给桌宠（#980）。不要改用构造参数 `focusable:false`，Chromium 会把它建成 override-redirect 窗口，z-order 与位置钳制都会变
- `miniTransitioning` 期间，所有窗口定位路径都必须先检查保护标志，否则 `setPosition()` 可能并发崩
- DND 会屏蔽 hook 事件并压住 bubble，但**不应替用户做权限决定**：opencode 走 silent drop 回到 TUI 提示，Claude Code / CodeBuddy 走断连回到内置聊天/终端确认，Codex official hook 走 no-decision `{}` 回到原生审批提示；Pi 是 state-only，不进入权限审批链路
- 隐藏桌宠（petHidden）≠ 免打扰：隐藏只收起宠物/HUD/update bubble/当时 pending 的权限气泡，**隐藏期间新到的权限请求仍照常弹气泡，这是有意设计、不要当 bug 修**；要静默权限气泡走 DND（见上条）。详见 `docs/project/theme-state-ui.md` State Machine 节
- update bubble 跟随桌宠时要同时避让 Session HUD 和 permission stack；permission bubble 增删、测高、deny-and-focus 后都要触发 update bubble 重排
- `mini-working` 是可选主题能力，缺失时必须优雅降级
- `contextMenuOwner` 必须保留 `parent: win`；配合 `closable:false` 才不会把退出流程卡死
- Windows 前台窗口锁与 process-query 路径依赖 ALT trick + `koffi` FFI；同一 Koffi registry 的 named structs/bindings 必须复用既有缓存，不要重复注册，相关回归通常不是单点逻辑 bug
- `~/.claude/settings.json` 的 hook 恢复 watcher 必须盯目录而不是文件；原子替换会让文件级 watch 在 Windows 上静默失效
- Claude watcher 必须同时受 `manageClaudeHooksAutomatically`、`claude-code.integrationInstalled` 和 `claude-code.enabled` 保护；不要让未安装或禁用 Claude Code 后的 watcher 重新写回 hooks
- 所有进程内对 `~/.claude/settings.json` 的 mutation（启动 reconcile、watcher 自动恢复、周期健康自愈、Settings Install/Enable、Doctor Fix、auto-start 开关、卸载、About 清理）必须经过 `src/claude-hook-operations.js` 的 server-owned 队列；不要绕开队列直接 `require("../hooks/install.js")` 写文件，否则会与其他来源的写入竞态
- 周期健康巡检（`src/claude-settings-watcher.js`）只读判断用 `src/claude-hook-health.js`；同一 repair signature 连续 3 次修复+复验失败后必须停在 `manual-fix-required`，不再自动 mutation，只保留 5 分钟只读复查；suspicious-shrink 通知同一持续问题只弹一次，不要每轮重复
- WSL hook 的 Linux PID 不能当作 Windows 本机 PID：服务端剥离进程/终端聚焦字段，带 WSL 粘性标记的会话跳过 PID 退出清理，只按状态和空闲超时清理；`sessionStaleMs=0` 不按年龄移除。WSL per-session 自动化身份的 agentPid 是单独例外，见 `docs/project/agent-runtime-architecture.md`。
- “自动放行前，危险命令先问我”默认关闭，只能让原本自动允许的请求等待人工决定，不能自行批准或拒绝；危险标签只是提示。heredoc 正文含奇数单引号、`(#1021)`、未配对反引号或双引号时可能误判 `scan-error` 并等待人工批准，见已知限制；唯一例外是 git commit / gh 消息位置上的 `"$(cat <<'EOF' …)"`（引号定界符、裸 `cat`），由 `src/bubble-format.js` 的 `messageHeredocView` 识别。
- `src/renderer.js` 里给 `<img>` SVG 追加的 `?_t=` cache-bust query 不能删；Chromium 会复用同 URL SVG 的动画时间线，一次性动画会停在末帧
- Windows 不要把完整主题配置塞进 renderer 进程命令行（命令行上限约 32,767 字符）；使用 `src/renderer-config-channel.js` 的同步 IPC，在创建窗口前设置，并在每次运行时 push 配置前也先 set

## Do Not Revisit

Language 子菜单底部截断是 Electron 透明窗口 + Windows DWM 的底层兼容问题。不要再尝试通过切换 `alwaysOnTop`、透明窗策略或 JS 菜单布局修它。

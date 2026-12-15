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
- `docs/guides/state-mapping.md`：状态 → 动画权威表
- `docs/guides/guide-theme-creation.md`：主题作者指南
- `docs/guides/setup-guide.md`：安装、远程 SSH、各 agent 接入
- `docs/guides/custom-agent-http.md`：自定义 HTTP Agent 的 state-only 接入合约和动态端口发现
- `docs/guides/known-limitations.md`：用户向已知限制
- `docs/guides/recap.md`：本地小结的指标口径、coverage、时区/DST、隐私存储与产品红线
- `docs/guides/codex-wsl-clarification.md`：Codex / WSL 路径与 Node 说明
- `docs/guides/guide-remote-ssh.md`：Remote SSH 用户流程、Codespaces 单会话 transport 与共享主机边界
- `docs/guides/telegram-approval.md` / `docs/guides/feishu-lark-remote-approval.md`：远程审批设置与失败回退语义
- `docs/guides/external-session-api.md`：脚本/小屏设备独立 WS 协议、能力开关、快照/增量与审批回退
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
- External API 是独立 listener（默认关闭、回环 `23339`）；具名客户端的 state/focus/approve/answer/plan/trust/pet 授权与各自全局开关取交集，新能力默认关闭，旧 token 不自动获得 answer/plan/trust/pet。v2 凭据只存 hash，创建/重发时由主进程复制 token；状态、客户端列表、设置广播和日志不含 token/hash。状态按 Dashboard 白名单投影，控制只接受 canonical session ID / owner request ID；Mobile 凭据不能用于此接口。
- 小屏桌宠是独立按需消费端：只订阅 displayed-visual owner 的已确认 visual，不重算 state/tier、不建主机渲染窗口、不串流截图。仅看板、开关关闭或无人订阅时不得读取主题、扫描/哈希素材、启动 worker 或帧定时器。最后一个订阅退出必须撤监听、终止准备 worker、清空主机 LRU。素材通过 Bearer header + 现存授权订阅读取，权限校验必须先于 ETag/304；theme epoch 变化立即失效旧素材。外部 SVG 与 built-in SVG 都消毒后在小屏 img 中运行，只内联白名单 PNG/WebP 依赖，不分发原始脚本、文件路径或目录。详细协议/边界见 `docs/guides/external-session-api.md`。
- 外部 WS 的字节上限不能代替 JSON 嵌套上限：JSON.parse 能接受约 20 KiB 的深层数组，但紧接着的 JSON.stringify 指纹会抛出未捕获 RangeError。所有消息在认证/指纹之前以非递归遍历限制 object/array 深度，指纹仍需局部异常保护；回归必须从只读客户端发送深层合法 JSON，并确认其他连接和主进程继续工作。
- 不同客户端的投影与 seq 必须独立：无对应交互权限的客户端不收到正文/request ID，隐藏更新不能造成序号缺口。remote-only 是否仍有 reviewer 按当前请求 action 所需 scope 判定；只有 answer 的客户端不能保活普通审批，只有 approve 的客户端不能保活答题。必须覆盖“单独撤销一人 → 另一人仍能决定”及“最后一个兼容 reviewer 退出 → no-decision，旁观连接仍在线”。
- External API 的 question/plan/trust 必须由 route-owned interaction.capabilities 和既有 adapter/source gate 授权。选项按 index 映射回原始标签；含控制字符/双向格式标记或无效 Unicode 的标签在外部投影会变形、甚至与另一选项同名，必须阻止外部答题而保留原生通道。wire question key 包括 `__proto__` 时，普通赋值会丢失答案；答案映射要用自有数据属性，回归必须检查真实 HTTP allow 的 updatedInput 中每个原始键都存在。
- 计划正文只能来自具名 plan 字段，不能把含路径/权限的通用本地 detail 当网络预览。plan route 原本不进入 Telegram/飞书 remote approval，新增外部观察需在自动化之后走独立 seam；观察失败不得消费或中断桌面请求。验证同时覆盖完整原始 updatedInput、反馈 deny/message、截断提示和不支持来源的 native fallback。
- 会话信任必须两步确认，绑定当前 request、client、connection 和旧 grantId，过期/断连/权限撤回/旧版本冲突都不得建 grant；提交复用 coordinator 的 CAS/sweep，不自行扩充 automation eligibility。仅公开当前客户端创建的 grant 的外部 ID；撤销用显式 Off，注册客户端撤销或 trust 权限撤回只收紧它创建的 grant，不能清掉其他来源的授权。必须验证取消不放行、已有同等授权不夺取所有权及生命周期撤销。
- External API 的晚订阅必须把新客户端的 waiter 加入原请求的 remote settlement 集合；仅补发卡片不足以维持 remote-only 请求。验证顺序为“其他通道先持有请求 → 外部客户端晚连 → 其他通道无决定结束 → 外部决定成功”；未登记 waiter 会造成卡片刚出现就被原生回退撤下，不能只用新请求/同时连接测试代替。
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
- Settings 的 `buildNumberInputRow` 返回包含 `row/input/syncFromSnapshot` 的 handle，只有 `handle.row` 可传给 DOM group 或 description helper。把 handle 当行会在真实 renderer 报 `row.querySelector is not a function`，即使语法和 IPC 测试都通过；新增控件必须用实际 Settings helper 做 Electron 渲染验收。
- Settings 的共用按钮带作者级 display 样式，UA 的 `[hidden]` 不能覆盖它；编辑态的取消按钮必须有局部 `button[hidden]{display:none}`。验收同时检查创建态取消按钮不可见、编辑态可见，以及取消后表单恢复默认权限，不能仅确认 hidden 属性。

## Testing

- 本机验证 Clawd 改动优先 `npm start` 跑仓库版本：它与已安装版共用 `%APPDATA%\clawd-on-desk` 和单实例锁，必须先退出已安装实例；改过 `hooks/dsh-clawd-bridge` 还要 `node hooks/dsh-install.js --repair` 装出新 generation，并**重启 DeepSeek Harness 桌面版**（运行中的宿主不会热加载插件，只有重启后才跑新代码）
- 自动化测试使用 Node 内置 test runner：`npm test`
- `test/*.test.js` 覆盖核心 unit/contract、installer、route、UI/runtime 与 Remote SSH transport/coordinator/identity；部分 fixture 会启动 Node、shell 或 Git Bash 子进程，缺少依赖时可能 skip，不能把全套结果概括成纯逻辑或等价真机验证
- Remote SSH 真机矩阵与记录在 `scripts/manual/README.md`；Windows OpenSSH + Codespaces stdio 边界及 ordinary-host V15 release gate 不能从 unit tests 互相推断，无法执行时必须明确记录 pending / residual risk
- Windows Terminal 真机、GUI smoke 与清理必须假定多个 tab/window 共享进程：不得按 PID/进程名 `taskkill`、`Stop-Process` 或宽泛终止 WindowsTerminal、Codex、`cmd.exe`、`ssh.exe`、OpenConsole、conhost。测试终端只能在明确 test-owned session 内 `exit`；无法证明 ownership 就保留现场并请用户手动关闭
- 当前开发环境是 Windows-first；macOS 特定路径无法在这里手动 QA，改到 mac 逻辑时要用 code-review-first 的方式说明行为变化和残余风险
- 涉及 Claude Code hook payload 的改动（尤其 `/permission`、`permission_suggestions`、`updatedPermissions`、elicitation 输入）至少用一次真实 Claude Code 验证；`curl` 自编 payload 不够
- 验证 remote-only 审批时必须通过实际 `getBubblePolicy("permission").enabled=false` 关闭桌面通道，并断言 pending entry 的 `remoteOnly===true`；给测试 context 添加同名 `arePermissionBubblesEnabled` 方法不会改变路由的私有 helper，不能作为该分支的覆盖证据。
- 透明窗口、托盘、真实拖拽、跨平台前台聚焦等 Electron 行为仍以手动验证为主
- Electron fixture 的等待表达式应返回 Boolean/标量；executeJavaScript 返回 DOM element 会因 IPC 无法克隆报错，不是目标 UI 失败。外部答题/反馈表单还要通过无关 snapshot 更新验证输入值、焦点和 selection range 均保持，且请求撤下或权限撤回后清理草稿；静态截图不能替代这些交互检查。
- 小屏图片 naturalWidth/complete 必须在本次 player 状态为 ready、且对应目标 theme/asset 已装入时检查；旧 img.complete=true 可以让截图误收加载占位。宽屏/小屏必须核对变换后完整图像的 bbox 在 viewport 内，单设 max-height 不会按 aspect ratio 同步缩小宽度，放大与锚点/offset 还会造成额外裁切。真实 APNG/SVG/strip 播放用间隔帧像素差证明，暂停用稳定帧+已退订+零主机缓存证明；关闭/仅看板/播放三态要记录渲染进程数量和准备计数，不把短时 CPU 采样当全平台功耗保证。
- 小屏地址输入、Bearer CORS 和页面 connect-src 必须同时覆盖选定 WS 对应的 HTTP(S) 素材 origin；“已认证/已订阅”不能证明跨 origin 图片可显示，回归用两个真实 listener + 浏览器实际图片加载。临时素材 GET 失败时主机相同 visual 去重不会再补发，因此只能在幂等图片 GET 层做有界重试，并验证永久拒绝不重试、新 visual/暂停/隐藏/撤权取消 timer 和在途读取；不得重播控制命令或新增无人使用时的定时任务。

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

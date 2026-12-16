# CodeBuddy

This document holds the CodeBuddy integration constraints that were previously embedded in the root `AGENTS.md`.

## Constraints

- CodeBuddy PermissionRequest hook 的所有权只认本机 managed URL 或 marker `clawd-on-desk.permission.v1`；纯 `name:"clawd"` 不能触发改写/删除。裸 CLI 和 WSL 默认 preserve，Settings/startup/repair 必须显式传 local/custom permission target
- CodeBuddy 的 HTTP PermissionRequest 请求体没有 `agent_id`。指向 Clawd managed URL 的权限 hook 必须带 `X-Clawd-Agent-Id: codebuddy` 头（自定义 URL 不加），服务端只在 body 没有 `agent_id` / `hook_source` / subagent 标记时读取它，且只接受注册表里 `httpHook` agent；缺头时仍回落 `claude-code`。不要改成 URL query，remote ingress 要求 query 只有 `nonce`
- CodeBuddy 安装器写 `settings.json` 时必须保留原文件权限（0600 不能变 0644），并通过 realpath 写入软链接目标，不能把 dotfiles 软链接替换成普通文件。安装与部署回读统一用 `json-utils.readJsonFile` 处理 UTF-8 BOM；幂等安装可能不重写文件，不能假定回读时 BOM 已消失
- CodeBuddy IDE 会话（hook payload `client: "CodeBuddyIDE"`）在 macOS / Windows 本机返回 `codebuddy-ide` 目标；点击时按会话记录的进程链核验正在运行的 CodeBuddy（macOS bundle 或 Windows 安装目录下的 `resources\app\product.json`），支持 `/conversation/open` 的构建用深链跳到对话。macOS 否则激活该 bundle；Windows 没有单独的应用激活，直接走既有的按 PID 窗口聚焦；都失败退回终端聚焦。Windows 可从 harness 路径向上定位安装目录；harness 退出而 sourcePid 存活时按会话超时退场，不立即删。Remote SSH 的 IDE 会话允许按 rawSessionId 跳回本机窗口：只在 macOS / Windows 枚举当前运行的本机 CodeBuddy 并验证 product/深链，要求唯一可用版本，不查询任何远端 PID，也不在失败时退回终端。Linux、WSL 和远程 CLI 走原有路径；Telegram 直发对 IDE 会话退回剪贴板
- CodeBuddy 中途接入的工具事件用 hooks/codebuddy-session-title.js 从同 session 的 transcript 首条用户输入补标题；只读配置 projects 内的真实文件，session ID 与文件名/记录一致，跳过系统前置块/工具结果/内部记录，沿用首行密钥过滤，最多扫描 256 KiB。CLI 的 /model 等本地命令也写成 user 记录，必须跳过 command-name / local-command-stdout / local-command-stderr 包装；不能泛化为跳过所有斜杠输入（可能是技能调用）。派生标题不落盘，不上传 transcript；不能在本机读取远端路径或拿目录名冒充用户输入
- CodeBuddy 启动/认证 Notification 可能没有 session_id；hook 与 /state ingress 都必须在没有 ID、default 占位 ID 时忽略，不能建立 codebuddy:default 幽灵卡片。真实 CLI 对话与 IDE 对话按各自 raw ID 保留，不合并
- CodeBuddy 的 Dashboard/HUD 卡片按服务端首次观察时间 firstSeenAt 排序，后续 prompt/tool/Stop/Notification 不改这个时间；updatedAt 仍驱动活动显示、过期和“最近会话”摘要，不能为了稳定排序停止更新时间。其他 agent 的活动排序与菜单优先级保持既有规则
- SessionEnd 要清理同 canonical session、同 agent 的全部阻塞审批（普通工具、计划、提问），而非只清理决策交互；主会话结束覆盖所有子代理，子代理结束只清自身。统一 no-decision + agent_gone/decided:false，CodeBuddy/Claude 用断开 HTTP 连接回原生流程，不能生成 allow/deny。用真实 HTTP router/permission owner 验证请求立即释放，并检查跨 profile/agent/子代理隔离和迟到点击失效
- CodeBuddy 标题读取发现首条真实用户输入但密钥过滤拒绝时，不能把它当作“文件里没有首问”再取当前后续提问；有 sessionId/session_id 的 transcript 记录即使值为空也须严格匹配。路径 realpath 校验后 open 使用 no-follow 并核对 descriptor 的 dev/ino，阻止原子替换或软链接竞态读到目录外文件；这些失败只影响标题回退，不阻塞 hook 的合法输出
- 旧 CodeBuddy hook 可能已把 command-name/local-command-stdout 等包装认作 prompt 标题，first-wins 会让它在升级后继续残留。状态机只更正 sessionTitleFromPrompt=true 的这类包装标题，并忽略新到的包装 prompt；有效首问与正式标题仍遵循既有规则，更正不重置 firstSeenAt。安装本机 app 不会升级远端 hook，真机验收必须通过 Settings 的部署 / 修复 Hook 后核对远端文件，再检查已在运行的 CLI/IDE 会话

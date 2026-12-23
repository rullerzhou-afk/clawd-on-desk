# CodeBuddy

This document holds the CodeBuddy integration constraints that were previously embedded in the root `AGENTS.md`.

## Native interactions

- Claude Code / CodeBuddy 的普通阻塞式审批走 `POST /permission` HTTP hook；CodeBuddy managed local HTTP entry 用 `X-Clawd-Agent-Id` 路由缺 agent_id 的 body，不是认证。普通状态走 command hook；CodeBuddy command hook stdout 始终 `{}`，原生答题/计划/IDE 工具决定由独立 bounded worker 走本机 `/codebuddy/interaction`，不能用 PermissionRequest 名称猜原生协议。
- CodeBuddy 原生决定必须绑定精确 session/client/transcript/generation/tool，提交与计划反馈发送前重查 request-bound token 和实时 gate。CLI replay 与 writerOccupied 不证明 pending；IDE 只从已核实共同 App 祖先的 endpoints 查精确 SID，不能按 cwd/标题选。CLI 计划拒绝会丢弃旧 turn steer buffer，必须等拒绝落盘后经 live-session reply 单次发送；IDE 等同一 subscribed turn settled 后单次 prompt/submit。Notification hook 不得长等待，否则宿主无法完成拒绝持久化。
- IDE attach reply 与通知可在同一 socket read 内先于 await continuation 被解析。每个 connection 的早到 state 必须按精确 SID/subscription 有界保存并用最新值覆盖 snapshot（含已解决/取消/新 turn）；state/messages 两类通知只取有效 state 对象，不保留消息正文。放弃/断开/attach 失败与退出清缓存，超限取消而非退回旧 pending；真实 socket 同 write 回归与溢出控制分别验证，超大 write 不保证同 read。
- CodeBuddy native worker 在所有平台保持 `detached:true`，并保留自身有界 deadline、会话/PID/gate 清理。Windows 实测非 detached worker 在 command hook 退出后未能继续到 live RPC；只改 detached 后完成真实答题及后续模型回传。不要因 Windows 不展示新控制台就关闭 detached，也不要把观察到的生命周期失败写成未经验证的 Job Object 根因。
- IDE SessionStart 可用真实 fresh PID 链启动 native worker，UserPromptSubmit 仍 cache-only，不得为首次 prompt 新增进程快照。Start/prompt 按同一 client/SID/transcript/generation 在标准 runtime owner 的 PID/start/port namespace 竞争 claim，只能启动一个 worker；role transition 和 ready ACK 要分别验身份。死/坏/半发布 claim、孤立 ready 不自动回收重试同回合；新 generation/runtime 使用新 namespace。对应 helper 属于远端部署依赖闭包，但不开放 Remote SSH/WSL 原生决定。
- Windows b1a-authoritative 的 IDE worker 元数据只能从同次已应用的 /state 权威响应交接，hook 不补 fresh walk/PowerShell，也不回写 cache/body。专属有界 header 绑定随机 nonce、完整 session/client/transcript/generation/event、hook PID 与 runtime owner/port/instance；server 只复用已有一次 FFI 结果，canonical 与结果必须一致。真实 resolver 的 ancestry 不含 hook PID，只有 handoff chain 可 prepend；保留 canonical 原链。FFI FILETIME 必须用 BigInt 转到 .NET ticks，authority 在 claims 既有批查询核出生和原 runtime，坏/缺/旧/跨实例结果保持原生。
- POSIX 标准 runtime publisher 不会 chmod 已存在的父目录；worker claims 必须兼容当前用户所有、非 symlink 且 group/other 不可写的旧 0755 runtime home。新 claim root/namespace/reservation 仍严格 0700，不得为升级兼容改用户父目录权限；验证要同时覆盖旧目录与新私有目录，不能只用新 QA home。
- Dashboard 与工具卡的信任二次确认必须绑定确认前的 CodeBuddy PID/sourcePID/client/rawSID/profile/transcript 和当次生命周期。等待确认时重启/替换进程/结束/删除会话立即使旧 guard 失效，即使无旧 grant 或同 PID/SID 重建（ABA）也不可授新 authority。所有 CodeBuddy 删除入口（隐藏、容量淘汰、清空、SessionEnd/stale）经同一删除 owner 撤权；普通工具事件重建对象或精确重复 IDE Start不算新生命周期。只保有界 in-flight guards，取消/异常/返回要释放，显式更严格记录仍由 grant-ID CAS 保护。
- CodeBuddy 普通 tool/Stop 事件可以省略 client/transcript/PID；route 只按原 wire 的 Object.hasOwn 区分省略与显式空/坏值，再从同一已验证本机活 canonical 身份合并重评估，保持 off/auto-tools 与待确认警告。Windows 权威模式还必须有本次有效请求及成功 FFI，失败不能借旧 PID。原始 remote/WSL/headless 标记不能因 normalize 丢失而升级；显式身份变化与真实生命周期仍撤权。IDE 计划拒绝与反馈送达是两个阶段：feedback 块入口清 accepted，只有非空 requestId 且 queued=false 的提交响应恢复；RPC 错误/超时/断连报 unknown，不重发。
- IDE 反馈的第二次授权也是 await 边界：返回后必须立即重查同一 owner turn、连接未断、idle/completed、无 inflight 和无任何问题/审批，再无额外 await 地发 prompt/submit。授权期间新回合或同回合恢复/未决状态不能接收旧计划反馈；真实 socket 延迟授权回归应覆盖这些变化。
- CLI 反馈在 /live 与授权返回后必须重新读一次有界 transcript，并要求最后一条精确 SID 用户消息的 generation 仍属原回合；该次读也用于回执 baseline。读失败、空尾窗、缺用户/缺 generation 都不发送，不能用 readRecords() || [] 或旧拒绝结果当 fallback。校验到 session-only reply 之间不新增 await；这只封已落盘的本地竞态，不证明上游提供原子 generation 提交。
- CodeBuddy 已提交卡片由 native receipt/timeout 收尾，不得进入旧 generic singleton/exact lifecycle sweep；同 turn PostToolUse/Stop 等待 receipt，新 prompt/start/end 或身份/gate 变化撤权。旧 turn terminal event 不撤新卡。问题/计划始终人工，session trust 只放普通工具，精确活 PID 消费前重查；IDE worker 退出即撤 trust，即使旧会话行按原 timeout 保留。Remote SSH/WSL/未知协议版本保持原生；Windows/Linux native 真机验收不可由 macOS 或 unit 结果推断。支持矩阵和 smoke 见专门指南。
- CodeBuddy 原生送达超时使用独立 nativeReceiptTimer；generic permission auto-close 政策刷新不得取消/延长该 deadline，也不得给 Sending/Unconfirmed 原生普通工具卡另设关闭计时。成功/未知回执、deadline 和实际 pending detach 分别清理原生 timer；过期后变只读并拒绝 commit check。原生计划只有显式 plan-feedback 的当次来源可携用户文本，窗口关闭/普通 deny/诊断信息不能变成反馈 prompt，禁止在 entry 留永久反馈标记。
- CodeBuddy generation 不同本身不证明事件过期：漏掉 UserPromptSubmit 后，首次收到的新回合 Stop 仍是真实完成。只阻挡本会话有界历史已确认被后继回合替代的 generation；精确同 SID/client/transcript/generation/活 PID 的重复 IDE SessionStart 保留原生卡、待确认 receipt 和退役历史，重建身份/new generation/SessionEnd 仍撤权。测试必须覆盖重复 Start、漏 prompt 的新 Stop 和退役回合 late Start/Stop，不能用“所有不等于当前回合的事件都丢弃”保护。
- 会话自动化记录分两个方向处理：身份变化或进程退出但会话行还在（lifecycle 回调带 `sessionRetained: true`）时撤 auto-tools/unattended，保留用户明确选的 off；单次缺字段的审批只影响它自己，不能把会话行改成不可信，否则之后真正的身份丢失看不出变化、旧授权不会撤；会话行真正删除时两者都清。off 被清掉等于在全局 unattended 下替用户放宽，不能为了统一又合并成一条清除路径。
- `DeferExecuteTool` 是包装，自动化和提醒必须按 `unwrapDeferredTool` 拆出的真实工具名判断；缺参数、嵌套或读不出名字按 UNKNOWN 留给人。卡片仍展示原请求。
- 已 attach 的 IDE worker 每 5 秒用 `interaction_gate` 问一次本机路由，只有带 Clawd 标头的 204 才退出；请求失败、非 Clawd 响应不算关闭。gate 不建卡、不带工具内容。
- transcript 与 CodeBuddy 写入并发时会读到半行或变化的大小，只对这类内容问题有界重试；文件身份校验失败直接拒绝，不重读。仍读不到时返回 `undefined`，和「没有这个调用」的 `null` 分开：CLI 卡最多容忍连续 5 次轮询，已作选择的报 unknown，不能报 resolved-elsewhere。IDE 因读不到而撤回的卡，只有 Clawd 还没作决定时才能再次弹出；否则用户交还 CodeBuddy 后会被重新自动放行。
- 识别 CodeBuddy 应用看 `product.json`，不看 macOS 包名：5.1.0 起应用叫 `WorkBuddy Code.app` / `WorkBuddy Code.exe`，内部仍是 CodeBuddy。Windows 还要先过文件名：`codebuddy*.exe` 或精确的 `workbuddy code.exe`。`WorkBuddy.app` / `WorkBuddy.exe` 是另一个产品，不能放进来，所以别写成 `workbuddy*`。hook 与 `src/server-windows-process-metadata.js` 的进程名单要一起改；启动恢复名单不收只属于 IDE 的 `WorkBuddy Code.exe`。
- Windows 5.1.0 的 `agent-harness.exe` 上面多一层启动器：主程序 → 同一个 exe 跑 `agent-harness.js` → `agent-harness.exe`；macOS 和旧版 Windows 是主程序直接带 harness。`findIdeEndpoints` 遇到上一层是同一个 exe 时只再跨一步，聊天 worker 挂在主程序下面，不在启动器下面。
- 授权返回后必须重新核对原生选项和 transcript（含计划正文，超过 64 KiB 不显示的也要比）再提交。普通工具批准以「该 requestId 离开仍在运行的同一回合」为送达，不能等工具跑完；自动放行后送达不明要补一张只读卡，并清掉 automationEligibility，否则会被再次自动放行吞掉。已提交待回执的卡不占全局快捷键。

## Native testing

- CodeBuddy 跨平台验收按 CLI/IDE、hook runtime 和显示会话分别记录；Windows 私有 runtime 必须由真实 server owner 发布，Session 0/ConPTY 协议通过不等于交互桌面 UI 通过。Linux CLI/Electron 已实测，但旧官方 IDE 缺 reviewed bridge、未完成私有 auth 和未建真实 owner 的 focus 探针都不得计作 IDE/导航通过。具体版本与证据只写专门记录，不从应用显示版本推断 hook runtime。
- 用源码 archive 验证时，repository asset audit 需要真实 Git tree/index 元数据；缺 `.git` 的失败与 native 功能分开。Linux Hermes 测试会读取本机现存 remote identity 而 latch secure mode，模拟本机 PID/端口断言可因此失败；只在私有测试环境隔离身份路径并做同机基线对照，不修改用户 identity。全局隔离 env 也可能进入 Codex/Copilot exact command 字符串，必须逐项报告，不能把环境修订后的全量宣称零失败。
- Session trust 的验收必须经过真实 permission owner：一张卡、一次确认、两条实际工具结果，第二工具不再询问。纯 Node 的记录型 showPermissionBubble fixture 不运行渲染前自动化关口，第二次 equivalent 决定不能证明自动放行。
- 已登录标准 profile 的真实模型 QA 需要明确授权，使用新的测试 SID 和有界只读请求，并与确定性原生交互矩阵分列。导航可以用明确标注、独立核实的 live ancestry fallbackEntry，但不得补写 canonical PID 或冒充原 hook 的完整进程链；首个缺元数据/失败报告保留，URL 接受后还需核对精确会话与实际选中 UI。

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

# Agent Runtime Architecture

This document holds the deeper runtime and integration notes that were previously in the root `AGENTS.md`.

## Local HTTP port lifecycle

The local listener uses runtime → legacy 23333–23337 → saved dynamic hint →
`listen(0, "127.0.0.1")`, retrying EADDRINUSE and EACCES with a bounded candidate
list. `server.address().port` is authoritative. An out-of-range listener must
publish runtime successfully before becoming active or scheduling integration
sync; a publication failure closes it. A legacy listener retains the existing
runtime-write warning because legacy discovery can still find it. Doctor keeps
bounded bind diagnostics and distinguishes runtime publication failures.

`src/local-server-port-hint.js` preserves only the last published dynamic port
across normal exit. It is not a live identity and clients/installers never read
it. Only main.js injects its IO into server.js; test servers default to no hint
IO. The server getter supplies a dynamic port only while its own listener is
active. Standalone HTTP-hook installers require a live runtime owner before
using an out-of-range port. CodeBuddy sync passes the live listener explicitly.

Native clients accept canonical 1–65535 runtime ports, with `app` validation;
legacy scanning remains five ports. Cached plugin delivery rereads runtime in
the same request after a cache miss. OpenCode's owner-only/live-owner permission
and question targets stay strict, and Hermes secure mode stays pinned to its
remote identity. Remote SSH identities and profiles still use the five-port
allowlist, independently of local listener ports.

Dynamic Claude/CodeBuddy HTTP hooks use the exact local ownership path
`/permission/clawd-on-desk`. Install/uninstall classifiers match the raw URL;
plain third-party dynamic `/permission` URLs remain foreign. The new local route
shares the existing browser transport guard and permission handler. Remote
ingress rejects it even with a valid nonce. This marker does not authenticate
local callers. See known limitations for CLI snapshots, WSL separate homes,
manual tunnels, mixed versions and the independent Mobile Preview listener.

Claude's live tool/model phase additionally uses `PostToolBatch` on the conservative
2.1.280+ baseline. The hook sends only bounded tool IDs and `prompt_id`, omitting
inputs, responses and process probes. `src/claude-tool-phase.js` keeps a bounded
in-memory main-session ledger; `/state` observes it before permission cleanup and
passes its internal decision to `state.js` without consuming the event twice.
Direct state callers use the same arbiter before completion timers, recap and
session mutation. Only the batch hint is rejected wholesale. A non-retired
prompt id on an ordinary tool hook can establish a queued turn without Submit
when no turn is open. An unseen id while a turn is open disables batch inference
without retiring the current prompt, so its own Stop still completes normally;
multiple Submit messages under one id retain normal message handling and the
existing tool evidence. Fresh identified tools after Stop reopen a continuation,
while SessionEnd always disposes the session independently of prompt identity.
Proven retired hooks and settled success tails can annotate existing title/model/
context metadata without changing phase or liveness. Their exact permission
matches still clean up; retired events cannot use singleton or plan fallbacks
against a newer request. A current failure racing behind its batch preserves the
logical model phase while playing the normal error cue, then resumes thinking.
Missing correlation keeps the legacy mapping. A batch cannot
replace pending approvals or live subagent cues, and its recovery/history
classification is intentionally empty so a delayed phase hint never reopens a
durable record. This does not add durable fencing to existing Pre/Post writers.
An early batch can overtake fast tool hooks because it skips PID discovery.
The ledger retains bounded whole-batch evidence and waits for ordinary
correlated evidence for every named tool before returning to thinking. Late
tails then preserve that phase and cannot block later batches; terminal and
prompt boundaries clear the retained evidence. AskUserQuestion's transcript
completion probe survives an accepted batch and may settle its thinking phase
when Stop is missing; fresh tools, prompts and terminal events still cancel it.
Closed turns may retain bounded batches for an unseen queued prompt without
adopting it; only an ordinary exact-prompt callback opens that turn. Delayed
settlement rechecks approval/DND/headless gates. A result may release only its
own exact tool approval; other requests still block the thinking hint. Settled
tools retain a first-Pre marker for recap-only accounting, and synthetic
SubagentStart still updates collaboration lifecycle. Failure resume keeps live
subagent activity above thinking. Queue evidence is cleared on terminal/new
prompt boundaries and shares the existing tool and prompt capacity bounds.
After a confirmed native child ends, already-settled synthetic tool-start hints
cannot recreate an anonymous collaboration lane. This is a conservative bound
on older hints, not a guessed tool-to-child identity; unknown/duplicate child
Stops do not qualify, and fresh identified starts remain authoritative. A
bounded exact-prompt/tool tombstone may admit a first delayed Pre solely to
recap accounting after a terminal. It never reopens the row, refreshes activity,
replays completion or applies singleton/plan permission cleanup. Retirement
eviction drops the accounting exception with the corresponding tool tombstone.
A result that beats its own Pre is recorded as unsettled work for the turn:
its own batch can settle it and earlier batches cannot cross it. This ordering
alone no longer makes the whole turn unconfirmable; thinking still requires a
correlated batch and the existing gates.

## Data Flow

本机 Windows 在 Claude Code ≥ 2.1.160、Node 为绝对 `.exe` 路径，且 `GROK_HOME` 与 `~/.grok` 均不存在时，状态与 auto-start hook 使用 `command + args` exec form 直启 Node，省去每事件的 PowerShell 启动。Grok 1.0.30 读取这份配置时丢掉 args，因此发现 Grok 目录就保留或写回 #147 的 PowerShell 写法；版本未知时沿用已有 exec，否则保留旧写法，已知旧版本回退 PowerShell。

门槛看可探测的 CLI 版本；Windows 已实测桌面端自带的 2.1.160、VS Code 自带的 2.1.276 / 2.1.296，以及 2.1.289，exec form 均送达全部触发事件（文档中 args 从 2.1.139 起支持）。Cursor 3.19 导入 Claude hook 时只取 command、丢掉 args，失败不拦操作；Cursor 事件走 Clawd 自己的 Cursor hook，`cursor-agent` 默认未启用。

macOS/Linux、Remote SSH、WSL 保持原写法。exec form 归属只认 `args[0]` 的精确脚本文件名，同步/卸载、watcher 与 Doctor 共用读取规则。Claude stdin 的本地兜底上限为 4.5 秒，正常读取在 EOF 立即结束；其他 agent 的共享默认等待不变。async hook 进入后台后不受 timeout 限制，SessionStart 的 stdin 计时从同步进程快照之后开始；缓存未命中时，Windows 进程快照仍可能启动隐藏的 PowerShell。没有终端祖先的宿主（如桌面端）中，PowerShell 写法的 `source_pid` 是已退出的 wrapper，PID 缓存每个事件都失效、需重新快照；exec form 的 `source_pid` 稳定、缓存可命中，实测送达约 890 ms → 85 ms。

```text
Claude Code 状态同步（command hook，非阻塞）：
  Claude Code 触发事件
    → hooks/clawd-hook.js（零依赖 Node 脚本，stdin 读 JSON 取 session_id + source_pid）
    → HTTP POST 127.0.0.1:23333/state { state, session_id, event, source_pid, cwd }
    → src/server.js HTTP 壳 → src/server-route-state.js → src/agent-runtime-main.js → src/state.js 状态机（多会话追踪 + 优先级 + 最小显示时长 + 睡眠序列）
    → IPC state-change 事件
    → src/renderer.js（<object> SVG 预加载 + 淡入切换 + 眼球追踪）

Claude Code 会话标题来源顺序：hook 输入的 `session_title`（手动改名）→ transcript 里的手动标题（`custom-title` / `agent-name`，两者之间取最后一条有效的，且不按会话过滤）→ AI 标题（`ai-title`，取本会话最新一条有效的）→ 仅 `UserPromptSubmit` 且以上都没有时用消息首行兜底。

消息首行兜底会沿 body 上报 `session_title_from_prompt: true`；服务端不让它覆盖已有的正式标题（手动改名、AI 标题、metadata-only 写入的、重启恢复的），metadata-only 请求里的标题一律算正式标题、忽略该标记；消息首行派生的标题不写入会话历史和恢复记录。

Copilot CLI 状态同步（command hook，非阻塞）：
  Copilot 触发事件
    → hooks/copilot-hook.js（camelCase 事件名 → agents/copilot-cli.js 映射 → HTTP POST）
    → 同上状态机

Cursor Agent 状态同步（command hook，stdin JSON，非阻塞）：
  Cursor IDE 触发事件
    → hooks/cursor-hook.js（hook_event_name → 映射为 PascalCase event + HTTP POST；beforeSubmitPrompt 的 stdout 为 {continue:true}，其余为 {}，不接管权限）
    → 同上状态机（agent_id: cursor-agent）

Codex CLI 状态同步（official hooks primary + JSONL fallback）：
  Codex 触发 SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / PreCompact / PostCompact / Stop / Interrupt / SessionEnd
    → hooks/codex-hook.js（stdin JSON，session_id 优先与 transcript_path 的 rollout UUID 对齐）
    → HTTP POST 127.0.0.1:23333/state { state, session_id, event, turn_id, hook_source }
    → 同上状态机（agent_id: codex）

本机 Codex `SessionStart` 首次 POST 发现 Clawd 离线时，只有 durable gate 同时满足 `integrationInstalled=true`、`enabled=true`、`autoStartWithCodex=true` 才调用 `auto-start.js` 冷启动桌面应用并重试事件。全新安装的独立开关默认关闭；prefs v17→v18 为已有用户回填 true 以保持升级前行为。remote、WSL 与 WSL interop 路径一律不冷启动。
  Codex 写入 $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl（CODEX_HOME 解析为本机绝对路径时适用，否则使用 ~/.codex/sessions/）
    → agents/codex-log-monitor.js（fallback：hook 未覆盖事件、hook 禁用/不可用、历史兼容）
    → src/agent-runtime-main.js 对 hook-active session 做事件级 suppression，避免重复状态/重复气泡；本地 JSONL 路径不经过 HTTP server

JSONL 的状态 suppression 与活跃时钟分离：monitor 对本机当前回合内、有可信记录时间的模型消息/推理、
工具调用/结果发 activity-only callback，故 official hooks 覆盖的事件或重复 working 状态也能延续真实活跃。
runtime 只触及已存在的非 headless、非 WSL/远程行，并须匹配 turn fence 已接受的当前回合；
backfill、旧/未来时间、quota/title/文件 mtime、已结束或其他回合不能延长时钟。
仅被 working-timeout 转 idle 的行保留私有 timeout 标记和最后真实活跃时间，当前回合新进度可按原 thinking/working
恢复；普通 idle、Stop/abort/end 不可恢复，任一 accepted lifecycle 或恢复清掉标记。标记不进入 snapshot。
无真实进度时仍遵守用户配置的 Codex inactivity timeout，不以 Desktop 长寿 PID 永久保活。
本机非 headless 的 Codex 回合已被 turn fence 接受且仍在 thinking/working/juggling 时，
迟到的 idle SessionStart 只合并初始化元数据，不改 phase、updatedAt、事件历史、完成/确认或小结。
有效进程、目录、标题、模型和上下文仍正常合并；既有回合的真实进度继续刷新活跃时钟。
冷启动、已结束/非忙碌行、不同回合、远程/WSL/子代理保持原生命周期路径。
当前清扫持有不走这条初始化保护，保留既有 SessionStart 压缩完成语义。
初始化来源和 PID 变化不作为新回合证明；真正的新回合仍由 prompt/task_started 开启。
同 ID 的恢复若只剩未结束的旧 owner，初始化不延长它的活跃时间，仍由真实回合事件或既有超时清理收敛。
此修复不改变 hook 命令、原生信任记录或公开 HTTP 字段。
自动自由漫步同时检查 canonical in-progress session；临时 idle/roam 视觉不放行忙碌会话，取消走动时按
resolveDisplayState 恢复真实显示。手动拖拽、设置预览、DND 与 Mini 的原有入口和 gate 保留。

Codex 桌面端 app-server 下的临时线程（无 transcript 且 hook 环境有非空
`CODEX_INTERNAL_ORIGINATOR_OVERRIDE`）既包含隐藏的「智能建议」后台线程，也包含
用户自己的侧边聊天，两者 hook 字段完全相同；终端里直接跑的 `codex exec --ephemeral`
通常没有该变量；从 Desktop 拉起的 CLI 可能继承它，所以明确的 CLI originator 或
`source=cli/exec/mcp` 优先，不进入客户端临时线程过滤、标题标记或 SessionStart 静默预热。
`hooks/codex-internal-worker.js` 保留前提判定
`isCodexClientEphemeralPayload`，并只按两个固定提示词开头认智能建议
（`isCodexAmbientSuggestionPrompt`）。此外，`isCodexTitleRefreshPrompt` 精确匹配
Desktop 26.1016 的自适应标题刷新三行模板（旧标题须为 `JSON.stringify` 编码的字符串，
固定 24 字符目标及完整后缀），标记为 `codex_internal_thread:"title_refresh"`。
该版本的预测 fork 未携带调用方的 `features.hooks:false`，因此标题刷新也可能发用户 hook。
只凭没有 rollout、没有工具、目录名或共享 PID 均不得隐藏会话；其他预测线程可能使用
原始用户文本，没有可安全识别的固定模板，本规则刻意不覆盖。完整模板改写后照常显示，
不模糊匹配；用户侧边聊天若原样提交整个已识别模板，仍有与现有智能建议识别相同的误判边界。
这类线程的 `SessionStart` 不显示，
智能建议的 `UserPromptSubmit` 在 body 上加 `codex_internal_thread:"ambient_suggestions"` 标记照常 POST
（不发提示词原文），其他状态事件照常 POST，所以侧边聊天正常显示。所有客户端临时线程的
`SessionStart` 都不显示，但仍用 `lifecycle:"start"` 做一次常规进程解析预热 Windows pid
缓存（不 POST、不读自动启动开关、不冷启动）：Windows 默认 legacy 模式下首次
`UserPromptSubmit` 是 cache-only，不预热就拿不到 PID、第一轮没法跳转。服务端
`src/agent-runtime-main.js` 用有界集合（200）记住被标记的本地 Codex sid，之后该 sid 的
官方事件一律不建行、不播完成，已有行则按归档方式撤掉。SessionEnd 仅将该 sid 标成已结束，
仍占用同一 200 项 FIFO，迟到的官方事件继续丢弃；后续 SessionStart 或不带内部标记的
UserPromptSubmit 才释放该 sid，带标记的提问则重新记为活跃；
标记由 `src/server-route-state.js` 校验（仅本地 official codex）后经 `codexInternalThread`
传入。若上游改写提示词文字，识别失效只会退化成「短暂出现、被 SessionEnd 收掉」，不会藏起
用户对话。official `SessionEnd`（`CODEX_HOOK_EVENTS`，timeout 固定 3 秒）在线程拆除时发
（归档、删除、闲置卸载、正常关闭），所以闲置几小时后卸载也会发；服务端 `src/state.js` 的
SessionEnd 分支删行、取消 exit probe、结束 automation lifecycle，但本地 Codex 会话若仍有可
回复的完成映射（`ctx.hasReplyableCompletionMapping`）则整体当作 no-op，否则 Telegram 直接
回复会因会话不在而 `session_not_live`。`src/agent-runtime-main.js` 对官方 SessionEnd 真正删掉
的本地 Codex sid 记一个有界墓碑（200，参照 turn fence）：之后该 sid 的 JSONL 事件除回合开始
（`event_msg:task_started`，或 `syntheticBackfill && turnBoundaryOpen` 且带 turnId）外一律丢弃、
不建会话，quota / context 照常摄入；解除墓碑只看 fences 接受的新回合开始或该 sid 的官方
SessionStart / UserPromptSubmit，被 fence 拒掉的旧回合开始不解除；SessionEnd 不清 turn fence。
新增该 hook 需要用户在 Codex `/hooks` 里重新批准后才生效。

本机 Codex 临时线程的导航：official hook 将已有的客户端临时线程判定作为可选布尔
`codex_client_ephemeral` 上报（非空客户端 originator 环境、无 transcript；显式 CLI 身份除外），
state / permission 路由仅接受本机 official Codex，映射为 `codexClientEphemeral`。
该字段本身不授予隐藏，也不改变状态或会话分组；HUD/宠物的可选收起规则见下文。省略保留已知事实；没有正向
持久化证据的 false 不清除 true，同线程的有效 official rollout 路径可确认已持久化。
snapshot 签名包含它；旧审批/通知 fallback 不能覆盖 live 会话的事实或进程/面板目标。
已确认临时线程不生成 `codex://threads` 恢复 URL；新 `codex-app` 路径仅 Windows/macOS，
只激活经 OS 映像、真实父链和启动时间核验的现有 Codex GUI，不运行 resume / CLI / CMD、
不按目录/标题/历史窗口缓存猜测。Windows 支持已验证的版本化 app-server → MSIX Codex GUI
布局。macOS 从 GUI 直接父进程的外层 `.app/Contents/MacOS/<executable>` 解析应用包，
app-server 的 `codex` 映像须位于同一外层包的 `Contents/Resources/` 内；支持内嵌
`codex-cli/CodexCLI.app/Contents/MacOS/codex`，不硬编码外层应用名。
GUI 必须是该外层包的直接主可执行路径，嵌套 helper 不能冒充 GUI；包外 CLI、
非直接父链或无法验证的布局及 Linux 新路径不可聚焦。
macOS 无 transcript 的真实 hook 可以只带 typed 临时标记而没有 originator；保留其
`sourcePid=GUI` / `agentPid=app-server`，聚焦时用 agentPid 核验 server 映像与 GUI 直接父链，
并要求 sourcePid 等于该 server 或核验出的 GUI。只有旧 sourcePid 已指向 server 时可缺 agentPid；
不为导航改写 originator，因此不扩大 Desktop 去重或自动化身份。
macOS 激活前再次核对 server/GUI 的 PID、出生时间、映像及直接父关系；一致后仅以单个
argv 将已验证的外层包传给 `/usr/bin/open`，经 LaunchServices 提交激活，沿用 Dock 的
重新打开语义以恢复最小化窗口，不依赖 System Events 或 Automation 授权。
身份改变、复核或 `open` 失败直接返回失败，不降级到 URI、CLI 或粘贴；提交激活也不宣称前台已确认。
激活应用不证明选择了具体侧边聊天，也不允许自动粘贴；已确认临时线程拒绝 queue，
Direct Send 保持原生手动粘贴边界。未知的旧会话和持久化会话保留既有首次 URI 聚焦。

`sessionHudHideCompletedCodexEphemeral` 与 `sessionHudHideActiveCodexEphemeral` 是两个独立、
默认关闭的显示偏好，均不识别后台来源，也不结束任务。共同门槛是本机、明确
`codexClientEphemeral=true` 且无持久 transcript；typed 标记可用于缺省 originator 的 macOS 行，
显式 CLI / unknown originator、CLI / exec / mcp / internal / subagent 来源、headless、remote 与 WSL
不按这些偏好收起。不能从标题、目录、缺少 rollout 或数据库记录自行推断临时线程。

- 完成偏好只收起 idle、badge=Done 且最新事件为完成的行，取消/失败行不适用。
  同会话 pending permission / 原生问题 / 通知卡始终可见。该规则也会收起已完成的普通侧边聊天，
  但不屏蔽完成动画；单独开启它时，后续真实工作会恢复该行。
  两个偏好都开时有一个例外：本机、无名的临时会话若只有 UserPromptSubmit 和 Interrupt
  两条事件，且上一帧已被收起，则在 Interrupt 后最多再收起 2.2 秒，等紧随其后的 SessionEnd；
  没等到就照常显示。到期由独立定时器决定，不受系统时间调整影响。
- 活动偏好只收起 thinking/working 行，也可能包含真正运行的普通侧边聊天。
  pending 权限/问题、最新请求或错误/中断提示、完成确认及已识别子代理活动不按此规则收起。
  活动偏好不依赖完成偏好：只开活动偏好时，临时会话工作期间收起，完成后重新显示；
  两者都开时，符合各自门槛的活动行与完成行都收起。清扫及其他强提示不属于活动过滤范围。

HUD 原生几何、renderer、HUD 快捷导航和会话提醒标记统一消费独立 snapshot 字段
`hudHiddenByPreference`，不复用 `hiddenFromHud`。活动偏好还复用同一 active-only 判定，
为宠物状态和 SVG 层级生成只读会话投影；已收起的临时活动不再驱动思考/工作动画，
也不能仅凭该活动唤醒被动 sleep/Mini 状态。已有子代理/待输入呈现投影须先应用再过滤，
避免丢掉真实子代理和审批提示。完成偏好不进入宠物过滤。
两者都不删除或改写 canonical 会话，不改变系统 keep-awake、Dashboard、Telegram、Discord、
额度、审批决定、完成确认、小结或活动时间。开关变化经 controller/effect router 重发 snapshot，
活动开关还在 mirror 更新后重新选择宠物呈现；pending 卡增删经合并微任务重算。
关闭相应选项立即恢复仍存活且不被另一个选项收起的行。老 hook 没有 typed 临时标记时维持原显示。

会话提醒标记由默认关闭的 `sessionStatusBadgeEnabled` 独立控制。主进程按 HUD 可见会话和事件跟踪已查看状态，
只发送等待输入、未查看完成或手动未读的提醒类型，不向标记窗口发送会话数据；完成提醒只附带来源工具名和图标（取自
snapshot 的 `agentId`/`agentName`/`iconUrl`），从首次看到未查看完成的 `since` 起约 4000 ms 内展开显示工具，
之后缩回为图标加小勾，同一完成的重复 Stop 沿用原 `since`。免打扰开启，或展开后的矩形会碰到当前可见的权限气泡
或更新气泡时，只显示缩回后的样式。手动未读状态由 `src/state.js` 在会话实例上纯内存维护（`manuallyUnread` / `manuallyUnreadAt`，
并导出只读资格位 `canMarkUnread`），不持久化，不写 recap 或提示音/外发通知，不与 `requiresCompletionAck` 混写，
也不阻塞正常清理；仅允许已落定会话（`done` / `idle`、无活跃子代理、非等待输入）标记，并在显式取消、主进程确认聚焦/打开成功、
进入新一轮工作或会话移除时清除（仅查看 HUD/Dashboard、聚焦失败或 `canFocus === false`、`ackCompletion` 以及尾随
`Notification` / `SubagentStop` / `event_msg:token_count` / `updateSessionMetadata`、远程 Codex 的 `stale-cleanup`
和本机 Codex 因仍可通过 Telegram 回复而保留会话行的 `SessionEnd` 均保留）。手动未读在主桌宠标记上
优先级低于 `!` 与未查看完成，始终以 `26×26` 缩回态显示工具图标与琥珀色小铃铛（无图标时为 `26×26` 独立铃铛圆标），
不触发 4 秒展开。固定或展开 HUD 只覆盖可见行，普通 Dashboard 打开时只清除当前自动提醒，保留手动未读。两者都不代替会话完成确认，也不影响权限请求。

本机 Codex 会话标题：现有 JSONL monitor 每轮为已观察到生命周期的会话合并读取一次
`session_index.jsonl`（沿用 512 KiB tail 上限）。新标题/改名以 `session_index:title`
送入 `updateSessionMetadata(expectedAgentId: "codex")`，即使 rollout 未增长也刷新
HUD/Dashboard；不创建会话、不改变状态/活跃时间/完成提醒/小结，不清空已有标题。
尚未生成原生标题时，已知 Desktop originator 的本机 Codex 会话显示
「文件夹 · 稳定短标签」；无可用文件夹时才回落到本地化的「Codex 对话 · 稳定短标签」。
标签复用 canonical session id 的 10 位哈希，不写入 `sessionTitle`，Dashboard / 菜单
复用同一 `displayTitle`。HUD 为分隔符和完整标签预留最小宽度；这类行的右侧信息
用独立网格列保留状态/上下文及操作按钮，时间列先省略，且使用紧凑间距避免高字号裁切。
短项目名与分隔符紧排，不将多余宽度塞进两者之间；带此类标签的 HUD 宽度随字号同比
缩放，容纳完整标签、长状态文案、100% 上下文及操作按钮，并为长项目名保留省略号空间。
不含此类标签的 HUD 保持既有紧凑宽度缩放。
用户别名、索引标题和已有标题继续优先；CWD 和文件夹操作原样保留。CLI / 未知
originator、headless（含已分类 child）、显式 CLI / exec / internal / subagent source、
remote / WSL 不使用该 Desktop fallback。该标签不判断会话是否为用户侧聊或后台
任务，不隐藏或合并行；不读 prompt、原生私有数据库，也不增加标题刷新通道。
语言变更在更新 mirror 和广播字典后，复用 `emitSessionSnapshot({force:true})`
刷新这些显示标签；同时修改别名只发一次，不通过 lifecycle 事件刷新活跃时间。
monitor 当前标题与索引不一致时也会重发，覆盖索引恢复场景。
一次快照构建最多读一次本机索引；无本机 Codex 会话时不读。
标题通道跳过带 host 或 WSL 标记的会话；刷新覆盖仍在活动或退休记录中的会话
（最多 50 个活动、100 个退休 rollout）。超出后与既有行为相同，标题等下一次快照广播或生命周期事件更新。

本机 Codex 的 `update_plan` 优先由 official `PostToolUse` 的结构化 `tool_input` 提取为
`planProgress`（completed / total / percent），包括 Code Mode 内调用；hook 只传计数，不传步骤文本。
JSONL monitor 仍兼容直接 `function_call`，不解析或执行 Code Mode 脚本。同回合收到 official 计划后，
缓存的 JSONL 计划（包括 null）不能覆盖它；新回合清空来源标记后恢复 fallback。
HUD 在标题行下方显示进度条，Dashboard 使用独立可换行的进度行；没有有效计划时不显示。
进度属于具体回合：`state.js` 私有 Map 保存 turn owner，原始 turn ID 不进入 session 或共享快照；
新回合清空旧计划，同回合晚于 Stop 到达的进度只更新元数据，不重开回合、不延长活跃时间。
PermissionRequest 更新聚焦信息时保留已接受的计划，不从审批事件接收新计划或改变 turn owner。
启动恢复的待回答问题可在本机会话创建后补回同回合计划；普通元数据和问题恢复两条路径均
检查本机来源，不能将本机 JSONL 计划写进同 key 的 WSL / remote 会话。

Codex 压缩开始通过 official `PreCompact` hook 触发既有 `sweeping` 动画，
同时覆盖 `manual` / `auto` trigger。`state.js` 按 conversation ID 保留私有显示持有记录，
压缩持有只在没有其他对话工作/思考时选择清扫；完成、错误和审批提示仍正常播放，
提示结束后按仍存活的持有记录恢复清扫。共用 Desktop PID 的对话各自持有、各自释放，
开始/完成清扫和持有记录重算都须让位于其他会话的活跃工作；完成重播不能清掉
最小显示时长内排队的完成、错误或输入提示。此规则只保护进入清扫的请求，
不会把完成提示改写成清扫，设置动画预览继续保持其显式展示行为。
不改 session snapshot 合约。official `PostCompact` 和 JSONL completion 共用完成清扫，
同一已识别回合的两种通道只重播一次；实际记录时间早于下一次压缩开始的 JSONL 完成不能释放新持有。
完成、同会话恢复工作/思考、SessionStart、Stop/Interrupt/abort/end、
过期清理、隐藏/禁用/移除会话均释放；缺失完成事件最多持有 10 分钟，重复开始不延长。
headless 压缩不占全局动画；DND、禁用清扫、确认审批锁与更高优先级显示仍受保护。
手动压缩可发生在回合结束后，turn fence 将精确的开始/完成清扫事件视为 housekeeping，
不重开回合、不放行旧工具尾事件；新回合已打开时，带不同 turn ID 的压缩信号不能覆盖
新回合，只有当前回合或无 ID 的兼容信号可进入。JSONL timestamp/backfill 保护不变。
本机非 WSL 会话失败后的 JSONL terminal 即使遇到 recent official hook，也可结束仍在压缩的当前回合；
本机 rollout 不释放相同 raw ID 的 WSL/远程持有，所属 official hook 仍可释放。
已关闭回合的重复 terminal 只在回合 ID 与当前持有相同、且记录时间不早于压缩开始时
释放清扫，不重开回合、不重新播完成、不更新时间或历史；其他会话和无法确认的旧事件不受影响。
已删除后重建的 owner 不受旧计时回调影响，重复开始不延长原有上限。
它不结束回合、不产生控制决定。已有安装在下次集成同步时
增量注册 `PostCompact` 和 `Interrupt`，保留用户 hook；新增命令仍须遵守 Codex 原生 hook review。
`Interrupt` 超时遵循上游的 3 秒上限，不发审批决定或完成声音。
本机 official `Interrupt` 到达时，若该会话没有记录则不新建会话行，但回合围栏照常落闩，
精确匹配的子回合照常收尾，启动等待也照常结束。已有记录仍照常置为 idle；
远程、WSL、非 official 来源和 JSONL fallback 不适用这条不建行规则。
Codex 压缩完成同时兼容旧 `event_msg:context_compacted` 与新版
`event_msg:item_completed`（`payload.item.type === "ContextCompaction"`）。本地与
Remote SSH monitor 共用 `hooks/codex-log-event.js`，把后者归一化到旧事件键，沿用
`sweeping` 映射、timestamp/backfill 保护与 hook 仲裁。完成事件即使遇到仍显示的开始清扫，
也会重播动画并重新计入主题的最小显示时长，避免随后 `SessionStart` / 工作事件直接盖掉
完成提示；普通重复状态仍去重，待显示的更高优先级告警与审批锁仍受保护。
它不是 turn completion，也不清理
待回答问题。`compacted` 检查点、`response_item:compaction` 与其他 item 事件不作为实时压缩信号。

Local Codex archive lifecycle (#655)：Codex 归档会把该 thread 的 rollout 从
`sessions/` 移入扁平的 `<CODEX_HOME>/archived_sessions/`（文件名不变，`codex archive` /
`unarchive` 已验证于 0.154.0）。`src/codex-archive-tracker.js` 由
`src/agent-runtime-main.js` 与本地 Codex runtime 同启同停，独立于 JSONL 内容解析：
它只在本地 `CODEX_HOME` 的 `archived_sessions` 里寻找 regular `rollout-*.jsonl`，
用文件名推导出的 canonical UUID 与文件头部有界 `session_meta`（`payload.id` /
`payload.session_id`，两者同时存在必须一致且等于文件名 id）校验，再对同一 path 做
读后快照复核。归档文件消失是 unarchive 证据；截断/损坏/冲突或 id 不匹配的元数据从不构成
归档证据，不会据此退役；目录不可列、stat/read 的 EACCES/EPERM/EIO 等 I/O 错误与被中断的
扫描只算 UNKNOWN：保留既有 suppression、绝不据此退役，也不会清缓存把晚到 hook 放进来。
已确认的归档文件若内容变化会完整重验：重验遇 I/O 错误仍保留 suppression；重验确认已无效
（元数据损坏/冲突、不再是该任务或文件已消失）则丢弃该缓存并解除 suppression。
正向证据确认后，`agent-runtime-main` 先经由窄的 archive 生命周期入口（复用 session
automation coordinator 的 `onSessionLifecycleEnd`/`clearIdentity`）撤销该 session 的
automation grant 并取消待决 trust candidate；再复用 `state.dismissSession` 移除该
local Codex session 的 live card/focus 条目，只对该 session 清 owned passive 气泡、把
owned 交互审批交还 no-decision（不播放完成音效、不计 recap、不伪造 allow/deny、不伪造
SessionEnd 统计）。归档证据有效期间，迟到的 official hook / JSONL / passive user-input
回调被拦截（account quota/context 仍照常摄入）；本地归档任务的 `/permission` 在
bubble/状态/automation 之前直接 no-decision，交还 Codex 原生审批。归档文件消失
（unarchive）即解除抑制，恢复正常审批与建卡。remote SSH profile、WSL 与其它 agent
即使 raw id 相同也不匹配。
每轮只做一次异步 readdir（names/Set 临时 O(N)，不是恒定开销）并据此检测 unarchive；
**只对当前 live 候选读 metadata**，每轮至多一个 batch，不为无关历史归档预先索引——当没有
live 候选且没有已确认 suppression 时 metadata reads 为 0。evidence 与失败指纹缓存都有
LRU 上限，未变化的坏 live 指纹按指数退避跳过读取、指纹变化立即重验；多个 live 超过
batch 时用游标跨轮公平推进，避免固定顺序的坏头部饿死尾部；LRU 淘汰只意味着稍后作为 live
候选重新匹配，不是永久漏项。在应用退役前会对该 live 候选的当前文件再做一次 stat（内容
变化则完整重验，I/O 错误则保留 suppression），因此等待其它候选校验期间发生的
unarchive/替换不会被过时缓存误删。无同步热路径扫描；disable/cleanup/根代际变化会作废
在途异步结果。冷缓存取舍（只索引 live）：本进程尚未确认的已归档会话若收到迟到事件，可能
先短暂建卡，再由后续扫描移除；轮询基准是 5s，但 batch 积压或文件 I/O 都会增加延迟，因此
不宣称普遍 ≤5s。已知边界：unarchive 同样依赖普通轮询（默认 5s，I/O 失败会延后识别）；在下一轮
扫描确认归档文件消失之前，该任务到达的 official hook、JSONL 与 passive user-input 事件仍被
丢弃（审批请求仍无决定返回），一个很短的 turn 可能整轮都落在这个窗口内，需要窗口之后的
后续活动才能重建卡片——本次范围不引入事件重放队列，也不宣称立即恢复。`CODEX_HOME` 在
tracker 实例生命周期内按启动时解析，运行时改动需重启生效。

本机 Codex 注册使用每个 `CODEX_HOME` 下固定的分平台入口。Windows 的固定
`commandWindows` 使用 PowerShell call-operator 直连：
`& "node" "codex-hook.js" --clawd-windows-stable`；
hook 进程启动时自读 UTF-8/Base64 `clawd-hooks/codex-hook.js.windows.run`
数据 sidecar 注入 env（2026-09-04 起由内联 PowerShell dispatcher 改为直连：
原 dispatcher 的“解码并执行”命令行被 Windows Defender ML 判为
Trojan:Win32/Commando.A!ml，见 clawd-on-desk#986）；不落地或二次启动 `.ps1`。
旁路 JSON manifest 供安装器恢复与 Doctor 做完整性、目标健康校验。POSIX 使用
`clawd-hooks/codex-hook.js.sh` 与对应 manifest。
Windows 原地升级只要 Node 与安装目录不变就保持同一命令；切换正式包、开发目录、
worktree 或 Node 安装路径会改写直连命令，并需要重新完成一次 `/hooks` review。
sidecar 中仅有 env 变化时不改命令。POSIX 仍只原子更新受管 wrapper，不改
`hooks.json` 的命令字符串。Windows 与 WSL 的 manifest/wrapper 分开保存，
共用 `CODEX_HOME` 时不会互相覆盖目标。Remote SSH 部署继续直接引用已部署的
远端 hook 文件，不经过本机固定入口。Doctor 按 Codex 官方的归一化 handler
SHA-256 精确核对 `trusted_hash`，命令变更后不会因原位置仍有旧 hash 而误报
trusted。

Gemini CLI 状态同步（hook-only，stdin JSON + stdout JSON）：
  Gemini CLI 触发 SessionStart / BeforeAgent / BeforeTool / AfterTool / AfterAgent / SessionEnd 等事件
    → hooks/gemini-hook.js（hook_event_name 或 argv 事件名 → agents/gemini-cli.js 映射）
    → HTTP POST 127.0.0.1:23333/state
    → 同上状态机（agent_id: gemini-cli）

Antigravity CLI (agy) 状态同步（hook-only，stdin JSON + stdout JSON）：
  agy 触发 PreInvocation / PostToolUse / PostInvocation / Stop
    → hooks/antigravity-hook.js（camelCase payload + argv 事件名 → agents/antigravity-cli.js 映射）
    → HTTP POST 127.0.0.1:23333/state（状态）
    → 同上状态机（agent_id: antigravity-cli）
  Hook 注册到 ~/.gemini/config/hooks.json 的 clawd hook group，**仅状态事件**。PreToolUse **故意不注册**，权限完全交给 agy 自己 5 选项 native menu（agy 1.0.1 LLM 主动调内置 ask_permission 工具触发，含 "Persist to settings.json" 持久规则）。Stop stdout 返回允许停止的 JSON。

Kiro CLI 状态同步（per-agent hook，stdin JSON）：
  Kiro CLI 触发事件
    → hooks/kiro-hook.js（camelCase 事件 → agents/kiro-cli.js 映射 → HTTP POST）
    → 同上状态机（agent_id: kiro-cli）
  注意：Kiro CLI 无 global hooks，hooks/kiro-install.js 把 hook 注入到 ~/.kiro/agents/ 下每个
  custom agent 配置里，并额外维护一个 "clawd" agent（继承 kiro_default，启动时从 kiro_default
  重新同步以避免行为漂移）。内置 kiro_default 没有可编辑 JSON，用户需 `kiro-cli --agent clawd`
  或 `/agent swap clawd` 才能启用 hooks。

CodeBuddy 状态同步（Claude Code 兼容 hook，command）：
  CodeBuddy 触发事件
    → hooks/codebuddy-hook.js（PascalCase 事件 → agents/codebuddy.js 映射 → HTTP POST）
    → 同上状态机（agent_id: codebuddy）
  Hook 注册到 ~/.codebuddy/settings.json，格式与 Claude Code 完全兼容。
  command hook 对所有事件都输出 `{}`，只上报状态和启动有界原生 worker；普通阻塞式审批沿用 PermissionRequest HTTP hook。
  HTTP body 可能缺 agent_id，managed local hook 通过 X-Clawd-Agent-Id: codebuddy 路由，foreign/custom URL 不被接管。
  原生问题/计划/IDE 工具走独立本机 /codebuddy/interaction，复用 permission owner 与 canonical Dashboard session。
  CLI 使用 exact transcript/generation + live SID + 短 ACP resolveInterruption；IDE 使用 private socket、核实共同 App 祖先与 exact conversation subscription。
  worker 在 Windows/macOS/Linux 均 detached，允许 command hook 完成后继续等待；worker 本身保留有界 deadline 与精确 native/session/PID 清理。
  IDE SessionStart 的 fresh PID 链可启动 worker；UserPromptSubmit 仍只读 cache。同 client/SID/transcript/generation 在实际 runtime owner 的 PID/start/port namespace 内只保留一个 claim；role handoff 与 ready ACK 防止 Start/prompt 双启动。死/损坏/半发布或孤立 ready 的同回合 claim 不自动回收重试。
  request-bound commit check、native receipt 与专用 lifecycle fence 防止旧 turn 或 generic sweep 撤掉等待送达卡片。
  普通工具的 session trust 复用现有两步确认/coordinator；问题/计划不自动回答，身份/进程/会话/gate 变化撤权。
  协议、版本/平台支持、反馈顺序和真实验收见 docs/guides/codebuddy-native-interactions.md。
  精确同 SID/client/transcript/generation/活 PID 的重复 IDE SessionStart 保留卡片、receipt 和退役历史；新回合/身份变化/SessionEnd 撤权。
  macOS CLI/IDE、Windows CLI/IDE 与 Linux CLI 已有真实原生交互验收；仅 IDE client 的 2.185.0、2.190.0 和仅 CLI 的 2.191.3 按精确版本支持，新 Windows UserCN 包实测 hook 2.188.1 属原已审阅族，冻结源码的答题/反馈/信任与 App 退出回归通过。
  Linux 官方旧 IDE 缺 reviewed conversation bridge，私有 auth/导航未验收；不能把 CLI 或 protocol 测试扩写成该 IDE 支持。
  Windows 点击时从深层 agent-harness.exe 路径向上定位安装目录；harness 退出而 sourcePid 仍活时，
  会话按普通会话超时退场，不立即删除。

CodeBuddy 中途接入时可能只有 PreToolUse / PostToolUse 等事件，没有之前的 UserPromptSubmit。
没有显式标题时，hook 在拥有 transcript 的机器上由 codebuddy-session-title.js 读取对应
session 的首条用户输入，并继续标记 session_title_from_prompt；只检查配置目录 projects 内、
文件名与 session ID 一致的真实路径。支持 CLI 的 user/message.content 和 IDE 的
message/role:user/content:input_text，跳过工具结果、内部消息与 IDE 前置的 system-reminder
块，沿用完整首行的密钥检查和 40 字符截断。读取通常在第一个 32 KiB 块找到标题，最多
扫描 256 KiB，不保存标题缓存、不上传 transcript；文件缺失、损坏或超限时保持原回退。
找到首条真实用户消息但密钥过滤拒绝时，会保留“已找到首问”的信息，不再改取当前
后续提问。记录显式携带 sessionId/session_id 时（包括空值）必须严格匹配；打开文件时
不跟随替换的软链接，并核对验证时与 descriptor 的 dev/ino，读取对象变更就放弃标题。

CLI 本地命令（例如 /model）会写入 type:message/role:user 的 command-caveat、command-name
和 local-command-stdout 记录，随后才出现真实用户输入。标题读取和直接 prompt 回退跳过
这些明确的系统/命令包装（也含 local-command-stderr），不跳过普通斜杠技能消息。启动和
认证通知可能没有 session_id；CodeBuddy hook 与 /state 入口均丢弃无 ID/default 占位事件，
避免在真实 CLI 会话旁创建 codebuddy:default 卡片，stdout 与原生审批流程不变。
旧 hook 已写入的命令包装 prompt 标题也会由状态机更正：只在
sessionTitleFromPrompt=true 且标题匹配上述系统/命令包装时放弃旧标题，允许后续有效
提问或正式标题补上；新来的包装 prompt 不再被认领。有效首问、正式标题以及
firstSeenAt 不因这项更正而改变。远端 hook 仍须通过 Settings 的部署 / 修复 Hook 升级。

SessionEnd 通过 /state 清理同 canonical session、同 agent 的所有未决阻塞审批，含普通
Bash/Read 等工具审批。主会话结束覆盖该会话全部子代理，子代理结束只清自身请求；
其他 profile、agent、会话保持不变。清理使用 no-decision 和 agent_gone/decided:false，
取消本地与远程审批通道并撤销 pending membership；CodeBuddy/Claude HTTP 连接立即断开，
由原生流程接管，既不发送 allow/deny，也不等客户端的 600 秒 hook 超时。迟到按钮、
热键与自动化回调不能重新决定已退出 pending 的请求。

CodeBuddy 卡片连成一组参与排序：整组的时间取组内最大的 updatedAt（最近活动），再与其他
会话的 updatedAt 比较，新的在前，时间相同时 CodeBuddy 组在前；组内按状态机记录的
firstSeenAt（首次接受真实生命周期事件）从新到旧固定，firstSeenAt 缺失或非正时回退
updatedAt，再相同按 id。后续工具、提示、完成、通知不改变 firstSeenAt，Dashboard 列表
中的组内先后不随并行任务交替上报而交换，但整组会随组内最近活动移动。Dashboard 按主机
分区，本机在最前，远程主机按各自最近活动新的在前；每台主机内部沿用同一组规则，整组时间
只取该主机自己的 CodeBuddy。HUD 展开行取可见会话里最近活动的若干行（不超过行数上限），
时间相同时列表靠前的优先，展开/折叠内保持列表顺序，主进程与界面共用同一选择规则；快照
签名包含活动顺序，展开行变化时也会刷新，所以打开得早但正在干活的 CodeBuddy 会话仍会展开。
其他 agent 仍按 updatedAt 排序，菜单仍按状态优先级；最近会话摘要、时间显示、超时清理继续
使用 updatedAt。firstSeenAt 是主进程生成的显示顺序，不接受 hook 输入，SessionEnd 删除后
重新观察才分配新值。

只有 macOS / Windows 上的远程 CodeBuddy IDE 会话需要 session-focus-runtime.js 查询本机应用。
多个会话共享查询结果，应用打开或关闭时只刷新快照；普通终端与审批卡片仍走原有跳转路径。
macOS 按主程序所属应用包的 product.json 识别，包括 WorkBuddy Code.app。Windows 用进程内
K32EnumProcesses 和映像路径筛选 CodeBuddy*.exe 或 WorkBuddy Code.exe，再核对 product.json。

CodeBuddyIDE 的 Remote SSH 会话在 macOS / Windows 本机也可导航：核验后 snapshot
给出 codebuddy-ide 目标，点击时只枚举本机正在运行的 CodeBuddy，核验 product.json 和
/conversation/open 支持，要求恰好一个可用版本，再交给 CodeBuddy 按 rawSessionId 找到
自己的 IDE / Agents 窗口。远端 PID 从不参与本机发现，找不到、有多个版本或深链失败时
不回退到远端终端；CLI、WSL、headless、占位 ID 和 Linux 不进入该例外，Direct Send
仍保持手动粘贴。现有本机会话继续使用自身进程链选择版本。
深链能力检查同时支持内联在 out/main.js 的路由，以及 out/main.js 经 mainImpl.js
加载 vs/code/electron-main/main.js 的拆包布局。只读这些固定文件并核对加载关系，
缓存随任一入口文件或 product.json 变化失效，避免将升级残留文件误认成可用路由。

自定义 HTTP Agent（动态注册，state-only）：
  Settings 选择本机可执行文件
    → customApplications 生成稳定 custom-... ID（只代表注册，不证明应用是 AI，也不安装 hook）
    → 应用或外部 adapter 读取 ~/.clawd/runtime.json 的当前端口
    → HTTP POST 127.0.0.1:<runtime-port>/state { agent_id, session_id, state, event }
    → server-agent-id.js 只接受当前仍注册的 custom ID，enabled gate 决定是否进入状态机
  v1 不支持 /permission；已注册 custom 的权限请求返回 204 no-decision，删除/伪造的 custom- ID 直接拒绝，不能降级成 Claude Code subagent。

Grok Build 状态与通知同步（Claude Code 兼容 hook，command，camelCase stdin，Phase 1 local / main-session / state-only）：
  Grok 触发 SessionStart / SessionEnd / UserPromptSubmit / PreToolUse / PostToolUse / PostToolUseFailure / Stop / StopFailure / StopCancelled / Notification / PreCompact / PostCompact / PermissionDenied
    → hooks/grok-hook.js（`hook_event_name` PascalCase 或 `hookEventName` snake_case / `sessionId`；Stop 由 adapter 本地按 reason / backgroundTasks / sessionCrons / stopHookActive 判定 → agents/grok-build.js 映射 → HTTP POST）
    → src/grok-turn-fence.js bounded in-memory turn fence 仲裁后进入状态机（agent_id: grok-build）
  Hook 注册到 <GROK_HOME 或 ~/.grok>/hooks/clawd-on-desk.json；所有权是 handler `env.CLAWD_GROK_HOOK=v1`，文件名只做告警。
  集成为 state + Notification only：不注册 PermissionRequest HTTP hook，adapter 恒输出 `{}`；subagentType 事件直接丢弃。
  Grok 默认扫描 ~/.claude/settings.json，因此 clawd-hook.js / cursor-hook.js / auto-start.js 只在非空 GROK_HOOK_EVENT 下直接退出，避免假会话。
  未发布的 PR preview 路径 ~/.grok/hooks/clawd.json 只产生 warning，不自动接管或删除。

WorkBuddy 状态与通知同步（Claude Code 兼容 hook，command）：
  WorkBuddy 触发 SessionStart / SessionEnd / UserPromptSubmit / PreToolUse / PostToolUse / Stop / Notification / PreCompact
    → hooks/workbuddy-hook.js（PascalCase 事件 → agents/workbuddy.js 映射 → HTTP POST）
    → 同上状态机（agent_id: workbuddy）
  Hook 注册到当前 WorkBuddy AI 的 ~/.workbuddy-ai/settings.json（旧版兼容 ~/.workbuddy/settings.json）。集成为 state + Notification only：不注册 PermissionRequest HTTP hook，
  审批始终由 WorkBuddy 原生沙箱与 GUI 处理；无 session_id 的事件在返回合法 stdout 后直接丢弃，不进入 /state。
  WorkBuddy 每轮完成会发 Stop（存成 idle），但没有结束对话的 SessionEnd，归档、删除也不发事件；Windows 上所有角色共用同一个 WorkBuddy.exe，agent_pid 取命令行不引用 app.asar 脚本、也不带 --type= 的长寿 GUI 主进程，
  跑 app.asar 脚本的 daemon / sidecar / edge-sync / 每轮 --prewarm 宿主都不认——否则 agent_pid 会落在每轮做完就退出的宿主上，卡片被 agent-exit 提前删除。本机 idle 会话因此不再由
  长寿进程保活，超过会话超时按 workbuddy-desktop-idle-timeout 撤卡（agent-exit 仍优先）。5.6.x 每轮 UserPromptSubmit 都可能早于 SessionStart（首轮 source=startup，之后 source=resume），
  故 SessionStart 带 preserve_state，避免刚进入 thinking 的会话被迟到的 idle 改回空闲。归档、删除只改 workbuddy.db 的 sessions 行（status='archived' 或 deleted_at 非空）而不发 hook，
  所以挂在 workbuddy-session-title 观察器上：一次轮询读到这两种生命周期就对该会话 dismissSession 撤卡（不响提示音、不算完成），并让 updateSessionFromServer 对随后的迟到事件
  同步重读当时判定用的那个所属库；仍是归档/删除就丢弃，取消归档或读不到就恢复正常接收。生命周期只认拥有 transcript 的那个库（transcript 不在任何已知家目录下、或没有 transcript 一律算“不知道”，
  绝不用别的库推断）；别的家目录里的同 ID 归档副本不参与判断；读不到数据库一律按“不知道”处理，绝不撤卡。
  Windows WorkBuddy 的进程快照使用有界 5 秒超时（其他 adapter 默认仍为 3 秒）：5.7.6 真机观测到约 4.17 秒的快照，3 秒会丢失主 PID、无法按应用退出撤卡。
  hook 先输出 `{}` 再探测；输出后的退出 backstop 为 7.5 秒，给快照后的 HTTP 上报留出时间。超过上限仍不返回降级 PID，按既有状态/超时逻辑处理。
  Windows PID 缓存复用 shared-process 的 lifecycle context，按 `workbuddy + session_id + cwd` 隔离：SessionStart 刷新一次，UserPromptSubmit 只读，普通事件（含 Stop）命中时不取快照、未命中时补建，SessionEnd 只读并删除本会话缓存。
  缺失 ID 仍直接丢弃；`default` ID 或缺失/无效 cwd 不读写缓存。首轮 prompt 早于 start 时可以暂缺 PID，随后 start / 普通事件恢复；Remote 不访问本地缓存，macOS 保持既有进程解析路径。

  WorkBuddy's native `Notification` subtypes `idle_prompt` and `auth_success` are acknowledged with `{}` locally, before process resolution or HTTP delivery. `idle_prompt` is a "send another message" reminder, observed on 5.2.6 about 60 seconds after Stop (5.6.2's per-turn host exits before it can fire, so it was not observed there); `auth_success` is the login-success toast, emitted by 5.6.2 at the start of every turn. Forwarding either would create or settle a session — a phantom idle row before the first UserPromptSubmit, or knocking a running turn back to idle. Permission, elicitation, needs-input, unknown and untyped notifications retain their existing behavior. This does not change SessionEnd/process-exit handling or resolve completed-session retention in #655.

Qoder / Qoder CN hooks（同一个 `qoder` agent、state-only）：

  `hooks/qoder-install.js` 同步所有已初始化的用户配置目录：国际版 `~/.qoder`、CN 版 `~/.qoder-cn`，分别尊重 `QODER_CONFIG_DIR` / `QODERCN_CONFIG_DIR`，不创建缺失版本的目录；显式 `settingsPath` 只操作该文件。Settings Uninstall 和 About cleanup 都移除两版里的 Clawd-owned entries，保留第三方 hooks 与其他配置；单个目录失败时继续处理另一目录并汇总报错。Doctor 逐一检查已有目录，任一版本缺失/损坏/禁用 hooks 都不能被另一版的健康结果掩盖；任一版本可安全修复时保留 Fix，尊重其他版本的 disabled 设置。CN 桌面版 Windows worker runtime 1.1.69 的 hook schema 与现有 adapter 相同，仍用 portable Windows command；本机运行时代码和 [CN CLI 配置文档](https://docs.qoder.cn/en/cli/settings)确认用户目录为 `.qoder-cn`，桌面 hooks 网页写成 `.qoder` 的说明与该实现不同。hook 的进程树解析识别 `Qoder CN.exe` / `qodercn` / `qoderclicn`，启动恢复只增加 CLI `qoderclicn`，桌面应用闲置不算活跃任务。2026-10-18 的真实 CN 任务日志确认 SessionStart / UserPromptSubmit / Stop 执行成功，用户确认开启 Clawd Qoder 接入后任务状态恢复；macOS/Linux CN 尚未实测。CN runtime 支持外部配置热重载，本次新增 hooks 已在未重启 worker 的新任务里执行。

Qoder 会话标题（本机、state-only）：
  Hook 转发显式标题与 transcript 路径，保持 stdout 为 `{}` 和原生权限流程不变。
  `agent-runtime-main` 先接受生命周期，再让 `qoder-session-title` 对 SessionStart /
  UserPromptSubmit / Stop 异步增量读取 JSONL；工具、权限、通知事件不触发 JSONL 扫描，显式标题也不触发 JSONL I/O。
  仅处理 enabled、本机且非 WSL 的 Qoder 会话，远端 profile / host 的路径不在本机读取。
  标题读取保持完整的顺序解析与 custom-title 优先级，不采用会遗漏中段改名的头尾采样。
  结果通过既有 `updateSessionMetadata` 扇出到共享 snapshot，不改活动时间、状态、recentEvents 或 recap。
  显式生命周期标题和 metadata-only 标题均同步记入 tracker；未读取/轮转的基线或已排队的旧扫描
  不覆盖显式标题，之后观察到的新原生标题记录才可替代它（两个来源没有可比较的原生时间戳）。
  对 JSONL tracker，同 id 的 SessionStart 取消旧读取但保留显式标题；SessionEnd、禁用与退出完整清理缓存。
  新版桌面端通过 `qoder-desktop-sessions` 只读查询两版 `main.sqlite` 中的标题、用量、委派与归档/删除状态。本机首个事件和 SessionStart 查库，未确认委派时在 Stop / Notification 前复查，轮询仅为到期条目开库。确认的委派子行会隐藏并把活动投到父行，父行的完成提示照常。
  本次运行中在桌面库查到且仍有记录的本机会话（禁用 Qoder 会清空记录，超限会淘汰最旧记录），闲置超过会话超时后撤行（`qoder-desktop-idle-timeout`），有活跃委派子任务时保留父行，终端 qodercli 仍按通用进程规则清理，因为它不写桌面库。
  SQLite 在 hook 或轮询中确认委派、归档或删除并撤行时，会作废该会话未完成的 JSONL 标题扫描。
  JSONL 按会话串行读取；完成时还需核对存活会话、
  本机身份、当前路径及标题，防止旧异步结果污染重开的会话。读取中断时逐 chunk 保持 offset 与 partial
  一致，重试可继续完整解析；FileHandle 始终在 finally 中关闭。

QwenWork（千问办公）状态同步（hook-only / state-only，settings.json）：
  QwenWork 触发 SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / PostToolUseFailure / Stop /
  Notification / PermissionRequest / PermissionDenied / SessionEnd
    → hooks/qwenwork-hook.js（hook 事件 → agents/qwenwork.js 映射 → HTTP POST）
    → 同上状态机（agent_id: qwenwork，session_id 规范化为 qwenwork:<raw>）
  Hook 注册到 ~/.QwenWorkCN/settings.json（marker `qwenwork-hook.js`，增量合并；混合 entry 里第三方 hook 原样保留）。
  Windows command 用 portable 形态（`windowsWrapper:"portable"`），PowerShell `-EncodedCommand` 只用于识别并原地迁移旧条目。
  PermissionRequest / PermissionDenied 仅作观察映射成 working（每任务 40+ 次），stdout 恒为 `{}`：不注册 /permission、
  不进 permission automation eligibility，Allow / Deny 全部留在 QwenWork 原生权限流程。
  只发送 tool_input 的 sha1 fingerprint，不把原始 tool_input POST 给 Clawd。
  平台边界：官方只提供 macOS 14+ / Windows 10+ / HarmonyOS 6.1+（https://qwenwork.cn/download），没有 Linux 客户端，
  因此 processNames.linux 与 resolver linux agent name 均为空，也不进 WSL Pair；桌面主进程长驻，无 startup recovery。

TraeCode（Trae CN）状态同步（hook-only / state-only，hooks.json）：
  Trae CN 触发 SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / Stop / Notification
    → hooks/traecode-hook.js（hook 事件 → agents/traecode.js 映射 → HTTP POST）
    → 同上状态机（agent_id: traecode，session_id 规范化为 traecode:<raw>；缺 session_id 的事件直接应答 stdout，不进 /state）
  Hook 注册到 ~/.trae-cn/hooks.json（marker `traecode-hook.js`，增量合并；混合 entry 里第三方 hook 原样保留）。
  Windows command 用无引号外壳的 PowerShell `-EncodedCommand`（解码后为 `& 'node' 'hook'`，无 `shell` 字段），避免 Trae sandbox 的 native argv 包装拆坏带空格路径；Trae 通过 PowerShell 执行 hook 命令（cloudide.icube-agent-shell-exec）。
  必须在 Trae IDE 里手动开启 hooks（Settings → Hooks → Enable，运行方式：沙箱运行），无程序化绕过。
  stdout 恒为 `{}`：不注册 /permission、不进 permission automation eligibility，Allow / Deny 全部留在 Trae 原生权限流程。
  Trae 服务端存储会话标题，Clawd 从首次 prompt 首行派生并保持首个标题（server 端 first-wins）。
  无 SessionEnd：关闭的会话由 traecode-desktop-idle-timeout 桌面空闲清理退役。
  首版只覆盖 Trae CN（~/.trae-cn、进程名 Trae CN.exe）；国际版 Trae（~/.trae/hooks.json）不在范围内。

MiniMax Code 状态同步（hook-only / state-only，本地插件目录）：
  MiniMax Code（mcode CLI 与桌面 App 同源 plugin-hooks 引擎）触发 SessionStart / SessionEnd /
    UserPromptSubmit / PreToolUse / PostToolUse / Stop / SubagentStart / SubagentStop / PreCompact / PostCompact
    → hooks/minimax-hook.js（hook 事件 → agents/minimax.js 映射 → HTTP POST）
    → 同上状态机（agent_id: minimax，session_id 规范化为 minimax:<raw>；缺 session_id 的事件直接应答 stdout，不进 /state）
  hooks 由本地插件承载：<MINIMAX_DATA_DIR 或 MAVIS_DATA_DIR 或 ~/.minimax>/plugins/clawd-state/，manifest 用
    .claude-plugin/plugin.json（name clawd-state，hooks: ["hooks/hooks.json"]），hooks 文档按 CLAUDE sourceFormat 解析。
    不用 .minimax-plugin/（那走 MINIMAX 格式：matcher 必须非空、不支持 exec-form args）。
  handler 固定 exec-form（command=node 路径、args=[minimax-hook.js]、timeout=2 秒）：spawn 直执行、无 shell、跨平台免引号；
    MiniMax 只接受 1–10 的整数秒 timeout（越界的 handler 被丢弃；SessionEnd 事件总预算 3s），阻塞式人工审批物理不可行。
  PermissionRequest 完全不注册，也无 Notification 事件；stdout 恒为 `{}`（permissionDecision 缺省 abstain），
    不注册 /permission、不进 permission automation eligibility，Allow / Deny 全部留在 MiniMax 原生权限流程。
  插件目录整体 Clawd 独占，所有权只认结构化凭据 .clawd-managed.json，凭据与受管理路径都不得是符号链接；只有
    ENOENT/ENOTDIR 算“不存在”，其他 lstat 错误按“无法确认”处理（绝不宣告卸载）。空的 clawd-state/ 视为未占用、
    Install 会发布覆盖；非空外来目录 fail closed，且它会挡住后续 Install（卸载时给出提示）。
    staging / removal 目录固定落在数据目录（plugins/ 之外；MiniMax 把 plugins/ 下每个目录项都扫描为插件候选，含点号名）：
    install 在 staging 写全三份文件后一次 rename 发布，只覆盖空目标，非空目录 / 文件 / 链接一律拒绝；
    uninstall 先 rename 出 plugins/、复验后再删（复验失败先尝试移回，移回也失败时两个位置都报、registrationRemoved:null，
    不宣称卸载）。移走失败报 error 并保留原路径与安装意图；移走成功但删除失败时插件已离开 plugins/，按已移除提交并在
    warnings 里给出残留 .clawd-minimax-removing-* 路径。删除后返回前复查一次原位置：此时已有另一实例重新发布的插件就报仍有注册、
    不宣称卸载；复查是快照，复查之后、Settings 提交之前的安装不在本次结果里（多实例强一致需跨进程锁，未做）。进程中途崩溃可能留下 .clawd-minimax-staging-* /
    .clawd-minimax-removing-*，MiniMax 不会加载，只能手动删除；plugins/ 与数据目录跨文件系统（EXDEV）时安装和卸载都会
    明确失败，不支持这种布局。判断外来目录是否仍跑 Clawd hook 时按 manifest 声明的 hooks 文档 + MiniMax 默认规则检查
    （含裸文档外壳、按 [\\/] 拆分的反斜杠路径、不带 args 时经 shell 执行的 command 以及 commandWindows）；
    Clawd 不建模的 manifest（根 plugin.json / .minimax-plugin/ / .codex-plugin/）或读不清时按“无法确认”处理。
    node 探测失败时只保留通过 `node --version` 有界探测、且全部 handler 一致、basename 像 node、可执行的已记录路径；
    PostCompact 上报 thinking（手动压缩 idle）；agent pid：桌面版认主程序（不认会重启的 helper），CLI 把进程标题改成
    minimax-code（macOS/Linux 按名字、Windows 只看 argv 里的脚本位置，参数里的目录片段不算），CLI 退出（无 SessionEnd）
    后会话按 agent-exit 清理；启用状态在 App 内（mcode plugin enable clawd-state@local / 插件面板），磁盘不可读，
    Doctor（configMode "minimax-plugin"）与 Settings 只做提示。
  已知限制：原地 Repair 在所有权检查后逐文件写、不持锁，检查与写入之间同一用户的其他写入方把受管理路径换成链接的情况
    不在防护范围内（后续处理）；原地 Repair 与另一个实例的卸载交错时，Repair 可能在原位置重建出缺凭据的半成品目录，
    需要手动删除（与上一条同一窗口）。CLI 进程识别是启发式——脚本位于名为 @minimax-ai/code 或 .minimax-code 的目录、
    或可执行文件名为 mcode 时就当作 MiniMax CLI；Windows 桌面 helper 与主程序同名时仍可能先选中 helper，见
    known-limitations。Settings 界面不显示成功结果里的 warnings / residualPaths（Agents 页只弹“已卸载”，About
    清理只显示计数），删除失败留下的残留路径在界面上看不到。
  无原生会话标题字段：从首次 prompt 首行派生并保持首个标题（server 端 first-wins，同 traecode）。

Kimi Code CLI（Kimi-CLI）状态同步（hook-only，config.toml）：
  Kimi Code CLI（Kimi-CLI）触发事件
    → hooks/kimi-hook.js（hook 事件 → agents/kimi-cli.js 映射 → HTTP POST）
    → 同上状态机（agent_id: kimi-cli）
  Hook 注册到 ~/.kimi/config.toml 的 [[hooks]] 条目；Clawd 启动时会自动同步这些条目。

ZCode 状态同步与权限审批（hook-only，config.json）：
  状态事件 SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / PostToolUseFailure / Stop
    → hooks/zcode-hook.js（hook 事件 → agents/zcode.js 映射 → HTTP POST /state）
    → 同上状态机（agent_id: zcode，session_id 规范化为 zcode:<raw>）
  权限事件 PermissionRequest（Phase 2 起）
    → hooks/zcode-hook.js 构造权限 body（tool_name 缺失 / unknown 时 fail-closed 落回 state 路径）
    → 长阻塞 HTTP POST /permission（等待 590s；installer 注册 per-hook timeoutMs 600000）
    → 本地 bubble / Telegram / 飞书远程审批产生人工决定（automation 未审计，全部 defer）
    → 有决定时 stdout 返回最小 hookSpecificOutput（allow 裸 behavior；deny 可带 message），
      无决定 / 超时 / 断连输出 "{}" 并 exit 0，ZCode 回退原生权限流程
  Hook 注册到 ~/.zcode/cli/config.json 的 hooks.events.*（7 个支持事件全部注册）。显式 hooks.enabled=false
  或 Clawd 单项 hook enabled=false 是用户选择，启动同步 / Settings Repair 均保留，Doctor 只提示。
  旧版 zcode-cli 与当前 Electron Node-mode Resources/glm/zcode.cjs 进程均受支持；GUI shell 只有在
  命令行同时含 zcode.cjs 时才会被认作 runtime。ZCode 不进入 permission automation 白名单：
  在工具面与会话身份审计完成前，global / per-session automation 全部 defer。prefs v14→v15 迁移翻转 Phase 1 的
  zcode.permissionsEnabled=false 为 true。

opencode 状态同步（in-process plugin，~0ms 延迟）：
  opencode 触发事件（session.created / session.status / message.part.updated 等）
    → hooks/opencode-plugin/index.mjs（CLI/TUI 运行于 Bun；Desktop sidecar 运行于 Electron utilityProcess / Node）
    → translateEvent 映射（opencode v1.18 BusEvent 事件名 → PascalCase Clawd event 名；opencode 2.x 见 Plugin Notes 的 v2 节）
    → session.created 的 event.properties.info.parentID 会被记录为 child → parent 映射，child 状态上报带 headless: true
    → fire-and-forget HTTP POST 127.0.0.1:23333/state
    → 同上状态机（agent_id: opencode）
  permission.asked 通过 plugin POST /permission 进入 Clawd；决定经随机 localhost 端口上的反向 bridge 返回，
  CLI/TUI bridge 使用 Bun.serve，Desktop bridge 使用 node:http，再由 plugin 调用宿主 SDK 的 permission reply route。
  permission.replied 使用 current requestID/sessionID 契约回送 completion lifecycle；同一 request 的 asked/replied
  在 plugin 内因果串行，lifecycle 最多投递 3 次。Clawd 只按 agent/request/canonical session/bridge generation
  精确清理 pending UI、timer 与 notification，不向宿主反向发送第二次决定。

opencode 托管 generation 注册（#1026）：
  registry gate：agents/opencode-family.js 每个成员显式声明 managedMaterialization。opencode 为 true，
  MiMo 本次保持 false；该 flag 同时 gate materialize、ownership classifier、managed Doctor 与 generation cleanup，
  不得从 runtime / 平台 / permissionApproval 推导。
  默认布局（目标 home，不是 Clawd 安装目录）：
    <home>/.clawd/integrations/opencode-family/<agentId>/
      homes/<sha256(canonical-config-dir)>/
        owner.json                  // literal clawd-on-desk.opencode-family.target
        mutation.lock/lock.json     // 独立 literal clawd-on-desk.opencode-family.target.lock
        generations/<bundleHash>/
          manifest.json
          <agentId>-plugin/{index.mjs,package.json}
          opencode-family-plugin/{core.mjs,session-ids.mjs}
          [<agentId>-plugin-v2/index.mjs]   // opencode only (#1039)
  数据流：Settings Install / startup sync / CLI install / Doctor Repair
    → opencode-family-install 解析 target（canonicalizeTargetPath 是唯一路径身份）
    → 取 target-scoped mutation lock
    → 校验/写 owner record，materialize 内容寻址 generation（stage → 复验 hash/manifest/结构 → rename）
    → entry ownership planner 分类所有候选文件（string/tuple、legacy source、verified copy、owned stale、
      单一 missing legacy、modified/corrupt/unknown fail closed）并收敛为恰好一条 canonical entry
    → masked lower-priority 文件先清、effective 文件最后写，写后重读 postcondition。
  basename 不构成所有权；身份不清时 fail closed 且零 config mutation。options.pluginDir 是 test-only expected
  canonical override（跳过 generation/manifest/boundary，但仍执行 ownership、唯一 entry 与 read-back）。
  tuple 契约（OpenCode 1.18.31 真机证据，2026-09-17）：隔离 XDG_CONFIG_HOME 下运行
  `opencode debug config`，`plugin` 只接受 string 或 `[specifier, optionsObject]`（第二项必须是普通对象）；
  `[["/abs/opencode-plugin"]]`（Missing key plugin.0.1）与 `[["/abs/opencode-plugin","/b"]]`
  （Expected object）都被宿主拒绝。因此解析器只认长度 2、首项 string、次项 plain object 的 tuple；其他 array
  归 malformed/foreign 原样保留。重写 tuple 只替换 `plugin[index][0]`，options 值级保留，绝不把
  `[canonical, options]` 写回造成嵌套。多个 safe-owned tuple options 冲突时 `tuple-options-conflict` 零 mutation。
  MiMo CLI 继续用宽规则；桌面端（`verifyPluginOwner`）遇到路径和当前安装不同的同名条目，还要求目录里 `package.json` 的 name 是 `clawd-mimocode-plugin`，或者目录已不存在且上一级是 `hooks`，其余同名条目视为第三方、原样保留，体检用同一条规则。
  卸载：只有 proven-owned entries 被移除；配置不再引用 targetRoot 后才清理 owned generation，再释放与本次
  source 匹配的 owner record。有效 generation 先原子改名到同级非 canonical `.cleanup-*` 再删除；文件占用使删除
  失败时，hash 槽仍已释放，residualPaths/warning 指向隔离目录，后续安装可重新物化。对旧版本已经留下的半残
  canonical 目录，Repair 只在 released owner 的 bounded history 精确证明该 entry 且 effective config 无活动 Clawd
  entry 时，将其原子隔离为 `.recovery-*` 后继续；active/foreign/unproven residual 仍 fail closed，不覆盖可疑 bytes。
  Windows NSIS 默认升级时向旧卸载器传 `--updated`，跳过集成清理；真卸载和显式 `--delete-app-data` 仍会清理。
  configPath-only 调用（Windows NSIS cleanup）仍扫配置，返回
  managedFilesRemoved:false + managed-root-unknown warning。Settings Uninstall 以 registrationRemoved
  true/false|null 判定是否提交 integrationInstalled:false；残留文件只 warning。
  lock：被持有时不并发写；interactive Install/Repair/CLI/Uninstall/About cleanup 只做一次短而有界、可注入 delay
  的重试，startup automatic 不等待直接 skipped；只有合法记录、超过 owner timeout 两倍且 PID 明确 ESRCH 才
  atomic quarantine 接管，corrupt/foreign/live/EPERM 不接管；release 只删自己 token 的记录与随后为空的精确目录，
  禁止 recursive cleanup，release 失败以 warning + residualPaths（精确 lock path）暴露，不掩盖主结果。
  owner 的 `activeSourceMarker` 必须是 `<activeSourceRoot>/<pluginDirName>/index.mjs`
  （共享 canonical 身份、Windows 折叠大小写）且为 regular file；目录/dangling/错 plugin 目录/root 不匹配都不算 live。
  同一 target 的 live source owner 冲突一律 `owner-conflict` 且 byte-identical；旧 owner 的 marker 已不存在时，新
  source 在锁内重读并原子接管 owner（config 已 canonical 也不例外）；锁内若 config 与当前 source owner 都已被并发
  操作收敛，则零 mutation、零 materialize 返回 skipped。
  离线安全：managed core 在 host-invoked initializer 最顶部运行 evaluateManagedLayoutGate。layout 匹配但
  owner literal/schema/agent、64-hex target hash、绝对且 hash 自洽的 canonicalConfigDir、有界绝对 history、source
  pairing、marker 结构或 regular-file 任一不符（含缺失/损坏）时，
  在任何 log truncate / PID walk / bridge / handler 注册之前返回空 handler（inert）。完整 generation 被复制到
  layout 外因缺少 owner record 而 inert；source-direct 模式行为不变。Doctor 使用独立 managed inspector
  （descriptor managed flag + 注入 fs），输出 canonical ok、legacy/duplicate 可 Repair、
  modified/corrupt/unknown/owner-conflict needs-review 无 Fix，masked ambiguous 作为 supplementary warning
  只影响 modal attention，不改变 aggregate。

MiMo Code CLI 与 Xiaomi MiMo Desktop 共用 `mimocode` 安装和启用状态。Desktop 有国内版（`Xiaomi MiMo`）和国际版（`Xiaomi MiMo AI`）两个独立数据目录，可同时安装。Desktop 的 Node 引擎按插件注册来源过滤，只保留 `MIMOCODE_CONFIG_DIR`（`Xiaomi MiMo/engine-config` 或 `Xiaomi MiMo AI/engine-config`）内的注册。Desktop 启动时重建 `mimocode.json`，再合并 `mimocode.jsonc` 的插件来源。安装器、Doctor 和清理流程将每个已初始化的桌面版作为独立目标，禁止对桌面端套用 CLI 的多文件候选和清理规则。国内版在 Windows 26.1209 上验证过；国际版在 macOS 26.1120 和 26.1218 上验证过登记和加载，状态事件在 26.1120 上验证过，工具调用和权限气泡未验证。其他组合仅按相同目录结构探测。

MiMo Code 状态同步（in-process plugin，~0ms 延迟）：
  MiMo Code 触发事件（session.created / session.status / message.part.updated 等）
    → hooks/mimocode-plugin/index.mjs（插件跑在 CLI 的 Bun 进程或桌面端的 Node 引擎内，共享 @mimo-ai/plugin SDK）
    → translateEvent 映射（与 opencode 同源的事件名 → PascalCase Clawd event 名）
    → session.created 的 event.properties.info.parentID 会被记录为 child → parent 映射，child 状态上报带 headless: true
    → fire-and-forget HTTP POST 127.0.0.1:23333/state
    → 同上状态机（agent_id: mimocode）

Pi 状态同步（global extension，state-only）：
  Pi 触发 session_start / before_agent_start / tool_call / tool_result / agent_end 等事件
    → ~/.pi/agent/extensions/clawd-on-desk/index.ts（Pi extension runtime）
    → hooks/pi-extension-core.js 映射为 PascalCase Clawd event 名
    → HTTP POST 127.0.0.1:23333/state
    → 同上状态机（agent_id: pi）

OpenClaw 状态同步（in-process plugin，state-only）：
  OpenClaw 触发 session_start / model_call_started / before_tool_call / after_tool_call / model_call_ended 等事件
    → hooks/openclaw-plugin/index.js（plain ESM default object，OpenClaw plugin loader 直接识别）
    → 映射为 PascalCase Clawd event 名，POST body 只发送 allowlist 字段
    → fire-and-forget HTTP POST 127.0.0.1:23333/state
    → 同上状态机（agent_id: openclaw）

Hermes Agent 状态同步（Python plugin，Hermes SDK）：
  Hermes 触发 on_session_start / pre_llm_call / post_llm_call / pre_tool_call / post_tool_call / on_session_end / on_session_finalize / on_session_reset
    → hooks/hermes-plugin/__init__.py（plugin 跑在 Hermes worker 进程内）
    → 映射为 Clawd event + 同步 HTTP POST 127.0.0.1:23333/state
    → 同上状态机（agent_id: hermes）
  终端聚焦 metadata 在 plugin register 时用 daemon thread 异步解析进程树；首个 hook 可不带 source_pid。

DeepSeek Harness 状态同步（in-process plugin，web profile 与桌面版两个承载方，experimental）：
  DSH 公开 session/created / session/event / session/disposed
    → @dsh-external/dsh-clawd-bridge（Node ESM plugin，运行在 DSH 进程内）
    → 每个 session 独立 FIFO POST 动态发现的 127.0.0.1:23333-23337/state
    → src/dsh-state-sequence.js 用持久 event.seq / exclusive session.seq watermark 拒绝 stale、duplicate 和 dispose 后 late event
    → 同上状态机（agent_id: deepseek-harness，session_id: deepseek-harness:<raw>）
  bridge 只发送 event、state、工具名、cwd 和 seq 等 allowlist 字段；不发送 prompt、arguments、result 或 conversation。

opencode 权限气泡（event hook + 反向 bridge，非阻塞）：
  opencode 请求权限 → event hook 收到 permission.asked
    → plugin POST /permission（带 bridge_url + bridge_token）→ Clawd 立即 200 ACK（不挂连接）
    → Clawd 创建 bubble 窗口 → 用户 Allow/Always/Deny
    → Clawd POST plugin 的反向 bridge → bridge 用 ctx.client._client.post() 调 opencode 内置 Hono 路由 /permission/:id/reply
    → opencode 执行对应行为（once/always/reject）
  用户先在 opencode 原生 UI 回答 → event hook 收到 permission.replied（sessionID/requestID/reply）
    → plugin 同步失效 request 的反向 target，并在同 request asked POST 之后发送 replied lifecycle
    → lifecycle 使用 lifecycle_bridge_url/token（不复用普通 bridge 字段，对旧 Clawd fail-safe）
    → Clawd exact-match 删除该 request 的本地 pending、bubble、timer 与 notification
    → 不调用 reverse bridge，不复制 reply，不产生第二次宿主决定

MiMo Code 权限气泡（event hook + 反向 bridge，非阻塞，与 opencode 同源协议）：
  MiMo Code 请求权限 → event hook 收到 permission.asked
    → plugin POST /permission（带 bridge_url + bridge_token）→ Clawd 立即 200 ACK（不挂连接）
    → Clawd 创建 bubble 窗口 → 用户 Allow/Always/Deny
    → Clawd POST plugin 的反向 bridge → bridge 用 ctx.client._client.post() 调 MiMo Code 内置 Hono 路由 /permission/:id/reply
    → MiMo Code 执行对应行为（once/always/reject）
  MiMo Code 原生 UI 的 permission.replied 走同一 request-specific completion lifecycle；共享 core 与自动化已覆盖，
  但发布物真机验证必须单列，不能从 OpenCode 真机结果推断。

DeepSeek Harness 权限气泡（approval waterfall，阻塞）：
  DSH approval/request → bridge prepend listener 挂起 POST /permission
    → 独立 DSH adapter 创建仅 Allow Once / Deny 的 bubble（无 suggestions / Always / Go to Terminal）
    → allow / deny 分别映射为 allowed-once / rejected
    → 204、断连、DND、disabled 或所有审批通道无决定时 bridge 调 next()，交还 DSH 原生审批流程
  问题仍只由 DSH 原生 provider 回答，桥接只上报 request / resolved 两个信号（不带正文），Clawd 弹只读提醒卡。
  web profile 与桌面版共用同一条 adapter；macOS 已真机验证开着 DND 时桌面版弹自己的原生审批框并能作答；Windows 上桌面版的会话已真机验证（宿主开着也能加载新加的插件），审批尚未真机验证（见 dsh-setup.md）。

远程 SSH 状态同步（反向端口转发）：
  远程服务器上的 Claude Code / Codex CLI / Copilot CLI / CodeBuddy
    → secure hooks 只 POST 到 profile pin 住的远端转发端口
    → SSH 隧道落到该 profile 的临时本地 ingress
    → ingress 校验 routing nonce 并写入 profileId canonical namespace
    → 同上状态机（CLAWD_REMOTE=1 + CLAWD_SSH_REMOTE=1，跳过远端 PID 聚焦）
  secure identity 缺失/损坏时 fail closed，不回退 23333-23337 扫描；
  通用本地 /state 与 /permission 不作为 SSH 隧道目标

WSL 状态同步（本机 loopback，但 PID 属于 Linux VM）：
  WSL 里的 hook 用 Linux `ps` 解析进程字段，又经 127.0.0.1 发到 Windows Clawd；
  Windows 打开进程时忽略 PID 低两位，所以 Linux PID 可能正好对上无关的本地活进程。
  服务端按请求自身标记（`wsl_distro` 非空或 `host: "wsl:<distro>"`）剥离与 Remote SSH
  完全相同的进程字段（sourcePid / wtHwnd / agentPid / pidChain / editor / tmuxSocket / tmuxClient）；
  `orcaPaneKey` / `cwd` / `host` / `wsl_distro` 保留。
  清理决策对带 WSL 粘性标记的会话一律不再探测 PID（没有 agent-exit / source-exit /
  working-source-exit），工作态照常按 working timeout 转 idle，空闲超时后按 `unreachable` 清除；
  `sessionStaleMs === 0` 时不按年龄删除。
  因此 WSL 会话没有按进程退出的清理，只按空闲超时清除。
  per-session 自动化身份用的 agentPid 只按 Remote SSH 剥离（有意的例外，见 server-route-state.js /
  server-route-permission.js），所以 WSL Codex 的资格与修复前一致；它的会话信任随会话被超时移除而结束，
  而不是随进程退出（已知缺口，后续跟进）。

权限决策流（Claude Code HTTP hook，阻塞）：
  Claude Code PermissionRequest
    → HTTP POST 127.0.0.1:23333/permission { tool_name, tool_input, session_id, permission_suggestions }
    → main.js 创建 bubble 窗口（bubble.html）显示权限卡片
    → 用户点击 Allow / Deny / suggestion → HTTP 响应 { behavior }
    → Claude Code 执行对应行为
    → 子 agent（Task）内触发的请求带 agent_id（实例 uuid）/ agent_type；server-agent-id.js 归一化为
      claude-code 并标记 subagent 来源，`agents["claude-code"].subagentPermissionsEnabled=false`（#451
      子开关）时直接断开连接让 CC 回落终端提示（ExitPlanMode / AskUserQuestion 豁免）

权限决策流（Codex official PermissionRequest command hook，阻塞）：
  Codex PermissionRequest
    → hooks/codex-hook.js POST /permission { tool_name, tool_input, tool_input_description, session_id, turn_id }
    → 默认 auto 模式：准确的本机 session / turn 记录确认 user reviewer 时才由 Clawd 展示 Allow / Deny；自动 reviewer、MCP / app 覆盖、远程 / WSL、无法确认或过期记录立即 no-decision，Codex 继续处理
    → 显式 intercept 模式：main.js 创建普通 Allow / Deny bubble，用户点击后 codex-hook.js stdout 输出官方 JSON decision
    → 旧 native 偏好规范化为 auto；升级时旧 intercept / native 统一迁到 Auto 一次，之后重新选择的 Intercept 会保留。Settings → AI Coding Tools → Codex 的「审批方式」行说明当前路由；「高级 → 所有审批都交给桌宠」开关打开对应 intercept、关闭对应 auto，底层值和命令不变。Permissions & approval → On this machine → per tool 的摘要行可跳转并聚焦该高级开关
    → DND / disabled / bubble hidden / Clawd unavailable 时 stdout "{}"，Codex 回到原生审批提示
```


### Kiro IDE

Kiro IDE（`kiro-desktop`）通过受信任工作区的全局 hooks 上报 SessionStart、UserPromptSubmit、PreToolUse、PostToolUse、Stop。安装器管理 `~/.kiro/hooks/clawd-on-desk.json`，仅精确两 token 的 Node + `kiro-desktop-hook.js` basename 证明条目所有权。Windows 使用 `windowsWrapper:"none"` 供宿主 shell 执行，hook stdout 始终零字节。与 Kiro CLI 和 KiroCrew 各自独立。

`agents/kiro-desktop-log-monitor.js` 每 5 秒发现最近 24 小时内变动的会话文件，最多跟踪 64 个，每秒增量读完整 JSONL 行。每文件每轮读取上限 1 MiB、单行上限 256 KiB，身份变化、缩短或已消费换行边界被改写时重设基线。首次发现只记历史基线，退役偏移用最多 500 条的 LRU 保留。只提取确认关联字段和清洗过的 200 字问题，并读取 `session.json.workspacePaths[0]` 作为聚焦后备。

`src/kiro-desktop-runtime.js` 将监视器的 raw session ID 在入口规范化一次，再交给独立的 `kiro-desktop-interactions.js` 账本。账本按 executionId、toolCallId、consentRound 精确解决，每会话最多 20 条、总会话最多 200。每条 pendingSince 取加入时的注入时钟，超过 24 小时后失效，以兜住漏读的解决或进程退出信号。getPendingSessionIds／getLatest 读取时移除过期条目并触发 onChange，复用 state 每 10 秒的既有清理节奏收卡、撤等待投影，并恢复普通会话过期规则。状态呈现将已有本机会话投影成 pendingAttention，canonical state 与 PID 保留，未决确认保护会话免于纯年龄过期，未出现 hook 的会话只弹卡。Stop／UserPromptSubmit、会话删除、监视器退役或重置都会清对应账本。observed／recovered 的 turn_end 都仅清对应 execution 的账本。取消一轮后若未触发 Stop，由正常工作超时回到待机。小结仅计 PreToolUse 工具数，开始与完成能力保持 null。

`kiro-desktop-reminder.js` 单独管理每会话一张只读卡。关闭卡面保留未决事实，后续新键允许再提醒。勿扰、通知策略、全局权限气泡、agent 启用状态及提醒开关控制卡面，卡片无自动过期。设置关闭通知／全局权限气泡／全部气泡时立即清卡，账本仍驱动等确认呈现。相关策略、提醒开关或勿扰恢复后重新同步未决卡片，用户主动关闭过的键继续保持关闭。停用或卸载停止监视器并清账本，代次栅栏丢弃旧回调。应用启动要求已提交的 enabled 和 integrationInstalled，Settings 在安装成功或重新启用时显式传安装意图。

## Local Claude Session History

- Windows 的 inactive recovery lease 在相同的交互式 v2 PID cache 仍存在、PID 匹配且两个进程仍存活时保留启动身份，供下一轮 cache-hit hook 重用；不会刷新时间或当作活动会话恢复。缓存丢失 / 不匹配、进程退出或缺失 Windows 启动身份时仍按 10 分钟清理；100 文件预算优先清理不再承载缓存身份的 inactive 记录，必要时仍可淘汰最旧的 inactive 记录。恢复活动行时继续独立校验当前进程启动身份，不以缓存存活代替 PID 复用校验。
- `hooks/session-history.js` 保存独立的本机会话索引，不能放宽 `session-recovery-lease.js` 的进程存活条件。lease 用于恢复仍在运行的状态，history 用于在进程退出或重启后找到可手动继续的旧会话；历史行本身不是 live session，不进入状态机、HUD、recap 或权限自动化。
- Claude command hook 在 POST 前 best-effort 写入 `~/.clawd/session-history-v1/`，Clawd 离线也能记录。只覆盖本机交互式 Claude Code；remote、WSL、headless 和其他 agent 不写。保存 session ID、cwd、显式标题、状态和时间，不保存 prompt 派生标题、回复或工具内容；它是索引，不是 transcript 备份。目录 / 文件权限为 0700 / 0600（POSIX）。
- 有效记录按 30 天 / 200 条清理，Dashboard 主列表最多展示 25 条已确认（transcript 在且 cwd 现存）的行，未确认可恢复的行进默认收起的折叠组。每条记录复用 lease 的跨进程锁，锁内读取、合并并原子替换；同毫秒 terminal 事件优先。清理非阻塞拿锁并重读，跳过正在写入或已更新的行；无效 / foreign / future-schema 文件保留且不计入有效记录预算。主进程只回收 PID 明确已不存在的历史锁，未知 owner / 探测错误不能接管。
- `src/session-history-loader.js` 除生成显示标题外不读取内容：没有显式标题时，读取探测定位到的 transcript（记录 cwd 对应项目目录内，或跨项目目录命中的那个副本）的第一条用户输入，按 live prompt 标题的同一套规则（`hooks/cursor-session-title.js` 的 `extractPromptTitle`：第一非空行、命中密钥正则不给标题、最多 40 字）生成标题，只用于显示、不写入历史记录，提取结果按 transcript 路径 + mtime + size 缓存。标题只对最终返回的行提取（confirmed 前 `limit` 条，以及 `other` 组内探测为 present 的行），被截断或探测未确认的行不打开文件。transcript 在记录 cwd 对应的项目目录内缺失，或项目目录不存在时，按 session ID 跨项目目录查找；项目目录存在且完整扫描未命中才标为已丢失，访问失败或扫描不完整为 unknown。历史、探测和启动共用 `hooks/claude-session-id.js` 的安全 ID 规则。boot 时间是 wall clock 与 uptime 的近似值，跨 boot 且没有 terminal 事件的行才标为中断；这不是崩溃检测器，`Stop` 也可能是正常一轮结束。debounce Stop（后台任务 + 已有最终回复）按该轮结束记录（`endedAt` 落盘，实时状态机在安静窗口内没有被后续事件取消时完成），hold 类 Stop（`stop_hook_active`、session cron、没有最终回复的后台任务、后台 typed subagent）不算结束；尾随的 SubagentStop 只是收尾证据，在 lease 和 history 里存储的状态只会从 juggling 收成 working，收尾写入时 cwd / 标题等元数据仍按原规则合并，不创建记录、不推进时间戳，因此晚到的 Stop 仍能正常结束这一轮。
- `src/session-history-runtime.js` 是唯一手动恢复 owner。只接受受信任 Dashboard 发来的 agent / session ID，在 main 重读已保存 cwd，并重新检查已安装、已启用和本机 live 状态；remote / WSL / 其他 agent 的同名 ID 不应误挡本机恢复。不会根据历史自动启动 agent。
- 同一 session 的并发恢复合并为一次请求。启动器 `ok:false` 必须返回失败；终端成功提交只返回 `submitted`，不是“会话已恢复”。main 保留 30 秒确认窗口，页面重开也继续禁点；现有 hook/state 路径报告本机 live 后移除历史卡。超时只允许用户检查终端后手动重试，不自动重试，也不伪造 live 状态。

## Local Permission HTTP Boundary

The local `POST /permission` endpoint is a native hook/plugin interface. Before
reading the body or recording a hook event, `src/server.js` rejects any `Origin`
header (including empty or `null`), an HTTP Host other than explicit
`127.0.0.1`, `localhost`, or `[::1]` with an optional valid port, and a media type
other than `application/json` (parameters such as `charset=utf-8` are allowed).
Duplicate Host or Content-Type fields are rejected. Forwarded headers do not
grant access, and OPTIONS does not enable cross-origin preflight.

These are browser-request guards: loopback binding and CORS response restrictions
alone do not prevent a simple cross-origin POST from creating approval UI.
Rejected requests receive an empty 400/403/415 response and a closed connection,
without a Clawd success marker or an agent approval/denial. Native hooks retain
their own no-decision fallback. Custom proxies targeting the local endpoint must
preserve this native request contract; a browser frontend is not supported here.

This does not authenticate unrestricted same-user processes, which can construct
the permitted headers. A token stored in a same-user-readable runtime file would
not provide that isolation either. Receiving an `allow` on a caller's own HTTP
request does not establish authority over another pending request. Pi's legacy
state-only response and Task passthrough semantics remain unchanged.

Authenticated Remote SSH traffic retains its separate profile-bound nonce
ingress and trusted profile stamping; these local checks do not replace that
contract. `/state` is outside this permission-specific guard.

Regression evidence uses the real HTTP router and permission ownership module
in `test/server-permission-ingress.test.js`. The Electron fixture additionally
checks a cross-origin loopback webpage and real approval windows with isolated
user data, no installed hooks, no remote clients, and no executed agent tools.
It does not establish public-Internet reachability across browser-specific local
network access controls or replace real agent/OS compatibility checks.

## Local Recap Projection

The recap is a local projection of accepted runtime activity, not a second observer at the HTTP or `updateSession()` entry. After agent gates, Codex source/replay arbitration, permission provenance handling, subagent filtering, and completion arbitration settle, `src/state.js` maps the accepted boundary through `src/recap-metrics.js` and sends an allowlisted canonical event to `src/recap-runtime.js`.

`src/recap-journal.js` freezes the desktop civil time and replaces any stable scope/session/dedupe identities with installation-local HMACs before appending a 14-day ticket. The same normalized record updates `src/recap-aggregate.js`; `src/recap-coverage.js` independently records when Clawd could receive signals. Daily aggregates and coverage remain bounded to 400 local days under `~/.clawd/recap-v1/`. Query IPC returns only the broad `local` / `wsl` / `remote` scope class and never returns HMAC values, profile IDs, or distribution names. Startup rebuilds the 14-day aggregate in bounded event-loop batches; unsupported pre-release aggregate/coverage schemas are quarantined instead of migrated.

DND remains an interaction/visual gate and does not stop recap or coverage. Suspend, process shutdown, and `recapEnabled=false` close coverage. Historical records retain the time zone, UTC offset, local date, and local hour captured at acceptance; Codex JSONL uses only an accepted line's trusted timestamp. See `docs/guides/recap.md` for the full metric, privacy, and DST contract.

## Runtime Ownership Boundaries

`src/main.js` 是 composition root，不再是各子系统的实现 owner。新增或修改行为时先进入对应 owner，避免把逻辑重新堆回 `main.js`：

| Boundary | Owner |
|---|---|
| HTTP `/state` / `/permission` | `src/server-route-state.js` / `src/server-route-permission.js`；`src/server.js` 负责监听、端口与组合 |
| official hook / local monitor 仲裁 | `src/agent-runtime-main.js`，配合 `src/codex-turn-fence.js` / `src/codex-official-activity.js` |
| 双窗口与浮层 | `src/pet-window-runtime.js` 创建/定位 render + hit window；`src/floating-window-runtime.js` / `src/topmost-runtime.js` 管浮层重排与 z-order |
| Settings 写入与副作用 | `settings-controller` 是唯一写入者；`settings-actions*` 是 pre-commit gates；`settings-effect-router` 是 post-commit runtime effects |
| Settings UI | `settings-ui-core` 持有 shared UI state，`settings-renderer` 是侧栏/tab shell，业务页在 `settings-tab-*` |
| Quota reminders | `quota-alerts-runtime` reads source-separated account snapshots; `quota-alerts` owns bounded hashed dedup history; `quota-notifications` acknowledges native delivery. Controls live in Sessions → Quota ring & reminders and use the Settings controller. |
| Theme | `theme-loader` 是 stateless loader；`theme-runtime` 是唯一 active-theme owner |

Quota reminders remain disabled until explicitly enabled. They use existing quota collection,
require fresh per-window confirmation after startup, and never make account requests.
DND or failed notification delivery preserves eligibility. The settings-only test notification
is owner-gated, does not mutate quota/history, and uses the same settings i18n as native alerts.
See `docs/guides/quota-reminders.md` for thresholds, recovery and retention.

Only Claude Code and Antigravity slot names supply a display window (FiveHour or
Weekly) when their reports omit windowMinutes; Codex-family slot names are never
guessed, because the "primary" slot is not reliably the 5-hour window (see the
comment at the top of `hooks/codex-rate-limits.js`). An explicit reported
duration remains authoritative. Failed delivery retries after 30 seconds,
doubles to a 15-minute cap, and never consumes eligibility. Cooldown is private
in-memory state per source/window and only for the last failed candidate; a new
window or a different candidate (such as a more urgent threshold) starts fresh,
and it is discarded with its history owner.
DND suppresses attempts without extending cooldown. Native show acknowledges
system acceptance; the localized Test result points to OS notification settings
when no banner appears. The Windows balloon fallback still acknowledges dispatch.

`state.js` 的 session snapshot 是共享 schema：Dashboard、Session HUD（含 Orbit quota ring）以及可选 Telegram completion、Discord presence、LAN PWA 等 consumer 都会读取它。新增、重命名或删除字段时必须检查全部 consumer，不能只看 Dashboard/HUD。

## WorkBuddy Native Session Titles

`hooks/workbuddy-hook.js` forwards `transcript_path` and marks a prompt first-line fallback with `session_title_from_prompt`. A fallback cannot replace a formal title. Only the first nonblank prompt line is considered, with secret-looking lines rejected before truncation; message bodies are not forwarded.

After a local WorkBuddy session has been accepted, `src/agent-runtime-main.js` owns a `workbuddy-session-title` observer. It reads the matching `sessions` row from `workbuddy.db`, preferring `custom_title` to `title`. Roots are an absolute `WORKBUDDY_CONFIG_DIR`, `~/.workbuddy-ai`, and `~/.workbuddy`; the home owning the supplied transcript takes precedence for titles when both generations exist. Cwd mismatches and titles over 4 KiB are rejected. Title search may span homes, but the lifecycle is reported only when the owning home is known — the home holding the transcript, or a home pinned by the decision that retired the session. With no transcript under a known home, the lifecycle is unknown and is never inferred from another home's archive copy: `status = 'archived'` or a non-null `deleted_at` in that home retires the card through the runtime's `dismissSession` (not a completion — no sound, recap, or completion push) and starts suppression of late local hooks, which synchronously re-read the *same pinned home* and only drop the event while it is still archived/deleted. A missing or unreadable owning home is "unknown" and never retires a card. A table without the `status` column falls back to the original title-only query: titles still work, lifecycle is unknown. Databases are opened read-only and closed after each read; under WAL mode SQLite may maintain its own `-shm`/`-wal` side files, but Clawd never writes database content or settings. Absent homes are never created.

When SQLite is unavailable or the database cannot supply a title, the observer reads session-scoped `ai-title` / `custom-title` JSONL metadata using `src/jsonl-session-title.js`, the incremental reader shared with Qoder. Only SQLite can report the archive/delete lifecycle; the JSONL fallback supplies a title only. WorkBuddy reads at most 1 MiB of new transcript bytes per scan, retains bounded partial lines, and ignores other sessions and message records. A two-second poll discovers delayed generated titles and idle renames without requiring a new hook. Immediate reads are rate-limited to one per poll window per session, and a `SessionStart` (WorkBuddy 5.6.x sends one every turn) replaces the observer identity — so a read started before the turn cannot annotate the resumed lifecycle — while carrying the rate-limit window over. It keeps the JSONL reader's accumulated progress only for the same file, not merely the same path: the observer samples the transcript's `dev`+`ino` once per event, records exactly that sample, and resets the reader when the file was replaced or the identity cannot be read — while preserving the conversation's rate-limit window. At most 256 surviving local sessions are observed; `track` and `beginTurn` share that cap. End, disable/uninstall, eviction, same-id resume, and shutdown invalidate pending reads; remote, WSL, and headless sessions never read local WorkBuddy storage.

Native titles enter `updateSessionMetadata` with an explicit WorkBuddy ownership guard. They use the existing session snapshot consumed by HUD/Dashboard and do not refresh activity timestamps, change state, replay completion, or create missing sessions.

The same two-second observer also reads `session_usage.used` and `session_usage.size` through the already-open read-only database handle, after matching the session row and cwd. Context is taken only from the known transcript-owning or pinned home; another home's same-id row can supply a title but never context. Missing cwd retains the existing exact-session/home scope, while a known contradictory cwd is rejected. These are WorkBuddy's native displayed context gauge and effective budget, including its own estimates and compaction resets, rather than accumulated billing tokens. `sessions.context_window` is an optional override, not the effective denominator; neither model limits nor transcript cache counters are guessed. Safe integer `used >= 0` and `size > 0` become `contextUsage` with source `workbuddy`; over-budget percentages clamp to 100. Native numeric `0/0` is a cost-only event ignored by WorkBuddy's UI, so an older backend persisting it preserves the last-known gauge (or stays unknown before the first gauge); `0/positive-size` is a real 0%. Other readable missing or invalid usage rows clear only prior `workbuddy-native` context, while unavailable SQLite, missing usage tables/columns, and read failures preserve it. Archived/deleted rows retire before any context callback. Context can update without a title or another hook, with the existing async lifecycle/scope fences, cap and local-only gates. It annotates live sessions through `updateSessionMetadata` without changing state or activity timestamps; HTTP/remote usage never gains the native provenance merely by naming WorkBuddy.

## Cursor Hook Commands And Session Titles

Cursor Windows hooks 由 PowerShell 执行。`cursor-install.js` 用 `& "node" "cursor-hook.js"` 直连，避免额外 `cmd /s /c` 解析丢失含空格路径的引号。marker 识别同时支持旧明文命令和 PowerShell EncodedCommand；注册只更新 Clawd-owned entry，并把同事件重复的 owned entry 收敛到首条，保留首条其他设置及全部第三方 hooks。

Cursor hook 的 stdin 等待由共享 reader 单独限时；800ms 状态发送 watchdog 在同步进程/标题信息收集结束后才启动，避免慢 Windows 快照耗尽发送预算。stdout 在发送完成、失败或 watchdog 到期时统一输出；Clawd 离线或发送失败仍保留 `beforeSubmitPrompt` 的 `{continue:true}`，不阻塞 Cursor 原生流程。

`hooks/cursor-session-title.js` 只读标准 Cursor desktop profile 的 `User/globalStorage/state.vscdb`，按 conversation ID 查找 `composerHeaders`、旧 `ItemTable['composer.composerHeaders']` 或 `cursorDiskKV['composerData:<id>']` 中的 `name`。Windows 根目录来自 APPDATA，macOS 为 `~/Library/Application Support`，Linux 为 XDG_CONFIG_HOME 或 `~/.config`；自定义 `--user-data-dir` 不做扫描。单个 JSON record 最多读取 1 MiB，数据库缺失、损坏、锁定、未知 schema 或 SQLite 不可用都不阻塞状态 hook。`node:sqlite` 从 Node 22.13 / 23.4 起无需 flag；项目最低 Node 22.12 未开启实验模块时仍保留状态与 prompt fallback。

Cursor 3.19.19 会把 stderr 非空标记为 Hook execution error，即使 exit 0 且 stdout 合法。helper 仅在同步加载 `node:sqlite` 期间过滤 Node 的固定 SQLite ExperimentalWarning，随后立即恢复 warning handler；不得全局关闭其他警告。

没有可用名称时只在 `beforeSubmitPrompt` 使用 prompt 第一条非空行，沿用 Claude/Trae 的 secret-looking 过滤策略，先检查完整行再截断。hook 只上报 `session_title`，不发送 prompt 其余内容或数据库 record。`CLAWD_REMOTE` 路径不读取本机 Cursor 数据库。标题继续使用既有 `/state` → session snapshot → HUD/Dashboard 合约。

## Reasonix Blocking Hook Budget

Reasonix 的 `UserPromptSubmit` / `PreToolUse` 从外层命令启动开始限时 5 秒，超时会阻止本次提交 / 工具调用。Clawd 仍是 state-only observer：不增加宿主 timeout，不输出权限决定，失败或放弃上报时静默 exit 0。Windows 优先用不含引号的绝对 Node / hook 路径直接启动，避免每次事件额外启动 PowerShell。含空格或特殊字符时，安装器只查询已有的 8.3 短路径，并用文件 dev / ino 核实仍指向原文件；不创建短路径、不改磁盘设置、不替换成 PATH Node。Node 路径必须无需 shell 转义，hook 路径中的 `^ & ( )` 显式转义，额外的 `--clawd-reasonix-hook=reasonix-hook.js` 参数保留所有权识别。没有安全短路径或验证失败时仍使用 EncodedCommand，以兼容旧版 Reasonix 的 Go → cmd 引号问题；该回退仍可能受慢启动影响。

`hooks/reasonix-hook.js` 保留 2000ms stdin 等待；阻塞事件在脚本开始后最多等 2200ms，且 stdin 结束后最多再等 200ms，先到者生效，为外层启动和退出留余量。同步进程扫描仍只允许非阻塞事件；非阻塞事件保留 3500ms post-stdin allowance 和 15000ms 内部截止（Stop 另含排序延迟）。慢速本机 / 远程上报可能被放弃，不能为了补状态拖住用户的原生操作；该进程内计时不能保证任意 OS 调度或启动停顿都在宿主期限内。

## Windows B1a Process Metadata Capability (#694)

Codex、Cursor Agent、Kiro CLI、CodeBuddy 和 Reasonix 的本地 Windows hook 支持一套版本化的 server-side process-chain capability。Clawd runtime owner 把以下数据写入 `~/.clawd/runtime.json`：随机 `instanceGeneration`，以及每个 agent 的 `legacy | shadow | b1a-authoritative` mode。默认始终是 `legacy`；`shadow` 和 `b1a-authoritative` 仅用于显式开发/验证，resolver 初始化或 ABI 校验失败时在写 runtime 前降级回 `legacy`。

本地 Windows、非 remote/WSL 的 hook 可以把当前 hook Node PID 和 runtime generation 放入 `X-Clawd-Hook-Pid` / `X-Clawd-Process-Instance`；headless/official/subagent 分类在 server 收到请求后完成，只有通过 effective eligibility 的请求才消费这些 header。header 只发往同一次 immutable runtime observation 指定的端口；扫描到其他 fallback server 时自动剥离。PID/generation 是 capability routing metadata，不是认证凭据。B1b adapter、自定义 HTTP Agent 和 Remote SSH 不进入该协议。

`shadow` 下 hook 仍提供 legacy metadata，server 用新 Windows resolver 做逐请求 fresh walk 并只记录 bounded parity；`b1a-authoritative` 下五个 hook 的 eligible 路径不再启动 legacy snapshot PowerShell，`/state` 和 Codex `/permission` 以 server 结果 replace/clear `sourcePid`、`agentPid`、`pidChain` 与 walk-derived editor。replace 失败必须清 stale process identity、重新计算 `pidReachable`，身份变化时清关联的 Windows Terminal HWND / Orca pane；Cursor 的 `editor="cursor"` 属于 adapter 常量而非 walk-derived 字段。Codex Desktop 保持 `sourcePid=agentPid`，普通 CLI 保持最外层 terminal 优先。Kiro 的 `sessionId="default"` 不得用于 process-chain reuse，每个请求都使用自己的 hook PID。

CodeBuddy direct HTTP `PermissionRequest` 不经过 Clawd command hook，因此没有可信 hook PID。B1a 当前只覆盖其 command state；permission-first 仍需真实协议/session identity 证据，不得伪造或从别的 session 猜测 PID。

本机 CodeBuddy IDE 的受支持 Start/Prompt 可对同次 state 请求显式申请有界 `X-Clawd-CodeBuddy-Native-Handoff` 响应。仅已通过 b1a-authoritative assessment、成功 FFI 解析、实际 canonical update 接受且精确会话/回合/transcript/client/PID 与当前 gates 一致时返回；不反射 body PID。header 绑定一次随机 nonce、hook PID、server 自身 runtime owner/端口/instance。shared transport 只在 opt-in、200 和正确 server marker 时透传第三个 callback 值，旧调用保持原快路径；hook 重新核 runtime/tuple/liveness 后仅给 worker，不写回 canonical/cache。

FFI 祖先链不含 hook PID，handoff 只在响应链 prepend 当前 hook，canonical 保持原链。已有 FILETIME 创建时间用 BigInt 加 .NET epoch 偏移转换；claims 在既有一次批查询核 hook/agent/source 出生并 pin 原 runtime，activate/runtime guard 保留此可选 authority。legacy/shadow、CLI、其它 event、Remote SSH/WSL、坏包或拒绝状态不获取此路径。prompt 在 hook 中仍零新快照，server 复用原单次 FFI，不新增服务或全机扫描。

## Multi-Agent Registry

每个 agent 定义为一个配置模块，导出事件映射、进程名、能力声明（`capabilities` 含 `httpHook` / `permissionApproval` / `mobilePermissionObservation` / `sessionEnd` / `subagent`）：

- `agents/claude-code.js` — Claude Code 事件映射 + 能力（hooks、permission、terminal focus）
- `agents/codex.js` — Codex CLI official hook 事件映射 + JSONL fallback 轮询配置
- `agents/copilot-cli.js` — Copilot CLI camelCase 事件映射
- `agents/cursor-agent.js` — Cursor Agent（hooks.json）事件映射
- `agents/gemini-cli.js` — Gemini CLI hook 事件映射
- `agents/antigravity-cli.js` — Antigravity CLI (agy) hook 事件映射（state-only，无权限气泡）
- `agents/kimi-cli.js` — Kimi Code CLI（Kimi-CLI）hook 事件映射 + permission 分类策略
- `agents/zcode.js` — ZCode config-file hook 事件映射与阻塞式 PermissionRequest 人工权限审批（automation 未审计，全部 defer）
- `agents/kiro-cli.js` — Kiro CLI 事件映射（camelCase），无 HTTP hook / 无权限 / 无 subagent
- `agents/codebuddy.js` — CodeBuddy 事件映射（PascalCase，Claude Code 兼容），支持权限
- `agents/workbuddy.js` — WorkBuddy 事件映射（PascalCase，Claude Code 兼容），state + Notification only，无 Clawd 权限审批
- `agents/qwenwork.js` — QwenWork（千问办公）hook 事件映射（state-only，无权限气泡，无 startup recovery；`processNames.linux` 为空）
- `agents/opencode.js` — opencode 事件映射 + 能力（plugin、permission、terminal focus）
- `agents/mimocode.js` — MiMo Code 事件映射 + 能力（plugin、permission、terminal focus），与 opencode 同源
- `agents/pi.js` — Pi extension 事件映射 + 能力（extension，state-only，不接管 permission）
- `agents/openclaw.js` — OpenClaw plugin 事件映射 + 能力（state-only，本地终端聚焦暂不支持）
- `agents/hermes.js` — Hermes Agent plugin 事件映射 + 能力（session、SessionEnd、terminal focus、permission；无 subagent）
- `agents/registry.js` — agent 注册表：按 ID 或进程名查找 agent 配置
- `agents/codex-log-monitor.js` — Codex JSONL fallback 增量轮询器（文件监视 + 增量读取 + 状态 / metadata fallback，不再做审批猜测）
- `src/codex-archive-tracker.js` — 本地 Codex `archived_sessions` 正向归档证据 tracker（有界异步扫描、读后快照复核、generation 作废；无同步热路径）
- `agents/gemini-log-monitor.js` — legacy Gemini session JSON 轮询器；当前 hook-only 路径不启动

运行时的 agent 安装意图 / 启停 / 权限气泡开关通过 `src/agent-gate.js` 读 `prefs.agents[id].integrationInstalled` / `.enabled` / `.permissionsEnabled`。`enabled` 仍然只表示是否处理该 agent 的事件：关闭会让 `state.js` / `server.js` 停止处理事件、清理 session / bubble；`integrationInstalled` 才表示本机 hook/plugin/extension 是否由 Clawd 维护。snapshot 缺字段时 gate 保守默认 true 以兼容旧版；新安装的 schema 会显式把 Claude Code / Codex 设为已安装且启用，其余 agent 设为未安装且未启用。Claude Code 额外有 `.subagentPermissionsEnabled` 子开关（#451，仅 claude-code 默认条目携带该 flag），控制 Task 子 agent 发起的 PermissionRequest 是否弹泡泡。

动态 custom Agent 是上述安装模型的明确例外：`customApplications` 是注册真相，validate post-pass 保证每个已注册 ID 都有 gate entry，且始终显式写 `integrationInstalled=false`、`permissionsEnabled=false`。它不会进入 integration sync map；`enabled` 只控制 `/state` ingress。删除注册项会同步清 session、权限残留和该 ID 的 recent-event ring，并删除 stale custom gate；未知的非-custom agent entry 仍保留向前兼容。

`server-hook-events.js` 的 recent-event ring 按已解析 agent ID 分桶，Settings 的“本次运行活动”和 Doctor connection test 共用这份进程内数据。非法 `custom-` identity 一律写入固定 `rejected-custom` 桶，原始 ID 最多保留 80 字符作为诊断字段，不能让随机 ID 制造无界 Map key。ring 不写 prefs，重启即清空。

## Hook And Plugin Sync

启动链路只会自动补齐 `integrationInstalled=true` 且 `enabled=true` 的缺失集成；若 prefs 文件不可读（`locked && recovered`），内存 snapshot 只是非权威 defaults fallback，整条 prefs-backed agent runtime gate 会 fail closed，本次进程不自动同步集成、不启动 monitor、不接受 state/permission ingress，也不恢复旧 session：

- `server.js` 启动后异步同步已安装且已启用的 Claude / Codex / Copilot / Gemini / Antigravity / Cursor / CodeBuddy / WorkBuddy / Kiro / Kimi / Qwen / ZCode / CodeWhale / Qoder / QoderWork / QwenWork / Reasonix hooks、opencode / MiMo Code / OpenClaw / Hermes / DeepSeek Harness plugins 和 Pi / OMP extension；Hermes 同步会先做无副作用安装探测，未安装时不创建 `~/.hermes`；DSH startup sync 不初始化缺失的 profile，只会把插件加进已初始化的桌面版 profile、并 repair 已 opt-in 的 marker-owned entry（被 DSH 关掉的插件只报 `plugin-disabled-in-dsh`，两步修复留给显式修复）
- Claude hook 同步时还会扫 `DEPRECATED_CORE_HOOKS`（当前含 `WorktreeCreate`）清掉旧版本留下的过时 Clawd hook。常规所有权仍认 command 中的字面 `clawd-hook.js` marker；兼容 #852 的外部 env 间接形式时，只有“单条简单 Node 调用 + 精确 `CLAWD_HOOK_PATH` token + 唯一事件参数”，且 `settings.env.CLAWD_HOOK_PATH` 的跨平台 basename 恰为 `clawd-hook.js` 才视为 owned。复合命令、间接 env 值和第三方同事件 hook 均 fail closed。deprecated / versioned / HTTP-only / uninstall 路径删除全部 owned 命中；active state hook 则按子项位置折叠成一条，优先保留已 canonical 的命令并保留 mixed wrapper 的 matcher / 第三方 sibling。迁移不会改写 `settings.env`；严格的反注入规则只校验外部 env Node 候选，不会拒绝安装器已解析/保留的绝对路径（如含括号的 Windows 路径）。若 env-only 事件无法验证可用的绝对 Node 路径，会保留一条 env hook 而不是降级成裸 `node`；若已有 literal hook，则保留 literal 而不让不可迁移的 env duplicate 取代它

Settings Agent 页的 Install 会执行对应 sync 并把 `integrationInstalled=true, enabled=true` 一起提交；Uninstall 会调用 marker-scoped 卸载器，并把 `integrationInstalled=false, enabled=false` 一起提交。单独重新启用一个未安装 agent 只打开事件入口，不会写本机配置；手动安装命令主要用于调试、重装或远程机部署。

CodeBuddy 的 PermissionRequest HTTP 所有权只认严格的本机 managed URL，或版本化 marker `clawd-on-desk.permission.v1`。旧 `name:"clawd"` 只有在 URL 同时属于 managed local endpoint 时才会迁移；同名第三方/custom URL 注册和卸载均不触碰。进程内 startup、Settings install/clear/repair 显式传 `{mode:"local"}` 或 `{mode:"custom",url}`；裸 CLI 与 WSL deploy 用 `{mode:"preserve"}`，防止把 marker-owned custom URL 意外改回 localhost。

CodeBuddy 的 HTTP PermissionRequest 请求体不带 `agent_id`（CodeBuddy Code 2.146 / 2.184 实测只有 `client`、`agent_type:"cli"`、`session_id`、`tool_*`、`permission_suggestions` 等字段），服务端默认会把它归为 `claude-code`，导致 agent 开关、权限条目和决策策略都按 Claude Code 走。因此安装器给指向 managed URL 的权限 hook 写入 `headers: { "X-Clawd-Agent-Id": "codebuddy" }`（CodeBuddy HTTP hook 原生支持 `headers`），已有 hook 缺头时补上并保留其他头；自定义 URL 保持用户原样。`resolveHookAgentId` 只在 body 没有 `agent_id`、`hook_source` 和 subagent 标记时读这个头，且只接受注册表中声明 `httpHook` 的 agent，其他值回落默认。Remote SSH ingress 原样转发请求头，所以本机和远程同一套规则；它要求权限 URL 的 query 只有 `nonce`，不能改用 query 传 agent。

安装器写 `~/.codebuddy/settings.json` 时保留原文件权限位（0600 的配置可能带 provider token），并先 realpath 再原子写入，软链接到 dotfiles 的配置写回目标文件而不是被替换。

### Claude 多配置目录（#1250）

Claude Code 用 `CLAUDE_CONFIG_DIR` 选择配置目录（settings、会话、登录），很多人同时用 `~/.claude` 和 `~/.claude-work`。Clawd 仍是**单进程单桌宠**：

- **主目录**：Clawd 自身解析到的目录（`CLAUDE_CONFIG_DIR`，否则 `~/.claude`），行为与以前完全一致，包括 statusline。
- **额外目录**：`prefs.agents["claude-code"].configDirs = [{ dir, label }]`（`hooks/claude-config-dirs.js` 负责规范化、标签推导和有效列表）。dir 等于主目录的条目只携带主目录标签，不会额外安装。
- `src/server.js` 的 Claude 队列任务在主目录成功后对每个额外目录调用 `registerHooksAsync({ claudeHome })` 并逐目录 verify；额外目录失败只记入 `configDirs` 结果，不让主目录安装失败。**statusline 只装在主目录**：它上报账户额度，两个 profile 通常是两个账户，会互相覆盖。卸载、auto-start 开关同样覆盖所有目录。Settings 的增删（`addClaudeConfigDir` / `removeClaudeConfigDir`）先经队列写入/移除该目录的 hooks，成功后才提交 prefs。
- watcher：主 watcher 现在盯安装器实际写入的目录；每个额外目录各有一个 watcher（独立 snapshot / shrink guard / 修复只作用于本目录），`getClaudeHookHealthStatus()` 取最严重的状态并在 `configDirs` 中列出各目录。
- Doctor：仍是一行 Claude Code，额外目录在同一行里逐个 `checkFileMode`，第一个异常目录决定状态，Fix 走原有修复路径（会同步所有目录）。
- 清理：应用内清理经队列覆盖所有目录；独立卸载器（`hooks/cleanup-integrations.js`）从 userData 的 `clawd-prefs.json` 读取额外目录，读不到就跳过。
- 标签：Claude hook 把 `CLAUDE_CONFIG_DIR`（未设置则不发送）作为 `claude_config_dir` 上报；server 只对 claude-code 接受并存入 `session.claudeConfigDir`（也写入恢复 lease）。快照里的 `claudeProfileLabel` 只在管理多于一个目录时、且仅本地会话才非空，dashboard、HUD 和权限气泡显示该标签。远程/WSL 会话的目录属于另一台机器，不显示标签。

### Claude hook 健康巡检与自愈（#657）

`src/claude-settings-watcher.js` 除了原有的目录 watcher（盯 `~/.claude/` 目录、debounce 1 秒）外，还跑一个自调度的低频只读健康巡检：

- 默认周期 5 分钟，不依赖任何 settings.json fs 事件——hook 脚本在其他目录（如系统 Temp）被删除也能发现，watcher 和周期巡检共用同一个 `runHealthCheck(reason)` 决策函数。
- 判断逻辑收敛在 `src/claude-hook-health.js` 的 `inspectClaudeHookHealth()`：解析 command、校验 nodeBin/scriptPath、比对 installer 与 watcher 共用的 source/target resolver（`hooks/install.js` 的 `resolveClaudeHookPaths()`）给出的 command target 与 `CLAUDE_CORE_HOOK_EVENTS`，复用 Doctor 的 `agent-node-bin-parser.js` 解析器，不另起一套正则。resolver 是 total 的只读函数：任何 I/O / plan / 环境错误都返回结构化 `{ok:false, reason, message}`，绝不 throw，也绝不以空 expected path 伪装 healthy。
- env-indirected state hook 先复用 `hooks/json-utils.js` 的严格 ownership classifier，再进入健康判定；它不会把未展开的 `${CLAWD_NODE_BIN}` / `${CLAWD_HOOK_PATH}` 交给普通 target validator。可安全迁移和 owned duplicate 产生专属 automatic repair class；Node 路径无法验证时，先看 env 证据给出的候选，env 证据不可用则回退到主机正常 Node 解析器（installer 用的同一个 `resolveNodeBinAsync`，由 `src/server.js` 经 `ctx.resolveTrustedNodeBin` 注入）——能解析出可用**绝对** Node 即判为可自动迁移（#874）。巡检本身保持同步、只读缓存，这次完整解析在巡检之外异步执行（绝不在主线程 `execFileSync`），单航班、只在命中 env 分支时触发、null 不缓存（每轮巡检最多重试一次），解析成功立即安排一次复查迁移。主机也解析不出，或 ownership 证据不足，才只产生 degraded 诊断、不消耗 3 次自动修复预算、不进 `manual-fix-required`。watcher 的 suspicious-shrink snapshot 也复用同一 classifier，避免把待迁移的 Clawd env hook 误记成第三方 hook。
- 可自动修复的问题（`buildClaudeRepairSignature()` 判定）经 `src/claude-hook-operations.js` 的实例级队列串行 repair，repair 后重新读盘用同一 inspector 复验，不只信 installer 的 `updated>0`。
- 同一 repair signature 连续 3 次修复+复验失败后进入 `manual-fix-required`，停止自动 mutation，只保留 5 分钟只读复查；健康恢复或 repair class 集合实际变化时清计数。
- `settings.json` suspicious-shrink 期间只弹一次 `notifySuspiciousShrink`，不会每个周期重复通知。
- Claude 的 **source** 与 **target** 是两个真相：source 是当前安装包/repo 的 `asarUnpackedPath()` 脚本（resolver 的 `source.*`），target 是 settings command 应指向的路径（resolver 的 `target.*`），direct 模式下二者相等，本机 Linux AppImage 下 target 来自内容寻址 generation。source 入口或依赖闭包缺失继续是不可自动修复的 `source-script-missing`（Doctor 提示重装/重新解压而不是提供配置 Repair）；target generation 缺失/损坏（逐字节校验，不只 `existsSync`）产生可自动修复的 `target-generation-missing`，由 watcher 调 installer 从仍在的 source 重建。
- 本机 Linux AppImage（`process.platform === "linux"`、非 remote/WSL，且 `processEnv` 同时提供**绝对路径**的 `APPIMAGE` 与 `APPDIR`，并要求 `APPDIR` 拥有 Claude 三个 source entry：`clawd-hook.js` / `auto-start.js` / `claude-statusline.js` 均位于其下）才会把这三个入口及其完整相对 require 闭包 materialize 到用户可见的 `~/.clawd/appimage-hooks/<generation>/`，并写 0600 的 `.clawd-appimage-path` marker；三个入口始终共享同一 generation，功能开关（auto-start / quota statusline）不会让 state hook 在 generation 之间抖动。`processEnv` 只用于判断宿主进程是否为 AppImage，`options.env` 仍只控制 `CLAUDE_CONFIG_DIR` / shell 等 installer 语义。`APPDIR` 缺失、非绝对路径或不拥有三个 source entry（例如从其它 AppImage 的 shell 继承了 `APPIMAGE`/`APPDIR`）时安全回落 direct，绝不把无关可执行文件写进 marker 或用于 auto-start spawn。畸形（非字符串/空白/非绝对）`APPIMAGE` 继续 fail closed。短命 FUSE mount `.mount_*` 只会作为只读 source，不应再写入任何 Clawd-owned command。
- **Codex 的本机 AppImage 门禁目前仍是 APPIMAGE-only**（`platform:"linux" && processEnv.APPIMAGE`），没有 Claude 的 APPDIR ownership 校验；`APPDIR` ownership 是 Claude 侧本轮新增的更强证据，不要据此认为两边语义已统一（Codex foreign-APPIMAGE 缺陷另行跟踪）。
- 共享实现是叶子模块 `hooks/appimage-hook-materializer.js`（Codex 的既有能力下沉；只依赖 Node builtins 与 `server-config.js` 的 marker 常量，并登记在 `src/remote-ssh-deploy.js` 的 `HOOK_FILES`）。hooks root 是显式边界：调用方传入明确 `rootDir`（Claude resolver 用 hooks 目录，compat wrapper 默认 primary entry 的 dirname），绝不因 extra entry 或输入顺序扩大到 repo root。Phase 1 保持 Codex 现有 hash 字节协议不变（hash 输入是调用方传入的 `APPIMAGE` 原值——仅 trim、不 realpath——加上相对文件名与字节，无 schema tag；marker 同样写入该值），并拒绝越界 `../`、symlink escape、realpath EACCES/EIO 等无法验证的情况与不可读依赖。Claude 与 Codex 入口集合不同，正常各自产生 generation，首版只创建/复用、不主动 prune（避免删除仍被 settings / stable launcher / 正在运行的 hook 引用的 generation）；未来清理必须另设 ownership ref scan。Remote SSH / WSL 仍使用部署路径，不进入本机 AppImage materialization。
- 巡检严格受 `manageClaudeHooksAutomatically`、`claude-code.integrationInstalled`、`claude-code.enabled` 三个 gate 保护，和目录 watcher 共用同一套 gate。
- 所有 mutation 入口（启动 reconcile、watcher 自动恢复、周期自愈、Settings Agent Install/Enable、Doctor Fix、`autoStartWithClaude` 开关、Settings Agent Uninstall、legacy hooks Install/Uninstall、About 页 `cleanupIntegrations`）都经过 `src/server.js` 持有的同一个 `claude-hook-operations.js` 队列实例，串行执行、互不覆盖；statusline 注册/卸载只在 startup、Settings Agent Install/Enable、Settings Agent Uninstall、About cleanup 这几个来源触发，周期巡检和 Doctor Fix 不碰 statusline。
- 历史 key `claudeQuotaCollectionEnabled` 现在是本机 Claude statusline metadata（context window + 可用 quota）的唯一用户授权。关闭或卸载时，server 先用进程内 suppression 挡住未结尾包，再 ownership-safe 卸载并清除 `profileId="local"`（含 WSL）会话的 statusline 分母所有权，同时从 account-quota store 定向删除所有非 `remote:` 来源的 `claudeQuota` 并立即广播、持久化；同源 Codex / Antigravity provider 与 Remote SSH quota 保留。关闭态启动也会执行同一缓存迁移。statusline 上报拥有 limit，普通 transcript hook 仍可更新 used，并按保留的权威 limit 重算 percent。
- 本机第三方 statusline 共存由显式 Settings 开启动作触发：`claude-statusline-consent.js` 在 server mutation 队列外询问用户，确认后携带原槽 SHA-256 重入同一队列；原槽变化则拒绝。安装器把完整原对象存入配置目录的 `hooks/clawd-statusline-local-chain.json`（owner/version/随机 id/精确 wrapper command），只替换 command，保留 padding/refreshInterval 等字段。`--local-chain <id>` 将同一 JSON 交给原命令，stdout 仍由原命令独占，Clawd telemetry 并行发送。关闭/卸载仅在 wrapper 与恢复记录匹配时恢复原对象；第三方接管后不反抢、不删恢复记录。缺失/损坏的恢复记录不降级覆盖。启动同步只续用已确认链，不会弹框或自动接管。远程 `--chain` 与旧 sidecar 合约保持独立。
- Kimi Code quota 是独立的 main-process、manual-only transport：只有 Settings 中显式 Connect/Replace/Reconnect/Refresh 才会请求固定的 `https://api.kimi.com/coding/v1/usages`，app ready、hook、resume、Dashboard show 都不联网。Kimi Code API Key 以 Electron `safeStorage` 密文保存在 `~/.clawd/kimi-code-quota-credential.json`，不进入 prefs、settings snapshot、日志或 `account-quota.json`；Linux `basic_text` backend fail closed。每次保存生成与 Key 无关的随机 `credentialId`，`~/.clawd/kimi-quota-runtime.json` 在 quota store 同步 flush 后才记录该 id；启动发现 id 缺失/不一致会先清理本机 Kimi cache，避免 Replace Key 的 crash 窗口把旧账户额度标成新连接。`kimiQuotaCollectionEnabled` 是 command-only durable gate，runtime 在请求 admission 和 response commit 两端都重读该 gate 与 `kimi-cli.enabled`；hook payload 永远不是 Kimi quota 来源。Disconnect 后的重连走专用 trusted IPC `settings:kimi-quota-reconnect` → `runtime.reconnect()`：只读校验本地密文可用后 re-enable 并立即走与 Refresh 完全相同的 admission/commit 路径，属于用户显式手动动作，Key 始终不离开 main process。
- DeepSeek 预付余额由 `deepseek-balance-runtime.js` 独立持有，默认关闭。`deepseekBalanceCollectionEnabled`、`deepseek-harness.enabled` 与已存 key 同时满足才轮询官方 `https://api.deepseek.com/user/balance`。启动只安排轮询，等第一个 5 分钟周期到点才查询；启用采集、连接或重连、以及唤醒恢复时，满足条件就立即查询。启动和状态读取只读凭据元数据，不调用 safeStorage。suspend 暂停、resume 重读 gates、before-quit dispose。generation + AbortController 丢弃旧结果，取消中的请求仍占据单一在飞槽。401 拒绝标记与 credentialId 同步保存在 runtime journal，重启后同一 key 仍停表；显式重连、更换或忘记 key 才清除，其他错误保留旧值并在下个周期重试。凭据通过共享 `quota-credential-store.js` 使用 safeStorage 加密存于 `~/.clawd/deepseek-balance-credential.json`，Linux basic_text fail closed；key 不进入 prefs、快照或日志。同步 flush 本机额度后才原子写 `deepseek-balance-runtime.json` 的 credentialId / currency / baseline / lastAmount / capturedAt（可另带 rejected 标记，首次 401 允许只有身份与拒绝标记），写失败清掉额度，启动先核对 credentialId。充值增加至少 0.01 或换账户/币种时重设油表基准。HTTP `/state` 永不接收 DeepSeek 额度；只有本机 owner 的 `commitLocalDeepseekQuota` 能提交。硬币为单环，永远显示剩余，12 分钟变灰；Dashboard 复用 quota bar，首版无余额提醒。
- `server.getClaudeHookHealthStatus()` 暴露供 Doctor 使用的只读状态（`healthy` / `repairing` / `degraded` / `manual-fix-required` / `guarded` / `stopped`），与既有的 `getClaudeHookGuardStatus()`（仅覆盖 suspicious-shrink 一种通知）并存，互不替代。
- settings.json 读取契约（#657）：installer 的四个读取入口（同步/异步 `registerHooks`、`unregisterAutoStart`、`isAutoStartRegistered`）与 health inspector、watcher 的 resync / snapshot 都只忽略文件绝对开头单个 UTF-8 BOM（`hooks/json-utils.js` 的 `stripUtf8Bom`）；字符串值中间的 U+FEFF 原样保留。BOM-only、BOM + 损坏 JSON 和普通坏 JSON 仍按不可读/读取失败处理，不自动覆盖，`unregisterAutoStart` 失败继续返回 false。配置已是 canonical（即使带 BOM）的重复注册为 no-op，不因去 BOM 重写文件或产生新备份；需要迁移时沿用原子写入与备份，备份保留原 BOM 字节，写回采用既有 BOM-free JSON 格式。installer 的两个注册读取入口对合法 JSON 但非对象（数组/标量）的顶层 fail closed，避免在 mutation 前把错误 schema 当空配置覆盖。此契约只覆盖 Clawd 自身读取；上游 Claude Code 自身能否读取带 BOM 的 canonical 配置并未由本补丁证明。

## Permission Bubble

- Claude Code / CodeBuddy 的普通 PermissionRequest 用 HTTP hook（阻塞式），其他事件用 command hook；CodeBuddy 原生交互另走本机 /codebuddy/interaction + bounded worker，不在 command stdout 返回决定
- `agents/registry.js` 的 capability 声明是 agent 是否进入权限、interactive bubble、subagent 等路径的权威来源；文档里的 agent 名单只是说明，不可替代 capability gate。automation 的 agent/family eligibility 另有显式白名单，故意不能从 `permissionApproval` 自动推导；工具 eligibility 是 mode/adapter-specific，不是单一逐工具 allowlist
- 动态 custom HTTP Agent v1 是 state-only：`/permission` 恒不返回 Allow/Deny，也不创建权限 bubble
- WorkBuddy 不进入 `/permission`：权限请求只以 Notification 驱动提醒，Allow / Deny 决策留在 WorkBuddy 原生 GUI
- QwenWork 不进入 `/permission`：`PermissionRequest` / `PermissionDenied` 只被观察并映射成 `working`，hook stdout 恒为 `{}`，Clawd 不产生 allow/deny，也不在 permission automation eligibility 名单内
- DeepSeek Harness 普通 approval 进入独立 blocking adapter；人工 Allow/Deny 可用，但 auto-tools、unattended 与 per-session grant 全部 DEFER。`ask_user_question` 返回 204 交给 DSH 原生 provider
- Codex 的 PermissionRequest 是 official command hook；hook 脚本挂起等待 `/permission`，再把 sanitized allow/deny JSON 写到 stdout
- `POST /permission` 接收 `{ tool_name, tool_input, session_id, permission_suggestions }`；Codex 额外带 `turn_id`、`tool_input_description`、`tool_input_fingerprint`
- 每个权限请求都会创建独立 `BrowserWindow`。普通卡片默认保持约 340 CSS px 的三行摘要；长内容和次级操作通过用户点击进入约 500 CSS px 的详情态，详情正文独立滚动，标题与决定按钮固定可见。安全 normal layout 中到达的首张可回答 Ask 默认直接进入详情态；桌面同时最多一个详情 owner，其他请求仍是摘要卡。切换详情不会销毁窗口，因此 Ask/Plan 的选择、输入草稿、步骤和滚动位置都保留
- 普通工具摘要态保留 Allow/Deny、permission suggestions（含 Always）和可用的会话授权；Plan 摘要态同时提供「查看计划」与快速批准，反馈/回终端等次级操作只在详情态出现；未能创建期默认展开的 Ask 摘要态只提供「回答」。Plan 与默认展开的 Ask 到达时都不抢焦点；只有本地显式展开或 queue selection 才聚焦窗口并发送一次 restore-active-control。Win/Linux 由创建期 `focusable` 覆盖其潜在输入需求
- bubble 通过 IPC `bubble-height` 回报 `{state, measurementEpoch, height}`。主进程只接受当前摘要/详情 epoch 的测量，避免展开→收起→展开期间的旧高度覆盖新布局；详情高度以 `min(60% workArea, 620 CSS px)` 为偏好，并以实测 chrome + 5 行正文为可读下限、当前 workArea 为硬上限。卡片没有自己的宽度（`html/body` 撑满窗口），自然高度随 BrowserWindow 宽度变化，所以 renderer 在窗口宽度真正改变后会再报一次高度；详情→摘要的 presentation 早于 `repositionBubbles()` 收窄窗口，没有这次补测就会按详情宽度少算一个折行，摘要卡底部被窗口裁掉
- `permission.js` 是 permission presentation 的唯一 owner：它用目标 workArea、text scale、HUD avoid rect 和每张卡实测宽高先尝试原逐窗栈；不安全时按 agent + session 选 FIFO 代表并预留队列入口，再只向减少非保护代表的方向收敛。详情、IME composition、文本输入和用户显式选中的请求是保护项。可选代表准入按 expanded owner 的 frozen size 计算，不能靠压扁保护项腾位置；代表集合确定后，带 launcher 的最终 layout 才从 expanded viewport 的本轮有效高度中扣除 launcher、已选其他代表和全部 gaps。该 effective cap 不改 frozen normal-mode budget；含 expanded representative 且最终仍不安全的候选不得进入新的 queue revision/ACK。首次从 normal mode 命中该 guard 时仍应用 crowded normal bounds 并同步全可见 ownership，已有 committed overflow 则保持原样；普通非展开请求继续沿用既有 queue-failure fallback。Follow 模式详情朝远离桌宠的一侧扩展，Fixed 模式保持所选角的边缘对齐
- overflow 队列使用独立 `permission-queue.html` / preload / renderer，只暴露 open、close、select、ACK 四类导航 IPC，没有任何决定 IPC，也不接收本地详情、wire input、suggestions 或 token。抽屉打开时隐藏请求窗口但不销毁；选中项后恢复原 BrowserWindow/DOM。每个队列 revision 必须先 ACK 再提交 visible/hidden 集合，提交期限从第一条尚未被当前 ACK 表示的请求开始且不会被后续 revision 续期；队列加载、renderer、window 或 ACK 失败时，本 overflow episode 只回退逐窗栈且不重建、不决定请求
- 全局 Allow/Deny 快捷键对已有窗口的请求，只作用于 presentation owner 选定、可见且可操作、完整处于 workArea 内并避开 HUD 的原目标卡片；ACK 前、队列失败回退与保留 crowded normal bounds 的保护项回退也必须满足这一条件。normal 模式没有窗口的请求保留既有 fallback。目标不安全时停用快捷键，不能跳过它去决定另一张卡片；Slack 只在请求窗口自身 height ACK 或已 ACK 队列的 main-owned hidden snapshot 上执行现有 once-guard。petHidden 使用 request ordinal cutoff 隔离旧请求与隐藏期间的新请求；topmost、IME overlap、HUD/update/Orbit 避让和 roam hold 都只扫描 presentation owner 返回的真实可见 permission windows（含队列及仍在 fade 的请求窗）
- 本地详情数据与网络/决策数据分离：route 在生成有界摘要的同时保留最多 128 KiB 的仅本地显示详情；fingerprint、automation、HTTP 回包、Telegram/飞书/Slack payload 继续使用原有数据。Ask 的 wire question/answer key 保持上游原文，长正文和选项说明只影响详情显示
- 支持 Allow / Deny / suggestion 决策，以及 `addRules` / `setMode` suggestion 类型
- `permission-automation-policy.js` 的 off / auto-tools / unattended 与 `session-automation-coordinator.js` 的 per-session grant 会在 bubble 渲染前产生真实决定。auto-tools 对 Claude/Qwen 的未知 built-in（除有效 namespaced MCP）fail closed，但其他已知 adapter 对非空工具名不都使用逐工具 allowlist；unattended 在识别已知 decision tools 后仍有意对可作 Allow/Deny 的未知请求保留“handle every request”行为。新增 agent/tool/interaction 必须同时审查 policy 与 tests，不能笼统假设 unknown 一律 defer。身份未核验的请求，如果它自称的 `{agentId, sessionId}` 命中单会话记录，只取该记录模式与回落模式（全局模式或 session-only `off`）里更严格的一个，所以核验失败只会收紧、不会被全局放宽
- Telegram 与飞书 / Lark 是和本地 bubble 并行的远程决策通道；关闭本地 bubble 不等于关闭远程审批。远程 client 超时、断连、未配置或启动失败不得产生决定或 deny：本地 bubble 存在时请求继续 pending；仅在 remote-only 且所有可用 client 都无决定时，整体请求才 no-decision 并让 agent 回原生 UI 重问
- Mobile permission observation 是独立的只读 sibling seam，不进入 Telegram / 飞书的 decision-client registry，也不持有 hook response。`permission.js` 只在 bubble 内容 IPC 成功发送后建立随机 request ID，并按 `mobilePermissionObservation` capability、普通 Allow/Deny actionability、非 headless、非 remote-only 条件维护冻结的六字段脱敏 projection；所有 pending 移除统一经 owner 的 detach primitive 同步撤下。移动端只能消费该 projection，不能读取 `pendingPermissions` 或回传决定
- Mobile permission observation 另有默认关闭的 consent pref；有效开关是 session preview 父开关与 permission preview 子开关同时开启。协议、安全披露、4001 consent refresh 与 1008 access reset 语义见 `docs/mobile-protocol-v1.md`
- DND 只负责“不弹 bubble”，不替用户决定权限：opencode 与 MiMo Code 分支 silent drop，让 TUI 内置权限提示接管；Claude Code 分支 `res.destroy()`，让 CC 回到内置聊天/终端确认；Codex 分支返回 no-decision `{}`；DeepSeek Harness 分支返回带 server identity 的 204，让 plugin `next()` 交还 DSH 原生审批流程
- Codex 审批只认 official `PermissionRequest` hook；JSONL fallback 不再根据 shell function_call 猜测审批，也不再创建 Codex passive approval notify bubble
- 涉及 Claude Code 权限 payload 的改动（`permission_suggestions`、`updatedPermissions`、elicitation 输入等）必须至少用一次真实 Claude Code 验证；`curl` 自编请求历史上掩盖过字段结构 bug

### Codex official hook notes

P0 spike（2026-04-26，Windows native Codex CLI）采到的实际 payload 边界：

- `session_id` 与 `transcript_path` 文件名里的 rollout UUID 一致；`codex-hook.js` 仍优先从 `transcript_path` 提取 UUID 作为防御。
- `permission_mode` 在采样到的 SessionStart / UserPromptSubmit / PreToolUse / PermissionRequest / PostToolUse / Stop 中都存在，值为 `default`。
- `SessionStart.source` 采到 `startup`；其他事件不带 `source`。
- `Stop.stop_hook_active` 采到 `false`；`true` 时 hook 直接 no-op，避免 Codex stop continuation 边界抖动。
- 普通 `PreToolUse` / `PostToolUse` 的 `tool_input` 不保证有 `description`；Bash 和 `apply_patch` 样本只有 `command`。
- `PermissionRequest.tool_input.description` 在真实审批样本中存在，作为 bubble 文案首选；缺失时回退格式化 `tool_input`。
- Codex PermissionRequest 输出必须 omit `updatedInput` / `updatedPermissions` / `interrupt`，不能写 `null`；这些字段今天 fail closed。

## Plugin Notes

opencode、MiMo Code、OpenClaw、Hermes 和 DeepSeek Harness 是 plugin 形式集成的 agent；OpenClaw Phase 1 只上报状态，其他 agent 主要是 hook 脚本。

- 进程树 walk 从 `process.pid` 起步，不是 `ppid`
- `task` 工具会直接新建 session，而不是产出 subtask part；只有 `session.created` 明确带 `event.properties.info.parentID` 的 session 才会被视为 child
- opencode child session 作为 root 拥有的后台 headless 工作处理：不参与 HUD / focus / 多会话 fanout，`session.idle` 会降级为 `sleeping/SessionEnd`，root session 的 `session.idle` 才映射 `attention/Stop`；MiMo Code 与 opencode 同源，child session 行为一致
- 由于 `permission.ask` hook 在 opencode 1.3.13 上未被调用，权限只能走 event hook + 反向 bridge；MiMo Code 同源，权限同样走 event hook + 反向 bridge
- **opencode 2.x（#1039）**：core.mjs 内 `createOpencodeFamilyPluginV2` 产出零 import 的 `{id, setup}` 定义（v2 loader 拒绝函数 default export），由 `hooks/opencode-plugin-v2/` 薄入口与共享 core 组成第 5 个 bundle 文件，installer 仅在宿主探测确认为 v2 时注册进 **`plugins` 键**，并清理 Clawd 自有的旧 `plugin` 条目；用户条目、tuple/options 和 v1 行为保持不变。确认 v1 时清除自有 v2 条目，探测未知时不碰该键。v1 1.18.15 及之前拒绝未知的 `plugins` 键，1.18.16+ 才忽略。事件词汇完全换代：`session.step/reasoning/text/tool/execution.*` 与 `session.renamed`，cwd 取事件信封 `location.directory`，未知事件一律忽略；`session.usage.updated` 是累计计费量，不能当上下文占用率，后者取 `session.step.ended` 的 step tokens。权限用 `ctx.permission.hook("evaluate")` 阻塞 POST `/permission`，决定是响应体 `{decision: allow|always|deny}`（服务端 `hook_source === "opencode-plugin-v2"` 子分支），204/超时/错误一律不改 effect 回原生 ask；allow 配置也进 hook 但绝不降级；v2 上无 reverse bridge。同会话的 `session.execution.interrupted/failed/succeeded` 或 `session.deleted` 会中止未完成的审批 POST。"Always allow" 是插件内 per-session 内存规则。插件在常驻共享 service 中运行：`source_pid`/进程树整组省略（终端跳转降级），更新后需 `opencode service restart`。历史 4 文件 generation 是合法 owned-stale 形态，register 自动迁移
- plugin 内发出的 POST 必须 fire-and-forget，避免拖慢 TUI
- 打包后需要把 `app.asar/` 重写为 `app.asar.unpacked/`
- Hermes plugin 使用同步 POST，避免短命 `hermes -z` 进程退出前丢事件；Clawd 未启动时有短 cooldown，避免反复扫端口
- Hermes 的 `agent_pid` 当前是 plugin worker 进程 PID；`source_pid` 来自异步进程树解析，给终端聚焦使用
- Hermes config.yaml 是用户 YAML，不做 line-oriented 编辑；安装只复制托管 plugin 文件并调用 `hermes plugins enable clawd-on-desk`
- DeepSeek Harness 首发在 web profile 与桌面版（macOS / Windows；Linux 只支持 web）两个承载方上集成，并按小版本族（major.minor）放行：维护一张唯一写出具体版本/npm artifact/integrity 的已验证 artifact 清单（`0.4.0-rc.2` 优先（integrity `sha512-n5YMXGD3N7V6EtogLmrHo7zGZvLMU6NbLnDn5yFBEaZAyGocSGbWIiLa/Yr0mksP9BAbniGJtEMszHIwIQPNyg==`，`engines.node` 为 `^24.22.3 || >=26.13.1`，由 #1566 在 macOS arm64 桌面版实测确认公开接口兼容，Windows / Linux / `dsh web` 待验证），`0.3.0-rc.2` 保留（integrity `sha512-BJ0uIr5IzKTt3ngON6wwzl1SNTTmU4PMFmPO3lpaxOGgfk7Mrk765Xie+Wptmm7lK9wWVs004+iVaTmuPkAM/A==`，2026-12-15 对照 DSH 仓库 `dsh-v0.2.0-rc.2` 与 `dsh-v0.3.0-rc.2` 两个标签的源码做了静态接口核对并经独立复核，bridge 用到的公开接口都在、bridge 不用改；同日在 macOS 源码运行版 Clawd + DSH 桌面版 0.3.0-rc.2 上真机验证了启动同步换代、会话状态、HUD 标题/上下文、Allow/Deny 与点击切回对话，0.3 web 未验证；该 artifact 的 `engines.node` 要求 `^24.22.3 || >=26.13.1`），`0.2.0-rc.2` 保留，已做静态接口核对，并在 2026-10-04 用 Clawd 安装器装出的 generation 上完成 macOS 源码运行版真机验证：启动同步换代、会话状态、HUD 标题/上下文、Allow/Deny 与消息上的失败标记，其 `tool/result` 把失败标记放在 `message.isError` 而非内容项，bridge 新旧两种都认；`0.1.5-rc.3`、`0.1.5-rc.1`、`0.1.1-rc.2` 与 `0.1.0-rc.6` 保留，rc.3 已于 2026-09-27 在 macOS 源码运行版 Clawd + 真实 `dsh web` 与真实模型上验证启动同步安装、会话状态、HUD 标题/上下文与 Allow/Deny），以及一张族表（`0.4` 下限 `0.4.0-rc.2`、`0.3` 下限 `0.3.0-rc.2`、`0.2` 下限 `0.2.0-rc.2`、`0.1` 下限 `0.1.0-rc.6`）。host 版本经严格解析（拒绝前导零、空预发布标识与 build 元数据）通过、major.minor 命中族且不低于下限即放行；同族 host 共用一个 generation，新增小版本必须重新验证并加族。旧精确 `=<version>` marker 按原 range 核对哈希，新 generation 写族 range；Install/Repair 按 host 所在的族选择目标，Uninstall 与手动 npx 命令在 marker 版本已列入清单时钉它自己的 artifact，否则钉同族最高的已验证 artifact。未命中任何族或低于下限的版本一律禁止 mutation。安装器按 canonical `DSH_HOME` 哈希命名空间把 bridge 复制成 immutable hash generation，再用官方 `dsh plugin --profile web|desktop add/remove` mutation（桌面版走 app 自带启动器，永不用 npx 或 manual reference）；dependency、bundle row、installation-first/profile-second resolution 与 Clawd marker 必须同时验证，foreign 同名 package 永不覆盖或删除；不同 DSH_HOME 不共享可删除 generation、mutation lock 或 inspection latch。一次排队操作先 web 后 desktop、一边失败不影响另一边；安装只要一边核实健康即成功（另一边变 warning + 常驻提示），卸载要所有 Clawd 注册都确认没了才成功；启动同步会把插件加进已初始化的桌面版 profile，被 DSH 关掉的插件只报 `plugin-disabled-in-dsh`、显式修复走 per-profile 的两步 remove+add（`repair-operation-<profile>.json`，中断后续做）；`generations/` 两边共享，任一边有未处理状态（检查记录、清理残留、坏修复记录或 manual reference、读不了的 profile、符号链接 profile 目录）时清理暂停但不挡安装，卸载残留进 warnings；检查记录按 profile（web `inspection-required.json`、桌面版 `inspection-required-desktop.json`）
- DSH mutation lock 只在 owner/schema/token/PID/timestamp/owner-recorded operation timeout 全合法、年龄超过该 owner timeout 的两倍、且 PID probe 明确返回 `ESRCH` 时通过 sibling atomic rename 接管；live PID、`EPERM`、unknown、corrupt/foreign owner 均 fail closed，错误必须暴露精确 lock path。owner write/release 只允许隔离并删除 exact owner file 与空 lock dir，禁止 recursive canonical cleanup。无全局 CLI 的手动 npx generation 通过同 namespace 的 owned reference 持久保活，直到验证或显式卸载；命令显式 pin shell-quoted canonical `DSH_HOME`，malformed/foreign/concurrent anchor 一律保留 generation 并要求人工检查
- DSH state listener 是 fire-and-forget FIFO；approval listener 是唯一例外，必须阻塞等待决定或 `next()`。`session/created` observer 顶层 non-throwing，避免同步异常 veto DSH session 创建
- DSH projection storage 不是稳定协议：首发不读取 workspace/projcache，也不运行 fallback monitor
- DSH Install/Repair 成功与 Doctor healthy 都是 disk-only 结论，必须提示重启正在运行的 `dsh web`（桌面版开着会加载新加的插件，但换 generation 的插件更新要重启桌面版）。安装器/Doctor 对未命中族或低于下限的 DSH 禁止 mutation 并报警（历史精确 marker 按原 range 核对，新 generation 按族 range 写）；上游没有 external plugin 可用的公开 runtime host-version/activation seam，因此已安装 bridge 遇到 DSH 原地升级时无法在 listener 注册前可靠自禁用——例如 DSH 升到 0.3 后，已经装好的插件可能仍会被加载，直到启动同步或 Doctor 发现为止。这是 experimental residual，不得写成 runtime fail-closed 保证

## Pi Notes

- Pi 使用 global extension 目录 `~/.pi/agent/extensions/clawd-on-desk`；安装器复制 `pi-extension.ts` 和自包含的 `pi-extension-core.js`
- Extension 运行目录不在 Clawd repo 内，不能依赖 `hooks/shared-process.js`；需要的进程树和 HTTP 逻辑保持在 extension 文件内
- 只在 `ctx.hasUI === true` 或交互式 TTY 模式上报状态，避免 print/RPC 模式污染桌宠状态
- Pi 是 state-only：`tool_call` 只上报 `PreToolUse` 状态，不等待 Clawd `/permission`，不弹权限气泡，也不调用 `ctx.ui.confirm()`
- 旧版 managed extension 如果仍在已启动的 Pi 进程里向 `/permission` 发请求，server 返回 allow，保持 Pi 默认 YOLO 行为，而不是把 fallback 变成手动确认
- `tool_call` handler 必须顶层 catch 并返回 `undefined`；Pi 的 `emitToolCall()` 不 catch extension 异常，未捕获异常可能变成通用 `Extension failed, blocking execution`
- `tool_result` 按 `isError` 拆成 `PostToolUse` / `PostToolUseFailure`
- Pi permission subgate 默认关闭：`prefs` 默认把 `agents.pi.permissionsEnabled` 置为 `false`；v4 migration 会把旧 true 重置为 false

## OMP Notes

- OMP (oh-my-pi) 是 Pi 所基于 coding agent 的 fork，因此 extension API 与事件词汇一致；`hooks/omp-extension.ts` 与 `hooks/pi-extension.ts` 只差三行（package import、core import、导出函数名），全部 OMP 特有逻辑都在 `hooks/omp-extension-core.js`
- Extension 目录不是固定路径：OMP 按 **active agent directory** 解析 —— 默认 `~/.omp/agent`，`PI_CONFIG_DIR` 改 config root，`PI_CODING_AGENT_DIR` 改无 profile 时的默认值；只有 `OMP_PROFILE` 未定义时才回退 `PI_PROFILE`，`default` / 显式空值选中默认 profile，具名 profile 选中 `~/.omp/profiles/<name>/agent`。`hooks/omp-install.js` 的 `resolveOmpAgentDir()` 是唯一解析入口，install / uninstall / cleanup / `doctor-detectors` 描述符 / 安装探测全部走它，否则会出现"安装成功但 OMP 永远不加载"的假成功
- Clawd 只管理它自己进程环境解析出的那一个目录；OMP 还会读取 home/config/agent/project `.env`，其中 project override 会随工作目录变化，必须在目标环境中手动安装。Doctor 会在 healthy / community-bridge-owned 时附带列出磁盘上其他默认或具名 profile，而不是给出无条件的 verified
- 完成事件采用两阶段确认：主会话 `session_stop` 只记录候选，等随后的 `agent_end` 确认 `willContinue !== true` 才上报 Stop；这样既保留 `session_stop` 的主会话/子代理边界，也不会在其他 extension 请求隐藏续跑时误播完成动效
- `session_switch` / `session_branch` 会上报，并对被离开的 session 补发合成 `SessionEnd`；否则 HUD 会留下一条再也不会更新的事件行
- 始终发送 `session_title`：多个交互式 OMP session 会共用同一工作目录，仅靠文件夹名回退会让每一行与每个跳转目标显示成同一个名字
- `session_shutdown` 会 drain 所有 session 的投递链尾部（`drainDeliveries`），而不只是自己那条链：切换时被离开 session 的合成 `SessionEnd` 在旧链上，若只 await 自己的链，进程可能在其投递完成前退出
- 社区 bridge `clawd-on-desk-omp.ts` 与内置 extension 互斥：安装器发现它就 fail closed；若 Clawd 先装而 bridge 后到，只删除经 marker 验证属于 Clawd 的那份拷贝，外来目录保持不动
- OMP 是 state-only：`tool_call` 只上报 `PreToolUse`，不等待 `/permission`、不弹权限气泡、不改变 OMP 自身执行行为
- POSIX 上裸 `omp` 进程名有歧义，启动期 keep-awake 回退靠 cmdline 中的 `@oh-my-pi/pi-coding-agent` 识别（仅弱 keep-awake，不创建 session、不发布 task 级状态）

## OpenClaw Notes

- Phase 1 只支持状态动画，不接 OpenClaw 的 `requireApproval` / permission bubble。
- Phase 1 明确面向 `openclaw tui --local` 这类本地单进程使用形态；gateway / daemon / messaging 部署没有稳定终端窗口锚点，后续再设计。
- 插件目录是 `hooks/openclaw-plugin/`，manifest 必须包含 `activation.onStartup` 和空对象 `configSchema`。
- 安装器默认只直写已经存在且可被 `JSON.parse` 解析的 `~/.openclaw/openclaw.json`（或 `OPENCLAW_CONFIG_PATH`）；发现 JSON5/comment/$include 时跳过启动同步，手动 `npm run install:openclaw-plugin` 才走 OpenClaw CLI fallback。
- 启动同步不会主动创建 `~/.openclaw/openclaw.json`。OpenClaw 没装或尚未初始化时返回 skip，避免抢先写入残缺配置。
- OpenClaw 在 Windows 上通常是 `node.exe ... openclaw.mjs`，所以 `agents/openclaw.js` 不声明进程名。OpenClaw 的 install scanner 会拦截带 `child_process` 的插件；Phase 1 插件不做进程树 walk，只发送 `agent_pid`，Sessions Dashboard 的终端聚焦对 OpenClaw 暂不可用。
- `model_call_ended` 成功后用 1500ms debounce 发 `Stop`；期间有新 model/tool/compaction 活动则取消。`failureKind=aborted|terminated` 也按非错误 `Stop` 处理，只有 timeout/connection 等失败发 `StopFailure`。
- `session_end` 只在 `idle|daily|deleted|unknown` 时映射 `SessionEnd/sleeping`；`new|reset|compaction` 不让桌宠睡觉。
- OpenClaw POST body 是 allowlist：`agent_id`、`session_id`、`state`、`event`、`cwd`、`agent_pid`、`tool_name`、`tool_use_id`、`hook_source`、`openclaw_*`、`error_present` 等；禁止透传 `params` / `result` / `error` 字符串 / `messages`。

## Terminal Focus And Remote

- CJS hook 脚本通过 `hooks/shared-process.js` 的 `createPidResolver()` 与 lifecycle context 遍历进程树定位终端应用 PID（Windows Terminal、VS Code、iTerm2 等）；opencode-family plugin 保留自己的内部 resolver
- 不要用 `process.ppid` 做轻量替代：Claude Code / hook 进程链里它通常只是临时 shell PID，不稳定也不可持久化
- 本机 Windows Codex Desktop 的 lifecycle context 会以已验证的 app-server `agentPid` 作为 `source_pid` 和 v2 cache 的 `stablePid`，避免 `SessionStart` 的短命 PowerShell wrapper 退出后让 cache-only prompt 丢失身份。Desktop 判定只认 `codex-originator.js` 的已知 originator；本机 Windows 无 transcript 的 ephemeral hook 缺少 originator/source 且不是 headless/subagent 时，可用同一 allowlist 验证 `CODEX_INTERNAL_ORIGINATOR_OVERRIDE`，并上报 originator 供同进程多聊天去重与 server-side process routing 使用；显式 CLI / unknown originator 优先，环境变量不得把来源不明的 child permission 提升为交互式。WSL / interop / remote / headless 不走该偏好；其他 agent 和 Codex CLI 仍保持 terminal-first 与双 PID liveness，prompt / SessionEnd 永不补做快照，Stop 不删 cache。
- 本机 Windows Claude 桌面版（仅 canonical `claude-code`、`CLAUDE_CODE_ENTRYPOINT=claude-desktop` 且非 headless）同样以 CLI `agentPid` 作为 `source_pid` 和新建 v2 cache 的 `stablePid`，其他 Claude 会话仍以终端优先。升级前留下的旧缓存命中时只修正上报的 `source_pid`，磁盘上的 `stablePid` 不改写；恢复租约在 source 移到 agent 后沿用 agent 的启动标识。HUD / Dashboard 聚焦这类会话时不使用存下的 WT 窗口句柄，由 CLI 进程链（以及已有的窗口缓存）找出 Claude 窗口。
- official `SessionStart` payload 的 `source` 是生命周期原因，不是 session provenance：只有事件名精确为 `SessionStart` 且值精确为 `startup` / `resume` / `clear` / `compact` / `fork` 时，才不阻止上述 audited Desktop env 预热；该原因留在原 payload，不写入 `codex_source`。`session_meta.source` 始终是 provenance，显式 originator、未知/非字符串 source、headless/subagent 与 remote/WSL gate 不变；`PermissionRequest` 不获得该例外。五个值由 official [rust-v0.162.0-alpha.2 SessionStart source（commit 74e804d）](https://github.com/openai/codex/blob/74e804deeb1241d5fe699b31fb319f7d46454c42/codex-rs/hooks/src/events/session_start.rs) 的 enum 和 serializer 核实；[release hook reference](https://learn.chatgpt.com/docs/hooks#sessionstart) 目前仍列四个值，并说明 main schema 可能先于 release docs。
- Windows shared resolver 改为从 `startPid` 出发的有界原生 Win32/NT 祖先链遍历（`OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` + `NtQueryInformationProcess(ProcessBasicInformation=0 / ProcessCommandLineInformation=60)` + `QueryFullProcessImageNameW` + `GetProcessTimes`，默认深度 8），不再经 WMI `Get-CimInstance Win32_Process` 全机扫描；前台根窗口 owner（`fgPid`）单独查一次进程名并放在 `foreground.processName`（绝不写回 `processes`，防止重接被拒父边）。父边校验使用全精度 100ns 创建时间并拒绝环路，仅输出给 `session-recovery-lease.js` 的 `StartIdentity` 截断到微秒；class 60 读取失败时降级为空串（会导致 `node.exe` 的 `agentCmdlineCheck` 无法匹配或 `claude -p` 判不出 headless，但保留 `Name` / `ParentProcessId` / `StartIdentity`）。noarg、CLI、其他 adapter 的 PID walk / shape / gates 不变。
- Codex adapter 的 Windows 全量进程快照对普通事件使用共享 resolver 已有的 `windowsSnapshotTimeoutMs:5000`（上限 5 秒），`Interrupt` 保持 3000ms 以遵守其 upstream 3 秒外层 timeout；其他调用者的默认值仍为 3 秒。timeout 后保持无进程元数据，不重试、不伪造 PID。Windows `UserPromptSubmit` / `SessionEnd` 仍只读 cache，不增加快照。生命周期 source 误判和 fresh query 超时是独立故障：正确识别 `fork` 不能修复一次超时的预热，有界 timeout 也不保证查询必能完成。真实 HUD 首轮聚焦仍需 native hook 和 GUI 验证。
- Windows shared resolver 的跨进程快照失败退避（#1432）按超时预算档位（`3000` / `5000` ms，落盘为 `clawd-win-snapshot-backoff-<timeoutMs>.json`，默认 TTL 5s、只读不续期、从失败完成时起算）在 `event` fresh miss 上抑制连续重查，返回 `skipReason: "snapshot-backoff"`、`attempted: false` 与空 PID/HWND。正缓存（v2 命中与 v1→v2 promotion）永远优先，`start` 仍允许重试。`prompt` / `end` / 无参 `resolve()` 与非 Windows 不触碰退避。仅在真正尝试且 `snapshot-failed` 时写入，`clawd-offline` / `clawd-remote` / `snapshot-self-not-found` 与 v2 写盘失败均不写入。写入和清除使用同档锁，抢锁有 200 ms 的单调时钟重试预算。仍有效的失败记录只有在采集完成时间早于本次成功时才清除，同一毫秒和更新的失败记录继续生效。
- Windows 的 Pi、OMP、OpenCode v1 / MiMo 和 Hermes 插件从宿主 PID 做有界原生祖先链查询。插件独立部署，各自携带同一份 PowerShell 脚本，由 `test/plugin-win-ancestry-walk.test.js` 校验生成字节。Pi / OMP 在需要构建 payload 时查询，完整链从查询结束起 10 分钟后可复查，不完整或失败时从 30 秒起逐次翻倍、封顶 10 分钟。查询失败沿用上次读到的链，cwd 与 tmux 等元数据仍按 2 秒 TTL 刷新。Hermes 在后台最多尝试 3 次，两次重试分别等待 5 秒、15 秒，每次尝试结束即发布当前元数据，已移除按 PID 回退。Windows 上 Hermes 仍按进程名识别编辑器，依赖安装路径的识别需要可读的命令行包含该路径。
- macOS / Linux 的 shared resolver 在读取 `preferAgentPid` 之前走 `!isWin` early return；每个 lifecycle 仍沿用 terminal-first 的内存快照，不访问 Windows v2 disk cache。已有显式 Desktop originator 的 hook 回包可继续选 `agentPid` 作为 outgoing `source_pid`，这不等于 POSIX resolver/cache anchor 被提升。
- Desktop provenance 会保留不同 SID 的独立 HUD 会话，不能据 app-server PID 将它们合并。两个固定 ambient prompt 若变化，未识别工作线程可能各自留下一个按 SID 更新的可见会话；这比已识别 ambient 的隐藏保证弱。未知会话仅受现有全局 20-session capacity eviction 与普通 stale/SessionEnd 规则约束；已识别 ambient suppression set 的 200 项边界不控制这些未知会话。可回复的本地 Codex completion mapping 仍可能令 SessionEnd 成为 no-op，不能承诺每行必在 SessionEnd 消失。
- 普通无 transcript 的 Desktop sidechat 不具备自动 queue 投递资格：main 只从权威 rollout transcript 推导该会话的 `codexHome`，缺失时保持 null；选择 Desktop queue adapter 仍须经过真实 `canDeliver` admission，环境中的 Codex home 不补为会话存储来源。被拒绝的 Direct Send 仅复制供手动粘贴，不执行 `codex queue` 或注入 Enter。此边界不判断临时线程被外部提供有效存储来源后的 CLI 能力，也不把 OS 接受 thread URL 等同于实际选择了正确侧边聊天。
- `source_pid` 跟随状态更新送到 `main.js`，用于 Sessions 菜单聚焦
- 右键 Sessions 子菜单点击后，`focusTerminalWindow()` 会用 PowerShell（Windows）或 `osascript`（macOS）聚焦终端
- Windows 的 Cursor / VS Code 父进程窗口优先按项目标题唯一匹配；标题不匹配或缺少 cwd 时，仅在该进程的可见候选窗口唯一时兜底唤起。多窗口歧义或无可见候选时不以 `MainWindowHandle` 猜选。兜底不写 session HWND cache，`editor-parent-pid-window` / `editor-parent-pid-window-no-title` 即使成为前台也保持 `confirmed=false`：HUD / Dashboard 可以唤起 IDE，Telegram Direct Send 仍走手动粘贴回退，不能据此确认具体聊天或输入框。
- 远程场景只通过 Settings Remote SSH controller 部署：`runtimeKey → layout` 解析、
  installId/profileId/nonce 身份、原子 lease/fencing、持久部署事务和 profile 专属 ingress
  共同把远端 hook 事件回送到本地 Clawd；`scripts/remote-deploy.sh` 已 fail-fast 停用
- Remote SSH deploy 的 agent 集合是 Claude Code / Codex / Copilot / CodeBuddy hooks 加 Hermes plugin。
  CodeBuddy 是 `secureDeploy` 内 Claude 权限回读之后、Hermes 之前的 `install-codebuddy`
  阶段，只在 POSIX `account-default` 且远端存在 `~/.codebuddy` 时运行：远端
  `codebuddy-install.js --remote` 写入带 `--clawd-ssh-remote` 的 command hook 和带部署
  nonce 的 `PermissionRequest` URL，同一条 fenced 命令里再用上传的安装器回读：每个事件恰好
  一条运行部署目录 `codebuddy-hook.js` 的远端形态命令，其 Node 与部署 Node 的 realpath 相同；
  path/query 传输默认保留一条全局审批规则；仅配置了限定工具的规则时，按 matcher 分别保留一条，
  不扩大匹配范围。每一条都要核对 nonce、端口、URL 形态和 `X-Clawd-Agent-Id` 头；
  native 传输则一个都不能有。CodeBuddy Code 和 CodeBuddy IDE Remote SSH 窗口在远端启动的 agent 读同一个
  `~/.codebuddy/settings.json`，所以一次部署同时覆盖两者。它不增加身份事务步骤，失败只让
  事务保持未提交；成功后像 Hermes 一样只打开本机 `enabled`，不设 `integrationInstalled`。
  远程注册和卸载按命令 token 判断所有权：只认 Clawd 的精确命令形态，且脚本 realpath 等于部署
  目录里的 `codebuddy-hook.js`；只提到脚本名或运行别处同名脚本的命令不碰。卸载在删除 identity
  之前运行，只删 nonce 与端口都等于当前 identity 的权限 URL，identity 不可读时直接失败。
  本机 Clawd 安装的 CodeBuddy 集成不受影响。
  安装器和回读复用 `json-utils.readJsonFile` 的 BOM 处理，避免已正确配置且未重写的
  UTF-8 BOM 文件在验证时误报损坏。命令脚本路径完全相同时直接比较，只有别名路径
  才读 realpath；不增加跨部署缓存，后续部署仍重新检查别名。
  Hermes 是 `secureDeploy` 内的 `hermes-files` → `install-hermes` 两个阶段，跑在 installer
  loop 和 `claude-permission` 之后，是部署的最后一次远程变更，复用同一条 serialized
  transport、lease 与 fencing。
  Phase 1 只覆盖 `account-default` layout 和标准 `~/.hermes` + `~/.hermes/profiles/*`；
  自定义 `HERMES_HOME`、multiplexed gateway 和 `profile-isolated` 不在范围内。远程部署
  不设置本机 `integrationInstalled`，也不自动重启 gateway：托管模块被替换时只报告
  restart-required，`systemctl --user is-active` 仅作提示
- `account-default` 用于不同 Unix 账号；同 Unix 账号默认冲突阻止。实验
  `profile-isolated` 仅在显式验证开关下出现，分开 Claude/Codex/Copilot 用户级
  config/session/runtime roots 与 wrapper，不虚拟化整个 HOME，也不是同 UID 安全边界

### Remote SSH transport coordination

Remote SSH 有两条明确分开的 transport 路径：

- `remote-ssh-transport.js` 通过 `ssh -G` 展开本机 SSH 配置并分类 effective transport。ordinary SSH 保持原 parallel tunnel + health-probe 行为；Codespaces `gh cs ssh --stdio` 和显式 serialized override 进入 single-session 路径。ProxyCommand 输出只作为 bounded data 解析，不得求值或重放；首次 unknown inspection 必须 fail closed
- serialized ownership 以有效 transport key 为作用域，不是 profile id。同一 target 的 sibling profiles 共享一个 coordinator slot；非 owner 的 Connect、mutation 和 interactive terminal 必须返回 busy，不能另起 child
- serialized connection 与 operation 先取得 coordinator context，其 managed SSH/SCP child 必须经 context 的 pre-spawn gateway；spawn 后再登记不构成 admission。ordinary transport 在没有 retained serialized occupancy 时保留 `context:null` 的 parallel raw-child 路径，但不能在配置漂移后被偷偷重键为 serialized。用户发起的 detached interactive terminal 不纳入 managed child；fresh inspection 命中 serialized 或 retained occupancy 时必须通过 `checkInteractive()`，且只在 target 无 owner、无 child、无 operation、非 quarantine 时放行
- serialized persistent tunnel 把 readiness command/marker 放在同一 SSH session，不再开第二条 probe SSH。准备期的 Node resolve 与可选 monitor mutation 必须在 tunnel 前完成；automatic reconnect 只重复只读准备，不盲目 replay mutation
- 正常暂停通过 tunnel stdin EOF 请求远端 readiness process 退出，并等待 child `close`。`exit`、强杀或带 signal 的 outer `ssh.exe` close 都不足以证明 nested ProxyCommand 已 drain；未验证 drain、watchdog timeout 或仍有 live child 时 slot 进入 quarantine，禁止新 child、mutation、resume 和 interactive terminal
- Deploy/Repair/cleanup 保留既有 identity transaction、layout-scoped lease、fencing 与 ownership checks。mutation 在 lock acquire-attempted / lock-owned 后出现 255、EOF/reset、signal 等 unknown result 时不得 replay、retry、自动 release lock 或恢复连接；返回 primary error，并按 lock stage 暴露 recovery state / `manual_lock_inspection_required`
- operation 后是否恢复 tunnel 只看最新 `desiredConnected` / generation、最新 profile 与 fresh inspection；用户在 operation 中 Disconnect 必须赢，target/config 漂移必须 fail closed

用户流程见 `docs/guides/guide-remote-ssh.md`，真机矩阵与精确清理流程见 `scripts/manual/README.md`。Unit tests 不能证明 Windows OpenSSH 的 nested `gh.exe` 生命周期，也不能用 Codespaces 结果推断 ordinary-host V15。

## Context Menu Owner Window

- `contextMenuOwner` 必须保留 `parent: win`；没有 parent 再配 `closable: false` 会导致 `app.quit()` 无法正常收尾
- 退出路径依赖 `requestAppQuit()` 先把 `isQuitting = true`，再让 `window-all-closed` 真正走到退出分支；不要绕开这套守卫

## Updating

- Git 模式（非打包，主要是 macOS/Linux 源码运行）会 `git fetch` 比较 HEAD，有更新则 `git pull` + 必要时 `npm install`，然后 `app.relaunch()`
- Windows NSIS 与 macOS DMG 打包模式走 `electron-updater`；均保持 `autoDownload=false`，用户确认后才下载
- Linux 格式由 `src/update-install-format.js` 判断：绝对 APPIMAGE/APPDIR 且 resourcesPath 属于该挂载时，显式创建 AppImageUpdater；否则 `resources/package-type=deb` 走 APT 指南，其余格式手动下载。外来继承的 APPIMAGE 不足以证明归属。deb/未知格式在启动、托盘、About 和定时流程都不创建 electron-updater；打开指南仅保留 available/pending，不宣称安装完成。旧用户迁移与生产发布顺序见 `docs/guides/apt-maintenance.md`
- macOS Release 同时发布 x64 / arm64 的 DMG 与 ZIP；DMG 用于首次/手动安装，Squirrel.Mac 只消费 ZIP。`latest-mac.yml` 必须同时列出两架构的 ZIP 与 DMG，且 top-level `path` 指向 x64 ZIP
- macOS 下载完成后可选择立即重启，或稍后正常退出并重新打开；安装请求期间复用 update bubble 显示准备状态，ready/staging 错误必须作为真实错误显示，不能降级成“已是最新”
- 打包更新的已下载版本在当前进程内独立于气泡存活期保存，实际载荷与完整性检查仍由 `electron-updater` 管理，不把安装器路径写进 prefs。Later、自动关闭、策略隐藏或气泡替换不清除 ready；托盘仍可安装，About/手动检查重新显示安装选择，不重新查版本或下载，也不重播下载完成动画。统一的气泡自动关闭偏好和 `autoInstallOnAppQuit` 保持原语义。
- ready 提示按下载记录与呈现代次隔离，旧 Promise 不能隐藏后来的进度/错误气泡或将新状态改回 idle；只有用户明确选择安装才调用 `quitAndInstall`。下载中、ready 或安装中，后台发现及迟到结果不能覆盖当前阶段。`quitAndInstall` 同步抛错时保留同进程的下载记录，可用同一暂存包重试；`electron-updater` 报 error（包括 macOS 上 Squirrel 在 `update-downloaded` 之后暂存失败）时一律清掉记录，重试重新走检查和下载：同一版本的缓存还在时 `electron-updater` 直接复用、不重新下载，否则正常重下；之后 Squirrel 重新开始暂存。这不是跨重启安装器缓存。
- 旧版 DMG 没有 ZIP 更新载荷，不能自举到首个支持应用内更新的桥接版；现有用户仍需手动安装桥接版一次。单元/metadata/包结构验证不等于同一 Developer ID 的 A→B 真机升级证据
- 托盘菜单里的 “Check for Updates” 可以手动触发
- 打包更新点下载后先显示“准备中”，收到 electron-updater 的 `download-progress` 后，在气泡、菜单、About 显示同一个整数百分比。被采纳的进度至少间隔约 1 秒（900 ms，100% 例外）；缓存命中时没有进度；整包下载的响应没有 `content-length` 时也整个下载都没有进度，这些情况直接从“准备中”变成“更新就绪”。百分比只在 `downloading` 状态内生效，迟到事件不覆盖 ready/error。气泡进度原地刷新，不重置自动关闭计时，也不重新打开已关闭的气泡；菜单是新打开时读当前进度。git 模式不显示进度

## i18n

- 支持 en / zh / zh-TW / ko / ja / pt-BR / es
- 文案集中在 `src/i18n.js`
- 语言偏好持久化到 `clawd-prefs.json`，启动时通过 `hydrate()` 灌入 controller

## General Constraints And Gotchas Moved From AGENTS.md

以下通用条目原在根 `AGENTS.md`，因篇幅较大挪到这里，内容逐字保留。

### Constraints

- `agentCmdlineCheck` 只对进程名在 `agentCmdlineNames` 里的祖先进程运行，默认是 `DEFAULT_AGENT_CMDLINE_NAMES`：`node` / `node.exe`，加上 Linux 上没设过 `process.title` 的 Node 在 `ps -o comm=` 里的名字——Node 23.8–25.4（含全部 24.x）把主线程命名为 `MainThread`、≥ 25.5 为 `node-MainThread`，Linux 报的进程名就是主线程名。传入 `agentCmdlineNames` 会整体替换默认值：只想加名字的 adapter 必须在选项里直接写成 `agentCmdlineNames: new Set([..., ...DEFAULT_AGENT_CMDLINE_NAMES])`（如 ZCode；可以跨行，方括号里只能有普通字符串字面量和 `...DEFAULT_AGENT_CMDLINE_NAMES` 本身，不能有注释或其他表达式；简写属性、先存进变量，或任何不是这个形状的提及（包括注释里的）都会被判不合格，因为文本检查无法核对），只有刻意只探测非 Node 宿主的（WorkBuddy 的 `electron`）例外，`test/shared-process.test.js` 会扫描 `hooks/*.js` 检查
- 官方可下载主题（`official-theme-*`）是受管分发层，不是 built-in、也不提升信任：catalog 是固定远端小目录（renderer 只能传 themeId），下载走 Electron main `net.request` 的 manual redirect + 精确 CDN host allowlist + 固定 bytes/SHA-256（未支持 host 返回稳定 `DOWNLOAD_HOST_UNSUPPORTED`，不允许 catalog 扩展 allowlist），ZIP 只在 manager 专属 staging 内流式解压并以 marker-before-rename 同卷提交，最终以 `isBuiltin=false` 加载（`trustedRuntime` 无效）。`setThemeSelection` / `removeTheme` / `officialTheme.commitInstall` / `officialTheme.uninstall` / `theme` update 共用 `lockKey="theme"`；卸载 active 主题必须等 `waitForThemeReloadSettled()`。主仓库附带一份目录快照 `src/official-theme-catalog-snapshot.json`：网络拉取失败时列表先用上一次成功加载的目录（内存 LKG 或磁盘缓存；磁盘缓存存的是发布格式的目录，读回时重新校验），都没有才用快照；第一次拉取有结果之前（`uninitialized`）不用快照；快照**不作安装依据**，安装仍只认经校验的网络/磁盘目录。快照只作列表回落（仍显示 `offline` 和重试），不含素材与预览图，不写磁盘缓存，且参与版本不能回退的比较；发布前用 `npm run update:official-theme-snapshot` 刷新。不要把 Hash Sage / Whale-chan 的动画素材（APNG / WebP），或把它们写成内置主题的文案带回主仓库
- Dashboard 数字快选是**完整 Dashboard 同一页面的临时键盘模式，仅 macOS/Windows**；Linux 明确 NOT SUPPORTED（不是待验证）。平台 gate 的唯一真相是 `shortcut-actions.js` 的 `supportedPlatforms` + `isShortcutActionSupported()`，Settings 展示、globalShortcut 注册/录制、设置命令和冲突占用都必须服从它；遗留的不支持绑定只忽略执行，不删用户 prefs、不占其他快捷键。darwin/win32 的 Dashboard 页面活在 `WebContentsView` 里，`BrowserWindow.fromWebContents()` 对它返回 null、BaseWindow 不触发 `ready-to-show`；页面 WC 一律从 owner 取。禁止用 `hide()`+`showInactive()` 归还已显示的普通宿主（实测会遮挡来源窗口），只能 opacity/input parking 并幂等恢复捕获值。详见 `docs/project/theme-state-ui.md`

### High-Risk Gotchas

- 会议模式（#1382，`src/meeting-mode.js`）不是新的隐藏层：它按时长（30/60/120 分钟）同时打开手动 petHidden 和 DND，记住进入前两者的状态，结束时只撤销自己打开的那一半。用户手动显示桌宠（快捷键 / 菜单 / Dock 点击 / 再次启动 / 移到主显示器）或唤醒会先结束会议模式；会议中退出迷你模式保留 DND，到点恢复不清全屏自动隐藏；计时器睡眠期间可能不走，`powerMonitor` resume / unlock-screen 时重查结束时间；不持久化。不要改用 `setContentProtection`：macOS 15 起 ScreenCaptureKit 截屏忽略它（electron/electron#48258）
- Session HUD 默认显示所有非 headless、非 sleeping 的 live session，包括 badge=Done 的 idle session；不要按 `state !== "idle"` 过滤。两个独立、默认关闭的显示偏好为 `sessionHudHideCompletedCodexEphemeral` 与 `sessionHudHideActiveCodexEphemeral`：用 snapshot 字段 `hudHiddenByPreference` 分别收起明确的本机 Codex 临时完成行，或 thinking/working 行，均可能包含普通侧边聊天。活动偏好还通过只读投影排除该活动对宠物状态/SVG 的驱动；保留已识别子代理、pending 权限/原生问题、错误和完成确认提示。完成偏好不屏蔽完成动画；仅开活动偏好时，完成行会重新显示。两者都不是后台来源识别，不删除 canonical 会话、不结束任务、不改变 Dashboard、系统 keep-awake、审批或小结；见运行时架构。
- 会话提醒标记由默认关闭的 `sessionStatusBadgeEnabled` 单独控制。只提示等待输入或未查看的完成事件，不显示计数，完成时显示来源工具。HUD 只消除实际显示的行，普通 Dashboard 可消除全部当前提醒。查看提醒不执行审批或完成确认，不清除 HUD 铃铛。
- 外部审查命令（#995，`permissionReviewCommand`，默认空数组 = 关闭）只能是 argv 数组、不经 shell，只在自动化即将自行 allow 的普通工具请求上运行；stdin 是 `{tool, toolInput, agent, sessionId, cwd}`，退出码 0 表示不反对，其余（含超时、找不到/不可执行、并发超限、payload 超限、设置读取失败）一律降级到人工卡片。它本质是 downgrade-only：不得升级 ask/deny、不得改写输入或授予 session trust；问题/计划审查不运行，`destructiveActionReminder` 已 hold 的请求也不运行。判定必须在路由接受请求时用 `src/permission-review.js` 一次性冻结成 `permissionReview`（异步 `spawn`，绝不 `execFileSync`），因为 `showPermissionBubble`/`canAutoResolvePendingPermission`/`sweep`/remote-only 都是同步调用；没有冻结戳的条目按“未审查”hold。进程有并发上限、超时与退出清理（`stopActivePermissionReviews`），输出与 stdin 都有界。该设置是 commandOnly，首个版本只允许手改 prefs，见 `docs/guides/permission-external-review.md`。

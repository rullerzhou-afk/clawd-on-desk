# External Session API

See `docs/guides/external-session-api.md` for the client protocol. These are the implementation and regression checks.

## Constraints

- External API 是独立 listener（默认关闭、回环 `23339`）；具名客户端的 state/focus/approve/answer/plan/trust/pet 授权与各自全局开关取交集，新能力默认关闭，旧 token 不自动获得 answer/plan/trust/pet。v2 凭据只存 hash，创建/重发时由主进程复制 token；状态、客户端列表、设置广播和日志不含 token/hash。状态按 Dashboard 白名单投影，控制只接受 canonical session ID / owner request ID；Mobile 凭据不能用于此接口。
- 小屏桌宠是独立按需消费端：只订阅 displayed-visual owner 的已确认 visual，不重算 state/tier、不建主机渲染窗口、不串流截图。仅看板、开关关闭或无人订阅时不得读取主题、扫描/哈希素材、启动 worker 或帧定时器。最后一个订阅退出必须撤监听、终止准备 worker、清空主机 LRU。素材通过 Bearer header + 现存授权订阅读取，权限校验必须先于 ETag/304；theme epoch 变化立即失效旧素材。外部 SVG 与 built-in SVG 都消毒后在小屏 img 中运行，只内联白名单 PNG/WebP 依赖，不分发原始脚本、文件路径或目录。详细协议/边界见 `docs/guides/external-session-api.md`。
- 外部 WS 的字节上限不能代替 JSON 嵌套上限：JSON.parse 能接受约 20 KiB 的深层数组，但紧接着的 JSON.stringify 指纹会抛出未捕获 RangeError。所有消息在认证/指纹之前以非递归遍历限制 object/array 深度，指纹仍需局部异常保护；回归必须从只读客户端发送深层合法 JSON，并确认其他连接和主进程继续工作。
- 不同客户端的投影与 seq 必须独立：无对应交互权限的客户端不收到正文/request ID，隐藏更新不能造成序号缺口。remote-only 是否仍有 reviewer 按当前请求 action 所需 scope 判定；只有 answer 的客户端不能保活普通审批，只有 approve 的客户端不能保活答题。必须覆盖“单独撤销一人 → 另一人仍能决定”及“最后一个兼容 reviewer 退出 → no-decision，旁观连接仍在线”。
- External API 的 question/plan/trust 必须由 route-owned interaction.capabilities 和既有 adapter/source gate 授权。选项按 index 映射回原始标签；含控制字符/双向格式标记或无效 Unicode 的标签在外部投影会变形、甚至与另一选项同名，必须阻止外部答题而保留原生通道。wire question key 包括 `__proto__` 时，普通赋值会丢失答案；答案映射要用自有数据属性，回归必须检查真实 HTTP allow 的 updatedInput 中每个原始键都存在。
- 计划正文只能来自具名 plan 字段，不能把含路径/权限的通用本地 detail 当网络预览。plan route 原本不进入 Telegram/飞书 remote approval，新增外部观察需在自动化之后走独立 seam；观察失败不得消费或中断桌面请求。验证同时覆盖完整原始 updatedInput、反馈 deny/message、截断提示和不支持来源的 native fallback。
- 会话信任必须两步确认，绑定当前 request、client、connection 和旧 grantId，过期/断连/权限撤回/旧版本冲突都不得建 grant；提交复用 coordinator 的 CAS/sweep，不自行扩充 automation eligibility。仅公开当前客户端创建的 grant 的外部 ID；撤销用显式 Off，注册客户端撤销或 trust 权限撤回只收紧它创建的 grant，不能清掉其他来源的授权。必须验证取消不放行、已有同等授权不夺取所有权及生命周期撤销。
- External API 的晚订阅必须把新客户端的 waiter 加入原请求的 remote settlement 集合；仅补发卡片不足以维持 remote-only 请求。验证顺序为“其他通道先持有请求 → 外部客户端晚连 → 其他通道无决定结束 → 外部决定成功”；未登记 waiter 会造成卡片刚出现就被原生回退撤下，不能只用新请求/同时连接测试代替。
- 外部答题不能沿用 CodeBuddy 原生交互的本机能力：原生协议还要有序答案和回执，普通 HTTP 工具请求只允许单次批准/拒绝。桌面授权新增适配器不得扩大外部信任范围，只有通过现有身份与策略校验的 Codex CLI 可用。

## Settings

- Settings 的 `buildNumberInputRow` 返回包含 `row/input/syncFromSnapshot` 的 handle，只有 `handle.row` 可传给 DOM group 或 description helper。把 handle 当行会在真实 renderer 报 `row.querySelector is not a function`，即使语法和 IPC 测试都通过；新增控件必须用实际 Settings helper 做 Electron 渲染验收。
- Settings 的共用按钮带作者级 display 样式，UA 的 `[hidden]` 不能覆盖它；编辑态的取消按钮必须有局部 `button[hidden]{display:none}`。验收同时检查创建态取消按钮不可见、编辑态可见，以及取消后表单恢复默认权限，不能仅确认 hidden 属性。

## Testing

- 验证 remote-only 审批时必须通过实际 `getBubblePolicy("permission").enabled=false` 关闭桌面通道，并断言 pending entry 的 `remoteOnly===true`；给测试 context 添加同名 `arePermissionBubblesEnabled` 方法不会改变路由的私有 helper，不能作为该分支的覆盖证据。
- Electron fixture 的等待表达式应返回 Boolean/标量；executeJavaScript 返回 DOM element 会因 IPC 无法克隆报错，不是目标 UI 失败。外部答题/反馈表单还要通过无关 snapshot 更新验证输入值、焦点和 selection range 均保持，且请求撤下或权限撤回后清理草稿；静态截图不能替代这些交互检查。
- 小屏图片 naturalWidth/complete 必须在本次 player 状态为 ready、且对应目标 theme/asset 已装入时检查；旧 img.complete=true 可以让截图误收加载占位。宽屏/小屏必须核对变换后完整图像的 bbox 在 viewport 内，单设 max-height 不会按 aspect ratio 同步缩小宽度，放大与锚点/offset 还会造成额外裁切。真实 APNG/SVG/strip 播放用间隔帧像素差证明，暂停用稳定帧+已退订+零主机缓存证明；关闭/仅看板/播放三态要记录渲染进程数量和准备计数，不把短时 CPU 采样当全平台功耗保证。
- 小屏地址输入、Bearer CORS 和页面 connect-src 必须同时覆盖选定 WS 对应的 HTTP(S) 素材 origin；“已认证/已订阅”不能证明跨 origin 图片可显示，回归用两个真实 listener + 浏览器实际图片加载。临时素材 GET 失败时主机相同 visual 去重不会再补发，因此只能在幂等图片 GET 层做有界重试，并验证永久拒绝不重试、新 visual/暂停/隐藏/撤权取消 timer 和在途读取；不得重播控制命令或新增无人使用时的定时任务。

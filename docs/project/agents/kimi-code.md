# Kimi Code

This document holds the Kimi Code integration constraints that were previously embedded in the root `AGENTS.md`.

## Constraints

- Kimi Code（agent id `kimi-cli`）的 agent pid 靠进程名识别：CLI 启动即 `process.title = "kimi-code"`，libuv 把标题写回原 argv 所占的空间、放不下就截断，所以 macOS/Linux 上 `ps` 与 `pgrep -x` 看到的名字随启动命令长短而变（0.42.0 原生版实测：`kimi` 仍是 `kimi`，`kimi -c` 是 `kimi-co`，`kimi --yolo` 或全路径启动是 `kimi-code`；只有整条启动命令比 `kimi` 还短时（例如不带参数的软链接 `k`）才认不出，`k -c` 显示的已经是 `kimi`）。`hooks/kimi-process-names.js` 必须列全从 `kimi` 到 `kimi-code` 的每一种截断，resolver 与 startup recovery 共用这一组，只写 `kimi-code` 会漏掉 `kimi -c`。拉起 hook 的就是这个改名后的主进程（TUI 在进程内跑 agent 引擎，从 SessionStart 到 SessionEnd 同一个 PID）；其他同名进程（后台更新下载器、经 kimi 二进制跑的插件进程等）都是它的子进程，不跑 hook。resolver 比较小写 basename，macOS 桌面版 `Kimi Code.app` 写成 `kimi code`（它的 agent server 跑在主进程里，hook 由主进程直接拉起）；桌面版关窗后常驻托盘、不代表在干活，同其他桌面 App 一样不进 startup recovery。Windows 上标题只改控制台标题：原生版仍是 `kimi.exe`，npm 版仍是 `node.exe`，命令行检查只认包目录 `/@moonshot-ai/kimi-code/`，不能退回“含 kimi 就算”（Kimi 本身没被认出时，任何命令行提到 kimi 的 node 祖先都会被当成 agent）。Kimi Code 正常 `/exit` 会发 SessionEnd，但关终端、`kill`（0.42.0 实测：SIGTERM 与 SIGKILL 都不发；源码里 SIGTERM 注册了 `stop(143)`，实测为什么没发 SessionEnd 还没查清）、崩溃都不发；没有 agent pid 的会话只要终端 App 还开着就一直留在列表里。桌面端启动时会恢复上次查看的对话、在侧栏点开旧对话也一样，这类只发一条 SessionStart、还没有任何动作的对话不进 Session HUD，Dashboard 照常列出、按钮照常可跳，出现提问/工具/审批/Stop 等动作后自动进 HUD（与 DSH、Copilot 共用同一个 `awaitingActivity` 标记）。

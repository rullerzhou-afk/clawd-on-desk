# Remote SSH

This document holds the Remote SSH constraints that were previously embedded in the root `AGENTS.md`.

## Constraints

- Remote SSH 的远端 Node 探测要求 Node >= 14；Node discovery/version validation 只在 `src/remote-ssh-node.js`，ordinary tunnel health 与 serialized readiness 在 `src/remote-ssh-runtime.js`，不得互相复制或从已停用脚本另起实现
- Remote SSH 的 effective transport 由 `ssh -G` 只读检查决定：ordinary SSH 在没有 retained serialized occupancy 时保持 `context:null` 的 parallel 路径；serialized transport 以有效 target key（不是 profile id）互斥。所有 serialized managed SSH/SCP child 必须持 coordinator 发出的有效 connection/operation context，并通过其 pre-spawn gateway 启动；用户交互终端只有命中 serialized/retained occupancy 时才要求 coordinator 判定 target 完全 idle
- serialized persistent tunnel 使用同一条 SSH 内嵌 readiness；暂停通过 stdin EOF 请求自然退出并等待 `close`。强杀或带 signal 的 outer `ssh.exe` close 不能证明 nested ProxyCommand 已 drain；timeout/未验证 drain 必须 quarantine，期间禁止新 child、mutation、resume 或 interactive terminal
- mutation 在 deploy-lock acquire-attempted / lock-owned 后遇到 exit 255、EOF/reset、signal 或其他 unknown result 时不得自动 replay、retry、release lock 或恢复连接；必须保留 primary error 并传播 recovery state，必要时要求 `manual_lock_inspection_required`
- Remote SSH secure hook 必须同时携带 `CLAWD_REMOTE=1` 与 `CLAWD_SSH_REMOTE=1`，只读 layout identity 并 pin 精确端口；identity 缺失/损坏/不可读必须 fail closed，禁止回退端口扫描
- Remote SSH deploy-lock acquisition 必须原子化；成功 acquire 后的每个 live mutation 都要在同一远端命令内 fencing 校验，cleanup 还必须锁内重读 installId/profileId/runtimeKey/layoutVersion 所有权。无身份、冲突、ownerless/corrupt lock 均不得自动接管
- 默认 `account-default` 只支持不同 Unix 账号；同 Unix 账号冲突必须阻止。`profile-isolated` 在真实 SSH/CLI 矩阵完成前由 `CLAWD_ENABLE_EXPERIMENTAL_REMOTE_ISOLATION=1` 发布门隐藏；它只隔离用户级 CLI config/session/runtime 与 Clawd 路由，不代表完整 HOME 或同 UID 安全隔离，project 配置/部分 cache/macOS Claude Keychain auth 仍可能共享

### Hermes Agent

- Hermes Agent 的 Remote SSH 部署是 `secureDeploy` 内的 `hermes-files` → `install-hermes` 两个阶段，复用同一条 serialized transport、deploy lease、fencing 与所有权检查，没有独立的 Hermes SSH deployer：secure 模式由每个托管 `plugins/clawd-on-desk/` 内的 plugin-local marker `clawd-ssh-secure-v1` latch，latch 后 identity 必须在每次 state/probe/permission 请求时重新读取（禁止 `(mtime,size)` 缓存），且不得发送任何远端 PID / 进程树 metadata；plugin 资产走独立 staging 目录，清理只 `rm -f` 精确文件再 `rmdir`，禁止 `rm -rf`；`REMOTE_IDENTITY_STEP_NAMES` 保持冻结的 8 步不变，不得加入 `installHermes`；Clawd 绝不自动重启 Hermes gateway，托管模块被替换时只报告需要手动重启

### CodeBuddy

- CodeBuddy 的 Remote SSH 部署（`install-codebuddy`）只在 POSIX `account-default` 且远端有 `~/.codebuddy` 时运行，跑在 Claude 权限回读之后、Hermes 之前，不进入 `REMOTE_IDENTITY_STEP_NAMES`。远端形态是 `"<node>" "<hooksDir>/codebuddy-hook.js" --clawd-ssh-remote` 加带部署 nonce 的权限 URL；hook 由该参数自读同目录的 identity，远程时不做进程树遍历。远程注册和卸载的所有权都按命令 token 判断：必须是 Clawd 的精确命令形态，且脚本 realpath 等于部署目录里的 `codebuddy-hook.js`，只出现脚本名或运行别处同名脚本的命令不碰；卸载只删 nonce 和端口都等于当前 identity 的权限 URL，identity 不可读时失败而不是猜。回读校验比较 hook 里 Node 与部署 Node 的 realpath，并按 profile 的权限传输要求恰好 1 个（path/query）或 0 个（native）托管权限 hook

# Setup Guide

[Back to README](../../README.md)

## Source Development Prerequisites

Use Node.js 24.18.0 (the repository `.nvmrc`) for installs, tests, and local
launches. Electron's maintained installer requires Node.js 22.12.0 or newer.

Node 24.16.x and 24.17.x have a known stream compatibility regression that can
silently truncate ZIP extraction when an older `extract-zip` / `yauzl` chain is
present ([nodejs/node#63487](https://github.com/nodejs/node/issues/63487)). The
current Electron dependency no longer uses that chain, but 24.18.0 is the
supported development baseline for the repository and for adjacent tooling.

If Electron reports a missing Framework or the integrity check fails, remove
the whole package and reinstall; do not create only `path.txt`:

```bash
rm -rf node_modules/electron
npm install
```

PowerShell equivalent:

```powershell
Remove-Item -Recurse -Force node_modules/electron
npm install
```

For custom development distributions, a Linux launch with
`ELECTRON_OVERRIDE_DIST_PATH` mirrors Electron's resolver and falls back to the
`electron` executable at the override root when `path.txt` is absent. macOS and
Windows overrides must retain Electron's exact standard `path.txt` because
their supported executable layouts use an app bundle and `electron.exe` rather
than the Linux root executable.

## Agent Setup

Fresh installs enable and install only Claude Code and Codex by default. For other local agents, open **Settings → AI Coding Tools** and click **Install** for that agent first; after that, Clawd keeps the hook/plugin/extension synced on launch while the agent remains enabled. Turning an enabled agent off stops event intake but does not uninstall files. To uninstall, expand the agent card below its settings, click **Disconnect…**, then click **Uninstall** in the revealed row; that removes only Clawd-managed hook/plugin/extension entries and also disables the agent. Cards for agents that are not installed yet can be expanded too: **Open the intake without installing local files** is only for when the tool runs on an SSH host or in WSL and you installed its hooks yourself.

**Custom HTTP agents** — Settings can register another local executable and assign it a stable `custom-...` ID, but registration does not install a hook or make the application report events automatically. Custom agents are state-only in v1: the application or an adapter must POST lifecycle events to Clawd's runtime `/state` endpoint, and permission decisions stay in the application's own UI. See [custom-agent-http.md](custom-agent-http.md) for dynamic port discovery, payloads, platform examples, and removal/disable behavior.

**Claude Code** — works out of the box. Hooks are auto-registered on launch. Versioned hooks (`PreCompact`, `PostCompact`, `StopFailure`) are registered only when Clawd can positively detect a compatible Claude Code version; if detection fails (common for packaged macOS launches), Clawd falls back to core hooks and removes stale incompatible versioned hooks automatically. Beyond watching the directory `~/.claude/settings.json` lives in, Clawd also runs a read-only health check every 5 minutes — this catches the hook script being deleted from somewhere like a system Temp folder even when `settings.json` itself never changes. If the same problem fails to auto-repair 3 times in a row, Clawd stops retrying automatically and Doctor will prompt for a manual Fix; if the currently-installed hook script itself is missing (a broken install), Clawd won't blindly rewrite the config — it'll prompt you to reinstall or re-extract instead.

### Claude Code usage: official status line, not scraping

Local Claude usage collection is **off by default**. You can opt in under **Settings → AI Coding Tools → Claude Code → Read local Claude quota and context usage**. With an empty status-line slot, enabling it adds Clawd's visible `statusLine.command` to `~/.claude/settings.json`.

This uses Claude Code's documented extension mechanism, not a private or reverse-engineered endpoint. Claude Code's [official status-line documentation](https://code.claude.com/docs/en/statusline) provides `context_window.current_usage`, `context_window.context_window_size`, and (when available) `rate_limits` in the JSON sent to a status-line command. It also states that the command runs locally without consuming API tokens.

The data path is:

1. After a normal Claude Code interaction, Claude Code itself sends its documented status-line JSON to the configured command over stdin.
2. Clawd reads the reported input-token usage and context-window size, plus subscription quota when Claude Code supplies it, and renders a short, visible terminal status line.
3. Clawd sends the normalized context snapshot and available quota only to its own loopback service at the port in `~/.clawd/runtime.json` (normally `127.0.0.1:23333-23337`). For an explicitly deployed SSH profile, that loopback connection travels through the user-configured reverse SSH tunnel back to the local Clawd app.

For this feature, Clawd does **not** make an additional request to Anthropic, scrape `claude.ai`, invoke `/usage`, or read Claude authentication cookies/tokens. It forwards only normalized token counts/window size and available quota percentages/reset times—not prompt or transcript content. Quota availability still follows Claude Code's contract: `rate_limits` may be absent even though context-window data is present.

Clawd is only a viewer of values reported by Claude Code. It does not calculate, change, bypass, or enforce Anthropic subscription limits. If a quota window is absent, delayed, or changes semantics upstream, Clawd can only omit or display the data Claude Code supplied; it is not the source of the account limit.

#### Model-scoped Claude quota (for example Fable)

Claude may enforce a model-scoped weekly limit in addition to the general 5-hour and weekly limits. For example, Anthropic documents that eligible Max and premium-seat subscriptions can use Fable up to a model-specific portion of the account's weekly allowance and can track both values in Claude's own Usage settings. This is analogous at the product level to a separately identified model quota, but it is not currently exposed through the same integration surface Clawd uses.

As of August 15, 2026, Claude Code's documented status-line contract exposes only `rate_limits.five_hour` and `rate_limits.seven_day`. During investigation we observed Claude Code's internal local cache representing Fable as a `weekly_scoped` item under `cachedUsageUtilization.utilization.limits`, and the official client itself uses an internal `/api/oauth/usage` request to obtain richer usage data. Neither that cache schema nor that endpoint is documented as a stable third-party integration contract.

Clawd therefore intentionally does **not** read Claude Code's internal usage cache, read or refresh Claude OAuth credentials, or call the undocumented usage endpoint. Consequently, a Fable/model-scoped limit can appear in Claude's own Usage settings without appearing in Clawd. This is an upstream visibility boundary, not a failure to parse the documented `rate_limits` object: adding another display provider would not help unless a supported source supplies the additional bucket.

Technical feasibility is not treated as platform support. Clawd will reconsider model-scoped Claude quota when Anthropic exposes it through the documented status-line payload, documents a read-only third-party usage interface, or otherwise explicitly supports that integration. Until then, missing Fable quota is expected behavior. See Anthropic's [Fable plan explanation](https://support.claude.com/en/articles/15424964-claude-fable-5-on-your-plan) and Claude Code's [official status-line schema](https://code.claude.com/docs/en/statusline).

The status line is visible and Claude Code provides a single user-level slot. If another status line (such as Orca) already owns it, enabling collection asks whether to preserve that display and collect usage alongside it. Cancel leaves the slot and collection preference unchanged. Confirm saves the full original registration in `~/.claude/hooks/clawd-statusline-local-chain.json`, then forwards the same JSON input to its command while Clawd collects usage locally. The original command keeps its working directory, environment, and stdout; its padding and refresh settings are retained. If the slot changes during confirmation, Clawd refuses the stale request. Startup and repair never acquire a new third-party slot automatically.

Turning collection off restores a verified original registration (or removes a plain Clawd-owned slot) and immediately clears cached local Claude quota, while preserving Remote SSH quota and every non-Claude provider. A missing, corrupt, or mismatched recovery record stops automatic changes: keep the record and inspect the reported path instead of deleting it. If another tool has replaced the wrapper, Clawd leaves its new configuration alone. Local coexistence runs POSIX commands through `/bin/sh`; Windows uses Git Bash when available, otherwise PowerShell. Shell-specific inline commands should explicitly invoke their interpreter, just as script files use their shebang. Hung commands are capped at three seconds. These runner checks do not establish compatibility with every third-party statusline or a live Claude UI session.

Without the Clawd statusline, ordinary Claude hooks still report transcript input-token usage. Clawd uses a closed list of known stock Claude IDs for a compatibility denominator; an empty, custom, or unknown model ID shows used tokens with an unknown limit instead of guessing 200K. For a custom provider's reported window to match Claude Code's `/context`, enable the usage statusline so Claude Code's own `context_window_size` becomes authoritative while transcript hooks continue refreshing the used count.

Running `npm run install:claude-hooks` for a local hook repair does not opt in. The explicit debug form `npm run install:claude-hooks -- --statusline` can install and display Clawd's statusline, but the app still discards its local context/quota POSTs while the Settings switch is off; the next local startup reconcile also removes that Clawd-managed debug slot. Remote SSH deployment is a separate explicit action; when a remote already has its own status line, select **Chain into an existing statusline on deploy** to preserve and restore that registration. If that account already uses Clawd's local coexistence mode, remote statusline registration refuses to convert it and preserves its configuration and recovery record. First turn off local Claude usage collection in Clawd on that account, verify the original statusline is restored, then deploy remotely with the desired remote chain setting. If local restoration fails, retain and inspect the reported recovery record instead of deleting it or forcing deployment.

**Codex CLI** — works out of the box. Clawd auto-registers official Codex hooks in `hooks.json` under the Codex home (the trimmed `CODEX_HOME` value, or `~/.codex` when unset or blank) when Codex is installed, and enables `[features].hooks = true` unless the user explicitly set hooks to `false`. The installer migrates the deprecated `[features].codex_hooks` key to `hooks` while preserving an explicit false value. Local installs use stable platform entries under `<Codex home>/clawd-hooks/`: Windows reads a managed UTF-8/Base64 data sidecar inside Codex's existing PowerShell command process (with a separate JSON health manifest for Doctor), while POSIX uses a small `/bin/sh` wrapper plus manifest. No unsigned `.ps1` is executed. Codex therefore needs one review for the initial install or migration but does not ask again merely because Clawd, its development worktree, or its Node executable changed. Windows and WSL keep separate execution targets when they share `CODEX_HOME`. The official hook path gives live state updates plus real Allow/Deny permission bubbles. **Settings → AI Coding Tools → Codex → Start with Codex** separately controls whether a local Codex `SessionStart` may cold-launch Clawd; turning it off keeps state and approval integration available whenever Clawd is already running. Fresh installs default this switch off, while upgrades preserve the prior on behavior. Remote SSH and WSL hooks never cold-launch the desktop app. JSONL polling of the default Codex profile's `sessions/` directory (see [codex-profiles.md](codex-profiles.md) for path resolution) remains as a state/metadata fallback for hook-disabled sessions and events Codex hooks do not cover; approval prompts are no longer inferred from JSONL. Codex `request_user_input` and ChatGPT Desktop `request_user_input_async` calls are detected from that transcript stream: Clawd plays the notification reaction and shows a read-only preview of the questions/options. Answer in Codex itself; the card never injects a choice. Synchronous `request_user_input` cards close when the matching tool output or turn end is recorded, while `request_user_input_async` cards stay open across their immediate `{"accepted":true}` acknowledgement and `task_complete` until the user replies, starts a new turn, or aborts the turn.

**Copilot CLI** — install it from **Settings → AI Coding Tools** when you want local Copilot CLI tracking. Once installed and enabled, Clawd auto-registers hooks in `<COPILOT_HOME or ~/.copilot>/hooks/hooks.json` on launch (marker-based merge — your other hook entries and `hooks/*.json` files are preserved). Remote SSH installs are automatic via the in-app **Settings → Remote SSH → Deploy / Repair Hooks**. If `hooks.json` or `settings.json` has `disableAllHooks: true`, doctor reports a warning and skips the Fix button. See [copilot-setup.md](copilot-setup.md) for manual fallback and `COPILOT_HOME` notes.

**Gemini CLI** — hooks live in `~/.gemini/settings.json`. Install it from **Settings → AI Coding Tools** when you want local Gemini tracking; after that Clawd keeps the hooks synced on launch while Gemini remains enabled. You can also run `npm run install:gemini-hooks` manually.

**Antigravity CLI (agy)** — hooks live in `~/.gemini/config/hooks.json`. Install it from **Settings → AI Coding Tools** when you want local agy tracking; after that Clawd keeps the hooks synced on launch while agy remains enabled. You can also run `npm run install:antigravity-hooks` manually. Clawd is a **state-only** integration for agy: it reflects working / idle / attention state on the pet but **does not show permission bubbles**. Every Allow / Deny / Always-allow choice happens in agy's own 5-option terminal menu — choose the menu item labeled "Persist to settings.json" when you want a permanent rule. The Clawd-on-top approach was abandoned after dogfooding showed it yielded 8-10 confirmations per task; PreToolUse hook is intentionally not registered.

**Cursor Agent** — hooks live in `~/.cursor/hooks.json`. Install it from **Settings → AI Coding Tools** when you want local Cursor Agent tracking; after that Clawd keeps the hooks synced on launch while Cursor Agent remains enabled. You can also run `npm run install:cursor-hooks` manually.

Clawd can display the chat name from Cursor's standard desktop profile when Node's SQLite module is available (Node 22.13+, 23.4+, or 24+; Node 22.12 needs the experimental SQLite flag). When the name is unavailable, Clawd uses a safe first prompt line; secret-looking lines are omitted. State tracking continues even when the title cannot be read. Custom Cursor `--user-data-dir` locations use the same fallback.

**CodeBuddy** — uses Claude Code-compatible hooks in `~/.codebuddy/settings.json`. Install it from **Settings → AI Coding Tools** when you want local CodeBuddy tracking; after that Clawd keeps the hooks synced on launch while CodeBuddy remains enabled. The PermissionRequest entry uses the versioned marker `clawd-on-desk.permission.v1`; registration and uninstall leave unrelated HTTP hooks—including a third-party hook named only `clawd`—untouched. When it points at Clawd, the entry also sends an `X-Clawd-Agent-Id: codebuddy` header so approvals follow the CodeBuddy switches instead of Claude Code's. Bare `node hooks/codebuddy-install.js` preserves an existing marker-owned custom permission URL. Use `--permission-url local` to explicitly restore the local Clawd endpoint, or `--permission-url https://example/permission` to explicitly set a custom HTTP(S) endpoint.

On reviewed local hook runtimes, CodeBuddy native questions support single choice, multiple
choices, and Other answers. Plan cards support preview, native approval, and
feedback; the IDE button preserves the native permission-mode wording. An
ordinary tool card can enable session trust through the existing second
confirmation; questions and plans remain manual. Submission stays visible
until CodeBuddy confirms delivery. Unknown versions, Remote SSH/WSL native
interactions, and uncertain delivery remain in CodeBuddy. See
[CodeBuddy native interactions](codebuddy-native-interactions.md) for supported
runtime versions, platform verification, and lifecycle details.

macOS CLI/IDE, Windows CLI/IDE and Linux CLI have real native-interaction
validation. IDE-only runtime exceptions are 2.185.0 and 2.190.0. CLI-only
support includes exactly 2.191.3. The Windows UserCN app 5.0.0.45672353 reports hook
runtime 2.188.1 and passed selected frozen-source regressions. The tested
official Linux IDE lacks the reviewed bridge, and Linux
session navigation remains unverified; CLI results do not establish IDE
support. The [Linux evidence](../investigations/codebuddy-native-linux-evidence.md)
records the exact tested release and remaining coverage.

**Grok Build** — uses Claude Code-compatible hooks in `~/.grok/hooks/clawd-on-desk.json` (or `$GROK_HOME/hooks/clawd-on-desk.json`). Install it from **Settings → AI Coding Tools** when you want local Grok tracking; after that Clawd keeps the hooks synced on launch while Grok remains enabled. You can also run `node hooks/grok-install.js` manually. Integration is **state + Notification only**: Grok has no blocking `PermissionRequest` hook, so Clawd never registers `/permission`. Allow/Deny stays in the Grok TUI. A permission prompt can still ring the pet via Notification.

**WorkBuddy** — uses Claude Code-compatible hooks in `~/.workbuddy-ai/settings.json` (current WorkBuddy AI) or `~/.workbuddy/settings.json` (legacy builds). Install it from **Settings → AI Coding Tools** when you want local WorkBuddy tracking; after that Clawd keeps the hooks synced on launch while WorkBuddy remains enabled. You can also run `node hooks/workbuddy-install.js` manually. WorkBuddy is a macOS/Windows Electron desktop app with no standalone Linux/WSL CLI; state-driven animations have been verified on macOS. Integration is **state + Notification only**: the desktop app always handles permission approval inside its own native sandbox and GUI confirmation cards, so Clawd never registers a `/permission` HTTP hook. A permission prompt reaches Clawd only as a waiting-for-confirmation Notification carrying its `session_id` — the bell/attention cue works (verified on Windows), but the approve/deny decision stays inside WorkBuddy. WorkBuddy does not send `SessionEnd`, so a finished conversation stays in the HUD until it idles past the session timeout (`workbuddy-desktop-idle-timeout`) or WorkBuddy quits; when Clawd can read WorkBuddy's local database, archiving or deleting a conversation retires its card within a few seconds instead, and if the database is unreadable it still waits for that idle timeout.

**Kiro CLI** — install it from **Settings → AI Coding Tools** when you want local Kiro tracking, or run `npm run install:kiro-hooks` if you want hooks registered before launching Clawd. Kiro's built-in `kiro_default` agent is not backed by an editable JSON file, so Clawd creates a custom `clawd` agent and re-syncs it from the latest `kiro_default` each time Clawd starts after the integration is installed, then appends hooks. Use `kiro-cli --agent clawd` for a new chat, or `/agent swap clawd` inside an existing Kiro session, when you want hooks enabled. On macOS and Windows, state-driven animations have been verified; native terminal permission prompts such as `t / y / n` still need to be answered in the terminal.

**Kiro IDE** — install from Settings → AI Coding Tools, or run `npm run install:kiro-desktop-hooks`. Global hooks in `~/.kiro/hooks/clawd-on-desk.json` report activity in trusted workspaces. Local session records drive the waiting badge and read-only confirmation/question reminder. “Go to Kiro” returns to the IDE. Turn off reminder cards with the agent’s reminder switch while retaining the waiting animation and badge. Uninstall with `npm run uninstall:kiro-desktop-hooks`. Kiro CLI is a separate integration.

**KiroCrew** — Install the optional state-only gateway bridge from **Settings → AI Coding Tools**, or run `npm run install:kirocrew-hooks`; uninstall with `npm run uninstall:kirocrew-hooks`. Hooks are stored in `~/.kiro/crew/hooks.json` (or `<KIROCREW_HOME>/hooks.json`) and cover AgentSpawn, UserPromptSubmit, PostToolUse, and Stop. Stop the KiroCrew gateway before installing or uninstalling, then start it so it loads the changed file. The bridge does not register PreToolUse or permission hooks; approvals stay in KiroCrew. It does not use the gateway-provided cwd as a project path.

**Kimi Code** — Clawd supports both Kimi generations through one integration. The modern Kimi Code (TypeScript CLI) keeps hooks in `~/.kimi-code/config.toml` and the legacy Kimi CLI (Python, discontinued upstream) in `~/.kimi/config.toml`; Clawd installs into whichever directories exist (both, if both are present). Install it from **Settings → AI Coding Tools**; after that Clawd keeps the hooks synced on launch while Kimi remains enabled. You can also run `npm run install:kimi-hooks` manually. Kimi is hook-only in Clawd: state updates and permission notifications come from hook events, not log polling. On Kimi Code, permission bubbles are driven by the CLI's native `PermissionRequest`/`PermissionResult` hook events — they show the exact command awaiting approval and clear as soon as you answer in the terminal, with no configuration needed. If you migrated from the legacy CLI using Kimi Code's built-in migration, Clawd's next sync automatically upgrades the copied hook entries to the new format (the old env-prefix command style does not execute on Windows). On legacy `~/.kimi` installs the permission cue **defaults to the suspect heuristic**: current kimi-cli versions never emit explicit permission fields on `PreToolUse` (verified on 1.37 and 1.49), so the old explicit-only default meant the cue never fired at all. The installer persists the mode as a `--permission-mode=suspect` flag on each hook `command`; a previously chosen mode — including `explicit` — is always preserved across re-syncs, never flipped (installs made with the retired `CLAWD_KIMI_PERMISSION_MODE=…` env-prefix form are migrated to the flag with their value intact). To opt out, set `CLAWD_KIMI_PERMISSION_MODE=explicit` before running the installer (persists it), or set it at kimi-cli runtime as a temporary override — runtime env vars always beat the persisted flag. Trade-off to know about: with the suspect heuristic, a *pre-approved* gated command that runs longer than ~0.8s briefly shows a false-alarm cue (the card auto-closes after a few seconds; the pet keeps its notification pose until the tool finishes). Turn off Kimi's permission cues entirely from **Settings → AI Coding Tools** if that bothers you. Heads up: the auto-sync rewrites the `command` field in-place if it diverges from the expected line, so manual edits to that field will be silently restored on the next launch.

**Kimi Code subscription quota (experimental)** — Logging into Kimi Code is not enough for Clawd to read quota: the CLI's public hook/status-line payloads do not contain managed usage. Expand **Kimi Code** under **Settings → AI Coding Tools**, open its **Quota** group, click **Connect Kimi key…**, open Kimi Console, create a dedicated Kimi Code API Key, paste it into the revealed panel, and choose **Connect**. The connected Key account's rolling 5-hour and weekly percentages then appear in Orbit and Dashboard. Once connected, the card leads with the connection status and last refresh instead of the Key field: **Refresh** is the single primary action, **Replace key** folds out only on demand, and **Disconnect** / **Forget local key** sit apart in a separated danger zone with their consequences spelled out. This integration is manual-only: Clawd contacts Kimi only for Connect, Replace Key, Reconnect, or Refresh, never on startup or in the background. The Key is not read-only—it can call models, consume subscription quota, and may spend Extra Usage—so Clawd stores only a system-vault-encrypted ciphertext and refuses Linux's weak `basic_text` backend. Disconnect stops quota checks but keeps the encrypted local Key, so **Reconnect** can revive it later without re-pasting; Forget local key removes only Clawd's copy. Neither action revokes the still-valid remote Key, which must be revoked separately in [Kimi Console](https://www.kimi.com/code/console). The usage endpoint is experimental, and Clawd cannot prove that the Key belongs to the same account currently logged into the TUI.

**Qwen Code** — hooks live in `~/.qwen/settings.json`. Install it from **Settings → AI Coding Tools** when you want local Qwen tracking; after that Clawd keeps the hooks synced on launch while Qwen remains enabled. You can also run `npm run install:qwen-hooks` manually. Qwen Code support is hook-only: state updates and blocking `PermissionRequest` approvals come from Qwen hook events. If `disableAllHooks: true` is present in Qwen settings, Clawd can register entries but Qwen will not fire them until the flag is removed.

**ZCode** — config-file hooks live under `hooks.events.*` in `~/.zcode/cli/config.json`. Install it from **Settings → AI Coding Tools** when you want local ZCode tracking; after that Clawd keeps all seven supported events synced while ZCode remains enabled — six state events plus a blocking `PermissionRequest` approval hook (manual allow/deny from the Clawd bubble or remote approval; when Clawd yields no decision, ZCode's own permission flow takes over). Global and per-session permission automation deliberately defer for ZCode until its tool surface and session identity are audited. You can also run `npm run install:zcode-hooks` manually. Start a new ZCode session after installing so it loads the current hook configuration. ZCode requires `hooks.enabled: true` to run config-file hooks: Clawd supplies that value when it is absent, but preserves an explicit global `hooks.enabled: false` and any per-hook `enabled: false`. Doctor reports those explicit opt-outs without offering a Fix that would override them. If ZCode imported an older Claude configuration, Clawd removes only imported commands that clearly reference its own `clawd-hook.js` from the ZCode config and never edits `~/.claude/settings.json`.

**CodeWhale** — lifecycle hooks live in `~/.codewhale/config.toml` (`[[hooks.hooks]]` entries). Install it from **Settings → AI Coding Tools** when you want local CodeWhale tracking; after that Clawd keeps the hooks synced on launch while CodeWhale remains enabled. You can also run `npm run install:codewhale-hooks` manually. Phase 1 is state-only: Clawd drives lifecycle/tool/mode animations but does not show permission bubbles or track subagents. See [codewhale-setup.md](codewhale-setup.md) for details and troubleshooting.

**Reasonix CLI** — hooks live in `<Reasonix home>/settings.json` (`~/.reasonix/settings.json` on macOS/Linux, `%APPDATA%\reasonix\settings.json` on current Windows releases). On Windows, Clawd also follows Reasonix's compatibility fallback to the legacy `~/.reasonix/settings.json`; uninstall removes only Clawd-managed entries from both locations. Install it from **Settings → AI Coding Tools** when you want local Reasonix tracking; after that Clawd keeps the active hooks synced on launch while Reasonix remains enabled. You can also run `npm run install:reasonix-hooks` manually. Phase 1 is state-only: Clawd drives lifecycle, tool, notification, compaction, and subagent-stop animations but leaves permission decisions in Reasonix's own terminal flow.

**opencode** — uses the effective plugin config under `~/.config/opencode/`: `config.json` → `opencode.json` → `opencode.jsonc`, with the later file winning. Install it from **Settings → AI Coding Tools** when you want local opencode tracking; after that Clawd keeps the plugin synced on launch while opencode remains enabled. You can also run `node hooks/opencode-install.js` manually. When host detection confirms opencode 2.x (`@opencode/cli`), Clawd writes its entry only under `plugins` and removes Clawd-owned entries from `plugin`. A detected v1 host keeps the existing v1 registration path and only clears Clawd-owned v2 leftovers; unknown detection leaves the v2 key untouched. This protects opencode 1.18.15 and older, which reject the `plugins` key. If detection cannot find a known installed host, set `CLAWD_OPENCODE_HOST=v1` or `v2` for the Clawd process only when you know which major version will load the config, then rerun Install/Repair. On v2 the plugin runs inside opencode's shared background service — run `opencode service restart` after Install/Repair to load the updated plugin; "Go to terminal" focus is degraded for v2 sessions (the service owns no terminal).

**MiMo Code** — uses the effective plugin config under `~/.config/mimocode/`: `config.json` → `mimocode.json` → default `mimocode.jsonc`, with the later file winning. Install it from **Settings → AI Coding Tools** when you want local MiMo Code tracking; after that Clawd keeps the winning plugin entry synced on launch while MiMo Code remains enabled. You can also run `npm run install:mimocode-plugin` manually. MiMo Code shares the same `@mimo-ai/plugin` SDK, zero-latency event streaming, and Allow/Always/Deny permission behavior as opencode. In both integrations, child sessions spawned by the `task` tool are headless and do not participate in the visible multi-session animation fanout.

**MiMo Desktop** shares the **MiMo Code** switch. Open Desktop once, then install the MiMo Code integration in Clawd. If it is already installed and enabled, restart Clawd to sync. Fully quit and reopen Desktop to load the plugin. On Windows, quit from the system tray. The CLI is optional.

Desktop loads plugins registered in its own `engine-config` folder. Clawd supports both the China edition (`Xiaomi MiMo`) and the global edition (`Xiaomi MiMo AI`) of Desktop; on Windows, their folders are `%APPDATA%\Xiaomi MiMo\engine-config` and `%APPDATA%\Xiaomi MiMo AI\engine-config`. Once Desktop has generated `mimocode.json`, Clawd registers the plugin in the adjacent `mimocode.jsonc`, preserving the tools list Desktop rebuilds at launch. When multiple profiles exist, Doctor checks each registration and Uninstall removes Clawd entries from all of them.

**Pi** — uses a global extension directory at `~/.pi/agent/extensions/clawd-on-desk`. Install it from **Settings → AI Coding Tools** when you want local Pi tracking; after that Clawd keeps the extension synced on launch while Pi remains enabled. You can also run `npm run install:pi-extension` manually. Interactive Pi sessions report lifecycle and tool activity to Clawd, but Pi is state-only: Clawd does not show permission bubbles, does not call Pi terminal confirmation, and preserves Pi's default YOLO execution behavior.

**OMP (oh-my-pi)** — uses a per-agent extension directory: `~/.omp/agent/extensions/clawd-on-desk` in the default environment. Install it from **Settings → AI Coding Tools** when you want local OMP tracking; after that Clawd keeps the extension synced on launch while OMP remains enabled. You can also run `node hooks/omp-install.js` manually, and `node hooks/omp-install.js --uninstall` to remove it. Clawd mirrors OMP's process-environment rules — `PI_CONFIG_DIR` moves the config root, `PI_CODING_AGENT_DIR` relocates the profile-less default, and `OMP_PROFILE` (falling back to `PI_PROFILE` only when undefined) selects `~/.omp/profiles/<name>/agent`; `default` or an explicitly empty `OMP_PROFILE` selects the default profile. OMP can additionally load directory overrides from home/config/agent/project `.env` files, and a project-local value varies by working directory, so run the manual installer inside that target OMP environment when it differs from Clawd's. Doctor names other on-disk default/named profiles it does not manage. Interactive OMP sessions report lifecycle and tool activity to Clawd, but OMP is state-only: Clawd shows no permission bubbles and preserves OMP's own execution behavior. If the community bridge `clawd-on-desk-omp.ts` is present in that extensions directory, Clawd skips installing its own extension (and retires only a copy it verifiably wrote earlier) so OMP never loads both and reports every event twice; Doctor reports that bridge as the intentional owner instead of offering a broken Fix action.

**OpenClaw** — uses a plugin path under `~/.openclaw/openclaw.json`. Install it from **Settings → AI Coding Tools** when you want local OpenClaw tracking; after that Clawd keeps the plugin synced on launch while OpenClaw remains enabled. You can also run `npm run install:openclaw-plugin` manually to let OpenClaw's CLI handle first-time setup. Phase 1 is state-only and targets local `openclaw tui --local` sessions.

**Hermes Agent** — install Hermes from [hermes-agent.org](https://hermes-agent.org/) or [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent), then install the Clawd integration from **Settings → AI Coding Tools** when you want local Hermes tracking. Once the integration is installed and Hermes exists (`%LOCALAPPDATA%\hermes` on Windows or `~/.hermes` on macOS/Linux), Clawd copies its plugin into Hermes' managed plugin directory and enables it through `hermes plugins enable clawd-on-desk`. You can force a manual sync with `npm run install:hermes-plugin`, or remove Clawd's Hermes plugin with `npm run uninstall:hermes-plugin`. Hermes supports state, sessions, terminal focus, and supported permission bubbles; see [known-limitations.md](known-limitations.md) for the current boundary. For a Hermes install that lives on a remote host, deploy it from **Settings → Remote SSH** instead — the Phase 1 scope and the gateway-restart rule are in [guide-remote-ssh.md](guide-remote-ssh.md).

**QwenWork (千问办公)** — agent id `qwenwork`; hooks live in `~/.QwenWorkCN/settings.json` (that is QwenWork's real user-data home, not the `~/.qwenwork` path its hooks docs mention). Install it from **Settings → AI Coding Tools** when you want local QwenWork tracking; after that Clawd keeps the hooks synced on launch while QwenWork remains enabled. You can also run `npm run install:qwenwork-hooks` manually, and `npm run uninstall:qwenwork-hooks` to remove them.

- **Platforms:** macOS and Windows desktop only. [qwenwork.cn/download](https://qwenwork.cn/download) ships macOS 14+, Windows 10+ and HarmonyOS 6.1+; there is no Linux client, so QwenWork does not appear as a WSL pairing target and has no Linux process name.
- **Hook-only, state-only:** Clawd drives animations, the Session HUD and the Dashboard from QwenWork's lifecycle events. `PermissionRequest` / `PermissionDenied` are observed only and mapped to `working` (they fire 40+ times per task as part of normal tool use, so mapping them to `notification` would flash constantly).
- **Clawd never decides:** the hook's stdout is always `{}` on every path — success, unknown event, or error. Clawd registers no `/permission` endpoint, produces no Allow / Deny, and QwenWork is not part of permission automation eligibility. Every approval stays in QwenWork's own permission flow.
- **No startup recovery:** the QwenWork desktop process is long-lived, so its presence is not evidence that a turn is running. Clawd only reacts to hook events.
- **Windows command form:** entries use the portable `node "<script>" "<Event>"` form because QwenWork executes command hooks through a POSIX shell. PowerShell `-EncodedCommand` is only *recognized*, so a Clawd-owned entry written by an older build is migrated in place — it is not the form Clawd writes.
- **Ownership:** merges and uninstall only touch entries whose command contains the `qwenwork-hook.js` marker. A hook merely named `clawd` is left alone, and an entry that mixes a Clawd hook with third-party hooks keeps the third-party ones.
- **Optional debug log:** `CLAWD_QWENWORK_HOOK_DEBUG=1` appends an event/shape summary to `~/.clawd/qwenwork-hook-debug.jsonl` (no prompts, tool inputs or paths). Adding `CLAWD_QWENWORK_HOOK_DEBUG_RAW=1` also stores the complete verbatim payload — **that file then contains sensitive data**; delete it when you are done. On macOS/Linux the file is created `0600`; if the hook creates the debug directory it uses `0700`, while an existing shared `~/.clawd` keeps its current permissions.

**Qoder / Qoder CN** — hooks live in `~/.qoder/settings.json` and `~/.qoder-cn/settings.json`, respectively (`QODER_CONFIG_DIR` / `QODERCN_CONFIG_DIR` override each user directory). Both editions use the **Qoder** entry in **Settings → AI Coding Tools**. Install it for local tracking; Clawd then keeps every initialized edition's hooks synced on launch while Qoder remains enabled. Absent edition directories are not created. You can also run `npm run install:qoder-hooks` manually; Uninstall removes only Clawd hooks from both editions. Doctor checks both configurations when both exist. Qoder is **state-only**: the hook always returns `{}`, and `PermissionRequest` / `PermissionDenied` are observed as passive notifications. Startup recovery watches only CLI processes (`qodercli` / `qoder-cli` / `qoderclicn`), so an idle open Qoder or Qoder CN desktop app is not treated as active agent work.

**TraeCode (Trae CN)** — experimental, state-only. Hooks live in `~/.trae-cn/hooks.json`. Install it from **Settings → AI Coding Tools**, or run `npm run install:traecode-hooks` / `npm run uninstall:traecode-hooks`.

- **Manual enable required:** TraeCode hooks must be enabled in the Trae IDE itself — there is no programmatic bypass. Open **Settings → Hooks**, create a **Global** hook, click **Enable** in the security warning panel, and set the run mode to **Sandbox**. Clawd does not require **Local auto-run**. This path has been validated with Trae CN 3.3.94 on Windows and macOS. See the [official Trae hooks doc](https://docs.trae.cn/ide/automate-actions-with-hooks).
- **Windows command form:** Clawd deliberately writes a quote-free `powershell.exe ... -EncodedCommand <base64>` wrapper. Trae's Windows sandbox passes the hook through a native `--command-line` argument that splits quoted paths such as `C:\Program Files\nodejs\node.exe`; the encoded payload preserves that argument boundary. Decoding only the `<base64>` token with `[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String("<base64>"))` should yield `& '<node.exe>' '<.../traecode-hook.js>'`.
- **Scope:** this first release covers **Trae CN** (`~/.trae-cn/hooks.json`, process names `Trae CN.exe` / `Trae CN`). The international Trae build (`~/.trae/hooks.json`, `Trae.exe`) is not covered.
- **State-only:** the hook's stdout is always `{}` on every path — Clawd registers no `/permission` endpoint and produces no Allow / Deny; every approval stays in Trae's own permission flow. There is no `SessionEnd` event.
- **Session title:** Trae stores the session title server-side, so Clawd derives it from the first prompt line and keeps the **first** title per session (server-side first-wins). Closed conversations retire via the desktop idle-timeout cleanup (traecode-desktop-idle-timeout).

**MiniMax Code** — experimental, state-only. Clawd ships a local plugin to `~/.minimax/plugins/clawd-state/` (honors `MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR`). Install it from **Settings → AI Coding Tools**, or run `npm run install:minimax-hooks` / `npm run uninstall:minimax-hooks`. Covers both the `mcode` CLI and the MiniMax Code desktop app (same plugin-hook engine).

- **Manual enable (fallback):** the MiniMax Code app auto-discovers the plugin in `~/.minimax/plugins/` — Install in Clawd is enough (real-machine verified on macOS and Windows with the desktop app and the `mcode` CLI). If hooks do not fire, run `mcode plugin enable clawd-state@local` or enable the plugin in the app's plugin panel — Clawd cannot read the enable state from disk, so Doctor and the Settings card only remind you of this step.
- **10 state events, no PermissionRequest:** MiniMax's plugin-hook runner caps every handler at 1–10 seconds (SessionEnd events share a 3-second budget), so a blocking human-approval round trip is impossible. Clawd registers only state events — including `SessionEnd` — and `PermissionRequest` stays entirely in MiniMax's native flow; the hook's stdout is always `{}`.
- **Ownership:** the whole `clawd-state/` plugin directory belongs to Clawd. Clawd proves that with an ownership marker file (`.clawd-managed.json`): a first install is built in a staging folder in the MiniMax data directory (outside `plugins/`, which MiniMax scans in full) and moved into place in one step; install refuses to touch an existing directory without a valid marker, and uninstall moves the verified directory out of `plugins/` before deleting it. A directory name or a script name inside a file never counts as ownership, so a `clawd-state/` folder left by a pre-release build (no marker) must be deleted by hand before installing. An empty `clawd-state/` counts as unclaimed and Install replaces it; a non-empty foreign directory blocks Install, and Install's error names it. If the move fails, Uninstall reports an error with the original path and keeps the install intent. If the move works but the delete fails, the moved folder has already left `plugins/`, so MiniMax does not scan it, and Uninstall succeeds as long as no Clawd plugin is back at the original location at its final check; the leftover `.clawd-minimax-removing-*` folder stays in the MiniMax data directory for you to delete by hand (Settings does not show this warning yet). Right before returning, Uninstall checks the original location once more and reports the integration as still installed if a Clawd plugin is there again (for example, one another Clawd instance just reinstalled); an install that happens after that last check is not covered. A crash mid-install or mid-uninstall can leave `.clawd-minimax-staging-*` / `.clawd-minimax-removing-*` in the data directory — MiniMax does not load those, so delete them manually; there is no automatic cleanup. Only ENOENT/ENOTDIR count as "absent": a path Clawd cannot inspect is never reported as uninstalled. `plugins/` and the data directory must share a filesystem (a cross-device rename fails clearly and is not supported). To decide whether a foreign directory still runs Clawd's hook, Clawd follows the hooks documents the manifest declares — a root `plugin.json`, `.minimax-plugin/`, or `.codex-plugin/` manifest is not modelled and reads as unconfirmable.
- **Session title:** MiniMax's hook payload carries no session title, so Clawd derives it from the first prompt line and keeps the **first** title per session (server-side first-wins, same as TraeCode).

**T3 Code**: agents run from T3 Code are tracked through their normal integration, so nothing extra needs installing. On Linux under X11, or KDE Plasma 6 or later on Wayland, click-to-focus can raise the T3 Code window.

## Permission handling automation

Use the pet or tray **Permission handling** submenu to choose how Clawd handles supported permission requests:

- **Ask every time** makes no automatic decisions.
- **Question prompts only** automatically approves tool-shaped requests from explicitly supported agents, while questions and plan reviews still wait for you. Claude/Qwen use a reviewed built-in list, but not every supported adapter applies a per-tool allowlist.
- **Auto-approve** handles every request the adapter marks automation-eligible. For Claude/Qwen this includes unrecognized non-empty request names; missing names and unsupported decision shapes defer to the native flow. Supported CodeBuddy native questions/plans wait for a human choice in Clawd; they are never automatically answered by session trust or these modes. Use it only if you are comfortable delegating this broader set of decisions. After an app restart, this mode downgrades to **Question prompts only**.

Both automation modes are confirmation-gated. The Dashboard can independently set each eligible live session to **Ask every time** or the tools-only mode. New agents do not become eligible merely because they expose permission support, but tool-name handling remains adapter- and mode-specific as described above. State-only integrations and agents that own a native permission flow continue to use that native flow.

## Telegram Approval

Clawd can optionally mirror supported permission bubbles to a dedicated Telegram
bot, so you can Allow or Deny from Telegram while the local desktop bubble
remains available. See [telegram-approval.md](telegram-approval.md) for setup,
token ownership, supported agents, and fallback behavior.

v0.14.0 retires the old Go sidecar transport. Existing legacy users keep their
saved bot token, allowed user, and target chat, but must complete one real
Telegram verification callback from the blocking Settings migration panel
before remote approval is active again. A failed or timed-out check never
deletes those settings and never falls back to the retired runtime.

## Feishu / Lark Approval

Clawd can also mirror permission bubbles to a Feishu (China) or Lark
(International) self-built app as an interactive card. Pick the platform in
**Settings → Permissions & approval → IM channels → Feishu / Lark**; both are the same channel, so
existing Feishu users keep their credentials and stay on Feishu by default. See
[feishu-lark-remote-approval.md](feishu-lark-remote-approval.md) for the
platform choice, permission scope, `open_id` / `union_id` / `user_id`
differences, and card language.

## Slack Notifications

Unlike the two channels above, Slack is **notification-only**: Clawd posts when
a session finishes, errors out, or is waiting for permission, but the decision
is always made in the desktop app — Slack cannot Allow or Deny in this version.
Set it up with an Incoming Webhook (recommended) or an `xoxb-` bot token with
the `chat:write` scope under **Settings → Permissions & approval → IM channels → Slack**.

Messages go to a Slack channel and can include the session title (derived from
your prompt), folder name, and host name, so a **private channel is
recommended**. See [slack-notifications.md](slack-notifications.md) for setup,
the full list of fields that are sent, secret storage, and troubleshooting.

## Remote SSH (Claude Code, Codex CLI & Copilot CLI)

<img src="../../assets/screenshot-remote-ssh.png" width="560" alt="Remote SSH — permission bubble from Raspberry Pi">

Clawd senses AI agent activity on remote servers through `ssh -R` reverse port
forwarding by default. For a POSIX jump host that blocks `ssh -R` or rejects
multiline commands, manually select **Jump host mode**, save, then run
**Deploy / Repair Hooks** again. Clawd does not switch modes automatically.
Jump host mode requires parallel SSH sessions and does not support Windows
remotes or serialized transports, including automatically detected Codespaces.
Hook events and permission requests still travel back to your local Clawd
without changing the agent-side hook contract.

**Supported flow: in-app Settings → Remote SSH → Deploy / Repair Hooks**

DMG / installer users add a profile under **Settings → Remote SSH** (host
`user@remote-host`, optional private key, forward port), then click
**Deploy / Repair Hooks**, then connect. Clawd creates a profile-bound local
ingress, uses the selected transport mode, and deploys identity-pinned hooks
to the remote. Full walkthrough, multi-user upgrade boundary, Doctor boundary, and
troubleshooting (port conflicts, no Node.js, missing remote sessions, etc.)
in the dedicated guide:

**→ [docs/guides/guide-remote-ssh.md](guide-remote-ssh.md)**

GitHub Codespaces aliases whose effective SSH `ProxyCommand` uses
`gh cs ssh --stdio` are detected automatically. Clawd serializes its managed
SSH/SCP work for that Codespace and carries readiness inside the persistent
reverse-tunnel session; no manual transport override is normally needed.

**How it works:**
- **Claude Code** — command hooks and the static PermissionRequest URL use the profile's exact forward port. The dedicated local ingress validates a routing nonce before forwarding state or a decision.
- **Codex CLI** — official hooks and the layout-scoped fallback monitor use the same pinned transport. Because Clawd cannot focus a window on the remote host, `request_user_input` cards tell you to return to the remote Codex terminal.
- **Copilot CLI** — deploy writes the resolved `<COPILOT_HOME>/hooks/hooks.json` when Copilot CLI is present. Its hooks use the same pinned, identity-checked transport.

**Claude usage and subscription quota from remote machines:**
- **Claude Code** — deploy also registers Clawd's statusline on the remote (`~/.claude/settings.json` `statusLine`), so its reported context window and available Pro/Max `rate_limits` flow through the tunnel into Clawd. This is the same [official, local status-line mechanism described above](#claude-code-usage-official-status-line-not-scraping), not an extra Anthropic request. By default, local, WSL, and each SSH source stay as separate rows/Orbit coins. If you explicitly enable **Merge quota from multiple machines** in Settings, each quota window uses the freshest reporter instead. The slot is only taken when it is empty or already Clawd's — if you run your own statusline on the remote, enable **"Chain into an existing statusline on deploy"** on the profile: your statusline keeps rendering (its original registration is preserved in `~/.claude/hooks/clawd-statusline-chain.json` and restored on uninstall) while Clawd reads context-window data and available quota.
- **Codex CLI** — the remote log monitor forwards the subscription rate limits carried by rollout `token_count` events through the same tunnel. Only `{used percent, reset time}` ever leaves the remote — no tokens, no credentials, no transcript content.

For remote-only Copilot CLI tracking on a fresh local install, turn on **Copilot CLI** in **Settings → AI Coding Tools** so Clawd accepts those remote hook events. You do not need to click **Install** unless you also want local Copilot hooks on this machine.

Remote SSH hooks carry both the general remote flag and a dedicated secure
marker; missing or damaged identity fails closed and never falls back to port
scanning. Remote PIDs are not treated as local terminal identities, so
terminal focus is unavailable.

All desktops sharing a server must upgrade and successfully redeploy before
the different-Unix-account fix is complete. The standalone
`scripts/remote-deploy.sh` path is disabled because it cannot participate in
the secure profile transaction. Same-Unix-account `profile-isolated` mode is
experimental and release-gated; it separates user-level CLI roots and Clawd
routing, not the whole `HOME`, project files, caches, same-UID access, or
macOS Claude Keychain auth. See the dedicated guide for the exact boundary.

> Thanks to [@Magic-Bytes](https://github.com/Magic-Bytes) for the original SSH tunneling idea ([#9](https://github.com/rullerzhou-afk/clawd-on-desk/issues/9)).

## WSL (Windows Subsystem for Linux)

Run Clawd on Windows and install the agent integration in the WSL distro where the agent runs. Start with **Settings → AI Coding Tools → Connected → WSL Scan**, find the matching agent/distro row, and choose **Pair**. The row may be under **Unavailable** when the agent is absent from Windows. Confirm that the agent is **enabled** in Clawd: Pair does not generally turn on a disabled agent and does not install or mark a Windows-local integration as installed.

Pair installs the integration and probes connectivity separately. An installed result is not proof that Windows Clawd is reachable; a failed or unknown probe is not a connection success. Start a new agent session and check that it appears in Clawd. For Codex's separate-home and shared-home paths, see [Codex + WSL clarification](codex-wsl-clarification.md).

**Hermes Agent in WSL:** Hermes must already be installed in the selected distro. Pair copies a private, temporary installer payload into WSL, installs and enables `clawd-on-desk` in the primary Hermes home and its discovered profiles, then removes the temporary payload. **Unpair** disables/removes only Clawd's Hermes plugin from that distro; it preserves unrelated plugins and does not disable Hermes events globally when another local or WSL source may still be active. Custom WSL `HERMES_HOME` is resolved from the distro's login shell.

### Manual installation when Pair is unavailable

Use Linux Node.js inside WSL and a complete source checkout. Run only the installer for the agent you use. For Claude Code, the default command uses WSL detection, matching Pair's installation mode, and does not install a statusline:

```bash
# In WSL; use a Linux destination without spaces and keep this checkout.
git clone https://github.com/rullerzhou-afk/clawd-on-desk.git ~/clawd-on-desk
cd ~/clawd-on-desk
node hooks/install.js

# Optional: also install the Claude statusline for context/quota metadata.
node hooks/install.js --statusline
```

The statusline installer preserves an existing third-party statusline unless you explicitly opt into chaining; see [Agent Setup](#agent-setup). The Windows app accepts WSL Claude context/quota metadata only while **Read local Claude quota and context usage** is enabled. With that switch off, metadata POSTs are successful no-ops. Pair itself does not install the statusline and supplies transcript fallback rather than an authoritative custom-provider context window. Windows startup reconciliation cannot remove a statusline from WSL's separate home.

Other manual hook commands, run from the same checkout:

| Agent | Command |
| --- | --- |
| Codex CLI | `node hooks/codex-install.js --remote` |
| Copilot CLI | `node hooks/copilot-install.js --remote` |
| Kiro CLI | `node hooks/kiro-install.js` |
| Kiro IDE | `npm run install:kiro-desktop-hooks` |
| Kimi Code CLI (Kimi-CLI) | `node hooks/kimi-install.js` |
| Qwen Code | `node hooks/qwen-code-install.js` |
| Cursor Agent | `node hooks/cursor-install.js` |
| Gemini CLI | `node hooks/gemini-install.js` |
| Antigravity CLI (agy) | `node hooks/antigravity-install.js` |
| CodeBuddy | `node hooks/codebuddy-install.js` |

Kiro CLI registers hooks in custom agents under `~/.kiro/agents/` and creates a `clawd` agent. CodeBuddy's bare installer preserves an existing managed custom permission URL; explicit alternatives are `--permission-url local` or `--permission-url https://approval.example/permission`. General installer commands are also listed in [Agent Setup](#agent-setup).

WorkBuddy has no verified standalone Linux/WSL CLI; use its macOS/Windows desktop integration. opencode, MiMo Code, Pi, and OpenClaw are not currently in the WSL Pair mapping and their WSL integration remains unverified. A general installer for one of these agents is not a verified WSL recipe.

If the complete source checkout is only on Windows, copy **all top-level JavaScript files** from its `hooks/` directory into WSL. Persistent hook agents in Pair also copy this complete set; Hermes uses the separate temporary payload described above. Do not maintain a hand-picked file list: hooks have direct and transitive dependencies.

```bash
# In WSL; replace the quoted source path with your complete source checkout.
mkdir -p ~/.claude/hooks
cp "/mnt/c/path/to/clawd-on-desk/hooks/"*.js ~/.claude/hooks/
node ~/.claude/hooks/install.js

# Optional Claude statusline:
node ~/.claude/hooks/install.js --statusline
```

For another hook agent, use its installer filename from the table in the copied directory and keep its listed flags. The Claude and Kimi CLIs check the requested hook entry points and their transitive local dependencies before writing configuration; if files are missing or unreadable, restore the complete set from the same source version and retry. Pair's Kimi payload is also tested by loading the copied runtime entry point without an `agents/` tree, so installer success is not treated as runtime-load proof on its own.

Claude's default WSL hook command currently has unquoted paths. Keep the final Linux Node and hook paths free of spaces; quoting the Windows **copy source** is supported, but successful installation from a path containing spaces does not prove the generated hook can execute from it.

Claude's legacy `--remote` remains supported. It also installs the statusline, sets `CLAWD_REMOTE=1`, uses the remote command form and host label, raises state-hook timeouts from 5 to 10 seconds, and skips SessionStart PID pre-resolution. Use `--statusline` for the explicit WSL statusline option above; `--remote` has broader semantics. This default applies to Claude, not every agent's installer.

### Networking and troubleshooting

Windows Clawd listens on loopback, normally in `127.0.0.1:23333-23337`, with an operating-system-assigned fallback if those ports are unavailable. **Linux Node → Windows Clawd** normally requires WSL2 mirrored networking; default NAT does not expose the Windows loopback listener to Linux. Mirrored mode requires Windows 11 22H2 or later. Microsoft documents `networkingMode=mirrored` in `%USERPROFILE%\.wslconfig` and the restart procedure in [WSL networking](https://learn.microsoft.com/en-us/windows/wsl/networking#mirrored-mode-networking); restarting WSL stops its running sessions. WSL1 shares loopback, but this network fact does not imply current Codex support for WSL1.

**Codex shared-home Windows interop** runs the hook with Windows `node.exe` and uses Windows loopback, so that transport does not require mirrored networking. A shared `CODEX_HOME` alone does not select interop: a WSL-owned native launcher still uses Linux Node and the Linux network path. Check the [three-path comparison](codex-wsl-clarification.md#configuration-and-execution-paths) before changing network settings.

Ordinary WSL **state events** discover the service across ports 23333–23337. A separate Linux home cannot read the Windows runtime file, so it cannot discover an out-of-range Windows listener even with mirrored networking. Pair reports this discovery limitation before deployment. Windows Node interop reads the Windows runtime file and supports dynamic ports. Claude's HTTP **PermissionRequest** URL is fixed when installed; it does not scan ports when a permission request fires. The installer uses an explicit port or a valid local `~/.clawd/runtime.json`, otherwise 23333. A separate WSL home normally has no Windows runtime record, so both Pair and manual installation normally register 23333. If Windows Clawd listens on 23334 or above, state updates may work while permission bubbles do not. Compare Windows' actual runtime port with the URL in WSL's Claude settings; a successful state probe does not validate the permission URL. Automatic WSL permission-port synchronization remains a follow-up limitation.

If a new session does not appear, check the selected distro, the agent's enabled state, the registered command and its Node executable, then the connectivity result. Installation, reachability, and receipt of a real session are separate checks.

## Windows Notes

- **Installer**: GitHub Releases provide separate NSIS installers for Windows x64 and Windows ARM64. Use `Clawd-on-Desk-Setup-<version>-x64.exe` on Intel/AMD Windows, and `Clawd-on-Desk-Setup-<version>-arm64.exe` on Windows on ARM.
- **Auto-update**: packaged Windows installs use `electron-updater`; updates keep the matching architecture.

## macOS Notes

- **From source** (`npm start`): works out of the box on Intel and Apple Silicon.
- **Homebrew**: `brew install --cask clawd-on-desk` installs the signed and notarized app from the official DMG for the current architecture. Upgrade later with `brew upgrade --cask clawd-on-desk`.
- **Official DMG installers**: official GitHub Releases provide both x64 and arm64 DMGs containing the Developer ID-signed and Apple-notarized app with its stapled ticket. The DMG container itself is not separately signed. A manual `workflow_dispatch` run without signing credentials may produce only ad-hoc validation artifacts; those are not official distribution packages.
- **Auto-update bridge**: older DMG releases do not include ZIP update payloads, so they cannot update themselves directly to the first release with in-app updates. Existing users must manually install that bridge release from GitHub Releases once. Afterward, official releases can be downloaded inside Clawd and installed either with **Restart Now**, or with **Later** followed by quitting and reopening the app. The capability is not considered verified until an A→B upgrade signed with the same Developer ID succeeds on real hardware; unit tests are not a substitute.
- **Source auto-update**: when running from a cloned repo, "Check for Updates" performs `git pull` + `npm install` (if dependencies changed) and restarts the app automatically.

## Linux Notes

- **From source** (`npm start`): the Electron sandbox is enabled by default. If your Linux dev environment still fails chrome-sandbox initialization, use `CLAWD_DISABLE_SANDBOX=1 npm start` as a temporary workaround.
- **Homebrew**: `brew install --cask clawd-on-desk` installs the x86_64 AppImage. There is no Linux ARM cask artifact. Upgrade later with `brew upgrade --cask clawd-on-desk`.
- **Packages**: AppImage and `.deb` are available from [GitHub Releases](https://github.com/rullerzhou-afk/clawd-on-desk/releases). After deb install, the app icon appears in GNOME's app menu.
- **Terminal focus**: uses `wmctrl` or `xdotool` (whichever is available). Install one for session terminal jumping to work: `sudo apt install wmctrl` or `sudo apt install xdotool`.
- **Updates**: AppImage keeps in-app downloads and restart/quit installation. `.deb` update prompts open the [APT setup and migration guide](apt-setup.md); add the source once, quit Clawd before using APT, then reopen it. Existing 1.3/1.4 users can migrate without a successful old in-app update. Manual `.deb` installation remains available. Upgrade Homebrew-managed installs with `brew upgrade --cask clawd-on-desk`; source checkouts retain the in-app Git update path.

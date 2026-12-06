# CodeBuddy sessions and native interactions

Clawd uses the same session snapshot for CodeBuddy in Dashboard, Session HUD,
and permission cards. The command hook supplies the client, model, transcript,
turn ID, and a safe title fallback. Remote hooks retain their existing host
and profile identity. Session navigation uses the existing focus owner; this
integration does not keep another session list or select a conversation by its
title or working directory.

## Enable and use

Install **CodeBuddy** in **Settings → AI Coding Tools**, leave it enabled, and
start a new CodeBuddy conversation. Startup sync refreshes Clawd-owned hooks
only. Existing third-party hooks and custom permission URLs remain intact.

- A question card opens the existing single-choice, multiple-choice, and
  **Other** controls. Answers retain their order and exact labels, including
  labels containing commas.
- A plan card offers **View plan**, approval, and **Suggest changes**. The IDE
  approval button displays CodeBuddy's native permission option. If that option
  says “bypass permissions,” approving it selects that native mode.
- **Don’t ask again in this session** requires the existing confirmation
  dialog. It applies to ordinary tools in that exact live session. Questions
  and plans continue to wait for a human choice. Dashboard can revoke or
  replace the session override.
- After submission the card says **Sending your choice to CodeBuddy…**.
  It closes only when delivery is confirmed. An uncertain result leaves a
  read-only card with **Go to CodeBuddy**; Clawd does not resend the choice.
- Closing or handing off a native question makes no answer and does not use
  CodeBuddy's “skip question” decision.

Turning off CodeBuddy, its permission bubbles, the global permission bubble
switch, or entering DND keeps native interactions in CodeBuddy. Clawd does not
make a choice on behalf of the user in those cases.

## Support and verification

Native compatibility is checked using the **hook runtime version**, which is
different from the IDE's displayed application version. The current reviewed
contracts accept runtime `2.188.x` from `2.188.1` and `2.189.x` from `2.189.0`.
Unknown versions keep using CodeBuddy's native controls; tracking continues.

| Feature | Local CLI | Local IDE | Remote SSH / WSL |
| --- | --- | --- | --- |
| State, title fallback, model, local/remote source | Shared Dashboard snapshot | Shared Dashboard snapshot | Existing state/profile path |
| Session navigation | Existing terminal focus | Existing verified app/deep-link focus on macOS/Windows | Existing remote/WSL focus path |
| Ordinary HTTP approvals | Existing PermissionRequest owner | Existing PermissionRequest owner when the product emits it | Existing permission transport |
| Native question and plan review/feedback | Reviewed loopback ACP contract | Reviewed terminal-conversation bridge | Remains native |
| Session trust | Exact live client/transcript/PID identity | Exact live client/transcript/PID identity | Not offered |

The native IDE tool bridge currently accepts `Bash`, `PowerShell`, `Read`,
`Write`, `Edit`, `Glob`, and `Grep`. Other native tool shapes stay in the IDE;
the existing HTTP approval adapter retains its own tool policy. Native
questions/plans do not travel over legacy Telegram/Feishu actionable cards.

macOS real-consumer validation covers CLI and IDE questions, plans, feedback,
and tool trust through visible Electron controls. Windows named-pipe and
same-app sibling discovery have contract coverage, but no native Windows
real-consumer validation in this change. Linux native interaction has no
real-consumer validation either. The experimental Windows
`b1a-authoritative` command-hook mode does not start the IDE native worker when
hook-side PID metadata is absent; it fails closed without a legacy process
snapshot. Default `legacy` mode retains the implemented native path.

## Ownership and delivery

Ordinary approvals keep `POST /permission`. CodeBuddy's HTTP hook can omit
`agent_id`, so the installer adds `X-Clawd-Agent-Id: codebuddy` only to managed
local HTTP entries. The header is routing metadata under the existing
same-user loopback trust boundary, not authentication.

Native interactions use the separate local `POST /codebuddy/interaction`:

1. The command hook emits state and `{}`. A bounded independent worker waits
   for native choices; the hook itself does not remain blocked.
2. CLI discovery uses the exact hook transcript and generation, plus the
   loopback service's exact live session ID. Replay is an offline hydrated copy
   and `writerOccupied` is not pending evidence. A short ACP connection calls
   `initialize` and `_codebuddy.ai/resolveInterruption` for the exact
   session/tool, then deletes the connection. It never calls `session/load` or
   takes a writer.
3. IDE discovery reads private `~/.codebuddy/ide-acp/<pid>.json` endpoints from
   the observed ancestry. For a shared harness, it verifies the common
   CodeBuddy application ancestor and each candidate's ancestry. It checks
   `conversation/list` for the exact session before attaching. Question IDs,
   text, options, and multi-select shape must agree with the transcript.
4. Clawd validates the protocol, version, session/client/transcript/turn,
   current gates, and the submitted decision. A request-bound random token
   enables a second `interaction_check` immediately before native mutation.
5. A confirmed native receipt closes the card. IDE question receipts require
   the exact completed question/answer pairs. A socket ACK alone is insufficient.
   Unknown delivery disables all decision controls and never retries.

Plan feedback is a two-step native action. CLI rejection must finish and be
persisted before one exact live-session `/reply` sends the feedback. IDE
rejection must settle the subscribed turn and remove the pending request before
one `prompt/submit`. Both recheck Clawd authorization before the feedback send.
The old run's steer buffer is not a reliable feedback channel.

Native cards have dedicated lifecycle cleanup. Exact same-turn tool results or
Stop close an unsubmitted card answered in CodeBuddy; submitted cards survive
those events until their receipt or bounded delivery timeout. A new prompt,
session restart/end, identity change, or gate change revokes further commit.
Late terminal events from a known superseded local generation cannot retract
a new card or replace its current turn. A previously unseen generation is
accepted even when its prompt hook was lost; a bounded private history tracks
superseded generations and is cleared on SessionStart. An IDE row may remain until the existing
session timeout after its worker exits, but its trust is revoked immediately
and cannot be consumed by a dead process.

## Maintainer validation

Use [the native smoke harness](../../scripts/manual/README.md#codebuddy-native-interactions)
and the focused `codebuddy-native-*`, `codebuddy-ide-native`,
`codebuddy-session-trust`, and `server-codebuddy-native` tests. Record real
runtime versions, carrier/platform, visible UI evidence, native receipts,
follow-up model observations, and cleanup separately from unit results.
Raw IDE/harness logs may contain private account or project data; they are not
repository or PR attachments. See the sanitized
[validation record](../investigations/codebuddy-native-evidence.md).

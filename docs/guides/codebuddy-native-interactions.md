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
  A warning opened for one live client cannot authorize a replaced or deleted
  session, even if that client reuses the same session ID before confirmation.
- A session set to **Off** stays off while its row exists, even when CodeBuddy
  repeats a session start or omits its process ID. Wider session trust ends at
  those same points. Deleting the session clears either choice.
- Some CodeBuddy tools arrive wrapped in `DeferExecuteTool`. Automation judges
  the tool inside: a wrapped plan or question stays with you, and so does a
  wrapper whose content cannot be read.
- After submission the card says **Sending your choice to CodeBuddy…**.
  It closes only when delivery is confirmed. An uncertain result leaves a
  read-only card with **Go to CodeBuddy**; Clawd does not resend the choice.
- Closing or handing off a native question makes no answer and does not use
  CodeBuddy's “skip question” decision.
  Closing a native plan card also cancels without generating revision feedback;
  only **Suggest changes** submits user feedback as a new prompt.

Turning off CodeBuddy, its permission bubbles, the global permission bubble
switch, or entering DND keeps native interactions in CodeBuddy. Clawd does not
make a choice on behalf of the user in those cases. An IDE worker that is
already attached asks Clawd every five seconds and leaves when one of these
switches changes.

## Support and verification

Clawd checks the hook's `client` and `version` together. The 5.1.0 IDE reports
its bundled runtime (`2.190.0`). The tested 5.1.1 and 5.2.0 builds report the
IDE version. For example, 5.1.1 on macOS bundles runtime `2.191.3` but sends
`CodeBuddyIDE` and `5.1.1`.

| Hook client | Accepted hook versions |
| --- | --- |
| `CodeBuddyIDE` | `5.1.1` and later in 5.x, plus the earlier IDE runtimes `2.185.0` and `2.190.0` |
| `CLI` | `2.191.3` and later in 2.x |
| Both | Also retain `2.188.1` through the rest of 2.188.x and all of 2.189.x |

Only plain three-part versions qualify. These ranges govern eligibility,
not proof of compatibility: the local bridge, session, tool and receipt
checks still apply. Other versions leave native decisions in CodeBuddy
while session tracking continues.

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

Real-consumer validation is recorded by carrier and platform:

| Carrier / platform | Observed hook version | Verification |
| --- | --- | --- |
| WorkBuddy Code CN 5.1.0 on macOS, Windows and Linux | `2.190.0` | Questions, tool Allow/Deny, plan approval, plan feedback and session trust in the local IDE with a loopback model. |
| WorkBuddy Code CN 5.1.1 on macOS | `5.1.1` | Same five cases. Tool and plan approvals used the original tool call ID. |
| WorkBuddy Code CN Insiders 5.2.0 on macOS, Windows and Linux | `5.2.0` | Same five cases, including separate approval and tool call IDs. |
| macOS CodeBuddy Code CLI | `2.191.6` | Single choice, multiple choices and Other reached the next loopback model request. |
| macOS CLI | `2.189.0` | Questions, plan approval/feedback, tool trust and uncertain receipts through visible Electron controls. |
| macOS IDE | `2.188.1` | Questions, plan approval/feedback and tool trust through the real conversation bridge and visible Electron controls. |
| macOS CLI and IDE Insiders | `2.191.3` (CLI), `2.190.0` (IDE) | Separate private-profile runs with real Electron controls for questions, plan approval, plan feedback and session trust. |
| macOS IDE, international app `5.1.0` (`WorkBuddy Code.app`) | `2.190.0` | Signed-in app with a private profile and a loopback model: questions, plan approval, plan feedback, session trust, and approved commands that run past the 12-second receipt deadline. |
| Windows CLI | `2.189.0` | Core native interactions through ConPTY and visible Electron controls in the interactive desktop session; the detached worker continues after its command hook exits. |
| Linux CLI | `2.189.0` | Five visible core cases, DND/opt-out/handoff and lifecycle cleanup, plus remote state/ordinary HTTP approval regression. Old CLI `2.146.0` retains its native question. |
| Windows IDE, earlier runtime | Exact `2.185.0` IDE client | Reviewed client-specific exception: private first/follow-up questions, plan approval/feedback, native Allow/Deny, trust and app-exit checks passed. |
| Windows IDE, UserCN app `5.0.0.45672353` | Hook `2.188.1` | The installed build's private profile passed frozen-source concurrent-hook question, plan feedback and trust/app-exit checks. Answers/feedback reached subsequent model requests; normal owned-app close left zero cards, grants and claims. |
| Windows IDE, international app `5.1.0` (`WorkBuddy Code.exe`) | `2.190.0` | Signed-in app in the interactive desktop session with a private profile and a loopback model: questions, native Allow/Deny, plan approval, plan feedback and session trust. |
| Linux IDE 4.12.0.37847260 | Not measured | This older build lacks the conversation bridge used by the 5.x IDE. |

Linux terminal navigation was not verified: a bounded owned-window probe did
not establish a session in its state owner and never called the focus owner.
The Linux remote checks used private forwarding and nonce ingress; they do not
establish remote native support or a newly deployed production SSH tunnel.
See the [Linux validation record](../investigations/codebuddy-native-linux-evidence.md)
for its case matrix, source hashes and full-suite environment failures.

The Windows UserCN app reports outer version `5.0.0.45672353` (commit
`8b8ba8e6`); its hook actually reports `2.188.1`. The new-package tests
used the frozen production source and an isolated profile in the interactive
desktop session. The runtime fits the original reviewed family and required
no additional version-gate change. These selected new-package regressions
do not mean every earlier IDE case was repeated on that build.

A separately authorized Windows live check reused the default signed-in
UserCN profile with `hy4flash`, `craft` mode and default permissions. One
read-only prompt produced a real response with zero tools. One navigation
attempt opened only that new conversation through the existing URL owner
and a separately verified live-app ancestry fallback; native readback and
the selected UI tab confirmed the conversation, reply and model.

The live fixture's initial runtime reader did not supply hook PID metadata.
Its incomplete first report was retained, and the navigation fallback did
not modify canonical PID fields. This verifies the URL fallback for that
conversation, not a complete live hook-PID navigation path. Real Windows
SessionEnd delivery and normal CLI exit UI remain unverified; controlled
CLI termination and normal owned-app close are separate evidence. See the
[Windows validation record](../investigations/codebuddy-native-windows-evidence.md)
for the deterministic matrix, installation, live check and remaining limits.

The experimental Windows `b1a-authoritative` mode can hand off the server's
validated process metadata through the same `/state` response. The hook makes
no fresh process walk or PowerShell snapshot, including on prompts; the server
reuses its existing single per-request FFI walk. Only an accepted local IDE
session with matching runtime, request and live process identity gets this
handoff. Missing, stale, malformed or unavailable evidence stays native.
Default `legacy` mode and the `shadow` path keep their existing behavior.
This addition has injected Windows contracts on macOS, not a new Windows GUI
or real-model acceptance run; see the validation record for that distinction.

## Ownership and delivery

Ordinary approvals keep `POST /permission`. CodeBuddy's HTTP hook can omit
`agent_id`, so the installer adds `X-Clawd-Agent-Id: codebuddy` only to managed
local HTTP entries. The header is routing metadata under the existing
same-user loopback trust boundary, not authentication.

Native interactions use the separate local `POST /codebuddy/interaction`:

1. The command hook emits state and `{}`. Only a marked `200` from `/state`
   with `X-Clawd-CodeBuddy-Native-Eligible: 1` starts native processing.
   A `204` completes delivery without retrying or starting a worker. Older
   servers without this signal keep interactions in CodeBuddy. The Windows
   authoritative IDE path also requires the verified process handoff.
   A bounded independent worker waits
   for native choices; the hook itself does not remain blocked. The worker is
   detached on every platform so it can continue after the hook exits, and
   retains its own bounded deadline and native/session cleanup.
   IDE `SessionStart` may start the worker from its fresh observed PID chain
   even when the first prompt's cache has no usable PID. `UserPromptSubmit`
   remains cache-only; this does not add a prompt-time process snapshot.
2. CLI discovery uses the exact hook transcript and generation, plus the
   loopback service's exact live session ID. Replay is an offline hydrated copy
   and `writerOccupied` is not pending evidence. A short ACP connection calls
   `initialize` and `_codebuddy.ai/resolveInterruption` for the exact
   session/tool, then deletes the connection. It never calls `session/load` or
   takes a writer.
   Plan feedback rechecks the latest exact-session user generation after live
   discovery and authorization, using that same transcript read as its receipt
   baseline. Failed, empty or generation-less reads leave the feedback native;
   a newer persisted prompt prevents the previous plan's feedback from sending.
3. IDE discovery reads private `~/.codebuddy/ide-acp/<pid>.json` endpoints from
   the observed ancestry. For a shared harness, it verifies the common
   CodeBuddy application ancestor and each candidate's ancestry. On Linux,
   a sibling must run the same executable directly under that IDE process;
   the executable name must match the installed product's `applicationName`.
   Clawd checks `conversation/list` for the exact session before attaching.
   Question IDs, text, options, and multi-select shape must agree with the
   transcript.
   State notifications arriving during attachment are buffered per connection
   and subscription; the latest matching state supersedes the attach snapshot.
   Both state and messages frames may carry state. Message-only frames leave
   state intact but invalidate an in-progress split approval check on the same
   subscription. Message bodies are not retained. Resolved, cancelled and new-turn
   updates prevent stale pending choices. Failed/disconnected attachments and
   bounded-buffer overflow discard the early state and leave decisions native.
   Some 5.2 builds assign a separate approval UUID. Before showing the card
   and again before authorizing the response, Clawd checks a fresh snapshot
   of the same turn for one approval and one pending tool in the streaming
   assistant message. Its call ID, name and arguments must match the transcript.
   If a concurrent transcript append interrupts the last read before the first
   offer, Clawd checks a fresh snapshot once more. Ambiguous or changed
   approvals stay in the IDE. Only the IDE approval reply
   uses the UUID; tool results still use the original call ID.
   A confirmed plan rejection does not confirm its feedback prompt. Feedback
   is accepted only after a nonempty submit request ID and queued=false response;
   RPC errors, timeouts and disconnects stay unconfirmed and are not retried.
   After feedback authorization returns, the bridge rechecks the exact owner
   turn, connection, settled state and absence of inflight/pending work directly
   before submission. A superseded or resumed turn cannot receive old feedback.
4. Clawd validates the protocol, version, session/client/transcript/turn,
   current gates, and the submitted decision. A request-bound random token
   enables a second `interaction_check` immediately before native mutation.
5. A confirmed native receipt closes the card. IDE question receipts require
   the exact completed question/answer pairs. A socket ACK alone is insufficient.
   An approved IDE tool counts as delivered once its prompt has left the still
   running turn, because its result appears only after the tool finishes.
   If a new approval replaces a split approval, Clawd requires the original
   call's tool result before confirming delivery.
   Unknown delivery disables all decision controls and never retries. If the
   tool was approved automatically and never had a card, the read-only card is
   shown at that point. A request Clawd has already decided is never offered
   again, even after the user takes that card to CodeBuddy.

The native receipt deadline is separate from permission auto-close settings.
Changing those settings cannot prolong Sending or dismiss an unconfirmed
native tool/question/plan card. A missing receipt becomes read-only after
12 seconds and further commit checks fail. Receiving a result or removing the
pending entry clears the delivery timer.

IDE worker ownership uses a private claim keyed by client, exact session,
transcript and generation, under the current runtime owner's PID/start
identity, port and instance namespace. Concurrent Start/prompt hooks may
reserve only one worker. A guarded reservation-to-worker handoff publishes a
separate ready acknowledgement; the parent consumes only its own worker's
acknowledgement. The worker releases only its role-bound claim when it exits.
Authoritative-mode handoff uses a bounded response header correlated by a
per-request nonce and the exact session/client/transcript/generation/event,
hook PID and current runtime owner/port/instance. Metadata comes only from the
server's successful authoritative result after canonical state acceptance.
The response prepends the hook PID to the verified ancestry for worker
discovery without changing the canonical chain. Existing FFI process creation
times are converted precisely from FILETIME to .NET UTC ticks and checked in
the claim's existing process-identity batch. The reservation remains pinned
to the original runtime and observed hook/agent/source births. This is a
correlation/liveness check within the existing loopback boundary, not a
credential; it does not bypass native session/endpoint or decision gates.
Ordinary tool/Stop updates may omit client, transcript or process fields. Only
the same previously verified local live session can supply those missing
identity facts; explicit invalid fields and real identity/lifecycle changes
remain fail-closed. Windows authoritative mode also needs the current accepted
request and successful process result. Partial activity preserves explicit off
or auto-tools settings and pending confirmation instead of clearing them.
Dead, malformed or partially published claims and orphaned ready files are
not automatically reclaimed for that same turn. That turn can therefore
remain in native CodeBuddy after an interrupted handoff; a new generation or
runtime has a separate namespace. This conservative fallback is intentional.

On POSIX, an existing runtime directory may retain mode 0755 after upgrade.
Claims accept that parent only when it belongs to the current user, is not a
symlink and is not writable by group/others. New claim directories remain
private (0700); Clawd does not chmod the existing runtime directory.

Plan feedback is a two-step native action. CLI rejection must finish and be
persisted before one exact live-session `/reply` sends the feedback. IDE
rejection must settle the subscribed turn and remove the pending request before
one `prompt/submit`. Both recheck Clawd authorization before the feedback send.
The old run's steer buffer is not a reliable feedback channel.

Native cards have dedicated lifecycle cleanup. Exact same-turn tool results or
Stop close an unsubmitted card answered in CodeBuddy; submitted cards survive
those events until their receipt or bounded delivery timeout. A late IDE
`SessionStart` with the exact same live session/client/transcript/generation/PID
identity preserves the pending card, delivery receipt and generation history.
A new prompt, new-generation Start, session end, identity change, or gate
change revokes further commit.
Late terminal events from a known superseded local generation cannot retract
a new card or replace its current turn. A previously unseen generation is
accepted even when its prompt hook was lost; a bounded private history tracks
superseded generations and resets when the session identity is rebuilt. A
duplicate live IDE Start does not reset it. An IDE row may remain until the existing
session timeout after its worker exits, but its trust is revoked immediately
and cannot be consumed by a dead process.

Session trust confirmation also freezes the live CodeBuddy authority and an
in-flight lifecycle guard. Process/client/transcript/source changes or any
session deletion invalidate the warning before a grant can be written. Hiding,
capacity eviction and clearing a CodeBuddy row follow the same deletion owner
as SessionEnd, so a same-PID/session-ID rebuild cannot inherit an old choice.
Normal tool events may replace the state object without invalidating its live
authority; exact duplicate IDE Starts remain valid. Guards are bounded and
released when warnings settle or their lifecycle ends, while explicit stricter
grant changes still use the existing compare-and-set check.

## Maintainer validation

Use [the native smoke harness](../../scripts/manual/README.md#codebuddy-native-interactions)
and the focused `codebuddy-native-*`, `codebuddy-ide-native`,
`codebuddy-session-trust`, and `server-codebuddy-native` tests. Record real
runtime versions, carrier/platform, visible UI evidence, native receipts,
follow-up model observations, and cleanup separately from unit results.
Raw IDE/harness logs may contain private account or project data; they are not
repository or PR attachments. See the sanitized
[validation record](../investigations/codebuddy-native-evidence.md).

Use the normal runtime owner to publish private discovery files, and record
the Windows session ID or existing Linux display. A Session 0 ConPTY run does
not prove visible desktop behavior. Test session trust through the real
permission owner: one card and confirmation must yield two real tool results,
with the second tool approved without another card. Track native receipt and
cleanup separately from successful HTTP/IPC calls.

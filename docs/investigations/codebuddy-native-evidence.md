# CodeBuddy native interaction validation

Validation on macOS on 2026-12-06 used installed CodeBuddy consumers, the
repository's real state/HTTP/permission owners, and visible Electron permission
pages. A deterministic local model produced genuine tool calls; native tools
and their results were not replaced. No paid model endpoint was used. Clawd
preferences and production hook settings were not modified.

| Consumer / case | Observed evidence |
| --- | --- |
| CLI runtime 2.189.0: question | Visible single choice, multi-select, and Other controls submitted ordered answers. A label containing a comma remained one answer. Native completed tool output and the following model request contained the answers. CLI exited normally and no pending card remained. |
| IDE runtime 2.188.1: question | The exact conversation's native `q_0` / `q_1` field IDs, option labels, and selection type agreed with the transcript. Visible Electron controls submitted all choices; native completed output and the following model request contained them. |
| CLI: plan feedback | View plan showed the plan written by the native Write tool. The visible feedback field sent the revision; rejection settled first, then one exact live-session reply delivered it to the following model request. |
| IDE: plan feedback | The plan written by Write was visible, and the approval option explicitly read “Yes, and bypass permissions.” Visible Suggest changes and Send controls delivered feedback after the old subscribed turn settled. The following model request contained it. |
| CLI and IDE: plan approval | View plan rendered the text written by the native Write tool. The visible approve button completed the exact ExitPlanMode request; the native receipt closed the card. The IDE button preserved its native permission-mode wording. |
| CLI: session trust | The existing HTTP tool card and its real confirmation window enabled trust for the exact session. The second real Bash tool proceeded without another card or trust decision. Both native tool results were observed; normal CLI exit left zero grants and zero pending cards. |
| IDE: session trust | The real card's trust button opened the real second confirmation window. One confirmation enabled trust; the second genuine Bash tool was automatically approved. There was one tool card, one trust decision, and two genuine tool results. Process exit left zero grants and zero pending cards. |
| CLI: unknown delivery control | The test deliberately changed the delivery receipt to unknown after a real native response. The visible card displayed the unconfirmed message, exposed no approve/deny/feedback controls, and offered Go to CodeBuddy. It made no repeat native submission. |

The IDE runs did not consistently emit SessionEnd when their isolated carrier
closed. They did verify that the native worker had exited, trust was no longer
eligible, and no grant or pending card remained. Retaining an IDE session row
until the existing idle timeout is documented behavior, not proof that the
native process is still live.

Focused regressions reproduce the submitted-card cleanup race with the real
state owner: PostToolUse/PostToolUseFailure/Stop preserve the receipt; a known
superseded generation cannot dismiss a new card; a previously unseen generation
still reports completion after a missed prompt hook; a new prompt/start/end
revokes the card. Other
tests cover exact native option/answer schemas, unknown ACP protocol rejection,
live PID checks, two-step trust, destructive reminder holds, external-review
downgrades, and existing HTTP fallback behavior.

The macOS results above remain the original validation record. Additional
Windows/Linux checks are distinguished below; none establishes Remote SSH/WSL
native interaction. The source branch is based on upstream main and does not
deploy the implementation into the user's installed Clawd.

Shared-path compatibility was checked with real Claude Code 2.1.259 against
the same deterministic loopback provider. Its question answer appeared in the
next model request, the allowed Bash created the isolated proof file, and the
denied Bash left its proof file absent. Real command hooks reported the
session lifecycle. The fixture terminated only its owned CLI after Stop;
this is not a claim about Claude's native exit UI.

macOS regression validation: `npm test` completed with **16,666 passed,
99 skipped, zero failed** (16,765 total). `npm run verify:electron` verified
Electron 41.10.4. `npm run audit:assets` reported zero errors and zero warnings.
The new hook helpers are included in the Remote SSH dependency closure, while
remote native interaction remains disabled. `git diff --check` was clean.

## macOS client-specific checks, 2026-12-16

The Insiders IDE (5.2.0.46642179) emitted hook runtime 2.190.0. With the
previous version check, the isolated conversation reached a native question
but neither Start nor prompt started a worker. CLI 2.191.3 likewise had a
pending plan in its transcript but did not start a worker. The two reviewed
versions are accepted only for the clients that emitted them.

Eight separate private-profile runs used the actual CLI and IDE, Electron
permission controls and a deterministic loopback model. On each client:

- Question answers and separately submitted plan feedback appeared in the
  respective next model requests.
- Approval completed the exact plan request and returned a native receipt.
- One tool card and one trust confirmation produced two tool results without
  another prompt. All four runs ended with zero grants, pending cards, worker
  claims and private runtime files.

The initial CLI 2.189.0 probe also revealed that a separate config directory
does not isolate the CLI's automatic npm update. The 2.191.3 matrix used a
private CLI copy and npm prefix with the updater disabled. The macOS IDE
only published its bridge when retested under a short private output path.
Neither result extends coverage to other CLI/IDE pairings or platforms.

## Linux CLI and desktop validation

On 2026-12-07, a real TencentOS Server 4 x86_64 host used CLI runtime 2.189.0
and Electron 41.10.4 on its existing X11 desktop. Eighteen distinct cases
produced 23 accepted runs: visible questions, plans/feedback, tool trust,
uncertain receipts, nine local gate/lifecycle checks, three remote
state/ordinary-approval checks and the actual old CLI 2.146.0 fallback. One
card and confirmation allowed the second real tool automatically. Native
answers/feedback reached subsequent model requests; accepted runs removed
cards and grants. The abrupt process-exit case is controlled termination.

The final detached-worker helper passed a repeated visible question and trust
run and 83 focused tests. Electron verification passed. The first full Linux
suite yielded 16,775 tests, 16,684 passed, 9 failed, 82 skipped. Same-host
baseline checks identified missing archive Git metadata and host remote
identity pollution; the AppImage readiness failures passed individually but
recurred in the full suite. With real Git metadata, private test identity
paths and concurrency 2, the final full run ended with 16,690 passed, 4 failed
and 81 skipped. The remaining two command-string fixtures include the explicit
test environment prefixes, and two AppImage fixtures timed out. This is not a
zero-failure result or a native feature repair of those integrations.

Official Linux IDE app 4.12 lacks the reviewed conversation bridge; its private
startup did not complete authentication/webview readiness. Its hook runtime
and native interaction were not measured. The bounded navigation probe did
not establish a real state-owner session and supplied no focus evidence.
See [the Linux record](codebuddy-native-linux-evidence.md) for per-case source
hashes, baseline comparisons, exact cleanup and non-interference evidence.

## Windows CLI and IDE status

Windows CLI runtime 2.189.0 has real core native-interaction validation through
ConPTY and visible Electron controls in the interactive desktop session.
With a non-detached worker, the command hook exited before the worker reached
its live native RPC. A private A/B check changing only detached:true completed
the native question, confirmed its receipt and delivered the answers to the
next model request. The production fix preserves worker detachment on every
platform and retains its own deadline/cleanup. This evidence does not identify
a Windows Job Object mechanism as the cause.

Windows named-pipe and same-application sibling discovery retain contract
coverage. The frozen source now accepts exactly runtime 2.185.0 for the IDE
client, preserves the existing 2.188/2.189 families, and rejects the 2.185 CLI
or other patches. Private native checks passed first/follow-up questions,
plan approval/feedback, ordinary native Allow/Deny and one-confirmation trust
with two real tool results. Closing the verified owned app removed its pending
question, grant and worker claim. Those earlier runtime checks are separate
from the new installed-package regressions below.

IDE SessionStart can start the bounded worker using its real fresh PID chain
without adding a prompt-time snapshot. Start/prompt contention uses a private
runtime owner and exact client/SID/transcript/generation claim. Real two-hook
process contention proved one activation/mutation; malformed, dead or partly
published owners and orphaned ready ACKs remain native for that same turn.
Role-bound release clears normal owners, and a new turn/runtime is independent.
The state owner preserves exact same-turn live-identity duplicate IDE Starts
and their pending receipts; new generation/end/identity changes still revoke.

The requested Windows UserCN package was installed as app 5.0.0.45672353,
commit 8b8ba8e62c0e2e0effcd5da3f6b274a08c44effc, with a valid installer signature.
Its isolated profile emitted real hook runtime 2.188.1; no gate expansion was
needed for this build. The frozen production source passed these regressions
in the interactive Windows desktop session:

| New UserCN case | Actual observation |
| --- | --- |
| Concurrent-hook question | Two distinct real host command children competed for one worker/card. The native receipt confirmed one answer submission and the next model request contained the exact answers. |
| Plan feedback | A real Write produced the displayed plan text. The native rejection settled, one prompt/submit delivered the feedback and the following model request contained it. |
| Trust and app exit | One ordinary card and one confirmation allowed the second actual Bash tool automatically. A subsequent native question remained manual. One grant/card/claim was present before normal WM_CLOSE of the verified owned test app; the app died and grants/cards/claims/ready files reached zero. |

The installed production app, another CodeBuddy distribution and unrelated
test applications were not used as these test carriers. These are selected
new-package regressions, not a claim that every earlier case was repeated on
this build. Installation, runtime measurement and native-interaction outcomes
are separate evidence. The Windows platform record retains exact per-run
hashes, GUI screenshots and cleanup; raw logs and tokens remain private.

The [Windows platform record](codebuddy-native-windows-evidence.md) separates
the runtime 2.185.0 candidate checks, the frozen 2.188.1 installed-build
regressions and the later user-authorized live check. Windows frozen-source
contracts ran 170 tests: 152 passed, zero failed and 18 skipped. Controlled
CLI termination does not prove normal exit UI or actual SessionEnd delivery.

## Authorized Windows logged-in live check

The user authorized the standard already signed-in UserCN profile and
preferred hy4flash, with hy4 as an alternative. The actual check selected
hy4flash; native config/get before and after reported the same model,
craft mode and default permission mode. One read-only prompt in one new
conversation produced CLAWD_WINDOWS_LIVE_OK, with zero tools and no question
decisions. Native state completed and real hook events carried the local IDE
client and selected model through thinking and Stop.

The initial live fixture omitted the private redirect for the internal Windows
process-chain reader, leaving its canonical source/agent PIDs null. The
incomplete report and first navigation fallback were kept. A separate
read-only check verified the actual app image/start identity and native
endpoint ancestry, supplied a labelled live-ancestry fallback entry to the
existing conversation URL owner and opened only that same new SID once.
Exact native SID/title, the selected UI tab, unique prompt/reply and visible
Hy4 flash confirmed the destination. No second model request or canonical
PID mutation was used. This proves the URL fallback for the new conversation;
the full live hook-PID navigation path remains unverified.

The workspace stayed restricted without sandbox changes, workspace trust or
session trust. Temporary workspace hooks/private runtime/claims were removed,
QA owners exited, and the official app stayed open and signed in. User hook
settings, User settings and the production runtime hashes were unchanged.
The live response and navigation supplement the earlier deterministic native
interaction matrix and do not replace its answer/feedback/trust receipts.

## Frozen-source regression

The final 21-file source manifest matched local and private Linux copies,
including native claims, the exact IDE 2.185.0 client gate, duplicate-Start
lifecycle protection and the POSIX smoke's real private runtime publication.
Linux passed 213 focused native/claims/process/lifecycle/deploy checks and
repeated visible CLI question/trust successfully. Both run owners cleared
their private runtime and left zero cards/grants/test processes. Earlier
Linux full-suite environment failures remain reported above.

macOS passed the same 213 focused checks. The complete frozen-source
`npm test` run completed with **16,786 tests: 16,687 passed, zero failed,
99 skipped**, using concurrency 2. `verify:electron` verified Electron
41.10.4 and `audit:assets` reported zero errors/warnings. The macOS
production runtime/hooks/preferences/theme snapshot contained 117 files;
their SHA-256 values were unchanged after these checks. These are code and
installation/asset checks, not a new full application GUI acceptance pass.

After the business source freeze, only the real-process test and its helper
changed to verify intentional-failure/disconnect cleanup and redact claim
records in failure output. Their two success/failure cases passed on both
macOS and Linux without another full/native matrix run. The original frozen
manifest and native business reports were retained; this test-only revision
is recorded separately and did not change production files.

The staged whitespace check required removing one extra newline byte from the
worker-claims helper at EOF. Its tested SHA-256
`0817a20668f5d8ba2be5da8887f82062538bae9eda813d19afa80453c891a2c1`
therefore becomes
`9839754c464fac3e62cc66776eac7264ef2deafb4b3c320543546addcddac6de`
in commit f99fd289. All other helper bytes are identical; original source
manifests and test evidence retain their original hashes. No behavior changed.

## Independent review and authorization fixes

Review of the complete branch found two reproducible defects beyond the earlier
passing consumer matrix:

| Finding | Trigger and observed failure | Correction |
| --- | --- | --- |
| Existing POSIX runtime home rejected | A valid current-user-owned 0755 runtime directory and 0600 runtime file published through the standard writer could not reserve any IDE worker; the new 0700 QA homes had hidden this upgrade case. | Accept a real current-user-owned runtime parent with no group/other write bits; retain 0700 for new claim directories and never chmod the user's parent. |
| Dashboard confirmation crossed a CodeBuddy lifecycle | With no existing grant, a Dashboard trust warning stayed open while the same SID was replaced by another live PID. The real state callback cleared old authority, but confirming the old warning still wrote an auto-tools grant for the replacement. Hiding/deleting and recreating the same SID/PID also reproduced the authorization transfer. | Freeze CodeBuddy PID/source/client/rawSID/profile/transcript and a bounded in-flight lifecycle guard. Invalidate matching warnings on identity/agent cleanup and every actual CodeBuddy deletion, including hidden/capacity/clear paths; keep ordinary tool-object updates and exact duplicate Start valid. |

The authorization regression used two actual owned Node processes and the real
state/coordinator/store path. Additional controls cover same-PID End/rebuild,
replacement ABA, changed client/transcript/source, external card replacement,
one true deletion callback, callback failure without lost native-card cleanup,
stricter off-record CAS, a full 64-warning guard set and cancellation/throw
resource release. Review did not broaden ordinary HTTP approval, native
question/plan automation, remote/WSL support or production application state.
Source copies and raw reproduction reports remain private. The final review-fix
affected tests passed **130/130**, and the complete macOS run completed with
**16,798 tests: 16,699 passed, zero failed and 99 skipped**, using concurrency 2.
Electron 41.10.4 verification and the asset audit passed with zero findings.
The six affected source/test hashes remained equal to their review-fix freeze
through those checks; 117 production runtime/settings/theme hashes were
unchanged. The same six-file review-fix source was synced to the existing
private Linux copy and verified by SHA-256 before and after the same affected
suite: **130/130 passed**, with 48 production runtime/hook/configuration file
hashes unchanged. No IDE, model request, user profile or shared application
was started by this code-only follow-up. Linux full npm test was not repeated.
Earlier Windows/Linux native-consumer and Linux full-suite records
remain separate, not rewritten as tests of this later patch.

The final Windows code-only review run verified 1,923 source-file hashes
before and after testing and completed **98 tests: 96 passed, zero failed and
2 skipped**. The skips are POSIX directory-mode contracts; Windows uses its
profile ACLs. User configuration hashes were unchanged, owned test residuals
were zero and no GUI/model calls were made. The first Windows QA archive had
omitted the agents dependency directory, causing MODULE_NOT_FOUND for the
registry/opencode-family helpers. Its failed logs remain preserved; rerunning
the complete source snapshot passed without changing production code. These
code-only results verify the review patch and do not reclassify the earlier
native/live action matrix as GUI evidence for this later revision.

## PR bot feedback: native delivery and plan cancellation

The review of commit f23dbfc reported two additional concrete issues. A real
HTTP/permission-owner reproduction confirmed that changing permission
auto-close policy erased the shared native receipt deadline: after 12 seconds
the card still said Sending and interaction_check still authorized the token.
A second reproduction showed that the plan window-close diagnostic became
decision.message, which the bridges interpreted as revision feedback.

The fix gives native delivery its own nativeReceiptTimer. Submitted and
unconfirmed native tools, questions and plans are excluded from generic timer
rearming; actual pending detachment clears the native deadline. Expiry keeps
the card read-only and refuses later commit checks. Only an explicit
plan-feedback call can pass user text to the native decision; window-close
cancels without a decision, and other diagnostic denial reasons never become
new user prompts. Ordinary HTTP and other agents retain their timer/wire rules.

Focused regressions passed **139/139**. They exercise 12-second expiry after
short/zero/long policy changes for questions, plans and IDE tools; successful,
resolved-elsewhere and unknown receipts; lifecycle, handoff, removal, DND,
disable and shutdown cleanup; and real closed-handler callbacks for CLI/IDE
plan cards. Explicit feedback remains intact while allow/plain-deny/diagnostic
denial/handoff do not fabricate feedback. CLI/IDE bridge contracts and the
ordinary permission/notification regressions passed in the same run. These
code-only checks do not add new GUI/model claims to the earlier platform matrix.

The final bot-fix macOS full suite completed with **16,812 tests: 16,713
passed, zero failed and 99 skipped**, using concurrency 2. Electron 41.10.4
verification, asset audit (zero errors/warnings), syntax and diff checks passed.
The two production source files and regression test remained byte-identical
to the bot-fix freeze during these checks; production configuration/theme
hashes were compared separately. This is validation of the new local patch,
not a replacement for CI or a completed review of a newly pushed head.

## PR bot feedback: authoritative Windows IDE handoff

The review of commit 3f93deac identified that explicitly enabled
b1a-authoritative hooks omit process fields by design. The state server
successfully derived a live IDE identity, but the hook passed its unchanged
PID-less body to native worker startup. A baseline-hook reproduction confirmed
this on both Start and Prompt: the real HTTP state owner held the valid
identity while the worker eligibility check failed, with no hook-side process
query.

The fix adds an opt-in bounded header on the same state request/response,
binding a per-request nonce, complete request tuple and runtime owner/port/
instance. Only a successful existing FFI result applied to matching live
canonical state and current gates may provide metadata. The hook validates
the response and current runtime, then hands it only to the original worker.
Body PID claims are ignored; cache/canonical fields are not rewritten.

Tests use createServerWindowsProcessMetadataResolver with an injected query
graph, the real HTTP state/transport path, spawned CodeBuddy hooks and the
original claim reservation gate. That resolver returns ancestry without the
hook; only the response prepends the hook for worker discovery, leaving
canonical ancestry unchanged. Existing FFI FILETIME births convert to .NET
ticks with BigInt, and a pinned runtime plus hook/agent/source births are
checked in the existing claim identity batch and activation/liveness guard.
Two hook PIDs still contend for one exact turn; missing/unknown births, live
PID reuse, runtime changes and malformed/stale/oversized handoff data fail
closed. The actual worker process/ACK/release regressions also remain covered.

Focused checks passed **429/429**, including state, transport, PID cache,
native claims/processes and deployment closure. This is Windows behavior
represented by injected OS contracts on macOS, not a Windows GUI/model run.
Windows remained shut down; no user configuration, native model or desktop
profile was changed. Electron verification passed and the asset audit reported
zero errors and warnings.

The first frozen full run ended with **16,823 tests: 16,723 passed, one failed
and 99 skipped**. Its Orca source check classified every literal pid_chain
assignment as a state producer, including this worker-only metadata helper.
Only that exact helper is now exempted; actual hook producers remain checked.
The spawned real-hook regression verifies that Start and Prompt retain the
Orca pane key in both the outgoing state body and merged worker metadata.
This establishes the consumer contract without adding environment reads or
focus fields to the handoff response. Handoff and Orca checks passed **66/66**;
the production source was unchanged by this test correction.
The subsequent frozen full run passed with **16,823 tests: 16,724 passed,
zero failed and 99 skipped**. The initial failing run remains part of the
validation record; this rerun followed the documented test correction.

## PR bot feedback: state notifications during IDE attachment

The review of bbc4bb08 found that the socket parser may handle an attach reply
and its following state notification before the awaiting consumer installs
the subscription. A real loopback-socket reproduction wrote both frames
together: question, plan and ordinary tool cases all saw zero interaction
requests and zero transcript reads despite pending streamed state.

The fix keeps latest early state per candidate connection and exact
conversation/subscription, then applies it after validating the attach
snapshot. Both state and messages notifications can carry valid state;
message-only frames cannot erase it. Newer resolved/cancelled/new-turn states
supersede stale pending snapshots. Unselected or disconnected callbacks cannot
affect the selected connection. Early buffering is bounded by subscription
count and aggregate state bytes; overflow or an unbounded value cancels
attachment and clears the buffer instead of reviving an older snapshot.

Real socket regressions cover both notification methods and all three pending
types, latest terminal state, wrong identity/subscription, message-only frames,
live updates, abandoned candidates, attachment failure/disconnect and buffer
limits. The six original-race cases assert the reply and update share one
actual parser read. Overflow controls put updates before the reply: a large
single socket write may span reads and therefore does not itself prove an
early-buffer condition. The initial overflow fixture failure is retained in
the QA record; the corrected focused run passed **434/434**, and the final
deterministic overflow control passed separately. No desktop or model was
started; this is socket-contract validation on macOS, separate from historical
Windows/Linux GUI acceptance.
The frozen macOS full suite passed with **16,838 tests: 16,739 passed, zero
failed and 99 skipped**. Electron verification passed and the asset audit
reported zero errors and warnings. The previously frozen handoff files and
117 production configuration/theme files retained their recorded hashes.

## PR bot feedback: partial session state and plan feedback receipts

The review of 94188c39 identified two separate failures. Real HTTP state and
permission routing, the actual automation owner/coordinator/store and mock
windows reproduced an off setting being removed by a same-PID tool update
without client metadata, then a Write being automatically allowed under global
unattended mode. Both CLI and IDE cases failed the expected manual guard. A
real socket plan consumer also reported accepted after a confirmed rejection
when feedback submission failed with an RPC error, timeout or disconnect.

The state route now reassesses only ordinary updates against the same already
verified local live canonical identity, using original wire field presence to
distinguish omitted client/transcript/PID from explicit empty or invalid data.
Windows authoritative mode additionally requires the current accepted request
and successful resolver result; missing/stale headers cannot borrow an old PID.
Raw remote/WSL/headless indicators stay ineligible even if normalized metadata
drops them. The state lifecycle invalidation logic is unchanged: real process,
source, client, transcript or lifecycle changes still revoke authority.

IDE feedback clears acceptance before waiting, reauthorization and submission.
Only a nonempty request ID with queued=false confirms feedback delivery.
Failure remains unknown with one submission at most; plain rejection without
feedback still acknowledges its own confirmed result.

Focused checks passed **302/302**; after tightening raw nonlocal inputs, the
identity/state-route checks passed **185/185**. These include every omitted-field
combination, off/auto-tools preservation, pending Dashboard confirmation,
explicit invalid values, different identities, transient/sibling controls,
current authoritative success/failure, and real socket feedback outcomes.
No desktop, model or production configuration was changed.
The frozen macOS full suite passed with **16,857 tests: 16,758 passed, zero
failed and 99 skipped**. Electron verification and the zero-error/zero-warning
asset audit passed. All seven modified source/test hashes matched their freeze;
117 production files were unchanged. Ten earlier handoff files retained their
hashes; its state route changed only for the reassessment call described above.

## PR bot feedback: turn changes during feedback authorization

The review of d8789dad found that state/turn checks before feedback
authorization could become stale while that request awaited a response. Real
socket parsing reproduced a new turn, same-turn inflight work and a pending
approval arriving before authorization returned; all three still submitted
the previous plan's feedback. The baseline six-case run retained those three
expected failures.

Feedback now shares one predicate before and immediately after authorization,
requiring the original turn, a live connection, settled idle/completed state,
no inflight work and no question/permission. Submission follows the second
check without another await. Seven race controls cover those changes, a
pending question, disconnect, denied authorization and a stable successful
submission; each reports accepted/unknown correctly and sends feedback at most
once. Focused checks passed **284/284**. This is real socket-contract evidence,
with no desktop/model run or production configuration change.
The frozen macOS full suite passed with **16,864 tests: 16,765 passed, zero
failed and 99 skipped**. Electron verification and the zero-error/zero-warning
asset audit passed; both source/test hashes matched their freeze and all 117
production files stayed unchanged. This closes the observed local subscription
race; the upstream conversation-only submit RPC does not offer an atomic
generation-bound mutation guarantee.

## PR bot feedback: CLI transcript changes during feedback authorization

The review of a0d17a95 identified the equivalent CLI race: a new prompt could
be persisted while live-session lookup or authorization awaited a reply. The
next transcript read was only a receipt baseline and did not revalidate its
generation. The production helper, real loopback HTTP and real transcript
writes reproduced stale feedback submission after both waits. Failed, empty
and generation-less transcript rereads also sent feedback. The eight-case
baseline retained five expected failures and three controls.

CLI feedback now requires one fresh post-authorization read whose last exact
SID user message still owns the original generation. Missing/invalid evidence
does not fall back to an empty baseline or old rejection result. Receipt IDs
come from that same read, with no new await between validation and reply.
New-prompt, read-failure and unknown-generation controls send no reply; stable
and unrelated-session controls send exactly once. Focused checks passed
**292/292**, including existing IDE and server receipts. No desktop/model or
production configuration was changed; the session-only upstream reply still
does not offer an atomic generation-bound mutation guarantee.
The frozen macOS full suite passed with **16,872 tests: 16,773 passed, zero
failed and 99 skipped**. Electron verification and the zero-error/zero-warning
asset audit passed; both CLI source/test hashes matched their freeze, the prior
IDE turn files were unchanged, and all 117 production files retained their hashes.

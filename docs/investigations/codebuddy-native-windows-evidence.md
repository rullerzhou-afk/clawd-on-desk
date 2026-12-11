# Windows CodeBuddy native interaction evidence

Date: 2026-12-07 (Asia/Shanghai). The target was an existing Windows 11 x64 machine. No VM, shared SSH, production hook, account or preference changes were made for QA. A later, explicitly requested CodeBuddy CN installation is recorded separately below.

## Isolation

Consumer checks used a deterministic loopback model, exact session IDs and real CodeBuddy tools. Electron permission windows ran in interactive Windows session 1. SSH-launched session 0 processes were used for inspection and contracts, not desktop acceptance.

Source, runtime discovery, model settings, profiles, workspaces and reports stayed in a private Downloads directory. Each live ingress published its actual PID and port through a private standard runtime.json. Preloads redirected discovery before loading native modules; they did not substitute PIDs, tool results or hook versions, or override production worker spawn stdio.

Complete source-before, source-after and copy manifests verified 23,305 files in the first private IDE copy and 23,457 in the later installed-build copy. Raw transcripts, bridge credentials and generated QA artifacts are not included in the repository.

## Actual consumer results

| Consumer | Evidence | Result |
| --- | --- | --- |
| CLI 2.189.0 | Single choice, multiple choices with a comma-bearing label, Other, exact receipt and subsequent model answers | Passed with production stdio |
| CLI 2.189.0 | Real Write plan body; reject and settle before one live feedback reply; model received feedback | Passed |
| CLI 2.189.0 | Plan approval and exact tool receipt | Passed |
| CLI 2.189.0 | One ordinary card, one real trust confirmation, one applied decision; second real Bash automatic approval | Passed |
| CLI 2.189.0 | Allow created only the allowed file; Deny did not create the denied file; both results reached model | Passed |
| CLI 2.189.0 | Unknown delivery, DND, disabled agent/bubbles/permissions, handoff, cancel, process exit and disabling after selection | Native question unanswered; owned cleanup completed |
| IDE hook 2.185.0 | First question and later real generation, native field IDs and matching receipt | Passed on a private candidate before integration |
| IDE hook 2.185.0 | Real plan body, explicit approval option, feedback and approval | Passed on the candidate |
| IDE hook 2.185.0 | Two ordinary cards and decisions with exact receipts; one trust confirmation and second automatic tool | Passed after correcting actual private profile settings |
| IDE hook 2.185.0 | Live trust grant and manual native question before normal private App close | Exit revoked grant/card and removed worker claim |
| User CN build 5.0.0.45672353, hook 2.188.1 | Final source: question, choices, Other, exact receipt and model answers | Passed |
| Same installed build | Two distinct real host SessionStart commands and independent hook children for the same exact turn | One worker/card/mutation/accepted receipt |
| Same installed build | Real Write plan body and feedback; settled old turn before one feedback prompt submission | Passed; model received feedback |
| Same installed build | One ordinary trust card/confirmation, second Bash automatic approval, later question manual | Passed |
| Same installed build | Actual private App WM_CLOSE with grant=1, manual question card=1 and claim=1 | App exited; grant/card/claim/ready ACK all zero |
| Final CLI 2.189.0 | Production stdio question and missing native-service proxy negative | Question passed; unavailable service left native question unanswered with no Clawd decision |

Final installed-build checks used frozen production source. The worker-claims SHA-256 was 0817a20668f5d8ba2be5da8887f82062538bae9eda813d19afa80453c891a2c1. The complete 21-file source manifest matched before and after consumer runs. An independent-process primitive exercised that exact helper with two real Windows hook PIDs and real process start times: one reservation winner, activated worker and mutation; normal release left no owner, ready ACK or transition files.

The per-run source-hashes.json list omitted the newly named worker-claims file. Original records are preserved. A separate complete 21-file comparison supplies the missing helper evidence; run files were not edited to pretend they captured it earlier.

## Verified fixes and rejected candidates

- A non-detached Windows worker entered but did not continue to live RPC after its hook exited. Changing only detached to true enabled real RPC, a card, delivery and completion. Final workers keep detached=true and a bounded lifetime. No unverified Job Object explanation is asserted.
- Real IDE SessionStart carried exact SID/generation/transcript and fresh agent/App ancestry but no cwd. It could not populate the PID cache; the next prompt correctly remained cache-only without a PID. Starting the worker from verified SessionStart fixes first-turn interruption without relaxing prompt snapshot rules.
- Claims bind actual runtime PID/birth/port/generation and exact client/SID/turn/transcript. Atomic reservation and role-specific transitions prevent duplicates. Dead, corrupt, incomplete and orphan-ready claims are never automatically reclaimed; that exact turn stays native. A new turn/runtime has a new key. Crashes may leave fail-closed residue; normal zero-residue runs do not prove crash cleanup.
- Same-turn IDE SessionStart previously cleared pending/selected cards and revoked trust. Shared route/state tests now require identical local IDE, valid SID/generation/transcript, effective agent/source identity and live PID. Missing identity, changed PID/client/transcript, a new generation and SessionEnd retain cleanup. Retired IDE Start cannot revive old turns. History follows the live identity and resets on its rebuild.
- Early ordinary/trust runs wrote force-ask/sandbox into new case settings while attaching an older private profile. Both real Bash calls executed without cards; those runs are rejected. QA now reads the actual App user-data-dir, changes only private User settings, writes the public ask hook in its actual private workspace and joins the prior case before starting another.
- The host deduplicates byte-identical commands. An early double-hook barrier saw only one child and remained native. Accepted QA gives the second command one ignored argv marker; both execute unchanged production hooks with real host metadata.
- A test close helper lost a backslash when constructing PowerShell, raising String.Replace with empty oldValue. That run is rejected. The corrected helper uses a character code, verifies image/profile/start time/window ownership and bounds errors before closing only its own App.
- Fresh private profiles can show first-run or login UI without inheriting the user's established account. QA did not copy credentials, sign out production, open authentication browsers or clear data. New profile launches stopped after the user reported unwanted login pages.

## User-requested installation

The user requested transfer and installation of CodeBuddy-win32-x64-user-5.0.0.45672353-8b8ba8e6-cn.exe. Local and remote files both contained 280,306,256 bytes, SHA-256 943b77b9fc3c2c0d3e15d3fba257c4a404bee1b85e3b130b1c9729fb6a73a325. Windows Authenticode returned Valid for Tencent Technology (Shenzhen) Company Limited. It was an x64 Inno user installer.

The real GUI ran in console session 1 and updated the existing User CN target. Installed genieUpdateVersion was 5.0.0.45672353 and commit was 8b8ba8e62c0e2e0effcd5da3f6b274a08c44effc. The running executable reported product version 5.0.0 and a Valid signature. Core version 1.122.1 is distinct from this build. Installer processes exited and the exact updated User CN started in session 1. The final installer page and numerical exit code were not captured; exit code 0 is not claimed.

The installer hit a conpty.node file lock. Restart Manager identified one old QA Node runner. PID, start time, executable and full unique QA command line were rechecked before stopping only that process. Exact file owners then became zero and the original installer retried successfully. No file was skipped, and no ACL or user data was changed. Insiders/system product hashes remained equal before and after installation.

Historical production CodeBuddy PIDs were alive earlier and absent later. The agent did not terminate or restart them; their exit cause is unknown. The newly installed production App was left alone during private-copy tests.

## Validation and limits

Windows frozen-source focused contracts: 170 tests, 152 passed, zero failed, 18 skipped. Skips include the Unix socket fixture and POSIX environment cases; they do not count as desktop coverage. macOS/Linux results are recorded separately.

The final audit recorded five accepted business/negative runs, all private runtime files removed, zero live owned CodeBuddy/CLI/Node/Electron processes and zero workspace leases. The old QA Node runner that blocked installation was included in cleanup.

CLI cleanup is controlled termination of an exact owned PID when ConPTY slash-exit did not reliably end it. This does not prove normal CLI exit UI or a real SessionEnd hook. Actual App WM_CLOSE/PID exit is separate evidence. Real Windows SessionEnd delivery remains untested; route contracts cover its cleanup.

Linux/WSL/Remote SSH, navigation, packaging and unrelated apps are not inferred from this evidence. Unknown protocol or ambiguous process/runtime identities continue to use native controls. The CodeBuddy installation was authorized; this QA did not deploy the Clawd branch to the production Clawd App.

After business source freeze, two test-only files gained redacted failure events and own-child/worker IPC release. A real intentional-failure contract verifies zero child/runtime/claim residue. That supplemental change is recorded separately from accepted native consumer manifests.

## Authorized logged-in profile and real model smoke

The user subsequently authorized reusing the already logged-in official Windows User CN profile and selecting hy4flash or hy4. QA used the installed 5.0.0.45672353 App once with its standard profile, without a custom user-data-dir, credential copying, a login flow or an account change. A new, clearly labelled test conversation used a separate empty workspace. The official App and the new conversation were preserved at completion.

Native config/get before and after the single prompt reported modelId=hy4flash, mode=craft and permissionMode=default. The prompt requested only the text CLAWD_WINDOWS_LIVE_OK and prohibited files, commands and tools. The actual model returned that exact text; there was one prompt submission, zero tools and zero question decisions. Native state settled completed, and real hook events carried the selected model through SessionStart, thinking and Stop. The title was “验证 Clawd Windows 登录态”.

The initial live QA owner omitted the private redirect for the internal Windows process-chain runtime reader. Hook PID metadata therefore stayed null, and its first navigation selection fell back. This is recorded as an incomplete initial QA result; the original report was not rewritten. No second model request or synthetic metadata was used to fix that report.

A separate read-only navigation proof verified the live official App image, start identity, standard profile, native endpoint ancestry, product and registered protocol. It passed a clearly labelled verified-live-ancestry fallback entry to Clawd's existing conversation focus owner, opening only the new exact SID. Native readback confirmed that SID and title. The actual UI then showed the matching selected conversation tab, the unique test prompt, its exact model response and Hy4 flash. This verifies the existing conversation URL path; it does not claim that the initial live hook produced a complete PID chain.

Temporary hooks existed only in the new test workspace and were removed after use. The private runtime and claims were cleared, QA owners exited and the official logged-in App remained open. User hook settings, User settings and the production runtime file had equal hashes before and after the live check. The workspace stayed in restricted mode; no sandbox setting, workspace trust or session trust was granted. Production branch source hashes remained unchanged. The live report is separate from the deterministic consumer matrix above.

## Independent review: existing runtime directory compatibility

An independent review found that worker claims required the runtime file's parent directory to be private with mode 0700 on POSIX. The standard runtime publisher uses mkdir with mode 0700 but does not change an already existing directory. A previously created, user-owned 0755 runtime directory therefore remained valid for the running Clawd server while every IDE worker reservation failed. Isolated QA with newly created 0700 directories had hidden this upgrade case.

The regression uses the standard writeRuntimeConfig publisher and real process birth identities in temporary 0755 and 0700 directories. Before the fix, both runtimes published valid identities but only the 0700 case could reserve. After the fix both reserve successfully. The parent directory must still be a real, current-user-owned directory with no group/other write permission; writable 0775/0777, foreign ownership, unknown mode/ownership and symlink parents remain rejected. The new claim root, namespace and reservation directory retain strict 0700 checks.

The tests verify that the parent mode, runtime bytes and an unrelated existing file remain unchanged. The agent did not chmod or modify the user's runtime home. The claim and independent-process contracts passed after this narrowly scoped correction. The broader native protocol/receipt, command-hook ownership and packaged/Remote SSH dependency closure were reviewed separately; no additional blocking defect was established from the speculative same-request question-shape or partial-transcript-read cases.

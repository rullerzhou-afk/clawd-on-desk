# Linux CodeBuddy native-interaction validation

Validation date: 2026-12-07, Asia/Shanghai. The host was TencentOS Server 4
x86_64. All visible Electron tests used the existing XFCE X11 display :20;
the other application's GNOME display :0 was not operated. No VM, production
Clawd restart, user hook installation or user preference change was required.

## Source and runtime provenance

The private source copy was made with git archive from commit
8cc2e2b33979efb106bb68040ba3365b81d00019. The final native-worker helper was
copied from this branch and checked against its local SHA-256. Its only
production change after that commit was detached: true in
hooks/codebuddy-native-interactions.js; Linux already used detached workers.
The Windows host-path correction in test/codebuddy-ide-native.test.js was
also copied before the last focused and full test runs. The Linux agent
changed no shared production source.

| Runtime | Observed version | Use |
| --- | --- | --- |
| Pinned official npm CodeBuddy CLI | 2.189.0 | Native questions, plans and ordinary-tool trust |
| Existing CodeBuddy CLI | 2.146.0 | Unsupported native-version fallback; left installed unchanged |
| Clawd Electron | 41.10.4 | Real permission renderer and confirmation dialog on :20 |
| Node | 24.11.0 | Hook runtime and test runner |
| Python | 3.12.7 | PTY carrier |
| Official Linux CodeBuddy IDE | App 4.12.0.37847260; Code core 1.106.1; bundled Genie extension 3.10.0 | Private startup and compatibility investigation only |

The Linux IDE application/core/extension versions are not a measured hook
runtime version. No native IDE hook runtime was obtained in this run.

Selected final source SHA-256 values:

| File | SHA-256 |
| --- | --- |
| hooks/codebuddy-native-interactions.js | daa45fbd0afa82f1580a2fcfcb18f5b1bd2faf942f242ad0fc8d6a5282030891 |
| hooks/codebuddy-native-wire.js | 58bdc3bee22b808532592645dbb5281d8a3738c4abd127054d0519c49d4a4ec2 |
| hooks/codebuddy-ide-native.js | eb054138c2c54e98e6093520f29951f5d858aa611e50286a9666d07a13a8f7f3 |
| hooks/codebuddy-hook.js | deaf315e479a3f08e81bbab0995da13daca654b21ef9db282063e863cbbc2167 |
| src/server-route-codebuddy.js | 9341b90017201e9e498739bfac57d3e7ae5181f94fcc93e03b27d1987d9fe301 |
| src/permission.js | 02740189c7d5f8f905a582a5bf66df1b71f2ceb04eed35b7f6ba7fc681795883 |
| src/state.js | 0bf42dece2d0d4753e68f1eb0dd3522d73a017271a32d6cb568380de635b8b68 |
| Corrected test/codebuddy-ide-native.test.js | 340762896175d15f7011e2a1cabfce9e285c09487d0b3896f0f4d215430f258f |

Each reusable wrapper invocation writes source-evidence.json with the
remaining source-file hashes, actual CLI version, display and base commit.
Earlier positive runs used the unmodified archived commit; final question
and trust runs were repeated with the helper hash above.

## Real CLI and Electron results

The model was deterministic and bound to loopback. Hooks, native ACP, HTTP
routing, permission ownership, renderer IPC and tool execution used their
real implementations. Fresh configuration/workspace/profile directories
did not borrow credentials or user hooks. Screenshots, native receipts and
subsequent model observations were examined separately.

| Unique case | Real observation | Result |
| --- | --- | --- |
| Question | Single choice, ordered multiple choice, a comma-containing label and custom text submitted through Electron; exact answers reached the subsequent CLI model request and native receipt confirmed delivery. | Passed; 1 card, 1 decision, 4 model calls |
| Plan approval | The real plan file was written and displayed; approving it resolved the native interruption. | Passed; 1 card, 1 decision, 5 model calls |
| Plan feedback | The preview/feedback field displayed; native rejection settled before Add a rollback step reached the follow-up request. | Passed; 1 card, 1 decision, 6 model calls |
| Session trust | One real secondary confirmation applied trust; two real Bash results reached the model and the second tool required no new card or confirmation. | Passed; 1 card, 1 applied decision, 1 confirmation, 5 model calls |
| Uncertain receipt | Only the receipt report was changed to unknown; real delivery reached the model, visible Sending became Unconfirmed, decisions disappeared and no retry occurred. | Passed; 1 decision, 4 model calls |
| DND | Original CLI question stayed pending and no tool result/answer reached the model before cleanup. | Passed |
| Agent disabled | Same native fallback/no-answer behavior. | Passed |
| Global bubbles disabled | Same native fallback/no-answer behavior. | Passed |
| Agent permission bubbles disabled | Same native fallback/no-answer behavior. | Passed |
| Go to CodeBuddy | The actual expanded question footer handed off once; original question stayed pending and no answer was sent. | Passed |
| Close owned native window | Production window-close cleanup retired the card without answering or skipping the native question. | Passed |
| SessionEnd | Two independent Ctrl-C events exited the owned CLI, emitted real SessionEnd and removed its card. | Passed |
| Abrupt carrier exit | Exact CLI SID/executable verified before SIGKILL; process cleanup removed the native card and trust eligibility. | Passed as controlled termination, not natural exit |
| Disabled after selection | A test-only authorization delay allowed disabling the agent before the real commit check; no answer reached the model and the original question remained pending. | Passed |
| Remote ordinary allow | One visible Allow click; real Bash stdout reached the subsequent model request. | Passed |
| Remote ordinary deny | One visible Deny click; Permission denied for Bash reached the model and the command did not execute. | Passed |
| Remote native question | No worker/answer, original question retained; native route unavailable through remote ingress (404). | Passed fallback |
| Unsupported CLI 2.146.0 | Actual hook runtime was 2.146.0, worker refused to start, native HTTP had zero calls and the real TUI retained its question. | Passed fallback; no version spoofing |

These are 18 unique cases. The 23 accepted runs comprise three initial
Node CLI runs (question/plan approval/feedback), five initial visible
Electron core runs, nine local gate/lifecycle runs, three remote runs,
two final-helper visible question/trust repeats and one old-version run.
Repeated runs do not expand the unique feature matrix.

The nine local lifecycle/gate cases ended with zero pending cards and no
eligible identity. The positive question/plan/trust owner also measured zero
session grants after exit. Gate cases never created a grant; their zero grant
field is not a substitute for the positive trust lifecycle test. Except the
explicit controlled SIGKILL case, accepted CLI runs exited with code 0 using
the real CLI gesture. A successful hook POST or ACK was not answer proof.

## Remote source validation

The real command hooks ran with CLAWD_REMOTE=1 and CLAWD_SSH_REMOTE=1, a
private secure identity and nonce ingress. A temporary loopback TCP forwarder
on an available managed port 23337 reproduced the tunnel hop to the private
owner's ephemeral ingress. The existing 23333 owner was preserved. Identity
and ordinary HTTP permission hooks used the same forwarder.

All three remote cases observed trusted profile/host in the actual state
owner, retained CLI/model metadata, stripped remote process PIDs and offered
no session trust. Cards and owned forwarding sockets were removed at exit.
This validates the Linux forwarding/ingress path; it does not claim a newly
deployed production Mac-to-CVM tunnel or remote native GUI support. Linux
session navigation/focus remains unverified. A bounded follow-up used owned
xterm windows on :20 and a privately unpacked official wmctrl 1.07 package
(RPM digest/signature verification passed). Neither wmctrl nor xdotool was
installed in the original host environment; only the test process PATH was
extended. The real CLI hook wire included the exact owned xterm source PID
and ancestry, but the separate focus fixture did not establish a session in
its state owner before its deadline. It never called the production focus
owner and supplied no active-window success evidence. The rejected fixture
and logs were retained privately, not added to the accepted case counts or
repository scripts. Repeating unit contracts does not close this GUI gap.

## Linux IDE boundary

The official download JavaScript requests /v2/update?platform=ide-linux-x64.
Both official hosts returned the same Linux package:

- App release 4.12.0.37847260, commit b4c35ed08ffb428910211608831a314565c1256e.
- URL: https://download.codebuddy.cn/aiide/linux-x64/CodeBuddy-linux-x64-4.12.0.37847260-b4c35ed0-cn.deb.
- Bytes: 158765152; observed SHA-256: 1d6d88eb13bb04f4953fc3702130f28cd8bb8b0a5688cd5023230ff2cfcdf7f0. The API advertised no checksum, so this is a local file identity, not an independent published checksum.

The package was unpacked privately rather than system-installed. The real
launcher reported Code core 1.106.1, started a new profile on :20 and activated
the built-in extension. Its source contains no agent-harness, ide-acp,
codebuddy-cli-bridge or bridge/initialize contract used by the reviewed IDE
integration. No endpoint for the owned workspace was published. The private
profile also reported authentication initialization/webview readiness
timeouts; no user login state was copied.

Therefore Linux IDE native question, plan/feedback, tool trust and its
ordinary HTTP/state consumer remain unverified. This run did not obtain an
official Linux 5.x/Insiders package with the reviewed bridge. No Linux sibling
discovery production change was made from macOS assumptions. The real old CLI
and protocol/route tests prove fallback; they do not establish a runtime
version or end-to-end native support for this older IDE.

## Automated tests and negative controls

The final helper and host-independent IDE fixture passed all 83 focused
tests covering native contracts, IDE discovery, session trust, routing,
installation and remote ingress. npm run verify:electron exited 0 and
verified Electron 41.10.4.

The first full npm test on the archive produced 16,775 tests: 16,684 passed,
9 failed, 82 skipped. This is the actual Linux output. Other OS/run totals
are not interchangeable: platform gates, optional dependencies and dynamic
test discovery affect counts.

| Failed test | Diagnosis and same-host baseline comparison |
| --- | --- |
| keeps prospective tracked media under the hard budget | Archive lacked .git and git rev-parse failed. Importing the original commit bundle into private final/baseline copies made all 35 asset-audit tests pass in each. |
| audits the prospective tree without a hard-budget error | Same missing Git metadata; same repaired-fixture 35/35 result. |
| audits the repository twice with byte-identical manifests and reports | Same missing Git metadata; same repaired-fixture 35/35 result. |
| attaches cached Hermes process metadata to state payloads without hot-path lookups | Existing host remote identity latched secure mode and stripped simulated local PID. Final and archived baseline failed identically; private absent identity/marker paths made each Hermes suite pass 35/35. |
| probes existing /state health route before the long blocking permission POST | Same secure-mode pollution yielded a null port; same final/baseline failure and isolated 35/35 result. |
| bypasses inherited HTTP proxies for Clawd loopback state posts | Same secure-mode pollution made the test post false; same final/baseline comparison. |
| skips Hermes permission POST during no-server cooldown | secure_transport_latched appeared instead of the local no-server event; same final/baseline comparison. |
| issue #1048: supervisor survives an inherited monitor SHELLOPTS and still owns the app | Six-second launcher readiness timeout. Isolated low-concurrency final/baseline AppImage suites passed 17/17; full low-concurrency run reproduced the timeout. Precise full-suite timing cause remains unresolved. |
| issue #1048: supervisor survives an inherited errexit SHELLOPTS and reports the app exit code | Same readiness timeout and isolated final/baseline 17/17 result. It is not attributed to a new OS/native-worker bug. |

Hermes/AppImage implementation and test files had equal SHA-256 values in
final and archived baseline copies. No related production code changed to
make these tests pass. The host remote identity was checked for existence
only; its content was not edited, removed or printed.

The final full run has real Git metadata and CLAWD_TEST_CONCURRENCY=2. Its
global absent identity/marker test environment avoids Hermes pollution but
also adds explicit identity/marker environment prefixes to two exact command
fixtures: registers remote hooks with CLAWD_REMOTE in the command environment
(Codex) and adds CLAWD_REMOTE env prefixes for remote hook commands (Copilot).
Final and baseline fail identically with that environment. The final full run
finished naturally with exit 1: **16,775 tests, 16,690 passed, 4 failed, 81
skipped**, in 372.36 seconds. The four failures were the two AppImage readiness
tests and those two Codex/Copilot command-string tests. It is not an all-green
gate. No further full-suite retries are needed for this feature. Raw logs remain
private. The one-run difference in skip count was not used to inflate feature
coverage or substitute another OS result.

## Reusable runner and QA pitfalls

Run the Linux wrapper with normal Node and an existing display. Output must
be a new Downloads directory. The wrapper creates no X server or VM:

    node scripts/manual/codebuddy-native-linux.js \
      --codebuddy-bin /path/to/private/codebuddy \
      --electron-bin /path/to/private/electron/dist/electron \
      --node-bin /path/to/node \
      --display :20 \
      --source-commit <actual-base-commit> \
      --out "$HOME/Downloads/clawd-codebuddy-linux-<unique-run>"

Use --cases question,trust for the final-helper subset, --cases
remote-allow,remote-deny,remote-native for remote regression, or --cases
unknown-version with the actual older CLI binary. The gate fixture never
enters application startup/integration sync or the user runtime-file owner.

- Pure Node render:false records cards without the real rendering automation chokepoint. Its trust run produced two cards and applied/equivalent decisions. Keep this fixture negative and use real Electron to verify second-tool auto approval.
- A native questionnaire interprets /exit as answer text. Two separate Ctrl-C events use the real CLI exit gesture; the former run is not clean.
- Back navigates questionnaire pages. The real Go to CodeBuddy control is in expanded footerSecondary; closing the owned window tests separate no-decision cleanup.
- Secure identities accept managed tunnel ports 23333..23337. Arbitrary ephemeral ingress ports are rejected by design. Reproduce the private forwarding hop rather than weakening production checks.
- Preserve accepted/rejected manifests and per-run hashes. Early v1 gate runs, v2 remote high-port runs and the old-CLI new-transcript expectation are rejected fixture attempts, not final acceptance.

## Cleanup and non-interference

Every native test process had exact private SID/config/profile ownership.
The abrupt-exit case killed only its verified CLI carrier. The old IDE's 13
recorded descendants were terminated only after checking its private
executable/profile and /proc start time; none remained. No broad process-name
kill was used. The final live-process/forward-port audit is stored privately.

The other application's recorded PID 2161028 was alive on :0 during the
original case matrix and its cleanup audit. At the later frozen-source audit
that PID no longer existed; a read-only check still found an AgentsView
process on :0. This test did not operate, restart or maintain those processes
and makes no claim about why the original PID exited. All owned Electron
tests used :20. The existing 23333 listener retained inode 509813768 through
both audits. The old installed CLI
still reported 2.146.0. Tests did not use global relay launch/URL/focus/mouse,
change user themes/hooks/preferences/authentication or operate existing
AgentsView, CodeBuddy remote servers or desktop sessions. These are bounded
observations, not perpetual monitoring of unrelated applications.

## Frozen-source follow-up

The final Windows source manifest was verified byte-for-byte locally and
copied into the private Linux source: 21 files matched its SHA-256 values.
The manifest includes the client-specific IDE 2.185.0 gate, native claims,
Start worker entry, duplicate-Start lifecycle guard and the POSIX smoke's
real private runtime owner. This supersedes the detached-only source mix for
the following checks; the earlier full-suite result remains historical.

| Frozen file | SHA-256 |
| --- | --- |
| hooks/codebuddy-native-wire.js | 312db5cc73cd4cd507fd850a6223ef6ca965ecba8a90614bd5624b51a7d13891 |
| hooks/codebuddy-hook.js | 2c88a246a0cb66d07e965d4691fb47b6fbcecae69fc4c58958fb4cabc11aa32a |
| hooks/codebuddy-native-interactions.js | 9289c0ded2e3b1aea929d4f14e160fbe419c2d49fcedc06a0c5f249204cccdcc |
| hooks/codebuddy-native-worker.js | c56f271f6bf910cf920ef305a65db6a485b68b101196dd21ffa49aa8fa8018fe |
| hooks/codebuddy-native-worker-claims.js | 0817a20668f5d8ba2be5da8887f82062538bae9eda813d19afa80453c891a2c1 |
| src/codebuddy-native-lifecycle.js | 7ca96facaa2def19d6e99ff771b11e2b8f88407a943c088055a9d6644236f383 |
| src/server-route-state.js | aea13bc2d8f02bf28e8781bf04ea6529819cecc848596fba7b28567ecf08ddc9 |
| src/state.js | 65d4cac188e3fbd3a74a9b6f3da99e68b0d78bd38e9392d9fde8fb883b4b09bf |
| scripts/manual/codebuddy-native-smoke.js | 62772b38ffb34d2a0e6046c94160c8ace1573381a310b0c673f4ad8ff240d848 |

On the same Linux host and existing :20 display, the frozen source passed
**213 focused native/claims/process/lifecycle/remote-deploy tests**. The real
parallel hook-process test verified POSIX start identities, one worker
activation/mutation and zero owner/ready/transition files afterward.
Visible CLI question and trust were repeated: 4/5 model calls, exact answer
delivery, one confirmation and two real tool results with automatic second
approval. Both runs exited 0 with zero cards/grants; the standard private
runtime was published by the real owner and cleared with no remaining file.
The final test-scoped process list was empty, private forwarding listeners
were absent and the production 23333 listener identity was unchanged.

These two repeats bring the cumulative accepted-run count to 25 while the
distinct case count remains 18. Linux full npm test was not repeated after
this freeze; its earlier four conditional/environment failures above remain
reported. Neither this native subset nor the later macOS full-suite success
turns the Linux full suite into an all-green result.

The later test-only failure-cleanup revision changed
test/codebuddy-native-worker-process.test.js (SHA-256
2906700248a6bb5dfd89fb425fa83dc784898114909597e28605983c61ff0ca0) and
test/helpers/codebuddy-native-claims-process-probe.js (SHA-256
c4aa390a28038f2dd5d0f6d689e827f834ecb24c12794d17ba80dc8b795cddb0).
Only this test file was rerun on Linux: two cases passed, including intentional
failure followed by exact owned-child/worker/runtime cleanup with no claim
token output. Production hashes and original frozen native-run provenance
were unchanged; the test-only supplement did not overwrite those reports.

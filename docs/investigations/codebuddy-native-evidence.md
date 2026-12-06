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

Windows/Linux native real-consumer checks and Remote SSH/WSL native interaction
are not claimed by this evidence. The source branch is based on upstream main
and does not deploy the implementation into the user's installed Clawd.

Shared-path compatibility was checked with real Claude Code 2.1.259 against
the same deterministic loopback provider. Its question answer appeared in the
next model request, the allowed Bash created the isolated proof file, and the
denied Bash left its proof file absent. Real command hooks reported the
session lifecycle. The fixture terminated only its owned CLI after Stop;
this is not a claim about Claude's native exit UI.

Final regression validation: `npm test` completed with **16,666 passed,
99 skipped, zero failed** (16,765 total). `npm run verify:electron` verified
Electron 41.10.4. `npm run audit:assets` reported zero errors and zero warnings.
The new hook helpers are included in the Remote SSH dependency closure, while
remote native interaction remains disabled. `git diff --check` was clean.

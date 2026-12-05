# External session API v1

The External API shares Clawd's live Dashboard model with scripts and small
screens. Its listener and client credentials are independent of Mobile Preview.
It supports session navigation, ordinary approvals, supported question answers,
plan review and confirmed session trust through existing runtime owners.

## Setup and client authorization

Open **Settings → Permissions & approval → LAN approval → External API**.
The service, LAN access and all interaction switches default to off. The default
listener is `127.0.0.1:23339`; explicitly enabling LAN access binds `0.0.0.0`
on the selected port. An occupied port is an error, not silent port fallback.

In **Authorized clients**, give each script/device a name and its own token.
New clients default to `state` (read-only). Other grants are independent:

| Client grant | Global switch | Capability |
| --- | --- | --- |
| `state` | Service enabled | Read live sessions and harness summaries |
| `focus` | Allow session jumps | Ask the desktop host to open an available session |
| `approve` | Allow ordinary approvals | Explicit Allow Once / Deny |
| `answer` | Allow answering questions | Read and answer supported questions |
| `plan` | Allow plan review | Read supported plan previews, approve or send feedback |
| `trust` | Allow session trust | Confirm and revoke eligible Auto tools session grants |

Effective capabilities are the intersection of the saved client grants and the
global switches. Existing tokens keep their prior grants; enabling a new global
switch does not upgrade an old ordinary-approval client. Clients cannot grant
themselves permissions or administer credentials through the WebSocket.

**Add and copy token** and **Regenerate and copy** copy the issued token directly
from the main process. Only hashes persist, so an old token cannot be copied
again. Clients can be renamed, have grants edited, regenerated or individually
revoked. Grant edits affect connected clients immediately. Regeneration/revocation
closes only the corresponding client's old sockets, with code 1008.

**Open example** opens `/api/v1/example/` on the same listener. Paste the client
token there; it stays in memory, never URLs or browser storage. Arrow keys select
a session and Enter opens it. Question/feedback drafts, input focus and cursor
selection survive unrelated updates but are discarded when the request or
corresponding access ends.

## Authentication and ordering

Connect to **`WS /api/v1/ws`**, with no query string. The first message is:

~~~json
{"version":1,"type":"authenticate","token":"YOUR_64_CHARACTER_HEX_TOKEN"}
~~~

Authentication must finish within five seconds. Invalid authentication closes
with 1008 without sending state. Mobile credentials, cookies and token URL
parameters cannot authenticate this interface.

Every server message has `version:1`, `instanceId`, `seq`, `type` and
`timestamp` (Unix milliseconds). A connection receives `ready` then `snapshot`
before any `update`. The instance changes on listener restart. Sequence numbers
are per connection and advance only for updates visible to that client; hidden
approval changes do not create gaps for a reader. Command results use the current
sequence without advancing it.

| Message | Contents |
| --- | --- |
| `ready` | Own public `client` metadata and effective `capabilities` |
| `snapshot` | Authorized `sessions`, `harnesses`, `permissions`, own `sessionGrants`, `orderedIds`, `capabilities`, `client` |
| `update` | Full changed records in `upsert`, removed IDs in `removed`, current order/capabilities/client |
| `command_result` | Correlation `id`, `status` and optional reason/result |

Both `upsert` and `removed` contain `sessions`, `harnesses`, `permissions`
and `sessionGrants` arrays. Session, harness and session-grant records use `id`;
interaction records in `permissions` use `requestId`. Replace whole records,
rather than merging fields with a previous record. On a changed instance, missing
snapshot or nonconsecutive update, reconnect and replace the entire cache with a
fresh snapshot. There is no replay of historical events or commands.

## State and interaction records

Use canonical session IDs unchanged: raw harness IDs, PIDs, titles and folders
do not uniquely identify sessions across hosts and profiles.

| Session fields | Meaning |
| --- | --- |
| `id / agentId / agentName` | Canonical session and harness identity |
| `title / folder` | Dashboard title and folder basename |
| `state / effectiveState / badge / headless` | Shared runtime and presentation state |
| `source` | Local/SSH/WSL type, labels and profile ID |
| `model / provider / contextUsage` | Known metadata; missing data remains `null` |
| `activeSubagentCount / pendingAttention` | Shared count/input marker; unsupported or unknown is `null` |
| `planProgress` | Codex completion counts and percentage, never plan text |
| `requiresCompletionAck` | Unread completion feedback |
| `updatedAt / metadataUpdatedAt / lastEvent` | Activity/metadata freshness and latest event |
| `recentEvents` | Last eight event names/states/timestamps, without tool content or internal flags |
| `pendingPermissionIds` | Interaction IDs authorized for this client |
| `focus` | Current availability, target type/URL or unavailable reason |

Harness records contain `id / name / state / sessionIds / pendingCount`. The
shared priority resolver excludes headless sessions; authorized pending interaction
presents notification for the harness. This does not change the desktop state.

Records in `permissions` have `requestId / sessionId / agentId / toolName`,
a best-effort-redacted `summary`, folder basename, creation time, route-owned
`kind` and explicit `actions`. Ordinary tools can add reminder/review `notices`.
IDs stay stable for the same pending request and are never reused for another.
Only requests still requiring a human after automation arbitration are exposed.

| Kind | Possible actions | Extra content |
| --- | --- | --- |
| Ordinary tool approval (or manually actionable unknown tool) | `allow / deny / session-trust` | Summary and notices; trust only when existing identity/policy permits |
| `human-question` | `answer` | Indexed questions/options and multi-select/custom-text flags |
| `plan-review` | `plan-accept / plan-feedback` | Named plan text, `truncated` and `contentAvailable` |

Each action requires its own client grant and global switch. Clients without the
corresponding grant receive no content, request IDs or controls for that family.
A reader or an unrelated decision client does not keep a remote-only request
waiting when its actual reviewers disconnect.

Question records contain only their display fields. Plan previews use only the
named `plan` field, bounded to 32,000 Unicode characters; generic tool detail or
plan-file paths are not a content fallback. Missing/shortened content is marked
for review in the native harness. Full working paths, process/window identities,
raw tool input, transcripts, assistant output and permission suggestions remain
private. Question/plan text is an explicit disclosure to its authorized clients;
free-text summary redaction remains best-effort.

## Commands

Commands include the current `instanceId` and a correlation `id` of 1–64 ASCII
letters, digits, underscores or hyphens. The host resolves session/request identity
and rechecks live capability at execution time. Clients supply IDs, not arbitrary
URLs, paths, PIDs, terminal commands or permission policies.

~~~json
{"version":1,"type":"command","instanceId":"CURRENT_INSTANCE","id":"jump_1","name":"session.focus","args":{"sessionId":"CANONICAL_SESSION_ID"}}
{"version":1,"type":"command","instanceId":"CURRENT_INSTANCE","id":"approve_1","name":"permission.decide","args":{"requestId":"REQUEST_ID","decision":"allow"}}
~~~

`session.focus` needs `focus` and live `focus.available`. `dispatched` means the
existing Dashboard action was accepted, not proof which IDE conversation is now
visible. Remote targets remain limited to those the existing Dashboard can verify;
this interface introduces no new SSH or harness adapters.

`permission.decide` needs `approve` and the request's `allow`/`deny` action.
It cannot approve a question or plan. Ordinary approvals retain existing audited
adapter/source gates, including Codex reviewer/intercept handling and the existing
OpenCode-family/Copilot remote-decision limitations. State-only adapters cannot
gain permission control through this API.

### Questions

Claude Code, Hermes and ZCode answerable elicitation requests reuse their validated
wire contracts. The separately reviewed local OpenCode/MiMo v1 `/question` route
also supports answers; its version/source/main-session/local gates are unchanged.
Codex native `request_user_input` reminders, CodeBuddy questions/plans and DeepSeek
native questions keep their native flow. Always obey per-request actions.

Question and option IDs are zero-based strings. Each indexed answer has an
`optionIds` array and optional nonempty `other` text, up to 4,000 UTF-16 units:

~~~json
{"version":1,"type":"command","instanceId":"CURRENT_INSTANCE","id":"answer_1","name":"permission.answer","args":{"requestId":"REQUEST_ID","answers":{"0":{"optionIds":["1"]},"1":{"optionIds":["0","1"],"other":"Another check"}}}}
~~~

Every question must be answered. Invalid/duplicate option IDs, unsupported custom
text, partial answers or multiple choices on a single-choice question are rejected
without deciding the request. The owner maps indices to the exact original keys
and labels. Claude-compatible multi-select uses its existing joined-string contract;
the local family adapter uses ordered `string[][]`. For the latter, `submitted`
means the answer was handed to the plugin; its existing acknowledgement determines
final delivery. That is distinct from an `applied` blocking elicitation response.

An option label that cannot be displayed unchanged (for example, one containing
a bidi control character that makes two choices look identical) is not offered
through this interface; it stays in the native flow. Exact original question
keys are always preserved as own data properties in the answer record.

### Plan review

Supported Claude Code ExitPlanMode requests can approve the stored original input
or send an explicit deny with nonempty revision feedback, at most 4,000 UTF-16 units:

~~~json
{"version":1,"type":"command","instanceId":"CURRENT_INSTANCE","id":"plan_1","name":"permission.reviewPlan","args":{"requestId":"REQUEST_ID","decision":"accept"}}
{"version":1,"type":"command","instanceId":"CURRENT_INSTANCE","id":"plan_2","name":"permission.reviewPlan","args":{"requestId":"REQUEST_ID","decision":"feedback","feedback":"Add rollback checks."}}
~~~

The preview is never echoed as updated input. Missing exact protocol input disables
the action. The new transport does not broaden Telegram/Feishu plan semantics.

### Session trust and revocation

Trust is limited to the existing `canOfferSessionTrust` identity/policy gate,
currently process-bound Codex CLI identities. The API cannot enroll an unaudited
adapter or bypass safety holds. Begin returns `confirmation_required` with an
ID, request ID, expiry and disclosure; nothing is granted/resolved at this step.
A separate command on the same connection/client confirms it within 60 seconds:

~~~json
{"version":1,"type":"command","instanceId":"CURRENT_INSTANCE","id":"trust_1","name":"permission.beginSessionTrust","args":{"requestId":"REQUEST_ID"}}
{"version":1,"type":"command","instanceId":"CURRENT_INSTANCE","id":"trust_2","name":"permission.confirmSessionTrust","args":{"requestId":"REQUEST_ID","confirmationId":"CONFIRMATION_ID"}}
~~~

The owner rechecks the live request, authorization and captured grant version before
using the existing compare-and-set grant/sweep. A new begin for the same request and
connection replaces its old confirmation. Confirmations cannot move between
connections, survive a disconnect or target a new request.

The result is Auto tools for that exact live session, not persistent permission
suggestions or unattended mode. Existing question/plan/safety rules remain intact.
`sessionGrants` lists only grants created by this client, with public
`id / sessionId / agentId / title / mode / createdAt`; internal grant IDs stay private.
The browser offers **Stop trusting this session**, or a script can send:

~~~json
{"version":1,"type":"command","instanceId":"CURRENT_INSTANCE","id":"revoke_1","name":"permission.revokeSessionTrust","args":{"grantId":"PUBLIC_SESSION_GRANT_ID"}}
~~~

Revocation creates an explicit Off override through the existing coordinator,
preventing fallback to a broader global mode. Revoking the registered client,
withdrawing its trust scope or switching off trust revokes only its own grants.
Session end, agent disablement and Clawd restart retain their existing cleanup.
Transient socket disconnect or token regeneration leaves a live grant with its
logical client. An equivalent pre-existing grant returns `already_active` and is
not claimed as new ownership by another client; manage it in Dashboard.

## Results, concurrency and fallback

Result statuses are `dispatched / applied / submitted / resolved / forbidden /
not_found / unavailable / stale_instance / invalid / unsupported /
confirmation_required / invalid_confirmation / already_active / stale / busy`.
Each connection caches its last 128 command IDs. Identical messages receive the
same result; reusing an ID for different input is invalid. **Never replay a command
automatically after timeout/disconnect.** Its outcome may be unknown.

The first valid desktop/external/other remote decision wins. The owner retracts
the request everywhere. Stale request IDs cannot affect the next request. DND,
agent disablement, native cancellation and authorization are rechecked.
Disconnect, revoked access or disabled capability never means Allow/Deny. Desktop
or other compatible reviewers keep waiting. A remote-only request returns its
existing **no-decision** fallback only when all actual decision channels settle
without a decision, so the native harness can ask again.

## Credentials, limits and lifecycle

- At most twenty named clients each have a 256-bit random token. Only SHA-256
  hashes and public metadata persist in v2 `<userData>/external-api-token.json`.
  POSIX credential/temporary files use 0600; Windows inherits userData ACLs.
- Tokens are copied only when issued/regenerated. Listings, status, settings
  broadcasts and logs never include tokens/hashes. Copy failure after persistence
  reports that a credential exists; regenerate that client to obtain a new token.
- Creation, grant edits, regeneration and revocation commit a fsynced temporary
  file by same-directory rename before changing access. Save failure preserves
  existing credentials/grants. External observation failure cannot consume a
  desktop question or plan request.
- A shared legacy token migrates once into a revocable client with its existing
  focus/approve grants. New answer/plan/trust grants are never inferred. The same
  file becomes hash-only v2, preventing reimport of a revoked legacy token at
  restart. Old builds cannot interpret that document; do not regenerate shared
  credentials in an older build after administering these clients.
- A token identifies a logical client. Copying it to two devices shares identity
  and grants; issue separate clients for independent revocation. Mobile tokens
  cannot authenticate this interface.
- LAN HTTP/WebSocket traffic, including authentication, titles and authorized
  question/plan text, is plaintext. Use trusted local networks. TLS/Internet relay
  remain outside this interface; it is not intended for direct Internet exposure.
- Ten sockets including unauthenticated sockets; incoming messages at most 64 KiB
  for bounded answers/feedback; sixty commands per minute per client.
- Ping every thirty seconds; close after ninety seconds without pong. An outbound
  message/queued buffer over 1 MiB closes that client with 1013 rather than blocking
  the desktop or truncating a snapshot. Confirmation capacity is bounded.
- Example assets are public and contain no credentials/state. State and commands
  require WebSocket authentication.

## Examples and validation

From a source checkout, `scripts/examples/external-session-client.js` supports:

~~~bash
node scripts/examples/external-session-client.js --token-file /path/to/token.json watch
node scripts/examples/external-session-client.js --token-file /path/to/token.json focus SESSION_ID
node scripts/examples/external-session-client.js --token-file /path/to/token.json decide REQUEST_ID deny
node scripts/examples/external-session-client.js --token-file /path/to/token.json answer REQUEST_ID --answers-file answers.json
node scripts/examples/external-session-client.js --token-file /path/to/token.json review-plan REQUEST_ID feedback --feedback-file feedback.txt
node scripts/examples/external-session-client.js --token-file /path/to/token.json trust-session REQUEST_ID --confirm-session-trust
node scripts/examples/external-session-client.js --token-file /path/to/token.json revoke-trust PUBLIC_GRANT_ID
~~~

Use `--url ws://HOST:PORT/api/v1/ws` for another endpoint. A token file holds the
issued token alone or `{"token":"ISSUED_TOKEN"}`, not the hash-only credential
database. `CLAWD_EXTERNAL_API_TOKEN` can supply it through a secret environment.
The example does not print tokens. Without `--confirm-session-trust`, the trust
command reports the disclosure but grants nothing; its connection then closes.
The reusable `src/network/external-session-client.js` handles fresh snapshots,
per-connection incrementals, reconnects and unknown command outcomes without retries.

Contract tests use real HTTP/WS listeners, isolated credentials and ephemeral ports.
The manual `test/fixtures/external-api-electron.js` runs production Settings,
state/permission owners and Dashboard focus entrypoint with private preferences,
no startup integration sync or production runtime.json writes. Set
`CLAWD_EXTERNAL_API_QA_DIR` to a new absolute directory and run it with Electron.
Its loopback-only fixture controller has `/exercise` for baseline clients/UI and
`/exercise-interactions` for answers, draft preservation, plan feedback and
two-step grant/revocation. Trust UI testing uses a clearly labeled synthetic
official Codex payload through the real route/coordinator.

`scripts/manual/external-api-native-claude.js` uses the actual Claude Code CLI
against a deterministic loopback Anthropic provider, with a new private CLI
config/workspace and fake local key. It verifies native hook events and Allow/Deny
file effects without paid provider traffic. `CLAWD_EXTERNAL_API_INTERACTION_SMOKE=1`
also drives native AskUserQuestion and ExitPlanMode feedback/approval. Set
`CLAWD_NATIVE_CLAUDE_BINARY` and the fixture's `CLAWD_EXTERNAL_API_QA_DIR`.
`CLAWD_NATIVE_CLAUDE_HOLD=1` keeps the session alive until `/release` for focus
verification. Run inside a real GUI terminal for OS foreground evidence; a
background PTY alone is not a terminal-focus proof. Reports distinguish native
transport, synthetic identity and real-provider behavior.

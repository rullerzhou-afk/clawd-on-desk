# External session API v1

The External API shares Clawd's live Dashboard model with scripts and small
screens. Its listener and client credentials are independent of Mobile Preview.
It supports session navigation, ordinary approvals, supported question answers,
plan review, confirmed session trust and an optional small-screen pet player
through existing runtime owners.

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
| `pet` | Allow pet sharing | Subscribe to the current pet visual and download its validated image |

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
corresponding access ends. While a decision is in flight, the board disables
all competing actions for that request, even as other sessions update. A
validation error lets you correct the submission. If the outcome is unknown,
check the original request before reconnecting. The board never resends it.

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
| `platform / codebuddyClient` | Reported platform and CodeBuddy CLI/IDE carrier; absent facts remain `null` |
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

### Harness state coverage

State distribution accepts every harness already present in the shared Dashboard
snapshot, including CodeBuddy CLI and IDE 5.x. It does not add hooks, collect
missing metadata, reinterpret raw events or extend a harness's interaction policy.
For CodeBuddy, `codebuddyClient` preserves the observed `CLI` or `CodeBuddyIDE`
marker; the example labels those rows separately. Local, SSH and WSL sessions keep
their existing canonical IDs and source/profile labels.

The CodeBuddy adapter already reports SessionStart, UserPromptSubmit, PreToolUse,
PostToolUse, Stop, Notification and PreCompact through command hooks, and ordinary
PermissionRequest through its existing HTTP route. The API forwards the resulting
snapshot and its last eight accepted events. One-shot visuals can leave the stored
session idle: after Stop, for example, `state: idle`, `badge: done` and
`lastEvent.name: Stop` are distinct facts. The API preserves them. A received
SessionEnd removes the session; a missing upstream end event retains the existing
process/timeout cleanup behavior.

| Harness group | State distribution | Validation for this interface |
| --- | --- | --- |
| CodeBuddy CLI | Existing states, titles, client marker, sources and lifecycle snapshots | Real macOS/Linux CLI with a deterministic local provider and Windows CLI 2.189.0 with an authenticated Hy4 provider. Linux/Windows native notification, tool/question results, completion, SessionEnd, removal and same-session reconnect verified |
| CodeBuddy IDE 5.x | Same projection, with `codebuddyClient: CodeBuddyIDE` | Real Windows IDE 5.0.0 with an authenticated provider, native tool/question results, Dashboard/WS agreement, reconnect, focus and existing idle cleanup verified |
| CodeBuddy Remote SSH / WSL | Existing source/profile identity and normalized state | Protocol fixtures; live remote harness not tested in this PR, deployment remains #1454 |
| Claude Code | Existing states and metadata | Real CLI with a deterministic local provider in the earlier interface smoke, plus protocol fixtures |
| Codex, DeepSeek Harness, Copilot, Gemini, Antigravity, Cursor, Kiro CLI/IDE/Crew, Kimi, Qwen, ZCode, CodeWhale, OpenCode, MiMo, Pi, OMP, OpenClaw, Hermes, Qoder, Reasonix, QoderWork, QwenWork, WorkBuddy, TraeCode, Grok Build and MiniMax | Existing Dashboard states, with only known metadata | Projection contracts for all registered harnesses; real harnesses not tested for this interface |

The projection contract checks every registered harness and its declared states.
This verifies state transport, not native event availability or new control
support. Unsupported question/plan/trust actions remain unavailable; CodeBuddy
questions and plans continue in its native UI. Model/context metadata not already
in a session stays `null`, and no transcript reader or background polling is added.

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

External trust requires both a process-bound Codex CLI identity and the existing
`canOfferSessionTrust` policy gate. Adding desktop trust support for another
adapter does not enroll it here. The API cannot enroll an unaudited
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

## Small-screen pet player

Enable **Allow pet sharing**, grant a named client **Show pet** (`pet`),
then choose **Open pet screen** in Settings, or visit `/api/v1/pet/` on the
External API listener. The page accepts the same WebSocket address and a client
token. It clears the token field after connecting and keeps the credential in
memory; it does not put credentials into URLs or browser storage. The session
board remains a separate page and never loads the animation player or assets.

The player follows the current active theme, appearance and variant, including
the file selected by existing state/tier/override arbitration. It subscribes to
the desktop owner's **confirmed visual** events: it does not make another
state decision, count sessions again or control desktop rendering. Basic GIF,
APNG, WebP, PNG/JPEG and sanitized SVG/CSS/SMIL visuals are supported. SVG wrappers
have their validated PNG/WebP dependencies inlined into one self-contained image.

The host does not create a BrowserWindow, render frames, record the desktop or
stream video for this feature. With the global switch off, no animation source is
subscribed and no image is prepared. A permitted client must explicitly subscribe;
simply connecting or reading the session board prepares nothing. The final
unsubscribe/disconnect releases the source listener, temporary worker and image
cache. Multiple screens share the same prepared image, while each screen's browser
decodes and plays it locally.

The first version shares the base pet visual. Desktop pointer tracking, sound,
runtime scripted SVG effects, accessory overlays and desktop window position are
not replicated. Built-in SVG scripts are sanitized for the web player too;
`scriptedEffectsOmitted` identifies a visual that loses those effects. A newly
connected screen starts the current clip from its beginning; frame-perfect phase
synchronization across screens is not promised. The existing desktop transitions
remain authoritative, so a slow or unavailable screen cannot hold a desktop state
or replay an old request. Edit/reload a theme to publish changed file bytes;
there is no periodic theme-directory scan.

On small screens the controls are hidden after connecting; tap the pet area to
show them. **Pause** freezes one client-side frame and unsubscribes. A hidden
page removes its image and unsubscribes; visibility restoration subscribes to the
current visual again. Reduced-motion preference uses a still image. These paths
have no frame-capture loop. Physical device sleep notifications depend on the
device browser exposing the visibility/page lifecycle.

### Subscription and updates

After normal authentication and the first snapshot, send:

~~~json
{"version":1,"type":"command","instanceId":"CURRENT_INSTANCE","id":"pet_start","name":"pet.subscribe","args":{}}
{"version":1,"type":"command","instanceId":"CURRENT_INSTANCE","id":"pet_stop","name":"pet.unsubscribe","args":{}}
~~~

Results are `subscribed / unsubscribed / forbidden`. Subscription requires both
the `pet` scope and global switch; it cannot grant another capability. Resource
preparation is asynchronous. The listener sends `type:"pet"` envelopes with an
independent consecutive `revision` and `status: loading / ready / unavailable /
forbidden`. Their `seq` is the current session sequence, **not an additional
session update**. Missing pet updates require a fresh subscription/connection,
not replay of control commands. The shipped client exposes `onPet(message)`
separately from `onState(state)`.

A ready envelope includes:

~~~json
{
  "type":"pet", "revision":2, "status":"ready",
  "pet": {
    "theme":{"id":"calico","name":"Calico","version":"1.0.0","variant":"default","appearance":"light","revision":"THEME_EPOCH"},
    "visual": {
      "state":"working","logicalState":"working","source":"state","generation":12,"changedAt":123456789,
      "viewBox":{"x":0,"y":0,"width":266,"height":200},
      "asset":{"id":"CONTENT_SHA256","mime":"image/png","bytes":819515},
      "scale":1.2,"offset":{"x":-3,"y":-5},"anchor":{"x":133,"y":170},"scriptedEffectsOmitted":false
    }
  }
}
~~~

`changedAt` is the time the host published this visual descriptor. The theme
revision changes on activation/reload; asset IDs hash the actual served bytes.
Repeated identical work events reuse the current clip. Explicit one-shot
restarts use a new visual generation and fresh client image URL while retaining
cached file bytes.

The Node example can watch descriptors without rendering anything:

~~~sh
node scripts/examples/external-session-client.js --token-file private-client.json watch-pet
~~~

### Resource authorization and bounded caches

Fetch `GET /api/v1/pet/assets/<content-sha256>` with
`Authorization: Bearer <client-token>`, while that logical client has an active
authorized subscription. URLs contain no token, theme paths or filesystem names.
Only images already prepared for a confirmed active-theme visual are addressable.
The listener checks authorization before cache validation, including `304`
responses; turning off sharing, withdrawing the scope or revoking the client
stops new downloads. Theme changes invalidate the old theme's addressable images.
The resource route supports bearer-only CORS for device browser bridges, without
cookie credentials; a preflight never prepares an image.
The supplied pet page permits image GETs to the HTTP(S) origin corresponding to
the WebSocket endpoint selected by the user. Its CSP permits that resource
transport as well as WebSocket; the session board retains its own connection
policy. Redirects and URL credentials remain rejected, and the image request uses
only a Bearer header. Browser mixed-content restrictions still apply.

Images use private, revalidated ETags. The supplied player keeps a memory-only
LRU of at most 12 blobs / 24 MiB, and uses new blob URLs to restart animation
timelines without another download. It retains one displayed decoder and one
bounded pending image; changing authorization clears images and blobs. Already
downloaded data cannot be recalled from an independent client. There is no
Service Worker or persistent asset cache in this version.

Temporary connection failures, HTTP 408/429/5xx and image-request timeouts retry
the same idempotent GET at most three times, with a five-second deadline per
attempt covering both headers and body. The normal retry delays are 300 and
900 milliseconds; a numeric Retry-After hint is capped at two seconds. Permanent
401/403/404 responses and invalid image content are not retried. A new visual,
pause, hidden page, disconnect or authorization withdrawal cancels pending
downloads/backoff. No timer exists when no image is being fetched or retried,
and no subscription, approval, answer or trust command is replayed by this logic.

The shared host LRU is at most 24 images / 32 MiB and is emptied when the last
screen unsubscribes. The single preparation worker reads only the requested file
and its referenced raster dependencies, sanitizes SVGs and computes hashes off
the main thread, then exits. Each input image is limited to 12 MiB, SVG source to
1 MiB, combined served image to 16 MiB and raster dependencies to twelve. Raster
dimensions are bounded to 16 million pixels, animation metadata to 512 frames
and 32 million full-frame pixels. Oversized/missing/unsupported visuals report
unavailable instead of allocating a decoder or falling back to an arbitrary
file. A failing unchanged visual is not re-prepared on every tool event.

Downloads are bounded to eight concurrent responses / two per logical client,
with a twenty-second response deadline. Resource and preparation failures affect
the small-screen player only; they never change session or permission outcomes.

## Results, concurrency and fallback

Result statuses are `dispatched / applied / submitted / resolved / forbidden /
not_found / unavailable / stale_instance / invalid / unsupported /
confirmation_required / invalid_confirmation / already_active / stale / busy /
subscribed / unsubscribed`.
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
  for bounded answers/feedback and at most sixteen nested object/array levels.
  The depth check is iterative and precedes authentication/fingerprinting;
  malformed or over-deep JSON closes only its source connection. Sixty commands
  per minute per client.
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
One-shot commands exit unsuccessfully if the connection ends before the first
snapshot; they send nothing and do not retry.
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
`/exercise-state-distribution` creates a state/focus-only client and verifies
CodeBuddy CLI/IDE labels and stored states in the real example at narrow and wide
sizes; it does not run the IDE or enable additional interaction types.

### Cross-platform acceptance

Runtime acceptance used commit `509bc846` on the user's existing Windows 11
desktop and TencentOS Server 4 / GNOME X11 desktop. Private QA profiles used the
production Settings, Dashboard, state owner, WS listener and pet renderer/player.
The QA adapters made windows visible, paced input, used the real clipboard and
redirected test hooks to their own runtime owner; they did not alter product
state semantics, authorization or harness capabilities.

| Check | Windows | Linux |
| --- | --- | --- |
| Native CodeBuddy state path | IDE 5.0.0 and CLI 2.189.0 with authenticated providers: native Read/question results, notification, completion and same-session Dashboard/WS comparison passed | CLI 2.146.0 with deterministic local provider: start, prompt, tool/results, native notification and completion passed |
| Reconnect and existing lifecycle | CLI same-session reconnect passed; normal `/exit`, native SessionEnd and exit code 0 removed its row from both renderers. IDE reconnect passed; after normal test-window close, its dead agent/live shared IDE pair was removed by the production owner at the existing 600,000 ms idle cutoff | Same-session reconnect and native SessionEnd after normal `/exit` removed the row from both renderers; CLI and test terminal exited |
| Client authorization | Visible Settings creation, real clipboard copy, edits, rotation and withdrawing one client while another stayed connected passed | Same checks passed |
| Existing session navigation | External browser button activated the exact native test IDE workspace | External browser button activated the native XTerm using the original distribution `wmctrl` binary on the QA process PATH |
| On-demand pet screen | Real APNG/SVG/strip playback, pause, resume, theme switch and withdrawal passed | Same checks passed |
| Unused/preparation cost | Sharing off and board-only: zero source reads/workers; pause/withdrawal: zero cache, no preparation and stable counts; playing added no renderer | Same checks passed |

Paired pixel hashes confirmed moving APNG/strip frames and identical paused
frames. Visibility and page-cache recovery signals in the fixture were explicitly
synthetic; physical device suspend/resume and energy use were not measured.
These X11 results do not establish native Wayland rendering or navigation.

Windows CLI ran in a test-owned ConPTY with an authenticated Hy4 provider.
Its native question input and completed Read/AskUserQuestion results were checked
against actual terminal output and the native transcript. The hidden CLI
Dashboard capture was unavailable, so its live renderer DOM was compared with
the external browser for the same canonical session. This CLI continuation used
no foreground activation or global input.

Linux initially lacked `wmctrl`/`xdotool`; the existing focus prerequisite remains
documented in the setup guide. No VM was created, global hooks were preserved,
and completed test helper processes and the temporary authentication proxy were
stopped.

Linux's targeted run passed 104 tests. Windows passed 177 of 178; the remaining
test failed with `EPERM` while creating a symlink fixture, before the product
asset reader was invoked. No Developer Mode or elevation was used. The same
runtime commit's CI passed all 16 checks. Windows CLI inference, native question
results, notification, completion and lifecycle were verified after successful
official authentication; the earlier login-failure run was retained as a failed
QA attempt, not accepted as task completion.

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

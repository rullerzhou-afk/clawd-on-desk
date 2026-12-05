# External session API v1

The External API shares Clawd's live multi-harness session model with scripts,
small-screen dashboards and hardware bridges. It can ask the desktop host to
open a session or submit an explicit Allow Once / Deny for a supported tool
request. Its listener and credential are independent of Mobile Preview.

## Enable and connect

Open **Settings → Permissions & approval → LAN channels → External API**.
The service, LAN access, session jumps and approvals are all off by default.
Enable the service, then explicitly enable any capabilities you need.
The default listener is `127.0.0.1:23339`; LAN access binds `0.0.0.0` on the
selected port. A busy port is an error; the server does not silently choose
another port.

In **Authorized clients**, name each script or device and select its permissions.
New clients default to `state` (read-only); `focus` and `approve` are explicit
grants and also require their global switches to be on. **Add and copy token**
creates one client and copies its new token directly from the main process.
Existing clients can be renamed, have their grants edited, have their token
regenerated, or be individually revoked.

**Open example** opens the browser session board at `/api/v1/example/`.
Paste the client's token there; it is kept
in memory, not URLs or browser storage. Arrow keys select a session; Enter
asks the desktop host to open it.

From a source checkout, the Node example supports three operations:

~~~bash
node scripts/examples/external-session-client.js --token-file /path/to/private-token.json watch
node scripts/examples/external-session-client.js --token-file /path/to/private-token.json focus SESSION_ID
node scripts/examples/external-session-client.js --token-file /path/to/private-token.json decide REQUEST_ID allow
node scripts/examples/external-session-client.js --token-file /path/to/private-token.json decide REQUEST_ID deny
~~~

Use `--url ws://HOST:PORT/api/v1/ws` for another host/port. The token file can
contain the issued token alone or `{"token":"ISSUED_TOKEN"}`. The application's
credential database contains only hashes and cannot be used as a token file.
Alternatively,
provide `CLAWD_EXTERNAL_API_TOKEN` through your script's secret environment.
The example does not print it. Reuse `src/network/external-session-client.js`
from Node or a browser for snapshot replacement, incrementals and reconnects.

## Authentication and envelopes

Connect to **`WS /api/v1/ws`**, with no query string. The first message is:

~~~json
{"version":1,"type":"authenticate","token":"YOUR_64_CHARACTER_HEX_TOKEN"}
~~~

Authentication must finish within five seconds. Invalid authentication closes
the socket with 1008 without sending any session data. There are no cookies,
implicit Mobile credentials, token URL parameters or anonymous snapshots.

Every server message has `version: 1`, `instanceId`, `seq`, `type` and
`timestamp` (Unix milliseconds). A connection receives `ready`, then
`snapshot`, before any `update`. The instance changes when the listener
restarts. The sequence is per connection and advances only for changes visible
within that client's grants. Hidden approval changes do not create sequence
gaps for read-only clients. Command results use the
current sequence without advancing it.

| Message | Contents |
| --- | --- |
| `ready` | Own public `client` metadata and effective `capabilities`: `state`, `focus`, `approve` |
| `snapshot` | Authorized `sessions`, `harnesses`, `permissions`, `orderedIds`, `capabilities` and own `client` |
| `update` | Full changed records in `upsert`, removed IDs in `removed`, current `orderedIds`, `capabilities` and own `client` |
| `command_result` | Client `id`, `status`, optional availability `reason` |

Both `upsert` and `removed` have `sessions`, `harnesses` and `permissions`
arrays. Session/harness records use `id`; permission records use `requestId`.
Replace whole records rather than merging fields with old records. A changed
instance, missing snapshot or nonconsecutive update means reconnect and
replace the entire cache with the new snapshot. There is no historical replay.

## State records

Sessions use the canonical ID from Clawd's shared Dashboard snapshot. Keep it
unchanged: raw harness IDs, process IDs, titles and folders do not uniquely
identify sessions across hosts and profiles.

| Session field | Meaning |
| --- | --- |
| `id`, `agentId`, `agentName` | Canonical session and harness identity |
| `title`, `folder` | Dashboard display title and project-folder basename |
| `state`, `effectiveState`, `badge`, `headless` | Shared runtime/presentation state |
| `activeSubagentCount`, `pendingAttention` | Shared subagent count and pending-input marker; unsupported/unknown is `null` |
| `planProgress` | Codex plan completion counts and percentage, or `null`; never plan text |
| `requiresCompletionAck` | Whether the session has unread completion feedback |
| `source` | `type` (local/ssh/wsl), labels and `profileId` from Clawd |
| `model`, `provider`, `contextUsage` | Known model/context metadata; missing data stays `null` |
| `updatedAt`, `metadataUpdatedAt`, `lastEvent` | Activity/metadata timestamps and latest event name/time |
| `recentEvents` | The shared runtime's last eight event names, states and timestamps; no tool inputs or internal flags |
| `pendingPermissionIds` | Current externally actionable requests for this session |
| `focus` | `available`, existing target `type`/`url`, or an unavailability `reason` |

Harness records contain `id`, `name`, `state`, `sessionIds` and `pendingCount`.
The dominant state uses the shared priority resolver, excluding headless
sessions; actionable pending approval presents notification for that harness.
This projection does not alter the desktop state machine.

Permission records contain random `requestId`, `sessionId`, `agentId`,
`toolName`, best-effort-redacted `summary`, `folder`, `createdAt`,
reminder/review `notices` and explicit `actions` (`allow`, `deny`).
IDs stay stable for the same pending request, including late connections,
and are never reused for subsequent requests. Only requests still waiting
for human input after automatic approval arbitration are published.
Disabling approval authorization removes this projection. A client without
an effective `approve` grant receives no approval records, descriptions or
request IDs in its snapshot or updates. A read-only connection does not count
as an available reviewer for remote-only fallback.

The public projection omits full working paths, process/window identities,
raw tool input, prompts, transcripts, assistant output, permission suggestions
and session automation grants. Free-text summaries can still disclose
information about an operation; redaction is best-effort.

## Commands and capabilities

Commands include the current `instanceId` and a correlation `id` of 1–64
ASCII letters, digits, underscores or hyphens:

~~~json
{"version":1,"type":"command","instanceId":"CURRENT_INSTANCE","id":"jump_1","name":"session.focus","args":{"sessionId":"CANONICAL_SESSION_ID"}}
{"version":1,"type":"command","instanceId":"CURRENT_INSTANCE","id":"approve_1","name":"permission.decide","args":{"requestId":"PENDING_REQUEST_ID","decision":"allow"}}
~~~

| Operation | Required capability | Behavior |
| --- | --- | --- |
| Subscribe to state | Authenticated connection | Snapshot + incrementals for accepted local, WSL and SSH sessions |
| `session.focus` | `focus` and live session `focus.available` | Existing Dashboard jump on the desktop host |
| `permission.decide` | `approve` and request `actions` | Explicit Allow Once / Deny through the permission owner |

Effective capabilities are the intersection of the client's saved grants and
the global switches. Editing grants updates an already-connected client's
capabilities and projection immediately; withdrawing approval removes cached
permission records. Revoking a client or regenerating its token closes only
that client's sockets with 1008. Other clients retain their own grants and
connections. Clients cannot administer credentials or grant themselves
capabilities through the WebSocket.

The host rechecks identity and capability at execution time. Clients do not
supply URLs, paths, PIDs, terminal commands or permission policy changes.
`dispatched` means the host accepted the existing jump, not proof that a
particular conversation is now visible. Remote sessions remain unavailable
unless the existing Dashboard can already verify and focus their targets.
This API introduces no new SSH or harness adapters.

Ordinary approvals reuse the existing audited remote decision path. Claude
Code, CodeBuddy and other blocking adapters can expose accepted requests.
Codex retains its source/reviewer/intercept gates. State-only integrations
cannot gain approval here. OpenCode-family and Copilot retain their existing
remote-decision limitations. Questions, plan review, persistent suggestions
and session trust are outside v1. Obey the current per-request `actions`
rather than inferring support from an agent name.

The first valid desktop/external/other remote decision wins. The owner removes
the request and retracts it from all clients. Subsequent commands using the
old request ID return `resolved` and cannot target the next request. DND,
agent disablement, native cancellation and authorization are rechecked.

Disconnect, token rotation or disabled authorization never means Allow or
Deny. Desktop or other remote decision channels keep waiting. A remote-only
request uses the adapter's existing **no-decision** fallback only after all
available channels settle without a decision; the harness can then ask in
its own UI.

Result statuses are `dispatched`, `applied`, `resolved`, `forbidden`,
`not_found`, `unavailable`, `stale_instance`, `invalid` and `unsupported`.
Each connection caches its last 128 command IDs: identical messages receive
the same result; reusing an ID for different input is invalid.
**Never automatically replay commands after disconnect or timeout.**
The reusable client rejects unresolved commands as outcome unknown.

## Credentials, limits and lifecycle

- Each of at most twenty named clients has its own 256-bit random token and
  `state / focus / approve` grants. Only SHA-256 token hashes and public client
  metadata persist in the v2 `<userData>/external-api-token.json` document.
  POSIX files and temporary files use 0600; Windows inherits the userData ACL.
- A token is copied directly from the main process only when issued or
  regenerated. It cannot be recovered from its hash or copied again later.
  Client listings, status, preference broadcasts and logs never include
  tokens or their hashes. If copying fails after persistence, the UI reports
  that the client exists and offers targeted regeneration to copy a new token.
- Grant edits, creation, regeneration and revocation commit a same-directory,
  fsynced temporary file by rename before affecting connections. A failed
  save leaves existing credentials, grants and access intact.
- A legacy shared token migrates once into a visible, revocable legacy client
  with the focus/approval grants configured at migration. Turning on a global
  switch later cannot silently add missing grants. Migration replaces the
  plaintext record with the v2 hash-only document in the same file; a revoked
  legacy token is not reimported at restart. Old builds cannot interpret this
  document; do not regenerate shared credentials in an old build after
  administering clients in the new one.
- A client token identifies a logical script/device. Copying it to two devices
  gives them the same identity and grants; create separate clients to revoke
  them separately. Mobile credentials cannot authenticate here.
- LAN HTTP/WebSocket traffic, including authentication, titles and summaries,
  is plaintext. Use trusted local networks. TLS and Internet relay are
  outside v1; the listener is not intended for direct Internet exposure.
- Ten sockets including unauthenticated sockets; incoming messages at most
  4 KiB; at most sixty commands per minute per client.
- Ping every thirty seconds; close clients without pong for ninety seconds.
  An outbound message/queued buffer over 1 MiB closes that client with 1013,
  rather than blocking the desktop or truncating state.
- Example assets are public and contain no credentials/state. Session data
  and commands are available only after WebSocket authentication.

Contract tests use real HTTP/WS listeners, isolated credentials and ephemeral
ports. Live Electron/harness checks remain necessary for OS foreground focus
and end-to-end approvals. A dispatched result or synthetic event alone does
not prove the visible outcome.

The manual `test/fixtures/external-api-electron.js` fixture runs the production
Settings page, shared state/permission owners and current Dashboard focus
entrypoint with private preferences and ephemeral ports. Set
`CLAWD_EXTERNAL_API_QA_DIR` to a new absolute directory and run it with the
installed Electron binary. Its fixture-info file describes a loopback-only
test controller; `/exercise` verifies Settings toggles, client creation,
permission isolation, targeted regeneration/revocation, browser authentication,
Dashboard metadata and an approval response, and saves responsive screenshots.
This controller is fixture-only and is never included in the production API.

`scripts/manual/external-api-native-claude.js` connects to that fixture and
uses the actual Claude Code CLI against a deterministic loopback Anthropic
server. Set `CLAWD_NATIVE_CLAUDE_BINARY` to the CLI binary and reuse the
fixture's `CLAWD_EXTERNAL_API_QA_DIR`. It verifies native hook events and
observable Allow/Deny file effects without paid provider traffic. Each run
gets a new private CLI config/workspace; only the fake loopback key and that
workspace are preauthorized. `CLAWD_NATIVE_CLAUDE_HOLD=1` keeps the native
session alive for terminal focus verification until the fixture's native
controller receives `/release`. Start it inside a real terminal to validate
the OS focus target; a PTY launched from a background runner is not a GUI
terminal focus proof. Reports explicitly distinguish native transport evidence
from real-provider/model behavior.

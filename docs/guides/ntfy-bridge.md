# ntfy Bridge for Remote Agents

[Back to the custom HTTP agent guide](custom-agent-http.md)

Agents running on a server or remote desktop cannot reach Clawd's loopback `/state` endpoint. If they can publish to [ntfy](https://ntfy.sh), `scripts/ntfy-bridge.js` closes the gap: it runs on the machine where Clawd runs, subscribes to a topic, and forwards lifecycle messages to a registered [custom HTTP agent](custom-agent-http.md).

The bridge is **state-only**. Allow/Deny decisions cannot be made through ntfy and stay in the agent's own UI.

## Setup

1. Download [the standalone bridge script](../../scripts/ntfy-bridge.js) from the same repository revision as this guide. If using a packaged Clawd installation, save the raw file as `ntfy-bridge.js` and use its local path in the command below. It needs Node.js 18 or newer and no packages.
2. In **Settings → AI Coding Tools**, scan a folder containing a launchable local application you control and register it as a custom agent. For a remote-only tool, register a dedicated local launcher for that tool. The JavaScript source file itself is not a Windows executable. Registration gives the bridge an identity, and Clawd does not launch the application. Enable the card and copy its `custom-…` Agent ID. Built-in IDs are rejected before subscribing.
3. Run the bridge on the Clawd machine. Replace the example topic and ID with your own values.

```bash
node scripts/ntfy-bridge.js --topic my-agents --agent-id custom-nova-ai-0123456789ab
```

Options: `--server <url>` (default `https://ntfy.sh`, also `NTFY_SERVER`), `--topic` (`NTFY_TOPIC`), `--agent-id` (`CLAWD_AGENT_ID`). For protected topics set `NTFY_TOKEN`; it is sent as a Bearer token and never logged. The server URL must not include a query, a fragment, or a username and password; put the token in `NTFY_TOKEN` instead.

For a remote server, use `https://`. With `http://` the topic name and `NTFY_TOKEN` travel in plain text.

## Security

**Anyone who can publish to the topic can drive the pet.** ntfy topics on a public server have no authentication by default; the topic name is the only secret.

- Use an unguessable topic name, for example `clawd-$(openssl rand -hex 16)`, not `my-agents`.
- Prefer an access-controlled topic (self-hosted ntfy, or ntfy.sh with a reserved topic) and set `NTFY_TOKEN` on the bridge so it can subscribe. Give senders a token with write-only access.
- Publishers can also create or change session rows and displace other sessions when the list is full. Restrict publishing access. The bridge never sends permission decisions.

## Sender side

Publish with tags. Use a `clawd-<state>` tag. Messages without one are ignored.

```bash
curl -H "Tags: clawd-working,clawd-session-build42" -d "tool running" https://ntfy.sh/my-agents
curl -H "Tags: clawd-attention,clawd-session-build42,clawd-event-Stop" -d "done" https://ntfy.sh/my-agents
```

| Tag | Meaning |
|---|---|
| `clawd-idle` / `clawd-thinking` / `clawd-working` / `clawd-juggling` / `clawd-error` / `clawd-attention` / `clawd-notification` | Required. The state to show. |
| `clawd-session-<id>` | Optional. Groups events into one session and names it in the HUD. Default: `ntfy`, so messages without this tag share one session named `ntfy`. Use distinct session tags for parallel jobs or topics sharing one Agent ID. |
| `clawd-event-<Event>` | Optional. Overrides the default event name for that state. |

`<id>` and `<Event>` accept only letters, digits, `.`, `_` and `-`. The message body is never forwarded to Clawd, so do not put secrets or prompts in tags.

The bridge starts live and reconnects with backoff. Until the first published message with a valid ID, reconnects stay live-only. After that it resumes from the last unique message ID, ignoring open and keepalive frames. It remembers the most recent 1,024 IDs in memory to suppress replays without losing distinct events from the same second. A restart clears that history.

State requests run in stream order. The bridge checks the local runtime port for each event. Offline or failed deliveries are dropped and are not queued for retry. The bridge does not guarantee exactly-once delivery after cache expiry or a long disconnect.

## Troubleshooting

What the bridge log lines mean. Each reconnect logs one line with its reason:

- `clawd /state returned 204`: the Agent ID is not registered, or its card is disabled in Settings. It can also mean the event name is reserved by Clawd, for example `clawd-event-PostToolBatch`.
- `ntfy subscription returned 401/403`: the token or topic permissions are wrong. Check `NTFY_TOKEN` and the topic's access rules.
- `ntfy connect timed out after 90s`: the server did not answer the subscription request within 90 seconds. The bridge will retry with backoff.
- `ntfy stream idle for 90s`: the open connection was silent for more than 90 seconds, for example after sleep or a network change. The bridge will reconnect with backoff.
- `ntfy stream ended` / `ntfy stream error`: the server closed the stream or it failed. The bridge retries with backoff, up to 30 seconds between attempts.

ntfy sends a keepalive frame about every 45 seconds. A self-hosted server with a keepalive interval of 90 seconds or longer makes the bridge reconnect periodically. This is harmless, but it fills the log.

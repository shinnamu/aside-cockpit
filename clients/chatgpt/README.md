# <img src="https://chatgpt.com/cdn/assets/startup-v2/optimized/assets/favicon-180x180.9e0103ce69.png" width="24" height="24" align="absmiddle" alt="ChatGPT" /> <img src="https://images.ctfassets.net/kftzwdyauwt9/KKSjto3MtJguvsLQsM1Bp/1704a6937d22b1bb3cac38dc5f43f9df/dots-o.svg" width="24" height="24" align="absmiddle" alt="ChatGPT dots" /> ChatGPT & ChatGPT dots Client Guide

Connect **ChatGPT** (web, desktop, and mobile apps) and **ChatGPT dots** (ChatGPT, Slack, iMessage / RCS) to a remote HTTP server using OAuth 2.1. ChatGPT registers itself via Dynamic Client Registration (DCR).

## Surfaces: ChatGPT vs ChatGPT dots

| Surface | How it connects | Notes |
| --- | --- | --- |
| **ChatGPT** (`chatgpt.com`, desktop, mobile, Codex) | Custom MCP server added under **Plugins** on web (OAuth 2.1 + DCR) | Add and authorize on `chatgpt.com` web. Once connected, plugins work across ChatGPT web, desktop, mobile, and Codex depending on plan and mode (note: legacy Business/Edu Developer Mode docs still list MCP apps as web-only). |
| **ChatGPT dots** (ChatGPT, Slack, iMessage / RCS) | Reuses plugins enabled on your ChatGPT account | No separate plugin setup inside dots. OpenAI's dots docs mention supported account plugins without explicitly documenting custom MCP servers, so verify with a read-only call first. |

## Requirements

- `aside-cockpit` installed (Node.js 22.18+ and `aside` CLI)
- Public HTTPS endpoint (Tailscale Funnel or a TLS reverse proxy)

## Start the Core Server with OAuth 2.1

Pick either a root origin (`https://your-host.ts.net`) or a subpath issuer (`https://your-host.ts.net/aside-chatgpt`):

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
export ASIDE_COCKPIT_ALLOWED_HOSTS="your-host.ts.net,127.0.0.1,localhost"
export ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net/aside-chatgpt"
export ASIDE_COCKPIT_STATE_DIR="$HOME/.local/state/aside-cockpit-chatgpt"
export ASIDE_COCKPIT_SESSION_SCOPE="owned"
export ASIDE_COCKPIT_AGENT="chatgpt"
export ASIDE_COCKPIT_TOOLS="exec,session_inspect"
export ASIDE_COCKPIT_PROMPT_PREFIX="[chatgpt]"
node bin/aside-cockpit serve --port 2040
```

This example lets the client start tasks and inspect results. `exec` can act on logged-in sites. Restricting `ASIDE_COCKPIT_TOOLS` alone does not scope sessions; keep `ASIDE_COCKPIT_SESSION_SCOPE="owned"` with a separate secret, state directory, and port per server so this connector can only access its own sessions. Check the server locally on the host (`/health` returns `404` behind proxy headers):

```bash
curl -sS http://127.0.0.1:2040/health
```

`oauth` should report `true`. Registered OAuth clients and SHA-256 token hashes are stored atomically with mode `0600` in `$ASIDE_COCKPIT_OAUTH_STATE_PATH` (by default, `oauth.json` inside the configured state directory).

## Expose Publicly

### Option A: Root Origin

When `ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net"`:

```bash
tailscale funnel --bg --https=443 http://127.0.0.1:2040
```

Remote MCP URL: `https://your-host.ts.net/mcp`

### Option B: Tailscale Funnel Subpath

When sharing one Tailscale hostname across multiple services (`ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net/aside-chatgpt"`), expose the subpath AND the RFC 8414 / RFC 9728 path-inserted well-known routes at the root so OAuth discovery succeeds behind subpath Funnel routes:

```bash
tailscale funnel --bg --https=443 --set-path=/aside-chatgpt http://127.0.0.1:2040
tailscale funnel --bg --https=443 --set-path=/.well-known/oauth-authorization-server/aside-chatgpt http://127.0.0.1:2040/.well-known/oauth-authorization-server/aside-chatgpt
tailscale funnel --bg --https=443 --set-path=/.well-known/openid-configuration/aside-chatgpt http://127.0.0.1:2040/.well-known/openid-configuration/aside-chatgpt
tailscale funnel --bg --https=443 --set-path=/.well-known/oauth-protected-resource/aside-chatgpt http://127.0.0.1:2040/.well-known/oauth-protected-resource/aside-chatgpt
```

Remote MCP URL: `https://your-host.ts.net/aside-chatgpt/mcp`

Verify public discovery metadata:

```bash
curl -sS https://your-host.ts.net/.well-known/oauth-authorization-server/aside-chatgpt
curl -sS https://your-host.ts.net/.well-known/oauth-protected-resource/aside-chatgpt
```

## Connect in ChatGPT & Verify in ChatGPT dots

1. Enable developer mode on `chatgpt.com`, then open **Plugins → Add → Add custom MCP server** (manage existing connectors under **Settings → Plugins**).
2. Enter the MCP Server URL (`https://your-host.ts.net/aside-chatgpt/mcp` or `https://your-host.ts.net/mcp`).
3. Choose **OAuth** and **Dynamic Client Registration (DCR)**. Create the plugin, then select **Connect**.
4. When redirected to the `aside-cockpit` consent page, enter `ASIDE_COCKPIT_SECRET` and click **Approve**.
5. If you use **ChatGPT dots**, open your dot thread and test a read-only tool call first (for example, `memory_search` if enabled, or `session_inspect`) to confirm your account's dot can reach the plugin.

## Round-Trip Pattern & Optional MCP Events

### Standard polling round-trip (verified)

1. Start a browser task once with `exec({ prompt, idempotency_key })`.
2. If `exec` returns `status: "running"` with a `session_id`, wait `poll_after_sec` seconds and call `session_inspect({ session_id, wait_sec: 12 })` until `status` is `idle` (completed) or `errored`/`error`.
3. Never spawn a second `exec` for the same task; reuse `idempotency_key` if a client retries after a network timeout.

### Optional `slots.events` webhook hook (opt-in MCP Events)

Standard polling above is the verified default path. Core `aside-cockpit` also exposes an opt-in `slots.events` interface (`list`, `subscribe`, `unsubscribe`) that advertises `capabilities.events = {}` on `initialize` (`2025-11-25`) and `server/discover` (`2026-07-28`):

1. Attach a custom `EventsSlot` and `onDone` hook when launching `startHttp` / `runCli`, emitting only opaque `{ requestId, status }` where `requestId` is the `exec` `session_id` (skipping delivery if no `session_id` was established).
2. In ChatGPT **Settings → Plugins → your plugin**, click **Refresh tools** after enabling `slots.events` so ChatGPT re-runs `server/discover`, `tools/list`, and `events/list`.
3. Confirm your ChatGPT or ChatGPT dots workspace supports MCP Events subscriptions before relying on push delivery; fall back to `session_inspect` polling otherwise.

## License

MIT

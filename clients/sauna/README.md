# <img src="https://www.sauna.ai/apple-touch-icon.png" width="24" height="24" align="absmiddle" alt="Sauna" /> Sauna Client Guide

Connect **Sauna** (`app.sauna.ai`, iOS, iMessage, WhatsApp, and Slack) to the HTTP server over HTTPS with OAuth 2.1 and Dynamic Client Registration (DCR). This setup does not push completion callbacks back to Sauna; poll `session_inspect` when `exec` returns `running`.

## Requirements

- `aside-cockpit` installed (Node.js 22.18+ and `aside` CLI)
- Public HTTPS endpoint (Tailscale Funnel or a TLS reverse proxy)

## Start the Core Server with OAuth 2.1

Pick either a root origin (`https://your-host.ts.net`) or a subpath issuer (`https://your-host.ts.net/aside-sauna`):

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
export ASIDE_COCKPIT_ALLOWED_HOSTS="your-host.ts.net,127.0.0.1,localhost"
export ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net/aside-sauna"
export ASIDE_COCKPIT_STATE_DIR="$HOME/.local/state/aside-cockpit-sauna"
export ASIDE_COCKPIT_SESSION_SCOPE="owned"
export ASIDE_COCKPIT_AGENT="other"
export ASIDE_COCKPIT_PROMPT_PREFIX="[sauna]"
export ASIDE_COCKPIT_TOOLS="exec,session_inspect"
node bin/aside-cockpit serve --port 2040
```

This example enables two tools. `exec` can act on signed-in sites. Restricting `ASIDE_COCKPIT_TOOLS` alone does not scope sessions; keep `ASIDE_COCKPIT_SESSION_SCOPE="owned"` with a separate secret, state directory, and port per server so this connector can only inspect or continue its own sessions. [Review the safety defaults](../../README.md#safety-defaults) before connecting.

Check the server locally on the host (`/health` returns `404` behind proxy headers):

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

When sharing one Tailscale hostname across multiple services (`ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net/aside-sauna"`), expose the subpath AND the RFC 8414 / RFC 9728 path-inserted well-known routes at the root so OAuth discovery succeeds:

```bash
tailscale funnel --bg --https=443 --set-path=/aside-sauna http://127.0.0.1:2040
tailscale funnel --bg --https=443 --set-path=/.well-known/oauth-authorization-server/aside-sauna http://127.0.0.1:2040/.well-known/oauth-authorization-server/aside-sauna
tailscale funnel --bg --https=443 --set-path=/.well-known/openid-configuration/aside-sauna http://127.0.0.1:2040/.well-known/openid-configuration/aside-sauna
tailscale funnel --bg --https=443 --set-path=/.well-known/oauth-protected-resource/aside-sauna http://127.0.0.1:2040/.well-known/oauth-protected-resource/aside-sauna
```

Remote MCP URL: `https://your-host.ts.net/aside-sauna/mcp`

Verify public discovery metadata:

```bash
curl -sS https://your-host.ts.net/.well-known/oauth-authorization-server/aside-sauna
curl -sS https://your-host.ts.net/.well-known/oauth-protected-resource/aside-sauna
```

## Connect in Sauna (`app.sauna.ai`)

1. Open `app.sauna.ai/connections` and add a custom MCP server.
2. Enter the remote MCP URL (`https://your-host.ts.net/aside-sauna/mcp` or `https://your-host.ts.net/mcp`).
3. When redirected to the `aside-cockpit` OAuth 2.1 consent page, enter `ASIDE_COCKPIT_SECRET` and approve.
4. Start with a quick read-only prompt to verify connectivity.

## Long-Running Tasks (Polling)

When a task runs past `timeout_sec` (default `20`s), `exec` returns `status: "running"` with a `session_id` and `poll_after_sec`. Wait `poll_after_sec` and call `session_inspect({ session_id, wait_sec: 12 })` instead of calling `exec` again.

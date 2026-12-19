# ChatGPT / Dot Client Guide

Connect ChatGPT to a remote HTTP server using OAuth. ChatGPT registers itself as a client. A successful connection in ChatGPT does not by itself confirm that Dot can call the tools.

## Requirements

- `aside-cockpit` installed (Node.js 22+ and `aside` CLI)
- Public HTTPS endpoint (Tailscale Funnel or a TLS reverse proxy)

## Start the Core Server with OAuth 2.1

Pick either a root origin (`https://your-host.ts.net`) or a subpath issuer (`https://your-host.ts.net/aside-chatgpt`):

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
export ASIDE_COCKPIT_ALLOWED_HOSTS="your-host.ts.net,127.0.0.1,localhost"
export ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net/aside-chatgpt"
export ASIDE_COCKPIT_STATE_DIR="$HOME/.local/state/aside-cockpit-chatgpt"
export ASIDE_COCKPIT_AGENT="chatgpt"
export ASIDE_COCKPIT_TOOLS="exec,session_inspect"
export ASIDE_COCKPIT_PROMPT_PREFIX="[chatgpt]"
node bin/aside-cockpit serve --port 2040
```

This example lets the client start tasks and inspect results. `exec` can act on logged-in sites. Keep each server’s secret, state directory and port separate. Check the server locally:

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

## Connect in ChatGPT / Dot

1. Enable developer mode, then open **Plugins → Add → Add custom MCP server**.
2. Enter the MCP Server URL (`https://your-host.ts.net/aside-chatgpt/mcp` or `https://your-host.ts.net/mcp`).
3. Choose **OAuth** and **Dynamic Client Registration (DCR)**. Create the plugin, then select **Connect**.
4. When redirected to the `aside-cockpit` consent page, enter `ASIDE_COCKPIT_SECRET` and click **Approve**.

## License

MIT

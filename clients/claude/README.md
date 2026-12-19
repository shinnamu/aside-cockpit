# Claude Client Guide

Use [stdio](#local-stdio-claude-desktop--claude-code) if Claude runs next to Aside. For a remote connector, follow the HTTP setup below.

## Requirements

- `aside-cockpit` installed (Node.js 22+ and `aside` CLI)
- Public HTTPS endpoint (Tailscale Funnel or a TLS reverse proxy) for remote `claude.ai` connectors

## Start the Core Server with OAuth 2.1

Pick either a root origin (`https://your-host.ts.net`) or a subpath issuer (`https://your-host.ts.net/aside-claude`):

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
export ASIDE_COCKPIT_ALLOWED_HOSTS="your-host.ts.net,127.0.0.1,localhost"
export ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net/aside-claude"
export ASIDE_COCKPIT_STATE_DIR="$HOME/.local/state/aside-cockpit-claude"
export ASIDE_COCKPIT_AGENT="claude-code"
export ASIDE_COCKPIT_TOOLS="exec,session_inspect"
export ASIDE_COCKPIT_PROMPT_PREFIX="[claude]"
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

When sharing one Tailscale hostname across multiple services (`ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net/aside-claude"`), expose the subpath AND the RFC 8414 / RFC 9728 path-inserted well-known routes at the root so OAuth discovery succeeds behind subpath Funnel routes:

```bash
tailscale funnel --bg --https=443 --set-path=/aside-claude http://127.0.0.1:2040
tailscale funnel --bg --https=443 --set-path=/.well-known/oauth-authorization-server/aside-claude http://127.0.0.1:2040/.well-known/oauth-authorization-server/aside-claude
tailscale funnel --bg --https=443 --set-path=/.well-known/openid-configuration/aside-claude http://127.0.0.1:2040/.well-known/openid-configuration/aside-claude
tailscale funnel --bg --https=443 --set-path=/.well-known/oauth-protected-resource/aside-claude http://127.0.0.1:2040/.well-known/oauth-protected-resource/aside-claude
```

Remote MCP URL: `https://your-host.ts.net/aside-claude/mcp`

Verify public discovery metadata:

```bash
curl -sS https://your-host.ts.net/.well-known/oauth-authorization-server/aside-claude
curl -sS https://your-host.ts.net/.well-known/oauth-protected-resource/aside-claude
```

## Connect in Claude

### Remote Connector (`claude.ai` / Claude Desktop)

1. On claude.ai, open **My plugins → Add → Add custom connector**.
2. Enter the MCP Server URL (`https://your-host.ts.net/aside-claude/mcp` or `https://your-host.ts.net/mcp`).
3. Choose OAuth and automatic client registration (DCR). Name the connector and add it.
4. Click **Connect**, enter `ASIDE_COCKPIT_SECRET` on the consent page, and click **Approve**.

### Local Stdio (Claude Desktop / Claude Code)

If Claude runs on the same machine as Aside, `stdio` requires no HTTP or OAuth setup:

```json
{
  "mcpServers": {
    "aside-cockpit": {
      "command": "node",
      "args": ["/path/to/aside-cockpit/bin/aside-cockpit", "serve", "--stdio"]
    }
  }
}
```

## License

MIT

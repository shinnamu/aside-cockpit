# <img src="https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/c129d018a-BAS7lup1.png" width="24" height="24" align="absmiddle" alt="Claude" /> <img src="https://claude.com/static/duet/app-icon.svg" width="24" height="24" align="absmiddle" alt="Claude Duet" /> Claude & Duet Client Guide

For **Claude** web, desktop, mobile (iOS/Android), Cowork, and **Claude Duet**, connect over HTTPS with OAuth 2.1 below. If **Claude Desktop** or **Claude Code** runs on the same machine as Aside, prefer official `aside mcp` directly (`aside mcp`, `aside mcp --memory`, `aside mcp --computer-use`) and use [local `stdio`](#local-stdio-optional-same-machine-override) only if you specifically want `aside-cockpit`'s `session_inspect`, `idempotency_key`, `ASIDE_COCKPIT_MEMORY_DENY`, or `ASIDE_COCKPIT_SESSION_SCOPE=owned`.

## Surfaces: Claude vs Claude Duet vs Local

| Surface | Transport | Where to configure |
| --- | --- | --- |
| **Claude** (`claude.ai`, Desktop, Mobile iOS/Android, Cowork, signed-in Claude Code) | Streamable HTTP (OAuth 2.1 + DCR) | **Customize → Connectors** (or **My plugins → Add → Add custom connector**); saved to your account and available across web, desktop, mobile, Cowork, and signed-in Claude Code |
| **Claude Duet** (`claude.ai/duet`, iOS/Android/Mac) | Inherits remote custom connectors from your Claude account | Add the connector in Claude above; no separate setup inside Duet. Regional rollout applies (not yet available in EEA/UK/Switzerland), and some connectors have limited features in Duet. |
| **Claude Desktop / Claude Code** (same machine) | Official `aside mcp` (`stdio`) by default; optional `aside-cockpit serve --stdio` | Prefer official `aside mcp` directly; use `aside-cockpit` local `stdio` only when you need session polling or memory/session guards |

## Requirements

- `aside-cockpit` installed (Node.js 22.18+ and `aside` CLI)
- Public HTTPS endpoint (Tailscale Funnel or a TLS reverse proxy) for remote `claude.ai` connectors

## Start the Core Server with OAuth 2.1

Pick either a root origin (`https://your-host.ts.net`) or a subpath issuer (`https://your-host.ts.net/aside-claude`):

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
export ASIDE_COCKPIT_ALLOWED_HOSTS="your-host.ts.net,127.0.0.1,localhost"
export ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net/aside-claude"
export ASIDE_COCKPIT_STATE_DIR="$HOME/.local/state/aside-cockpit-claude"
export ASIDE_COCKPIT_SESSION_SCOPE="owned"
export ASIDE_COCKPIT_AGENT="claude-code"
export ASIDE_COCKPIT_TOOLS="exec,session_inspect"
export ASIDE_COCKPIT_PROMPT_PREFIX="[claude]"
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

## Connect in Claude & Duet

### Remote Connector (`claude.ai`, Cowork, Claude Desktop, Claude Duet)

1. On `claude.ai`, open **Customize → Connectors** (or **My plugins → Add → Add custom connector**).
2. Enter the MCP Server URL (`https://your-host.ts.net/aside-claude/mcp` or `https://your-host.ts.net/mcp`).
3. Choose OAuth and automatic client registration (DCR). Name the connector and add it.
4. Click **Connect**, enter `ASIDE_COCKPIT_SECRET` on the consent page, and click **Approve**.
5. If **Claude Duet** is enabled on your account, it uses the connectors added to your Claude account automatically; test with a read-only call first.

### Local Stdio (Optional Same-Machine Override)

On the same machine as Aside, official `aside mcp` (`aside mcp`, `aside mcp --memory`, `aside mcp --computer-use`) is the recommended default because it includes `repl` with zero extra bridge. Use `aside-cockpit serve --stdio` locally only when you specifically need `session_inspect`, `idempotency_key`, `ASIDE_COCKPIT_MEMORY_DENY`, or `ASIDE_COCKPIT_SESSION_SCOPE=owned`:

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

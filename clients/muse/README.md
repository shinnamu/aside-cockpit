# Muse Client Guide

Reference guide for connecting Meta Muse (`muse.ai` or `muse-code`) directly to core `aside-cockpit` over standard Streamable HTTP (`/mcp`) with zero custom adapter code.

## Why No Custom Integration Code Is Needed

Core `aside-cockpit` already provides everything Muse expects:

- **Standard Streamable HTTP (`/mcp`) with zero steering instructions**: `initialize.instructions` stays empty so Muse receives factual tool descriptions and honest MCP annotations only, aligned with Meta Muse Connector Guidelines.
- **Sidebar source icon (`ASIDE_COCKPIT_AGENT`)**: Set `ASIDE_COCKPIT_AGENT="muse"` so Aside displays the Muse icon on sessions opened by this server.
- **Inbound prompt tagging (`ASIDE_COCKPIT_PROMPT_PREFIX`)**: Set `ASIDE_COCKPIT_PROMPT_PREFIX="[muse]"` so Muse-originated `exec` prompts carry an explicit source tag.
- **`guard` permission default**: Out-of-workspace writes pause for explicit approval inside Aside unless you opt into `full-access`.
- **Optional memory privacy boundary (`ASIDE_COCKPIT_MEMORY_DENY`)**: Comma-separated path prefixes or keywords stripped from `memory_search` results and rejected with `access_denied` by `memory_read` before reading disk.

## Requirements

- `aside-cockpit` installed (Node.js 22+ and `aside` CLI)
- Public HTTPS endpoint (Tailscale Funnel or a TLS reverse proxy) when connecting from Muse web (`muse.ai`)

## Start the Core Server

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
export ASIDE_COCKPIT_ALLOWED_HOSTS="your-host.ts.net,127.0.0.1,localhost"
export ASIDE_COCKPIT_AGENT="muse"
export ASIDE_COCKPIT_PROMPT_PREFIX="[muse]"
export ASIDE_COCKPIT_MEMORY_DENY="accounts,credentials,finance,tax"
node bin/aside-cockpit serve --port 2040
```

Verify locally on the host (never expose unauthenticated `/health` publicly):

```bash
curl -sS http://127.0.0.1:2040/health
```

## Expose Only `/mcp` Publicly

With Tailscale Funnel, scope the public path to `/mcp` so `/health` stays localhost-only:

```bash
tailscale funnel --bg --https=443 --set-path=/aside-muse/mcp http://127.0.0.1:2040/mcp
```

## Connecting Muse Web (`muse.ai`)

Create a **Custom Connector** in Muse using **API key (Bearer)** authentication stored in Muse Secure Vault:

- **Endpoint**: `https://your-host.ts.net/aside-muse/mcp`
- **Authorization**: `Bearer <ASIDE_COCKPIT_SECRET>`

The endpoint speaks standard stateless Streamable HTTP MCP (`POST /mcp`). Any shell or runtime in the Muse sandbox can call `initialize` -> `tools/list` -> `tools/call`:

```bash
MCP_URL="https://your-host.ts.net/aside-muse/mcp"
MCP_TOKEN="your-aside-cockpit-secret"

curl -sS -X POST "$MCP_URL" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"muse","version":"1.0"}}}'

curl -sS -X POST "$MCP_URL" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'

curl -sS -X POST "$MCP_URL" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"session_list","arguments":{"limit":5}}}'
```

## Connecting Muse Code (`muse-code`)

Add a native `streamable_http` entry under `mcp_servers`:

```json
{
  "mcp_servers": {
    "aside-cockpit": {
      "type": "streamable_http",
      "url": "https://your-host.ts.net/aside-muse/mcp",
      "headers": {
        "Authorization": "Bearer your-aside-cockpit-secret"
      }
    }
  }
}
```

## License

MIT

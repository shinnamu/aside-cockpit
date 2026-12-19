# Muse Client Guide

Connect Muse to the HTTP server with a Bearer token. The server labels new sessions `[muse]` when you set the prefix below. This setup does not push results back to Muse.

## Requirements

- `aside-cockpit` installed (Node.js 22+ and `aside` CLI)
- Public HTTPS endpoint (Tailscale Funnel or a TLS reverse proxy) when connecting from Muse web (`muse.ai`)

## Start the Core Server

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
export ASIDE_COCKPIT_ALLOWED_HOSTS="your-host.ts.net,127.0.0.1,localhost"
export ASIDE_COCKPIT_AGENT="muse"
export ASIDE_COCKPIT_PROMPT_PREFIX="[muse]"
export ASIDE_COCKPIT_TOOLS="exec,session_inspect"
node bin/aside-cockpit serve --port 2040
```

This example enables two tools. `exec` can take actions in a signed-in browser. The default `guard` permission is not a read-only boundary. [Review the safety defaults](../../README.md#safety-defaults) before connecting.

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

The endpoint speaks standard stateless Streamable HTTP MCP (`POST /mcp`). Any shell or runtime in the Muse sandbox can call `initialize` -> `notifications/initialized` -> `tools/list`:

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
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

curl -sS -X POST "$MCP_URL" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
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

## Collect a result after the first call returns

This connector has no inbound delivery endpoint. Unlike the [Poke extension](../../integrations/poke/README.md), it does not register an `onDone` callback. Muse must check for the result.

1. Start the task once with `exec`. Its `timeout_sec` defaults to 20 seconds. Set it to 45 only if the client can wait that long.
2. If the result is `running`, wait for `poll_after_sec`, then call `session_inspect({ session_id, wait_sec: 12 })` with the returned ID. The allowed range for `wait_sec` is 0 to 25 seconds.
3. Repeat only while the result is `running`. Read the answer or report the block or error. Do not start a second task to collect the first answer.

## License

MIT

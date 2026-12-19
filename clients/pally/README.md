# Pally Client Guide

Reference guide for connecting Pally to core `aside-cockpit` over Streamable HTTP (`/mcp`) and for calling Pally's own OAuth 2.1 MCP server (`https://api.app.pally.com/mcp`) from Aside via [`integrations/pally/`](../../integrations/pally/README.md).

## Two Directions

1. **Pally -> Aside (inbound MCP)**: Run core `aside-cockpit` over Streamable HTTP (`/mcp`) with Bearer auth or opt-in OAuth 2.1 (`ASIDE_COCKPIT_OAUTH_ISSUER`), zero custom adapter code.
2. **Aside -> Pally (outbound MCP client)**: Use [`integrations/pally/`](../../integrations/pally/README.md) (`login`, `send`, `check`, `status`) to call `message_pally` and `check_pally` at `https://api.app.pally.com/mcp` using OAuth 2.1 PKCE + DCR.

## Requirements

- `aside-cockpit` installed (Node.js 22+ and `aside` CLI)
- Public HTTPS endpoint (Tailscale Funnel or a TLS reverse proxy) when exposing `aside-cockpit` to Pally

## Start the Core Server (Inbound to Aside)

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
export ASIDE_COCKPIT_ALLOWED_HOSTS="your-host.ts.net,127.0.0.1,localhost"
export ASIDE_COCKPIT_AGENT="other"
export ASIDE_COCKPIT_PROMPT_PREFIX="[pally]"
node bin/aside-cockpit serve --port 2040
```

If your Pally connector requires OAuth 2.1 instead of a static Bearer header, add:

```bash
export ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net/aside-pally"
```

Verify locally on the host (`/health` returns `404` when proxy headers such as `Tailscale-Funnel-Request` or `X-Forwarded-For` are present):

```bash
curl -sS http://127.0.0.1:2040/health
```

## Expose via Tailscale Funnel

For static Bearer mode (expose `/mcp` only):

```bash
tailscale funnel --bg --https=443 --set-path=/aside-pally/mcp http://127.0.0.1:2040/mcp
```

For OAuth 2.1 mode behind a subpath prefix, expose the subpath plus RFC 8414 and RFC 9728 path-inserted discovery routes:

```bash
tailscale funnel --bg --https=443 --set-path=/aside-pally http://127.0.0.1:2040
tailscale funnel --bg --https=443 --set-path=/.well-known/oauth-authorization-server/aside-pally http://127.0.0.1:2040/.well-known/oauth-authorization-server/aside-pally
tailscale funnel --bg --https=443 --set-path=/.well-known/oauth-protected-resource/aside-pally http://127.0.0.1:2040/.well-known/oauth-protected-resource/aside-pally
```

## Outbound Calls from Aside to Pally

To send messages from Aside to Pally (`message_pally` / `check_pally`), authenticate once with the Pally OAuth 2.1 CLI:

```bash
node integrations/pally/cli.js login
node integrations/pally/cli.js status
node integrations/pally/cli.js send "Check whether the summary arrived."
```

See [`integrations/pally/README.md`](../../integrations/pally/README.md) for all CLI flags, token storage options, and library exports (`aside-cockpit/pally`).

## License

MIT

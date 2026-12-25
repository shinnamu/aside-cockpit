# <img src="https://grok.com/images/apple-touch-icon.png" width="24" height="24" align="absmiddle" alt="Grok" /> <img src="https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/27/a8/d5/27a8d53c-df97-7ca5-6ebd-2850badabc86/app-0-0-1x_U007epad-0-0-0-1-0-0-0-85-220.png/128x128bb.png" width="24" height="24" align="absmiddle" alt="Grok Bot" /> Grok & Grok Bot Client Guide

Connect **Grok** (`grok.com`, iOS, Android) and **Grok Bot** (desktop, mobile, Slack, Teams) to the HTTP server over Streamable HTTP. Setting `ASIDE_COCKPIT_AGENT="grok-bot"` and `ASIDE_COCKPIT_PROMPT_PREFIX="[grok]"` labels new sessions for Aside. This setup does not push completion callbacks back to Grok; poll `session_inspect` when `exec` returns `running`.

## Surfaces: Grok vs Grok Bot

| Surface | Transport & Auth | Where to configure |
| --- | --- | --- |
| **Grok** (`grok.com`, iOS, Android) | Streamable HTTP (Bearer) | `grok.com` **Settings → Connect Apps → Custom MCP** |
| **Grok Bot** (desktop, mobile, Slack, Teams) | Streamable HTTP (Bearer or OAuth 2.1 + DCR) | Grok Bot **Connect apps → Add a custom connector → Remote HTTPS** (or `grok.com/dashboard/plugins`) |

## Requirements

- `aside-cockpit` installed (Node.js 22.18+ and `aside` CLI)
- Public HTTPS endpoint (Tailscale Funnel or a TLS reverse proxy)

## Start the Core Server

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
export ASIDE_COCKPIT_ALLOWED_HOSTS="your-host.ts.net,127.0.0.1,localhost"
export ASIDE_COCKPIT_STATE_DIR="$HOME/.local/state/aside-cockpit-grok"
export ASIDE_COCKPIT_SESSION_SCOPE="owned"
export ASIDE_COCKPIT_AGENT="grok-bot"
export ASIDE_COCKPIT_PROMPT_PREFIX="[grok]"
export ASIDE_COCKPIT_TOOLS="exec,session_inspect"
node bin/aside-cockpit serve --port 2040
```

To use OAuth 2.1 + DCR with **Grok Bot** instead of a static Bearer token, also set `ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net/aside-grok"` and expose the subpath plus RFC 8414 / RFC 9728 well-known routes (see [Claude](../claude/README.md#option-b-tailscale-funnel-subpath) for the exact Funnel commands).

This example enables two tools. `exec` can act on signed-in sites. The default `guard` permission is not a read-only boundary, and restricting `ASIDE_COCKPIT_TOOLS` alone does not scope sessions; keep `ASIDE_COCKPIT_SESSION_SCOPE="owned"` with a dedicated state directory to isolate Grok to its own sessions. [Review the safety defaults](../../README.md#safety-defaults) before connecting.

Verify locally on the host (never expose unauthenticated `/health` publicly):

```bash
curl -sS http://127.0.0.1:2040/health
```

## Expose Only `/mcp` Publicly (Bearer Mode)

With Tailscale Funnel, scope the public path to `/mcp` so `/health` stays localhost-only:

```bash
tailscale funnel --bg --https=443 --set-path=/aside-grok/mcp http://127.0.0.1:2040/mcp
```

## Connect in Grok & Grok Bot

1. **Grok**: on `grok.com`, open **Settings → Connect Apps → Custom MCP**, enter `https://your-host.ts.net/aside-grok/mcp`, and set `Authorization: Bearer <ASIDE_COCKPIT_SECRET>`.
2. **Grok Bot**: open **Connect apps → Add a custom connector → Remote HTTPS** (or `grok.com/dashboard/plugins`), enter the server URL, and configure either Bearer HTTP headers or OAuth 2.1.
3. Start with a quick read-only prompt to verify connectivity.

## Long-Running Tasks (Polling)

When a task runs past `timeout_sec` (default `20`s), `exec` returns `status: "running"` with a `session_id` and `poll_after_sec`. Wait `poll_after_sec` and call `session_inspect({ session_id, wait_sec: 12 })` instead of calling `exec` again.

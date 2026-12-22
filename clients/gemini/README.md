# <img src="https://www.gstatic.com/lamda/images/gemini_sparkle_4g_512_lt_f94943af3be039176192d.png" width="24" height="24" align="absmiddle" alt="Gemini" /> Gemini & Antigravity CLI Client Guide

Connect **Gemini app / Gemini Agent** (web and mobile) over HTTPS with OAuth 2.1 + Dynamic Client Registration (DCR), or connect **Antigravity CLI** locally over `stdio` or remotely over Streamable HTTP.

## Surfaces & Eligibility

| Surface | Transport | Auth | Where to configure |
| --- | --- | --- | --- |
| **Gemini app / Gemini Agent** (`gemini.google.com` + mobile) | Streamable HTTP (HTTPS) | OAuth 2.1 + DCR | `Settings → Connected Apps → Custom apps` (or `gemini.google.com/customize/connectors`) |
| **Antigravity CLI** (`agy`) | Local `stdio` or remote Streamable HTTP | None (`stdio`) or Bearer / OAuth 2.1 | `agy mcp add` or `~/.gemini/config/mcp_config.json` |

- **Gemini app / Gemini Agent eligibility:** Google requires a personal Google Account (18+) with **Keep Activity** turned on. Custom apps must be added on the web (`gemini.google.com`), and once connected they also work in the Gemini mobile app. Availability varies by account, region, and language (Google's help docs currently list US / English, while rollout is expanding; Gemini Agent on personal accounts rolls out starting with US 18+ Google AI Ultra, and Workspace Gemini agent supports MCP on Business/Enterprise plans).
- **Antigravity CLI:** Google transitioned individual free and Google AI Pro/Ultra terminal users from the legacy CLI to **Antigravity CLI** in June 2026. Prefer local `stdio` when Antigravity CLI and Aside run on the same host.

## Requirements

- `aside-cockpit` installed (Node.js 22+ and `aside` CLI)
- Public HTTPS endpoint (Tailscale Funnel or a TLS reverse proxy)

## Start the Core Server with OAuth 2.1

Pick either a root origin (`https://your-host.ts.net`) or a subpath issuer (`https://your-host.ts.net/aside-gemini`):

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
export ASIDE_COCKPIT_ALLOWED_HOSTS="your-host.ts.net,127.0.0.1,localhost"
export ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net/aside-gemini"
export ASIDE_COCKPIT_STATE_DIR="$HOME/.local/state/aside-cockpit-gemini"
export ASIDE_COCKPIT_SESSION_SCOPE="owned"
export ASIDE_COCKPIT_AGENT="other"
export ASIDE_COCKPIT_TOOLS="exec,session_inspect"
export ASIDE_COCKPIT_PROMPT_PREFIX="[gemini]"
node bin/aside-cockpit serve --port 2040
```

This example lets Gemini start tasks and inspect results. `exec` can act on logged-in sites. Restricting `ASIDE_COCKPIT_TOOLS` alone does not isolate sessions; keep `ASIDE_COCKPIT_SESSION_SCOPE="owned"` with a dedicated secret, state directory, and port per bridge so this connector can only inspect or continue its own sessions. Verify locally on the host (`/health` returns `404` behind proxy headers):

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

When sharing one Tailscale hostname across multiple services (`ASIDE_COCKPIT_OAUTH_ISSUER="https://your-host.ts.net/aside-gemini"`), expose the subpath AND the RFC 8414 / RFC 9728 path-inserted well-known routes at the root so OAuth discovery succeeds:

```bash
tailscale funnel --bg --https=443 --set-path=/aside-gemini http://127.0.0.1:2040
tailscale funnel --bg --https=443 --set-path=/.well-known/oauth-authorization-server/aside-gemini http://127.0.0.1:2040/.well-known/oauth-authorization-server/aside-gemini
tailscale funnel --bg --https=443 --set-path=/.well-known/openid-configuration/aside-gemini http://127.0.0.1:2040/.well-known/openid-configuration/aside-gemini
tailscale funnel --bg --https=443 --set-path=/.well-known/oauth-protected-resource/aside-gemini http://127.0.0.1:2040/.well-known/oauth-protected-resource/aside-gemini
```

Remote MCP URL: `https://your-host.ts.net/aside-gemini/mcp`

Verify public discovery metadata:

```bash
curl -sS https://your-host.ts.net/.well-known/oauth-authorization-server/aside-gemini
curl -sS https://your-host.ts.net/.well-known/oauth-protected-resource/aside-gemini
```

## Connect in Gemini Web App

1. Open [gemini.google.com/customize/connectors](https://gemini.google.com/customize/connectors) on a computer (or **Settings → Connected Apps → Custom apps → Add a custom app**). If no **+ Custom** / **Add a custom app** button appears, custom MCP apps are not yet enabled for your account or region.
2. Paste the MCP Server URL (`https://your-host.ts.net/aside-gemini/mcp` or `https://your-host.ts.net/mcp`) and select **Next**.
3. Accept Google's account-linking prompt (**Accept and continue**).
4. When redirected to the `aside-cockpit` consent page, enter `ASIDE_COCKPIT_SECRET` and click **Approve**.

## Verify Round-Trip

Once connected in the Gemini web or mobile app, start with a quick read-only prompt, then test a longer task with `session_inspect`:

- Quick check: `"Use aside-cockpit to check the page title of example.com."` (or call `browser_profiles` if you included it in `ASIDE_COCKPIT_TOOLS`).
- Long task: if `exec` returns `status: "running"` with `session_id`, ask Gemini to wait `poll_after_sec` and call `session_inspect({ session_id, wait_sec: 12 })` instead of calling `exec` again.

## Option 2: Antigravity CLI

### Local Stdio (Same Machine)

Register the server directly with `agy mcp add` (use `--` before the command because `--stdio` begins with `-`; stored in `~/.gemini/config/mcp_config.json`, or `<workspace>/.agents/mcp_config.json` per workspace):

```bash
agy mcp add aside-cockpit -- node /path/to/aside-cockpit/bin/aside-cockpit serve --stdio
```

### Remote Streamable HTTP

If Antigravity CLI runs on a different machine from Aside, register your HTTPS endpoint with `agy mcp add` (flags must precede `<name>`) or edit `~/.gemini/config/mcp_config.json`:

```bash
agy mcp add --header "Authorization: Bearer $ASIDE_COCKPIT_SECRET" aside-cockpit https://your-host.ts.net/aside-gemini/mcp
```

## License

MIT

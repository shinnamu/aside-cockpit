# <img src="https://www.gstatic.com/lamda/images/gemini_sparkle_4g_512_lt_f94943af3be039176192d.png" width="24" height="24" align="absmiddle" alt="Gemini" /> Gemini & Antigravity CLI Client Guide

Connect **Gemini app / Gemini Agent** (web and mobile) over HTTPS with OAuth 2.1 + Dynamic Client Registration (DCR), or connect **Antigravity CLI** (`agy`) from a remote machine over Streamable HTTP.

## Surfaces & Eligibility

| Surface | Transport | Auth | Where to configure |
| --- | --- | --- | --- |
| **Gemini app / Gemini Agent** (`gemini.google.com` + mobile) | Streamable HTTP (HTTPS) | OAuth 2.1 + DCR | `Settings → Connected Apps → Custom apps` (or `gemini.google.com/customize/connectors`) |
| **Antigravity CLI** (`agy`, remote host) | Remote Streamable HTTP (or optional local `stdio`) | Bearer / OAuth 2.1 | `agy mcp add` or `~/.gemini/config/mcp_config.json` |

- **Gemini app / Gemini Agent eligibility:** Google requires a personal Google Account (18+) with **Keep Activity** turned on. Custom apps must be added on the web (`gemini.google.com`), and once connected they also work in the Gemini mobile app. Availability varies by account, region, and language (Google's help docs currently list English, while rollout is expanding; Gemini Agent on personal accounts rolls out starting with US 18+ Google AI Ultra, and Workspace Gemini agent supports MCP on Business/Enterprise plans).
- **Antigravity CLI:** Google transitioned individual free and Google AI Pro/Ultra terminal users from the legacy CLI to **Antigravity CLI** in June 2026. On the **same machine** as Aside, prefer official `aside mcp` directly (`agy mcp add aside-browser -- aside mcp`, `agy mcp add aside-memory -- aside mcp --memory`, or `agy mcp add aside-computer-use -- aside mcp --computer-use`). Use `aside-cockpit` with `agy` when connecting remotely over HTTPS or when you specifically need `session_inspect`, `ASIDE_COCKPIT_MEMORY_DENY`, or `ASIDE_COCKPIT_SESSION_SCOPE=owned`.

## Requirements

- `aside-cockpit` installed (Node.js 22.18+ and `aside` CLI)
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

## Option 2: Antigravity CLI (`agy`)

### Remote Streamable HTTP (Different Machine)

When running `aside-cockpit` for remote Antigravity CLI access, set `ASIDE_COCKPIT_AGENT="antigravity"` on the server and register the HTTPS endpoint with `agy mcp add` (flags must precede `<name>`):

```bash
agy mcp add --header "Authorization: Bearer $ASIDE_COCKPIT_SECRET" aside-cockpit https://your-host.ts.net/aside-gemini/mcp
```

### Local Stdio (Optional Same-Machine Override)

On the same machine, prefer official `aside mcp` directly (`agy mcp add aside-browser -- aside mcp`). Use `aside-cockpit serve --stdio` only if you want `session_inspect`, `idempotency_key`, `ASIDE_COCKPIT_MEMORY_DENY`, or `ASIDE_COCKPIT_SESSION_SCOPE=owned` (use `--` before `node` because `--stdio` begins with `-`):

```bash
agy mcp add aside-cockpit -- node /path/to/aside-cockpit/bin/aside-cockpit serve --stdio
```

## License

MIT

[한국어](README.ko.md)

# aside-cockpit

**aside-cockpit** is an MCP server for the Aside CLI. It lets a client start a browser task and come back for the answer in a separate call.

> **Original problem:** My client stopped waiting. The browser kept working. When I asked again, I sometimes had two sessions doing the same thing.
>
> **Redefined:** What does the client need before it stops waiting?
>
> **Result:** A way back to the same session. When `exec` returns `running` with a session ID, the client can check that session instead of starting over.

```text
without   exec → timeout → retry → possible duplicate
with      exec → running + session_id
          session_inspect(session_id) → answer or how long to wait before checking again
```

Run the server over Streamable HTTP for a remote client or over stdio on the same machine. [Choose a client](#clients) or [see the nine tools](#tools).

This is an unofficial project, not an Aside product. It contains ten TypeScript core modules, three runtime dependencies, and a unit test suite, and runs directly on Node.js 22.18+ with no build step.

## Quick Start

Requires Node.js 22.18+ and the `aside` CLI on the host machine (macOS, Windows, or Linux).

```bash
git clone https://github.com/shinnamu/aside-cockpit.git
cd aside-cockpit
npm install
```

### Streamable HTTP (remote clients)

By default, the CLI listens on `127.0.0.1:2040` and requires a Bearer token of at least 32 characters (`ASIDE_COCKPIT_SECRET`).

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
node bin/aside-cockpit serve --port 2040
```

- Send MCP JSON-RPC requests to `POST /mcp` (configurable via `ASIDE_COCKPIT_PATH`) with `Authorization: Bearer <secret>`. Check the server locally with `GET /health`.
- For remote clients, place the server behind Tailscale Funnel or a TLS reverse proxy and add the public hostname to `ASIDE_COCKPIT_ALLOWED_HOSTS`.
- For OAuth 2.1, set `ASIDE_COCKPIT_OAUTH_ISSUER` alongside `ASIDE_COCKPIT_SECRET`.
- Send `_meta.progressToken` on `exec` to receive `notifications/progress` over Server-Sent Events. Without it, you get a single response.
- Use `--no-auth` only for isolated loopback testing (rejected on non-loopback `--bind`). Never expose an unauthenticated server through a tunnel or reverse proxy.

### Stdio (local clients)

On the same machine as Aside, prefer official `aside mcp` directly (`aside mcp` for `exec` + `repl`, `aside mcp --memory` for read-only memory/history, `aside mcp --computer-use --app <app>` for scoped native app control). Use `aside-cockpit serve --stdio` locally when you need `session_inspect` polling, `idempotency_key` deduplication, `ASIDE_COCKPIT_MEMORY_DENY`, or `ASIDE_COCKPIT_SESSION_SCOPE=owned`:

```bash
node bin/aside-cockpit serve --stdio
```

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

### Inspect tools

```bash
node bin/aside-cockpit tools [--json]
```

## Clients

### Always-on assistants

| Icon | Client | Surfaces | Completion | How it connects | Guide |
| :---: | --- | --- | :---: | --- | --- |
| <img src="https://poke.com/icons/poke-192.png" width="24" height="24" align="top" alt="Poke" /> | **Poke** | iMessage · WhatsApp / Telegram · Poke app | Push | Streamable HTTP (Bearer). Sends `onDone` completion messages and supports silent `callback_reply`. | [Setup](./integrations/poke/README.md) · [Routine](./integrations/poke/routine.md) · [Recipe](https://poke.com/r/0Yh5f2YWSIr) |
| <img src="https://muse.ai/images/favicon/app-squiggle.svg" width="24" height="24" align="top" alt="Muse" /> | **Muse** | Muse app · `muse.ai` · `muse-code` | Poll | Streamable HTTP (Bearer). No inbound push; polls `session_inspect` with the same session ID. | [Setup](./clients/muse/README.md) |
| <img src="https://pally.com/brand/app-icon.png?v=2" width="24" height="24" align="top" alt="Pally" /> | **Pally** | iMessage / SMS · `app.pally.com` · Outbound CLI | Push (`onDone`) | Streamable HTTP (Bearer or OAuth 2.1) inbound, plus `createPallyOnDone` completion push and an OAuth 2.1 CLI for sending requests to Pally. | [Setup](./clients/pally/README.md) · [CLI](./integrations/pally/README.md) |
| <img src="https://images.ctfassets.net/kftzwdyauwt9/KKSjto3MtJguvsLQsM1Bp/1704a6937d22b1bb3cac38dc5f43f9df/dots-o.svg" width="24" height="24" align="top" alt="ChatGPT dots" /> | **ChatGPT dots** | ChatGPT · Slack · iMessage / RCS | Poll (`slots.events` opt-in) | Reuses plugins connected on your ChatGPT account (test with a read-only call first). Core exposes opt-in `slots.events` for MCP Events webhooks. | [Setup](./clients/chatgpt/README.md) |
| <img src="https://claude.com/static/duet/app-icon.svg" width="24" height="24" align="top" alt="Claude Duet" /> | **Claude Duet** | `claude.ai/duet` · iOS / Android / Mac | Poll | Inherits remote custom connectors added to your Claude account (regional rollout applies). | [Setup](./clients/claude/README.md) |
| <img src="https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/27/a8/d5/27a8d53c-df97-7ca5-6ebd-2850badabc86/app-0-0-1x_U007epad-0-0-0-1-0-0-0-85-220.png/128x128bb.png" width="24" height="24" align="top" alt="Grok Bot" /> | **Grok Bot** | Grok Bot desktop · mobile · Slack / Teams | Poll | Streamable HTTP (Bearer or OAuth 2.1 + DCR). Add as a Remote HTTPS custom connector in Grok Bot; polls `session_inspect` with the same session ID. | [Setup](./clients/grok/README.md) |
| <img src="https://www.sauna.ai/apple-touch-icon.png" width="24" height="24" align="top" alt="Sauna" /> | **Sauna** | `app.sauna.ai` · iOS · iMessage / WhatsApp / Slack | Poll | Streamable HTTP (OAuth 2.1 + DCR). Connect in Sauna Connections; polls `session_inspect` with the same session ID. | [Setup](./clients/sauna/README.md) |

### General AI apps & CLIs

| Icon | Client | Surfaces | Completion | How it connects | Guide |
| :---: | --- | --- | :---: | --- | --- |
| <img src="https://chatgpt.com/cdn/assets/startup-v2/optimized/assets/favicon-180x180.9e0103ce69.png" width="24" height="24" align="top" alt="ChatGPT" /> | **ChatGPT** | ChatGPT web · desktop · mobile | Poll (`slots.events` opt-in) | Streamable HTTP (OAuth 2.1 + DCR) in ChatGPT Plugins (add on web; available across web, desktop, mobile, and Codex depending on plan/mode), with optional `slots.events`. | [Setup](./clients/chatgpt/README.md) |
| <img src="https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/c129d018a-BAS7lup1.png" width="24" height="24" align="top" alt="Claude" /> | **Claude** | `claude.ai` · desktop · mobile · Cowork · Claude Code | Poll | Streamable HTTP (OAuth 2.1 + DCR) for remote connectors synced across web, desktop, mobile (iOS/Android), Cowork, and signed-in Claude Code. On the same machine, prefer official `aside mcp` for local Claude Code / Desktop. | [Setup](./clients/claude/README.md) |
| <img src="https://www.gstatic.com/lamda/images/gemini_sparkle_4g_512_lt_f94943af3be039176192d.png" width="24" height="24" align="top" alt="Gemini" /> | **Gemini** | Gemini app / Gemini Agent · Antigravity CLI (remote) | Poll | Streamable HTTP (HTTPS + OAuth 2.1 + DCR) as a Custom app on web/mobile (account and regional eligibility apply), or remote HTTP via `agy mcp add` in Antigravity CLI (prefer official `aside mcp` on the same machine). | [Setup](./clients/gemini/README.md) |
| <img src="https://grok.com/images/apple-touch-icon.png" width="24" height="24" align="top" alt="Grok" /> | **Grok** | `grok.com` · iOS / Android | Poll | Streamable HTTP (Bearer) as a Custom MCP on `grok.com` (**Settings → Connect Apps**); polls `session_inspect` with the same session ID. | [Setup](./clients/grok/README.md) |

Any other MCP client that supports Streamable HTTP (Bearer or OAuth 2.1) or local `stdio` (such as Perplexity, Mistral Vibe, Manus, Cursor, Codex CLI, or Raycast) works with the [Quick Start](#quick-start) setup above without a separate adapter. For local CLIs running on the same machine as Aside, prefer official `aside mcp` directly unless you need remote HTTP or `aside-cockpit`'s session/memory guards.

By default, the server waits up to 20 seconds for a task. If it returns `running`, keep the session ID and wait `poll_after_sec` seconds before checking again. Built-in completion push is available for Poke (`integrations/poke/serve.ts`) and Pally (`createPallyOnDone` in `aside-cockpit/pally`); core exposes an opt-in `slots.events` hook for MCP Events webhooks. [See the request sequence](#how-it-works).

## Safety Defaults

- Execution: `guard` is the default, not a read-only mode. `exec` can change data on signed-in sites. Omit it from `ASIDE_COCKPIT_TOOLS` to prevent new tasks, and set `ASIDE_COCKPIT_SESSION_SCOPE=owned` with a dedicated state directory to isolate a bridge to its own sessions. Reserve `full-access` for trusted clients.
- HTTP: Both the CLI and `startHttp` validate `Host` and `Origin` headers (failing closed when `ASIDE_COCKPIT_ALLOWED_HOSTS` is empty) and require authentication (`ASIDE_COCKPIT_SECRET` >= 32 chars) unless you pass `--no-auth` on loopback. OAuth 2.1 requires `ASIDE_COCKPIT_SECRET` for consent. Never put secrets in URLs.
- Memory and tools: `memory_search` and `memory_read` stay off by default. When enabled, `ASIDE_COCKPIT_MEMORY_DENY` blocks sensitive paths using exact token matching (for example, `tax` blocks `tax-2026.md` and `tax/notes.md`, but not `taxes.md`) and drops pathless search hits. Restricting `ASIDE_COCKPIT_TOOLS` limits callable tools, not session ownership; pair it with `ASIDE_COCKPIT_SESSION_SCOPE=owned` to scope sessions.
- Session data: `inflight.json` stores run metadata, SHA-256 prompt hashes, and sanitized error messages/codes, never raw prompts or answers. Aside manages its own session history separately.

See [SECURITY.md](./SECURITY.md) for proxy headers, child process settings, OAuth 2.1, and private vulnerability reporting.

## Tools

The server defines nine tools. Memory access is off by default. Use `ASIDE_COCKPIT_TOOLS` to expose a smaller set.

| Tool | What it does |
| --- | --- |
| `exec` | Run the browser agent on logged-in sites or continue a session (`queue`, `steer`, `resume`, optional `profile_id`, 20s default timeout, 45s per-call CLI hard cap, SHA-256 and strict `idempotency_key` deduplication). |
| `browser_profiles` | List browser profiles on the configured host; pass a `profile_id` to `exec` to select one. |
| `session_list` | List running and recent sessions ordered by last activity. |
| `session_inspect` | Inspect status, latest answer (paged at 16,000 chars by default via `offset`/`max_chars`), error, and queue counts; long-polls up to `wait_sec` (default `12`, maximum `25`, `0` for immediate) when `running`. |
| `session_stop` | Stop a running session. |
| `memory_search` | Search Aside user memory notes (1 to 3 OR-ed queries). |
| `memory_read` | Read a memory note by path from `memory_search`; supports `offset`/`limit` for large notes. |
| `history_search` | Recall captured desktop and browser activity. |
| `history_read` | Read captured activity and summaries by id. |

## How It Works

```text
MCP client ──► aside-cockpit (HTTP / stdio) ──► aside CLI (exec / session / memory / history)
                     │
                     └──► optional extensions: onDone hook · slots (e.g. Poke)
```

Typical call flow:

```jsonc
// 1. Start a browser task (returns within timeout_sec, default 20s)
exec({ "prompt": "Check current billing status on example.com", "idempotency_key": "billing-check-1" })

// 2. If still running at the cutoff, exec returns status="running" instead of timing out
{ "status": "running", "session_id": "sess_...", "poll_after_sec": 15, "next": "Call session_inspect(session_id) after waiting; do not re-run exec for this task." }

// 3. Follow up with session_inspect (long-polls up to wait_sec, default 12s; pages answers over 16,000 chars)
session_inspect({ "session_id": "sess_...", "offset": 0, "max_chars": 16000 })
```

## Design Boundaries & Limitations

- No hidden steering: The core sends no client instructions; it only adds time limits, retry handling, and session controls on top of the CLI.
- Strict schemas: The nine core tools reject unknown arguments (`additionalProperties: false`). For calls rejected before a tool runs, HTTP logs the tool name, argument keys, and sanitized error metadata, not argument values.
- Single host: One `ASIDE_COCKPIT_HOST` per process (default `local`); multi-host failover is out of scope.
- Polling, timeouts, and concurrency: `timeout_sec` (default `20`, max `45`) caps each individual `aside exec` or `session resume` CLI call; continuing an existing `session_id` performs a pre-call `session inspect` (up to `15s`) and may fall back to `queue`/`steer` (up to `15s`), so total multi-step request latency can exceed `45s`. `onDone` detects completed background sessions every `ASIDE_COCKPIT_WATCH_MS` (default `10000` ms), while polling-only HTTP and `stdio` still reconcile terminal states on `session_inspect` and prune stale records automatically. HTTP caps total inflight requests (`maxInflight` defaults to `16`), without a separate per-tool `exec` cap. An `idempotency_key` deduplicates new `exec` starts only. Calls with a `session_id` go directly to `queue`, `steer`, or `resume`.

## Layout

Ten flat single-word modules under `src/`:

`aside`, `cli`, `config`, `http`, `inflight`, `log`, `parse`, `run`, `server`, `stdio`.

## Reference

<details>
<summary>Extensions (library API: onDone, slots, promptPrefix)</summary>

Import the package as a library to extend the core without modifying it:

1. `onDone` hook: Pass to `createAside` and `startHttp`. Fires on synchronous completion (`backgrounded: false`) and background sweep completion (`backgrounded: true`). Return `false` to keep a background entry pending for retry.
2. `slots` (`tools`, `instructions`, `events`): Pass to `createServer`, `startHttp`, and `startStdio` to append custom MCP tools, extra server instructions, or an opt-in `events` handler (`list`, `subscribe`, `unsubscribe`) for MCP Events webhooks.
3. `promptPrefix` option: Pass to `createAside` (or `runCli` `CliDeps`) to prepend a client source tag such as `[poke]` to inbound `exec` prompts.

```js
import { createAside } from 'aside-cockpit/aside';
import { loadConfig } from 'aside-cockpit/config';
import { startHttp } from 'aside-cockpit/http';
import { Inflight } from 'aside-cockpit/inflight';
import { createLog } from 'aside-cockpit/log';
import { createRunner } from 'aside-cockpit/run';

const config = loadConfig(process.env, { port: 2040, permission: 'guard', noAuth: false });
if (config.secret.length < 32) {
  throw new Error('Set ASIDE_COCKPIT_SECRET (>= 32 chars)');
}
const logger = createLog({ logPath: config.logPath });
const inflight = new Inflight(config.inflightPath);
const onDone = async (event) => {
  if (event.backgrounded) console.error('completed:', event.session_id, event.status);
};
const core = createAside({ config, runner: createRunner(process.env), inflight, logger, onDone });

await startHttp({ core, config, inflight, logger, onDone, slots: { tools: [], instructions: '' } });
```

</details>

<details>
<summary>Environment variables (ASIDE_COCKPIT_*)</summary>

The CLI reads these settings at startup:

| Variable | Default | Purpose |
| --- | --- | --- |
| `ASIDE_COCKPIT_PERMISSION` | `guard` | Aside execution permission (`guard` or `full-access`) |
| `ASIDE_COCKPIT_HOST` | `local` | Target Aside host id or `local` |
| `ASIDE_COCKPIT_ACCOUNT`, `ASIDE_COCKPIT_PROFILE` | unset | Default Aside account and browser profile id |
| `ASIDE_COCKPIT_MODEL`, `ASIDE_COCKPIT_EFFORT`, `ASIDE_COCKPIT_SPEED` | unset | Optional model, effort (e.g. `high`, `ultrabrowse`), and speed (`default`, `fast`, `ultrafast`) overrides for `exec` |
| `ASIDE_COCKPIT_INCOGNITO` | `false` | Set to `true` to pass `--incognito` to `aside exec` (private incognito browser window) |
| `ASIDE_COCKPIT_TIMEOUT_SEC`, `ASIDE_COCKPIT_MAX_TIMEOUT_SEC` | `20`, `45` | Per-call sync wait before backgrounding and hard cap (max `45`s per CLI exec/resume call; multi-step `session_id` inspect + resume/queue can take longer) |
| `ASIDE_COCKPIT_PORT`, `ASIDE_COCKPIT_BIND` | `2040`, `127.0.0.1` | HTTP server listen port and bind address |
| `ASIDE_COCKPIT_PATH` | `/mcp` | HTTP MCP endpoint path (optional reverse-proxy path; never pass secrets in URL paths) |
| `ASIDE_COCKPIT_SECRET`, `ASIDE_COCKPIT_NO_AUTH` | unset, `false` | Bearer token (>= 32 chars) or isolated loopback-only `--no-auth` (never expose behind tunnels) |
| `ASIDE_COCKPIT_OAUTH_ISSUER` | unset | Opt-in OAuth 2.1 issuer URL (`https://...` or loopback `http://...`); requires `ASIDE_COCKPIT_SECRET`, enables discovery, DCR, and PKCE `S256` |
| `ASIDE_COCKPIT_OAUTH_RESOURCE` | `<issuer><mcpPath>` | Optional OAuth 2.1 protected resource identifier override |
| `ASIDE_COCKPIT_OAUTH_STATE_PATH` | `<stateDir>/oauth.json` | Persistence path (`0600`) for registered OAuth clients and SHA-256 token hashes |
| `ASIDE_COCKPIT_ALLOWED_HOSTS` | `127.0.0.1,localhost` | Comma-separated allowed `Host` and `Origin` hostnames (fails closed if empty) |
| `ASIDE_COCKPIT_ALLOW_MEMORY` | `false` | Set to `true` to enable `memory_search` and `memory_read` |
| `ASIDE_COCKPIT_MEMORY_DENY` | `credentials,password,secret,token,tax,bank,iban,passport,visa,billing,invoice,payroll,finance` | Sensitive keywords blocked from `memory_search` and `memory_read` using exact token matching (e.g. `taxes` does not match `tax`; pathless search hits are dropped while active; set `none` to clear) |
| `ASIDE_COCKPIT_TOOLS` | unset | Optional comma-separated MCP tool allowlist; fails closed if empty or unknown (restricts tools only, not session ownership) |
| `ASIDE_COCKPIT_SESSION_SCOPE` | `unrestricted` | Set to `owned` to restrict session inspection, listing, resume, and stop to sessions created by this bridge (`session-owners.json`). Use a dedicated `ASIDE_COCKPIT_STATE_DIR` per bridge. |
| `ASIDE_COCKPIT_AGENT` | unset | Optional caller app passed to `aside exec --agent` (e.g. `claude-code`, `chatgpt`, `grok-bot`, `muse`, `antigravity`, `hermes`, `other`) |
| `ASIDE_COCKPIT_PROMPT_PREFIX` | unset | Optional tag prepended to inbound `exec` prompts (e.g. `[muse]`) |
| `ASIDE_COCKPIT_WATCH_MS` | `10000` | Background sweep polling interval in milliseconds |
| `ASIDE_COCKPIT_ASIDE_BIN` | `~/.local/bin/aside` if present, otherwise `aside` on `PATH` | Path to the `aside` CLI binary |
| `ASIDE_COCKPIT_STATE_DIR` | `~/.local/state/aside-cockpit` | Base state directory |
| `ASIDE_COCKPIT_LOG_PATH`, `ASIDE_COCKPIT_ALERTS_PATH`, `ASIDE_COCKPIT_INFLIGHT_PATH` | inside state dir | JSONL logs, alert log, and `inflight.json` paths |

</details>

## Scope & Lifespan

`aside-cockpit` is an unofficial, self-hosted personal bridge built strictly on top of the supported `aside` CLI for remote MCP clients (`2025-11-25`) that cannot spawn local `stdio` processes.

It is intended strictly for your own machine and your own Aside plan/account, not for providing hosted multi-user access and not as a replacement for Aside's official Remote Control relay.

The three items below are this project's own retirement criteria (not a statement of the Aside team's roadmap):

1. Long-running calls: native async task handles and polling (the direction of MCP `2026-07-28` `io.modelcontextprotocol/tasks`).
2. Authenticated remote MCP with caller identity: official remote MCP or SDK support with per-request caller attribution (`io.modelcontextprotocol/clientInfo` / `--agent`).
3. Least-privilege memory access: scoped read access on `aside mcp --memory`.

## Related

- [aside-routines](https://github.com/shinnamu/aside-routines): Unofficial Slack Socket Mode app for Aside Browser routines with mobile-sized channel cards, owner-locked button replies, and a read-only App Home list.
- [aside-background-jobs](https://github.com/hdob-macko/aside-background-jobs): Multi-host background job service over a Unix socket that wraps official `aside mcp` (keeping `repl` and upstream tools) with signed outbox webhooks.
- [Glama MCP Server Listing](https://glama.ai/mcp/servers/shinnamu/aside-cockpit): Directory listing, tool index, and quality score for `aside-cockpit`.

## License

[MIT](LICENSE). Third-party product names and icons belong to their respective owners.

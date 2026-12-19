# aside-cockpit

I built `aside-cockpit` because a browser task can take longer than an MCP client will wait. Retrying the request used to start a second session. Now the client gets a session ID and can come back for the answer.

```text
exec                 → running + session_id
session_inspect      → answer, or a time to check again
```

Run the server over Streamable HTTP for a remote client or over stdio on the same machine. [Choose a client](#clients) or [see the nine tools](#tools).

This is an unofficial project, not an Aside product. The public distribution contains ten JavaScript core modules and three runtime dependencies, exported from a tested TypeScript project. No build step is required.

## Quick Start

Requires Node.js 22 or newer and the `aside` CLI installed on the host machine (macOS, Windows, or Linux).

```bash
git clone https://github.com/shinnamu/aside-cockpit.git
cd aside-cockpit
npm install
```

### Streamable HTTP (remote MCP clients)

HTTP binds to `127.0.0.1:2040` and requires a Bearer token of at least 32 characters (`ASIDE_COCKPIT_SECRET`) unless you pass `--no-auth` for isolated loopback-only local testing (never with tunnels or non-loopback `--bind`).

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
node bin/aside-cockpit serve --port 2040
```

Send MCP JSON-RPC requests to `POST /mcp` (or `ASIDE_COCKPIT_PATH`, default `/mcp`) with `Authorization: Bearer <secret>`, or enable built-in MCP OAuth 2.1 (PKCE `S256` + RFC 7591 DCR + RFC 9728 / RFC 8414 discovery) by setting `ASIDE_COCKPIT_OAUTH_ISSUER`. Check liveness locally at `GET /health` (proxied requests with `Tailscale-Funnel-Request` or `X-Forwarded-For` automatically receive `404`). To expose the server to a remote client, place it behind Tailscale Funnel or a TLS reverse proxy and add the public hostname to `ASIDE_COCKPIT_ALLOWED_HOSTS`.

When a client includes `_meta.progressToken` on `exec`, HTTP streams live `notifications/progress` updates from the Aside CLI over Server-Sent Events (`text/event-stream`) before delivering the final result; standard calls without a progress token use regular single-shot MCP responses.

### Stdio (local MCP clients)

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

| Icon | Client | How it connects | Guide |
| :---: | --- | --- | --- |
| <img src="https://poke.com/icons/poke-192.png" width="16" height="16" align="top" alt="Poke" /> | **Poke** | Get a message when a task finishes, or ask Poke for a silent reply. | [Setup](./integrations/poke/README.md) · [Routine](./integrations/poke/routine.md) · [Recipe](https://poke.com/r/0Yh5f2YWSIr) |
| <img src="https://muse.ai/images/favicon/app-squiggle.svg" width="16" height="16" align="top" alt="Muse" /> | **Muse** | Use the same session ID to check a running task. Muse polls for the result. | [Setup](./clients/muse/README.md) |
| <img src="https://pally.com/brand/app-icon.png?v=2" width="16" height="16" align="top" alt="Pally" /> | **Pally** | Connect Pally to Aside. Use the CLI to send a request in the other direction. | [Setup](./clients/pally/README.md) · [CLI](./integrations/pally/README.md) |
| <img src="https://chatgpt.com/cdn/assets/startup-v2/optimized/assets/favicon-180x180.9e0103ce69.png" width="16" height="16" align="top" alt="ChatGPT" /> | **ChatGPT** | Add the server with OAuth. Check separately whether Dot can use its tools. | [Setup](./clients/chatgpt/README.md) |
| <img src="https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/c129d018a-BAS7lup1.png" width="16" height="16" align="top" alt="Claude" /> | **Claude** | Use OAuth for a remote connector or start a local server over stdio. | [Setup](./clients/claude/README.md) |

The standard server waits 20 seconds for a task by default. If it returns `running`, keep the session ID and follow `poll_after_sec`. Only the Poke extension in this list sends a completion message. [See the request sequence](#how-it-works).

## Safety Defaults

- Permission defaults to `guard` (`ASIDE_COCKPIT_PERMISSION=guard`). This is not a read-only mode. Omit `exec` if the client must not start tasks. Reserve `full-access` for trusted remote clients.
- `exec` sets `openWorldHint: true` and `destructiveHint: true` because Aside acts on logged-in external sites.
- HTTP rejects missing or wrong Bearer tokens in the `Authorization` header (secrets are never accepted in URL paths), serves MCP only on `ASIDE_COCKPIT_PATH` (default `/mcp`), checks `Host` against `ASIDE_COCKPIT_ALLOWED_HOSTS`, caps request bodies at 256 KB, and returns `404` on `/health` when `Tailscale-Funnel-Request` or `X-Forwarded-For` headers are present.
- Opt-in OAuth 2.1 (`ASIDE_COCKPIT_OAUTH_ISSUER`) requires `ASIDE_COCKPIT_SECRET` (>= 32 chars) for consent approval with rate-limited constant-time verification, enforces PKCE `S256` and strict HTTPS/loopback redirect URI validation, issues single-use 120s authorization codes with refresh token rotation, and persists only SHA-256 hashes of client secrets and tokens at mode `0600`.
- Child `aside` processes automatically strip `ASIDE_COCKPIT_*_{SECRET,TOKEN,KEY}` environment variables before spawning.
- Memory tools (`memory_search`, `memory_read`) are disabled by default (`ASIDE_COCKPIT_ALLOW_MEMORY=false`). When opted in with `ASIDE_COCKPIT_ALLOW_MEMORY=true`, `ASIDE_COCKPIT_MEMORY_DENY` defaults to a sensitive-keyword denylist (`credentials,password,secret,token,tax,bank,iban,passport,visa,billing,invoice,payroll,finance`; set `ASIDE_COCKPIT_MEMORY_DENY=none` to clear) that strips matching paths from `memory_search` and rejects `memory_read` with `access_denied` before reading disk.
- Tool registration can be scoped further with `ASIDE_COCKPIT_TOOLS` (comma-separated allowlist, e.g. `memory_search,memory_read`), completely omitting unlisted tools from MCP `tools/list` and `tools/call` and failing closed on empty or unknown names.
- `inflight.json` stores run metadata and prompt hashes, not raw prompts or answers. Aside manages its own session history separately.
- `--no-auth` is rejected unless `--bind` is a loopback address (`127.0.0.1`, `localhost`, `::1`, `[::1]`) and is strictly for isolated localhost testing without tunnels. Rotate `ASIDE_COCKPIT_SECRET` by restarting the server with a new 32+ character token.

## Tools

The server defines nine tools. Memory access is off by default. Use `ASIDE_COCKPIT_TOOLS` to expose a smaller set.

| Tool | What it does |
| --- | --- |
| `exec` | Run the browser agent on logged-in sites or continue a session (`queue`, `steer`, `resume`, optional `profile_id`, 20s default timeout, 45s hard cutoff, SHA-256 and strict `idempotency_key` deduplication). |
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

## Design Boundaries

- **Client instructions**: The core sends no steering instructions. It adds time limits, retry handling and session controls to the CLI workflow.
- **Long-poll inspect and paged answers**: Deduplicated 12s default long-poll (`wait_sec` 0..25), `poll_after_sec`/`next` hints on running sessions, and 16,000-char answer pagination (`offset`/`max_chars`).
- **Strict schemas and sanitized diagnostics**: `additionalProperties: false` across all tools with `tool_rejected` logging (`tool` and `argKeys` only, never values).

## Limitations

- One configured `ASIDE_COCKPIT_HOST` per server process (default `local`); multi-host failover is out of scope.
- Background completion hooks (`onDone`) detect finished sessions by polling every `ASIDE_COCKPIT_WATCH_MS` (default `10000` ms).
- `idempotency_key` deduplicates new `exec` starts; follow-up calls with an existing `session_id` route directly to `queue`, `steer`, or `resume`.
- HTTP caps concurrent requests (`maxInflight` defaults to `16`), without a separate per-tool concurrent `exec` limit.

## Layout

Ten flat single-word modules under `src/`:

`aside`, `cli`, `config`, `http`, `inflight`, `log`, `parse`, `run`, `server`, `stdio`.

## Extensions

Import the package as a library to extend the core without modifying it:

1. **`onDone` hook**: Pass to `createAside` and `startHttp`. Fires on synchronous completion (`backgrounded: false`) and background sweep completion (`backgrounded: true`). Return `false` to keep a background entry pending for retry.
2. **`slots` (`tools`, `instructions`)**: Pass to `createServer`, `startHttp`, and `startStdio` to append custom MCP tools and extra server instructions.
3. **`promptPrefix` option**: Pass to `createAside` (or `runCli` `CliDeps`) to prepend a client source tag such as `[poke]` to inbound `exec` prompts.

```js
import { createAside } from 'aside-cockpit/aside';
import { loadConfig } from 'aside-cockpit/config';
import { startHttp } from 'aside-cockpit/http';
import { Inflight } from 'aside-cockpit/inflight';
import { createLog } from 'aside-cockpit/log';
import { createRunner } from 'aside-cockpit/run';

const config = loadConfig(process.env, { port: 2040, permission: 'guard' });
const logger = createLog({ logPath: config.logPath });
const inflight = new Inflight(config.inflightPath);
const onDone = async (event) => {
  if (event.backgrounded) console.error('completed:', event.session_id, event.status);
};
const core = createAside({ config, runner: createRunner(process.env), inflight, logger, onDone });

await startHttp({ core, config, inflight, logger, onDone, slots: { tools: [], instructions: '' } });
```

## Environment Variables (`ASIDE_COCKPIT_*`)

Read at the `cli` boundary:

| Variable | Default | Purpose |
| --- | --- | --- |
| `ASIDE_COCKPIT_PERMISSION` | `guard` | Aside execution permission (`guard` or `full-access`) |
| `ASIDE_COCKPIT_HOST` | `local` | Target Aside host id or `local` |
| `ASIDE_COCKPIT_ACCOUNT`, `ASIDE_COCKPIT_PROFILE` | unset | Default Aside account and browser profile id |
| `ASIDE_COCKPIT_MODEL`, `ASIDE_COCKPIT_EFFORT` | unset | Optional model and effort overrides for `exec` |
| `ASIDE_COCKPIT_TIMEOUT_SEC`, `ASIDE_COCKPIT_MAX_TIMEOUT_SEC` | `20`, `45` | Sync wait before backgrounding and hard cap (max `45`) |
| `ASIDE_COCKPIT_PORT`, `ASIDE_COCKPIT_BIND` | `2040`, `127.0.0.1` | HTTP server listen port and bind address |
| `ASIDE_COCKPIT_PATH` | `/mcp` | HTTP MCP endpoint path (optional custom reverse-proxy path; never pass secrets in URL paths) |
| `ASIDE_COCKPIT_SECRET`, `ASIDE_COCKPIT_NO_AUTH` | unset, `false` | Bearer token (>= 32 chars) or isolated loopback-only `--no-auth` (no tunnels) |
| `ASIDE_COCKPIT_OAUTH_ISSUER` | unset | Opt-in OAuth 2.1 issuer URL (`https://...` or loopback `http://...`); enables RFC 9728 / RFC 8414 discovery, RFC 7591 DCR, and PKCE `S256` endpoints |
| `ASIDE_COCKPIT_OAUTH_RESOURCE` | `<issuer><mcpPath>` | Optional OAuth 2.1 protected resource identifier override when `ASIDE_COCKPIT_OAUTH_ISSUER` is set |
| `ASIDE_COCKPIT_OAUTH_STATE_PATH` | `<stateDir>/oauth.json` | Persistence path (`0600`) for registered OAuth clients and SHA-256 token hashes |
| `ASIDE_COCKPIT_ALLOWED_HOSTS` | `127.0.0.1,localhost` | Comma-separated allowed `Host` headers |
| `ASIDE_COCKPIT_ALLOW_MEMORY` | `false` | Set to `true` to enable `memory_search` and `memory_read` |
| `ASIDE_COCKPIT_MEMORY_DENY` | `credentials,password,secret,token,tax,bank,iban,passport,visa,billing,invoice,payroll,finance` | Comma-separated memory path prefixes/keywords blocked from `memory_search` and `memory_read` (set `none` to clear) |
| `ASIDE_COCKPIT_TOOLS` | unset | Optional comma-separated MCP tool allowlist; fails closed if empty or unknown (for example `memory_search,memory_read`) |
| `ASIDE_COCKPIT_AGENT` | unset | Optional caller app passed to `aside exec --agent` for sidebar source icons (for example `muse`, `hermes`, `other`) |
| `ASIDE_COCKPIT_PROMPT_PREFIX` | unset | Optional tag prepended to inbound `exec` prompts (for example `[muse]`) |
| `ASIDE_COCKPIT_WATCH_MS` | `10000` | Background sweep polling interval in milliseconds |
| `ASIDE_COCKPIT_ASIDE_BIN` | `~/.local/bin/aside` | Path to the `aside` CLI binary |
| `ASIDE_COCKPIT_STATE_DIR` | `~/.local/state/aside-cockpit` | Base state directory |
| `ASIDE_COCKPIT_LOG_PATH`, `ASIDE_COCKPIT_ALERTS_PATH`, `ASIDE_COCKPIT_INFLIGHT_PATH` | inside state dir | JSONL logs, alert log, and `inflight.json` paths |

## Scope & Lifespan

`aside-cockpit` is an unofficial, self-hosted personal bridge built strictly on top of the supported `aside` CLI for remote MCP clients (`2025-11-25`) that cannot spawn local `stdio` processes.

It is intended strictly for your own machine and your own Aside plan/account, not for providing hosted multi-user access and not as a replacement for Aside's official Remote Control relay.

The three items below are this project's own retirement criteria (not a statement of the Aside team's roadmap):

1. **Long-running calls**: native async task handles and polling (the direction of MCP `2026-07-28` `io.modelcontextprotocol/tasks`).
2. **Authenticated remote MCP with caller identity**: official remote MCP or SDK support with per-request caller attribution (`io.modelcontextprotocol/clientInfo` / `--agent`).
3. **Least-privilege memory access**: scoped read access on `aside mcp --memory`.

## Related

- **[aside-background-jobs](https://github.com/hdob-macko/aside-background-jobs)**: Multi-host background job service over a Unix socket that wraps official `aside mcp` (keeping `repl` and upstream tools) with signed outbox webhooks.

## License

MIT. Third-party product names and icons belong to their respective owners.

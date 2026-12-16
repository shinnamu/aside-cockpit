# aside-cockpit

Timeout-safe MCP server for long-running `aside` CLI tasks over Streamable HTTP (stateless MCP `2025-11-25`) and `stdio`.

> **Original problem:** Remote MCP clients cut off tool calls at 20 to 30 seconds while real browser tasks run longer, causing retries, duplicate sessions, or fallback to stale notes.  
> **Redefined problem:** Wrap the `aside` CLI over Streamable HTTP and `stdio`, keep official tool schemas untouched, and fix only what breaks remotely.  
> **Result:** `aside-cockpit`: 10 flat plain Node.js ESM modules (no build step, 3 runtime dependencies) that return before the cutoff and hand back responses telling the client what to call next.

```text
without:  exec -> 30s client timeout -> blind retry -> duplicate session
with:     exec -> { "status": "running", "next": "session_inspect" }
          session_inspect -> long-poll -> completed answer (16k pages)
```

Unofficial community package for the Aside CLI. Not affiliated with or endorsed by the Aside team. Published as a single-commit distribution exported from a tested TypeScript and `node --test` source tree (`@modelcontextprotocol/node`, `@modelcontextprotocol/server`, `zod`).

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
ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)" node bin/aside-cockpit serve --port 2040
```

Send MCP JSON-RPC requests to `POST /mcp` (or `ASIDE_COCKPIT_PATH`, default `/mcp`) with `Authorization: Bearer <secret>`. Check liveness locally at `GET /health`. To expose the server to a remote client, place only your configured MCP path (default `/mcp`) behind Tailscale Funnel or a TLS reverse proxy and add the public hostname to `ASIDE_COCKPIT_ALLOWED_HOSTS`.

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

Protocol extensions live under `integrations/`; direct core MCP client guides live under `clients/`:

| Client | Mode | What it adds | Links |
| --- | --- | --- | --- |
| <img src="https://poke.com/icons/poke-192.png" width="16" height="16" align="top" alt="Poke" />&nbsp;**Poke** | `Protocol extension` | Background `onDone` completion push (structured V2 JSON with optional `title`), inbound `[poke]` prompt prefix, silent `callback_reply` tool, `push`/`ask` CLI, Aside user skill, and optional self-check routine template | [Guide](./integrations/poke/README.md) · [Routine](./integrations/poke/routine.md) · [Aside Browser Recipe](https://poke.com/r/0Yh5f2YWSIr) |
| <img src="https://muse.ai/images/favicon/app-squiggle.svg" width="16" height="16" align="top" alt="Muse" />&nbsp;**Muse** | `Native MCP` | Zero adapter code; core Streamable HTTP `/mcp` with inbound `[muse]` prompt prefix, `guard` default, and opt-in `ASIDE_COCKPIT_ALLOW_MEMORY=true` with default `ASIDE_COCKPIT_MEMORY_DENY` denylist (`muse.ai` Custom Connector + `muse-code` native `streamable_http`) | [Guide](./clients/muse/README.md) |

Quick local test with Poke (see [`integrations/poke/README.md`](./integrations/poke/README.md) for always-on Tailscale Funnel setup; `--no-auth` is strictly for isolated localhost testing without tunnels):

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
POKE_API_KEY="your-v2-key" node integrations/poke/serve.js --port 2040
npx poke@latest tunnel http://127.0.0.1:2040/mcp -n "Aside Cockpit"
```

Quick start with Muse (see [`clients/muse/README.md`](./clients/muse/README.md) for `/mcp`-only Tailscale Funnel exposure and `muse-code` setup):

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
export ASIDE_COCKPIT_AGENT="muse"
export ASIDE_COCKPIT_PROMPT_PREFIX="[muse]"
node bin/aside-cockpit serve --port 2040
```

## Safety Defaults

- Permission defaults to `guard` (`ASIDE_COCKPIT_PERMISSION=guard`). Reserve `full-access` for trusted remote clients.
- `exec` sets `openWorldHint: true` and `destructiveHint: true` because Aside acts on logged-in external sites.
- HTTP rejects missing or wrong Bearer tokens in the `Authorization` header (secrets are never accepted in URL paths), serves MCP only on `ASIDE_COCKPIT_PATH` (default `/mcp`), checks `Host` against `ASIDE_COCKPIT_ALLOWED_HOSTS`, and caps request bodies at 256 KB. Expose only the configured MCP path (default `/mcp`) publicly behind a reverse proxy or Tailscale Funnel path so unauthenticated `/health` stays localhost-only.
- Child `aside` processes automatically strip `ASIDE_COCKPIT_*_{SECRET,TOKEN,KEY}` environment variables before spawning.
- Memory tools (`memory_search`, `memory_read`) are disabled by default (`ASIDE_COCKPIT_ALLOW_MEMORY=false`). When opted in with `ASIDE_COCKPIT_ALLOW_MEMORY=true`, `ASIDE_COCKPIT_MEMORY_DENY` defaults to a sensitive-keyword denylist (`credentials,password,secret,token,tax,bank,iban,passport,visa,billing,invoice,payroll,finance`; set `ASIDE_COCKPIT_MEMORY_DENY=none` to clear) that strips matching paths from `memory_search` and rejects `memory_read` with `access_denied` before reading disk.
- `inflight.json` stores only run/session metadata and SHA-256 prompt hashes; raw prompts and answers stay off disk.
- `--no-auth` is rejected unless `--bind` is a loopback address (`127.0.0.1`, `localhost`, `::1`, `[::1]`) and is strictly for isolated localhost testing without tunnels. Rotate `ASIDE_COCKPIT_SECRET` by restarting the server with a new 32+ character token.

## Tools

Nine core MCP tools matching official `aside mcp` and `aside mcp --memory` schemas, with zero core `initialize.instructions`:

| Tool | What it does |
| --- | --- |
| `exec` | Run the browser agent on logged-in sites or continue a session (`queue`, `steer`, `resume`, optional `profile_id`, 20s default timeout, 45s hard cutoff, SHA-256 and strict `idempotency_key` deduplication). |
| `browser_profiles` | List browser profiles on the configured host; pass a `profile_id` to `exec` to select one. |
| `session_list` | List running and recent sessions ordered by last activity. |
| `session_inspect` | Inspect status, latest answer (paged at 16,000 chars by default via `offset`/`max_chars`), error, and queue counts; long-polls up to `wait_sec` (default `12`, `0` for immediate) when `running`. |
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

- **Official 1:1 schemas, zero core instructions**: Matches official `aside mcp` and `aside mcp --memory` tool contracts without custom overrides, adding remote session controls (`exec` cutoff/idempotency, `session_*`) only where remote clients need them.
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
| `ASIDE_COCKPIT_ALLOWED_HOSTS` | `127.0.0.1,localhost` | Comma-separated allowed `Host` headers |
| `ASIDE_COCKPIT_ALLOW_MEMORY` | `false` | Set to `true` to enable `memory_search` and `memory_read` |
| `ASIDE_COCKPIT_MEMORY_DENY` | `credentials,password,secret,token,tax,bank,iban,passport,visa,billing,invoice,payroll,finance` | Comma-separated memory path prefixes/keywords blocked from `memory_search` and `memory_read` (set `none` to clear) |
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

# aside-cockpit

Remote session control plane for `aside` CLI over Streamable HTTP (stateless MCP `2025-11-25`) and `stdio`.

Remote MCP clients often cut off tool calls after 20 to 30 seconds while real browser tasks run longer, causing retries, duplicate sessions, or fallback to stale notes. `aside-cockpit` wraps the `aside` CLI so tasks return cleanly within the cutoff, keep running in the background, and hand back bounded, self-steering outputs.

Build-free ESM package with 10 flat modules and 3 runtime dependencies (`@modelcontextprotocol/node`, `@modelcontextprotocol/server`, `zod`). Published as a single-commit distribution exported from a tested TypeScript and `node --test` source tree.

Unofficial community package for the Aside CLI. Not affiliated with or endorsed by the Aside team.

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

## Tools

Nine core MCP tools matching official `aside mcp` and `aside mcp --memory` schemas, with zero core `initialize.instructions`:

| Tool | What it does |
| --- | --- |
| `exec` | Run or continue an Aside browser session (`queue`, `steer`, `resume`, optional `profile_id`, 20s default timeout, 45s hard cutoff, SHA-256 and strict `idempotency_key` deduplication). |
| `browser_profiles` | List browser profiles on the configured host; pass a `profile_id` to `exec` to select one. |
| `session_list` | List running and recent sessions ordered by last activity. |
| `session_inspect` | Inspect status, latest answer (paged at 16,000 chars by default via `offset`/`max_chars`), error, and queue counts; long-polls up to `wait_sec` (default `12`, `0` for immediate) when `running`. |
| `session_stop` | Stop a running session. |
| `memory_search` | Search Aside memory notes (1 to 3 OR-ed queries); returns `freshness: "saved_notes"`. |
| `memory_read` | Read one memory note by path; returns `freshness: "saved_notes"`. |
| `history_search` | Recall captured desktop and browser activity; returns `freshness: "saved_history"`. |
| `history_read` | Read captured activity and summaries by id; returns `freshness: "saved_history"`. |

## Quick Start

Requires Node.js 22 or newer and the `aside` CLI installed on the host machine (macOS, Windows, or Linux).

```bash
git clone https://github.com/shinnamu/aside-cockpit.git
cd aside-cockpit
npm install
```

### Streamable HTTP (remote MCP clients)

HTTP binds to `127.0.0.1:2040` and requires a Bearer token of at least 32 characters (`ASIDE_COCKPIT_SECRET`) unless you pass `--no-auth` for local testing.

```bash
ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)" node bin/aside-cockpit serve --port 2040
```

Send MCP JSON-RPC requests to `POST /mcp` with `Authorization: Bearer <secret>`. Check liveness at `GET /health`. To expose the server to a remote client, place it behind Tailscale Funnel or a TLS reverse proxy and add the public hostname to `ASIDE_COCKPIT_ALLOWED_HOSTS`.

When a client includes `_meta.progressToken` on `exec`, HTTP streams live `notifications/progress` updates from the Aside CLI over Server-Sent Events (`text/event-stream`) before delivering the final result (`2026-07-28` calls without a progress token stay plain JSON).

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

## Integrations

| Client | What it adds | Links |
| --- | --- | --- |
| <img src="https://poke.com/icons/poke-192.png" width="16" height="16" alt="Poke" /> **Poke** | Background `onDone` completion push (structured V2 JSON with optional `title`), inbound `[poke]` prompt prefix, silent `callback_reply` tool, `push`/`ask` CLI, Aside user skill, and optional self-check routine template | [Guide](./integrations/poke/README.md) · [Routine](./integrations/poke/routine.md) · [Aside Browser Recipe](https://poke.com/r/0Yh5f2YWSIr) |

Quick local test with Poke (see [`integrations/poke/README.md`](./integrations/poke/README.md) for always-on Tailscale Funnel setup):

```bash
POKE_API_KEY="your-v2-key" node integrations/poke/serve.js --no-auth --port 2040
npx poke@latest tunnel http://127.0.0.1:2040/mcp -n "Aside Cockpit"
```

## Why This Design

- **Self-steering payloads, zero core instructions**: Several MCP hosts ignore server `initialize.instructions` or defer tool descriptions until lookup. Core omits `instructions` (matching `aside mcp` default mode) and returns operational cues directly in tool payloads: `freshness` and `note` on memory/history reads, and `poll_after_sec` and `next` on running sessions.
- **Long-poll inspect and bounded paging**: When `session_inspect` hits a `running` session, it deduplicates concurrent waiters and long-polls up to `wait_sec` (default `12`, `0` for immediate) so rapid poll loops settle on the live answer instead of burning turns. Answers over 16,000 characters truncate cleanly with `answer_total_chars` and `next_offset` (`max_chars` 500 to 64,000) so clients do not drop oversized payloads.
- **Strict schemas with copyable recovery hints**: Every tool enforces `additionalProperties: false` so wrong parameter names never silently fall back to unfiltered reads. Validation errors append a minimal copyable JSON `Example: {...}` hint and log sanitized `tool_rejected` diagnostics (`tool` and `argKeys` only, never values).

## Safety Defaults

- Permission defaults to `guard` (`ASIDE_COCKPIT_PERMISSION=guard`). Reserve `full-access` for trusted remote clients.
- `exec` sets `openWorldHint: true` and `destructiveHint: true` because Aside acts on logged-in external sites.
- HTTP rejects missing or wrong Bearer tokens, checks `Host` against `ASIDE_COCKPIT_ALLOWED_HOSTS`, and caps request bodies at 256 KB.
- `inflight.json` stores only run/session metadata and SHA-256 prompt hashes; raw prompts and answers stay off disk.
- Never combine `--no-auth` with a non-loopback bind. Rotate `ASIDE_COCKPIT_SECRET` by restarting the server with a new 32+ character token.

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
| `ASIDE_COCKPIT_SECRET`, `ASIDE_COCKPIT_NO_AUTH` | unset, `false` | Bearer token (>= 32 chars) or local-only `--no-auth` |
| `ASIDE_COCKPIT_ALLOWED_HOSTS` | `127.0.0.1,localhost` | Comma-separated allowed `Host` headers |
| `ASIDE_COCKPIT_WATCH_MS` | `10000` | Background sweep polling interval in milliseconds |
| `ASIDE_COCKPIT_ASIDE_BIN` | `~/.local/bin/aside` | Path to the `aside` CLI binary |
| `ASIDE_COCKPIT_STATE_DIR` | `~/.local/state/aside-cockpit` | Base state directory |
| `ASIDE_COCKPIT_LOG_PATH`, `ASIDE_COCKPIT_ALERTS_PATH`, `ASIDE_COCKPIT_INFLIGHT_PATH` | inside state dir | JSONL logs, alert log, and `inflight.json` paths |

## Related

- **[aside-background-jobs](https://github.com/hdob-macko/aside-background-jobs)**: Multi-host background job service over a Unix socket that wraps official `aside mcp` (keeping `repl` and upstream tools) with signed outbox webhooks.

## License

MIT. Third-party product names and icons belong to their respective owners.

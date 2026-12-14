# aside-cockpit

Remote session control plane for `aside` CLI over Streamable HTTP (stateless MCP `2025-11-25`) and `stdio`.

Build-free ESM package with 3 runtime dependencies (`@modelcontextprotocol/node`, `@modelcontextprotocol/server`, `zod`). Published as a single-commit distribution exported from a TypeScript and `node --test` source tree.

Unofficial community package for the Aside CLI. Not affiliated with or endorsed by the Aside team.

## Tools

Nine core MCP tools matching official `aside mcp` and `aside mcp --memory` descriptions with minimal 3-sentence server instructions:

- `exec`: Run or continue an Aside browser session (`queue`, `steer`, `resume`, optional `profile_id`, 20s default timeout, 45s hard cutoff, SHA-256 and strict `idempotency_key` in-flight deduplication).
- `browser_profiles`: List browser profiles on the configured host; pass a `profile_id` to `exec` to select one.
- `session_list`: List running and recent sessions ordered by last activity.
- `session_inspect`: Inspect status, latest answer, error, and queue counts.
- `session_stop`: Stop a running session.
- `memory_search`: Search Aside memory notes (1 to 3 OR-ed queries).
- `memory_read`: Read one memory note by path.
- `history_search`: Recall captured desktop and browser activity.
- `history_read`: Read captured activity and summaries by id.

## Requirements

- Node.js 22 or newer
- `aside` CLI installed on the host machine (macOS, Windows, or Linux)

## Install

```bash
git clone https://github.com/shinnamu/aside-cockpit.git
cd aside-cockpit
npm install
```

## Usage

### Stdio (local MCP clients)

```bash
node bin/aside-cockpit serve --stdio
```

MCP client configuration example:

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

### Streamable HTTP (remote MCP clients)

HTTP binds to `127.0.0.1:2040` and requires a Bearer token of at least 32 characters (`ASIDE_COCKPIT_SECRET`) unless you pass `--no-auth` for local testing.

```bash
ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)" node bin/aside-cockpit serve --port 2040
```

Send MCP JSON-RPC requests to `POST /mcp` with `Authorization: Bearer <secret>`. Check liveness at `GET /health`. To expose the server to a remote client, place it behind Tailscale Funnel or a TLS reverse proxy and add the public hostname to `ASIDE_COCKPIT_ALLOWED_HOSTS`.

When a client includes `_meta.progressToken` on `exec`, HTTP streams live `notifications/progress` updates from the Aside CLI over Server-Sent Events (`text/event-stream`) before delivering the final result (`2026-07-28` calls without a progress token stay plain JSON).

When an `exec` call hits the cutoff, it returns a `running` payload instead of timing out the HTTP connection. Follow up with `session_inspect` or an [`onDone` hook](#extensions):

```json
{
  "status": "running",
  "session_id": "sess_...",
  "outcome": "timed_out",
  "backgrounded": true,
  "timeout_sec": 20
}
```

### Inspect tools

```bash
node bin/aside-cockpit tools [--json]
```

## Safety Defaults

- Permission defaults to `guard` (`ASIDE_COCKPIT_PERMISSION=guard`). Reserve `full-access` for trusted remote clients.
- `exec` sets `openWorldHint: true` and `destructiveHint: true` because Aside acts on logged-in external sites.
- HTTP rejects missing or wrong Bearer tokens, checks `Host` against `ASIDE_COCKPIT_ALLOWED_HOSTS`, and caps request bodies at 256 KB.
- `inflight.json` stores only run/session metadata and SHA-256 prompt hashes; raw prompts and answers stay off disk.
- Never combine `--no-auth` with a non-loopback bind. Rotate `ASIDE_COCKPIT_SECRET` by restarting the server with a new 32+ character token.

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

## Integrations

- **Poke** ([`integrations/poke/`](./integrations/poke/README.md) · [Aside Browser Recipe](https://poke.com/r/0Yh5f2YWSIr)): Optional slot adding background completion push (`onDone`), silent `callback_reply`, a `push`/`ask` CLI, and an Aside user skill.

## Environment Variables (`ASIDE_COCKPIT_*`)

Read at the `cli` boundary:

- `ASIDE_COCKPIT_PERMISSION`: `guard` (default) or `full-access`
- `ASIDE_COCKPIT_MODEL`, `ASIDE_COCKPIT_EFFORT`, `ASIDE_COCKPIT_ACCOUNT`, `ASIDE_COCKPIT_PROFILE`, `ASIDE_COCKPIT_HOST`
- `ASIDE_COCKPIT_TIMEOUT_SEC` (default `20`), `ASIDE_COCKPIT_MAX_TIMEOUT_SEC` (default and hard max `45`)
- `ASIDE_COCKPIT_ASIDE_BIN`, `ASIDE_COCKPIT_STATE_DIR`, `ASIDE_COCKPIT_LOG_PATH`, `ASIDE_COCKPIT_ALERTS_PATH`, `ASIDE_COCKPIT_INFLIGHT_PATH`
- `ASIDE_COCKPIT_PORT` (default `2040`), `ASIDE_COCKPIT_BIND` (default `127.0.0.1`), `ASIDE_COCKPIT_SECRET`, `ASIDE_COCKPIT_NO_AUTH`, `ASIDE_COCKPIT_ALLOWED_HOSTS`
- `ASIDE_COCKPIT_WATCH_MS` (default `10000`)

## Related

- **[aside-background-jobs](https://github.com/hdob-macko/aside-background-jobs)**: Multi-host background job service over a Unix socket that wraps official `aside mcp` (keeping `repl` and upstream tools) with signed outbox webhooks.

## License

MIT

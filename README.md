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

This is an unofficial project, not an Aside product. The public distribution contains ten JavaScript core modules and three runtime dependencies, exported from a tested TypeScript project. No build step is required.

## Quick Start

Requires Node.js 22+ and the `aside` CLI on the host machine (macOS, Windows, or Linux).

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
| <img src="https://poke.com/icons/poke-192.png" width="16" height="16" align="top" alt="Poke" /> | Poke | Get a message when a task finishes, or ask Poke for a silent reply. | [Setup](./integrations/poke/README.md) · [Routine](./integrations/poke/routine.md) · [Recipe](https://poke.com/r/0Yh5f2YWSIr) |
| <img src="https://muse.ai/images/favicon/app-squiggle.svg" width="16" height="16" align="top" alt="Muse" /> | Muse | Use the same session ID to check a running task. Muse polls for the result. | [Setup](./clients/muse/README.md) |
| <img src="https://pally.com/brand/app-icon.png?v=2" width="16" height="16" align="top" alt="Pally" /> | Pally | Connect Pally to Aside. Use the CLI to send a request in the other direction. | [Setup](./clients/pally/README.md) · [CLI](./integrations/pally/README.md) |
| <img src="https://chatgpt.com/cdn/assets/startup-v2/optimized/assets/favicon-180x180.9e0103ce69.png" width="16" height="16" align="top" alt="ChatGPT" /> | ChatGPT | Add the server with OAuth. Check separately whether Dot can use its tools. | [Setup](./clients/chatgpt/README.md) |
| <img src="https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/c129d018a-BAS7lup1.png" width="16" height="16" align="top" alt="Claude" /> | Claude | Use OAuth for a remote connector or start a local server over stdio. | [Setup](./clients/claude/README.md) |

By default, the server waits up to 20 seconds for a task. If it returns `running`, keep the session ID and wait `poll_after_sec` seconds before checking again. Only the Poke extension in this list sends a completion message. [See the request sequence](#how-it-works).

## Safety Defaults

- Execution: `guard` is the default, not a read-only mode. `exec` can change data on signed-in sites. Omit it from `ASIDE_COCKPIT_TOOLS` to prevent new tasks. Reserve `full-access` for trusted clients.
- HTTP: The CLI checks `Host` and requires authentication by default. OAuth 2.1 still requires `ASIDE_COCKPIT_SECRET` for consent. Never put secrets in URLs.
- Memory and tools: `memory_search` and `memory_read` are disabled by default. When enabled, they filter sensitive paths by default. Use `ASIDE_COCKPIT_TOOLS` to limit which tools clients can call.
- Session data: `inflight.json` stores run metadata and prompt hashes, never raw prompts or answers. Aside manages its own session history separately.

See [SECURITY.md](./SECURITY.md) for proxy headers, child process settings, OAuth 2.1, and private vulnerability reporting.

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

## Design Boundaries & Limitations

- No hidden steering: The core sends no client instructions; it only adds time limits, retry handling, and session controls on top of the CLI.
- Strict schemas: The nine core tools reject unknown arguments (`additionalProperties: false`). For calls rejected before a tool runs, HTTP logs the tool name, argument keys, and sanitized error metadata, not argument values.
- Single host: One `ASIDE_COCKPIT_HOST` per process (default `local`); multi-host failover is out of scope.
- Polling and concurrency: `onDone` detects completed background sessions every `ASIDE_COCKPIT_WATCH_MS` (default `10000` ms). HTTP caps total inflight requests (`maxInflight` defaults to `16`), without a separate per-tool `exec` cap. An `idempotency_key` deduplicates new `exec` starts only. Calls with a `session_id` go directly to `queue`, `steer`, or `resume`.

## Layout

Ten flat single-word modules under `src/`:

`aside`, `cli`, `config`, `http`, `inflight`, `log`, `parse`, `run`, `server`, `stdio`.

## Reference

<details>
<summary>Extensions (library API: onDone, slots, promptPrefix)</summary>

Import the package as a library to extend the core without modifying it:

1. `onDone` hook: Pass to `createAside` and `startHttp`. Fires on synchronous completion (`backgrounded: false`) and background sweep completion (`backgrounded: true`). Return `false` to keep a background entry pending for retry.
2. `slots` (`tools`, `instructions`): Pass to `createServer`, `startHttp`, and `startStdio` to append custom MCP tools and extra server instructions.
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
| `ASIDE_COCKPIT_MODEL`, `ASIDE_COCKPIT_EFFORT` | unset | Optional model and effort overrides for `exec` |
| `ASIDE_COCKPIT_TIMEOUT_SEC`, `ASIDE_COCKPIT_MAX_TIMEOUT_SEC` | `20`, `45` | Sync wait before backgrounding and hard cap (max `45`) |
| `ASIDE_COCKPIT_PORT`, `ASIDE_COCKPIT_BIND` | `2040`, `127.0.0.1` | HTTP server listen port and bind address |
| `ASIDE_COCKPIT_PATH` | `/mcp` | HTTP MCP endpoint path (optional reverse-proxy path; never pass secrets in URL paths) |
| `ASIDE_COCKPIT_SECRET`, `ASIDE_COCKPIT_NO_AUTH` | unset, `false` | Bearer token (>= 32 chars) or isolated loopback-only `--no-auth` (never expose behind tunnels) |
| `ASIDE_COCKPIT_OAUTH_ISSUER` | unset | Opt-in OAuth 2.1 issuer URL (`https://...` or loopback `http://...`); requires `ASIDE_COCKPIT_SECRET`, enables discovery, DCR, and PKCE `S256` |
| `ASIDE_COCKPIT_OAUTH_RESOURCE` | `<issuer><mcpPath>` | Optional OAuth 2.1 protected resource identifier override |
| `ASIDE_COCKPIT_OAUTH_STATE_PATH` | `<stateDir>/oauth.json` | Persistence path (`0600`) for registered OAuth clients and SHA-256 token hashes |
| `ASIDE_COCKPIT_ALLOWED_HOSTS` | `127.0.0.1,localhost` | Comma-separated allowed `Host` headers |
| `ASIDE_COCKPIT_ALLOW_MEMORY` | `false` | Set to `true` to enable `memory_search` and `memory_read` |
| `ASIDE_COCKPIT_MEMORY_DENY` | `credentials,password,secret,token,tax,bank,iban,passport,visa,billing,invoice,payroll,finance` | Sensitive keywords blocked from `memory_search` and `memory_read` (set `none` to clear) |
| `ASIDE_COCKPIT_TOOLS` | unset | Optional comma-separated MCP tool allowlist; fails closed if empty or unknown |
| `ASIDE_COCKPIT_SESSION_SCOPE` | `unrestricted` | **Development builds only.** `owned` limits session access to sessions created by this bridge. Use a separate state directory per bridge. Builds without session scoping ignore this setting. |
| `ASIDE_COCKPIT_AGENT` | unset | Optional caller app passed to `aside exec --agent` (e.g. `muse`, `hermes`, `other`) |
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

- [aside-background-jobs](https://github.com/hdob-macko/aside-background-jobs): Multi-host background job service over a Unix socket that wraps official `aside mcp` (keeping `repl` and upstream tools) with signed outbox webhooks.

## License

[MIT](LICENSE). Third-party product names and icons belong to their respective owners.

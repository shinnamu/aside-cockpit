# Changelog

## 0.1.13

- Added `ASIDE_COCKPIT_SPEED` (`--speed`) and `ASIDE_COCKPIT_INCOGNITO` (`--incognito`) pass-through flags in `src/config.ts` and `src/aside.ts` for Aside CLI `2.26.1222+`, alongside documentation for `--effort ultrabrowse` and `--agent` values (`antigravity`, `grok-bot`).
- Audited all client surfaces against first-party docs: updated ChatGPT to web/desktop/mobile/Codex (added on web), added Claude mobile (iOS/Android), clarified official `aside mcp` (`--memory`, `--computer-use --app`, `--incognito`) as the default for same-machine local CLIs (Claude Code, Claude Desktop, Antigravity CLI, Codex CLI, Cursor), and listed Grok Bot alongside Grok.
- Switched `tools/publish/dish.ts` and `tools/publish/RECIPE.md` to cumulative commits (`--parent-repo`, pushing `main` without `--force`) so public Git history accumulates verifiable release commits from `0.1.13` onward.

## 0.1.12

- Shipped `ASIDE_COCKPIT_SESSION_SCOPE=owned` per-seat session ownership (`session-owners.json`), opt-in `slots.events` (`events/list`, `events/subscribe`, `events/unsubscribe`), and Pally `createPallyOnDone` completion push consistently across all release artifacts, and added `test/seat-ownership.test.ts` and `test/dot-events.test.ts` to `npm run test:unit`.
- Unified HTTP startup authentication invariants inside `startHttp` (`ASIDE_COCKPIT_SECRET` >= 32 chars required unless `--no-auth`, loopback-only `--no-auth`, OAuth issuer validation), made empty `allowedHosts` fail closed (`403`), and added MCP Streamable HTTP `Origin` header validation (`403` unless matched by `allowedHosts` or `oauthIssuer` origin).
- Restricted wildcard CORS (`Access-Control-Allow-Origin: *`) strictly to public OAuth discovery metadata (`/.well-known/*`), echoing allowed origins only on token/registration/MCP responses; hardened OAuth token-store eviction (purging expired tokens first and logging sanitized `oauth_tokens_evicted`) and refresh-token reuse detection (revoking the token family's refresh capability and logging `oauth_refresh_reuse_detected`).
- Reconciled active `inflight` records on `session_inspect` terminal states (`idle`, `completed`, `errored`, `stopped`) while keeping pending `onDone` delivery retries separate (`notify_pending`, bounded by the 6-hour background TTL), enabled stale/expired record cleanup for polling-only HTTP and `stdio`, recorded `unknown` without misleading `session_inspect` hints while preserving `idempotency_key` deduplication when `session_id` is absent, and stopped coercing unrecognized or bodyless error statuses to `completed` during background sweeps.
- Included unique per-run `run_id` values in Dot Events `task.completed` `eventId` derivation (and generated fresh `run_id` values on session resumes) so distinct runs in the same session emit distinct webhooks while retries dedupe, and stopped emitting synthetic `run_id` fallbacks as `session_id` lookup hints when `session_id` is absent.
- Replaced child process env denylist with a strict minimal allowlist in `src/run.ts` (preserving `extraEnv` for tests) and capped pending `stderr` line buffering; added shared `redactPublicOutput` secret/path redaction across tool errors, progress notifications, `inflight.json` `last_error`, deep log objects past depth 4, and Poke/Pally outbound summaries; dropped pathless `memory_search` hits whenever `ASIDE_COCKPIT_MEMORY_DENY` is active.
- Synced `README.md`, `README.ko.md`, `SECURITY.md`, `clients/*/README.md`, `integrations/*/README.md`, `server.json`, `package-lock.json`, and `tools/publish/RECIPE.md` (updated Gemini docs to Gemini app / Gemini Agent OAuth 2.1 plus Antigravity CLI `agy mcp`, added `aside-routines` under Related, documented exact-token `ASIDE_COCKPIT_MEMORY_DENY` matching, clarified per-call 45s timeout vs multi-step flows, and narrowed `inflight.json` storage wording).

## 0.1.11

- Added opt-in client-neutral MCP OAuth 2.1 (PKCE `S256`, RFC 7591 DCR, RFC 9728 Protected Resource Metadata, RFC 8414 / OIDC Authorization Server Metadata, consent approval gated by `ASIDE_COCKPIT_SECRET` with rate limiting, refresh token rotation, and `0600` SHA-256 hashed state persistence) to core `src/config.ts`, `src/http.ts`, and `src/cli.ts`, supporting both root and subpath proxy layouts.
- Added `/health` proxy header guard in `src/http.ts` returning `404` when `Tailscale-Funnel-Request` or `X-Forwarded-For` is present, and added `oauth` status to direct `/health` responses.
- Added optional `integrations/pally/` OAuth 2.1 MCP client (`pally.ts`, `cli.ts`, `README.md`, `./pally` export) with `login`, `send`, `check`, and `status` commands for `https://api.app.pally.com/mcp` (`message_pally`, `check_pally`).
- Added direct core MCP client guides under `clients/pally/README.md`, `clients/chatgpt/README.md`, and `clients/claude/README.md` (covering root and Tailscale Funnel subpath well-known discovery routes).
- Fixed two `integrations/poke/` dogfooding issues: `integrations/poke/serve.ts` now warns clearly when `POKE_API_KEY` is unset and prints `onDone=disabled` vs `onDone=enabled`, and `integrations/poke/cli.ts` usage/help strings now reference `node integrations/poke/cli.js`.

## 0.1.10

- Enforced loopback-only `--bind` (`127.0.0.1`, `localhost`, `::1`, `[::1]`) when `--no-auth` is enabled across `src/cli.ts`, `integrations/poke/serve.ts`, and `startHttp` in `src/http.ts` (`isLoopbackBind`), and removed `--no-auth` from `npx poke@latest tunnel` examples in `README.md` and `integrations/poke/README.md`.
- Switched memory tools to least-privilege defaults: `memory_search` and `memory_read` are disabled by default (`ASIDE_COCKPIT_ALLOW_MEMORY=false`) before invoking the runner, and `ASIDE_COCKPIT_MEMORY_DENY` defaults to `DEFAULT_MEMORY_DENY` when unset (`none` to clear).
- Removed implicit `/${config.secret}/mcp` URL paths from `src/http.ts` and added configurable `ASIDE_COCKPIT_PATH` (`config.mcpPath`, default `/mcp`) in `src/config.ts`.
- Upgraded `@modelcontextprotocol/server` (`2.5.0`), `@modelcontextprotocol/node` (`2.1.2`), `@modelcontextprotocol/client` (`2.5.0`), `zod` (`4.6.7`), and `@hono/node-server` (`2.1.13`) to resolve all 3 runtime `npm audit` advisories.
- Added `SECURITY.md` (included in `tools/publish/dish.ts`) and `## Scope & Lifespan` in `README.md`.

## 0.1.9

- Added optional `ASIDE_COCKPIT_AGENT` config (`config.agent`) in `src/config.ts` and `src/aside.ts` to forward `--agent <app>` to `aside exec` for Aside sidebar source icons, defaulting to `other` in `integrations/poke/serve.ts` and documented for `muse` in `clients/muse/README.md` and `README.md`.
- Refreshed `README.md` hero framing with a before/after transcript, unified the `Clients` table (`integrations/poke/` and `clients/muse/`), and aligned package/CLI summary copy.

## 0.1.8

- Stripped `ASIDE_COCKPIT_*_{SECRET,TOKEN,KEY}` environment variables from child `aside` processes in `src/run.ts` (`sanitizeChildEnv`) and removed `POKE_API_KEY` from the child runner environment in `integrations/poke/serve.ts`.
- Added opt-in server-side memory path filtering (`ASIDE_COCKPIT_MEMORY_DENY` / `memoryDenyPaths`) with relative/absolute path, token-boundary, and NFC/NFD normalization, stripping denied paths from `memory_search` and returning `access_denied` on `memory_read` before invoking `aside memory show`.
- Added generic `ASIDE_COCKPIT_PROMPT_PREFIX` support in `src/config.ts` and `src/cli.ts`, hardened empty `--port=` validation to exit `2`, and separated direct core MCP client guides (`clients/muse/README.md`) from protocol extensions (`integrations/poke/`) under a unified `Clients` section.

## 0.1.7

- Aligned the 6 shared core MCP tools (`exec`, `browser_profiles`, `memory_search`, `memory_read`, `history_search`, `history_read`) 1:1 with official `aside mcp` and `aside mcp --memory` schemas and descriptions, including 1-based `offset`/`limit` line paging on `memory_read`.
- Removed client-specific core bleed-ins (`TOOL_EXAMPLES` / `withValidationExample` Proxy and `freshness`/`note` fields on memory/history responses) while keeping remote session control extensions (`session_*`, 12s long-poll, 16,000-char answer paging, `poll_after_sec`/`next`, `tool_rejected` diagnostics, `onDone`, `slots`, `promptPrefix`).
- Updated `README.md`, `integrations/poke/README.md`, `integrations/poke/skill/SKILL.md`, and `integrations/poke/routine.md` (covering all 4 official Poke channels with honest verification status, explicit CLI paths, and evidence-gated RSI audit guardrails).

## 0.1.6

- Updated the `exec` tool description and `prompt` schema wording to describe a goal-driven Aside agent task (browser or local tools) rather than prescribing logged-in browser logins, preventing remote clients from overriding local headless tools.
- Added an optional cross-platform Poke self-check routine template (`integrations/poke/routine.md`) covering Apple Messages, WhatsApp Web, Telegram Web, and log-only `cockpit.jsonl` audits via silent `callback_reply`.

## 0.1.5

- Removed default core MCP `initialize.instructions` (matching `aside mcp` default mode; extensions still opt in via `slots.instructions`) and moved operational guidance into self-steering tool payloads (`freshness`/`note` on memory and history reads, `poll_after_sec`/`next` on running `exec` and `session_inspect` responses).
- Added bounded 16,000-character answer pagination (`max_chars` 500..64,000, `offset`, `answer_truncated`, `answer_total_chars`, `next_offset`) to `session_inspect` and synchronous `exec`/`resume` returns (keeping full answers for `onDone`), plus deduplicated abort-aware 12-second default long-polling (`wait_sec` 0..25) when `session_inspect` hits a `running` session.
- Added pre-handler `tool_rejected` diagnostics (`tool`, `argKeys`, sanitized `error`; no argument values logged) over HTTP JSON/SSE and stdio, and appended minimal copyable JSON `Example:` hints to strict schema validation errors via Standard Schema wrapping.
- Upgraded `integrations/poke/` completion pushes (`onDone`) to send structured Poke V2 JSON objects including optional `title`, `status`, `session_id`, `summary`, and `next_action` alongside the `[aside]`-prefixed `message`.

## 0.1.4

- Replaced 500-character normalized prompt prefix matching with full SHA-256 prompt hashing (`prompt_hash`), prevented distinct `idempotency_key` calls from falling back to prompt matching, and returned `idempotency_conflict` when the same key is reused for a different prompt or profile (credit to [aside-background-jobs](https://github.com/hdob-macko/aside-background-jobs) for catching the 500-character template collision).
- Stopped writing raw prompts (`prompt_norm`) and cached answers (`cached_result`) to `inflight.json` on disk; completed key re-attachments now use in-memory outcomes or live `session_inspect`.
- Added the read-only `browser_profiles` MCP tool (`aside host profiles --json`) and optional per-call `profile_id` on `exec` (falling back to `ASIDE_COCKPIT_PROFILE`).

## 0.1.3

- Enabled Streamable HTTP automatic SSE streaming (`responseMode: 'auto'`) so `exec` forwards live `aside` CLI progress lines as MCP `notifications/progress` events when clients send `_meta.progressToken`, while keeping plain JSON responses on `2026-07-28` when no token is passed.
- Added optional `onProgress` relay (`ExecProgress`, `ExecTaskOptions`) to `execTask` for both new and resumed sessions, bounded to 200 characters per message and stopped cleanly on settlement or timeout.

## 0.1.2

- Updated `exec` MCP tool annotations to `openWorldHint: true` and `destructiveHint: true` to match external browser actions and MCP defaults.
- Unified timeout constants (`DEFAULT_TIMEOUT_SEC`, `HARD_MAX_TIMEOUT_SEC`) across `config`, `aside`, and `server`.
- Expanded `README.md` with runtime footprint, stdio client config snippet, `status: "running"` cutoff response example, and explicit safety defaults.

## 0.1.1

- Added optional `promptPrefix` to `createAside` and `CliDeps` so client slots can tag inbound `exec` prompts while keeping core client-neutral.
- Unified Poke integration tags to lowercase bidirectional prefixes: inbound `exec` prompts receive `[poke]`, outbound `onDone` / `push` / `ask` messages receive `[aside]`, and silent callback envelopes use `[aside] [callback]`.

## 0.1.0

- Pure `aside` CLI remote control plane over Streamable HTTP (stateless MCP `2025-11-25`) and `stdio` with 8 core tools (`exec`, `session_list`, `session_inspect`, `session_stop`, `memory_search`, `memory_read`, `history_search`, `history_read`), 3-sentence minimal instructions, and `guard` default permission.
- Flat 10-module layout (`aside`, `cli`, `config`, `http`, `inflight`, `log`, `parse`, `run`, `server`, `stdio`), public package `exports`, zero comments, and CLI-only `process.env` boundary.
- Two user extension slots: `onDone` completion hook (sync and background sweep) and optional `slots` (`tools` + `instructions`) extension.
- Optional Poke integration (`integrations/poke/`): background completion push (`onDone`), silent `callback_reply` MCP tool, `push`/`ask` CLI, standalone `serve.js` entrypoint, and Aside user skill.

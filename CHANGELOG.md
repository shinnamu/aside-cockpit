# Changelog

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

# <img src="https://poke.com/icons/poke-192.png" width="24" height="24" align="absmiddle" alt="Poke" /> Poke Integration

Optional Poke extension for `aside-cockpit`. Bundles four pieces without modifying the 10-module core: background completion push (`onDone`) + silent callback replies (`callback_reply`), a Poke Recipe, an Aside user skill, and an optional self-check routine template.

Poke Recipe: [Aside Browser](https://poke.com/r/0Yh5f2YWSIr)

## What It Adds

- **`onDone` completion push (`poke.ts`)**: When a long `exec` finishes in the background, posts an `[aside]`-prefixed structured JSON object (`message`, optional `title`, `status`, `session_id`, `summary`, `next_action`) to the Poke V2 inbound API with up to 3 retries and fail-loud alert logging.
- **Inbound `[poke]` tagging (`poke.ts` + `serve.ts`)**: Exposes `promptPrefix` (`[poke]`) for `createAside` so Poke-originated `exec` prompts carry an explicit source tag.
- **`callback_reply` MCP tool (`poke.ts`)**: 10th MCP tool registered through core `slots`, letting Poke answer an Aside `[aside] [callback]` ask silently without messaging the user.
- **`cli.ts` (`push` / `ask`)**: One-way verified push (`HTTP 200` and `"success": true`) and silent round-trip question (`ask` waiting on `callback_reply`).
- **`skill/SKILL.md`**: Aside user skill you can copy or symlink to `~/.aside/u/0/skills/user/poke/SKILL.md`.
- **`routine.md` (optional)**: Copy-paste Aside Routine template to audit Poke drift, stale-memory replies, and `tool_rejected` logs (verified on Apple Messages and log-only mode; experimental Web notes for WhatsApp/Telegram, log-only for RCS), closing the loop via silent `ask` / `callback_reply`.

## Requirements

- `aside-cockpit` installed (Node.js 22.18+ and `aside` CLI)
- Poke V2 API key (`POKE_API_KEY`) from `poke.com/kitchen` under API Keys (legacy `pk_` keys do not work)

## Run the Server with Poke Slot

### Always-on (Tailscale Funnel or TLS reverse proxy)

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
export ASIDE_COCKPIT_ALLOWED_HOSTS="your-host.ts.net,127.0.0.1,localhost"
export POKE_API_KEY="your-v2-key"
node integrations/poke/serve.ts --port 2040
```

Register `https://your-host.ts.net/mcp` and `ASIDE_COCKPIT_SECRET` at `poke.com/integrations/new`, then verify locally on the host with `curl -sS http://127.0.0.1:2040/health` (10 tools including `callback_reply`; `/health` is local-only and returns `404` when proxy headers such as `Tailscale-Funnel-Request` or `X-Forwarded-For` are present).

### Quick local test (no Tailscale)

Generate a Bearer secret and pass it in Poke's connector auth settings; `--no-auth` is strictly for isolated localhost testing without tunnels (and is rejected on non-loopback `--bind` addresses):

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
POKE_API_KEY="your-v2-key" node integrations/poke/serve.ts --port 2040
npx poke@latest tunnel http://127.0.0.1:2040/mcp -n "Aside Cockpit"
```

### Remote Aside host (e.g. Linux driving a Windows VM or macOS Aside)

Set `ASIDE_COCKPIT_HOST=<host-id>` so `aside-cockpit` runs on the host machine and forwards commands to the remote Aside instance without installing Node inside the guest VM.

## CLI (`push` and `ask`)

```bash
POKE_API_KEY="your-v2-key" node integrations/poke/cli.ts push --session <session_id> "Done: checked status."
POKE_API_KEY="your-v2-key" node integrations/poke/cli.ts ask --timeout 60 "Check whether my flight alert fired."
```

## Library Usage

```js
import { createPokeSlot } from 'aside-cockpit/poke';
```

## License

MIT

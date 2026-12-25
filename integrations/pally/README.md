# <img src="https://pally.com/brand/app-icon.png?v=2" width="24" height="24" align="absmiddle" alt="Pally" /> Pally Integration

Send a request to Pally from a terminal and collect the reply. For the other direction, [connect Pally to Aside](../../clients/pally/README.md).

## Requirements

- `aside-cockpit` installed (Node.js 22.18+)
- A Pally account with access to `https://api.app.pally.com/mcp`

## Login

Run `login` and open the printed authorization URL in your browser:

```bash
node integrations/pally/cli.ts login
```

Tokens are saved with mode `0600` at `$ASIDE_COCKPIT_PALLY_TOKEN_PATH` (default: `~/.local/state/aside-cockpit/pally-oauth.json`).

## Usage

Check connection state (never prints raw tokens):

```bash
node integrations/pally/cli.ts status
```

`send` calls `message_pally` with `text`. Add `--wait` to check a pending turn until it finishes:

```bash
node integrations/pally/cli.ts send "Check whether my trip itinerary arrived."
node integrations/pally/cli.ts send --wait "Summarize today's updates."
```

Check a pending turn (or omit `turn_id` for the newest turn) via `check_pally`:

```bash
node integrations/pally/cli.ts check
node integrations/pally/cli.ts check "$TURN_ID"
```

## Environment Variables

- `ASIDE_COCKPIT_PALLY_TOKEN_PATH`: Override token storage path (default: `<stateDir>/pally-oauth.json`)
- `ASIDE_COCKPIT_PALLY_DISCOVERY_URL`: Override OAuth discovery URL (default: `https://api.app.pally.com/.well-known/oauth-authorization-server`)
- `ASIDE_COCKPIT_PALLY_MCP_URL`: Override MCP endpoint URL (default: `https://api.app.pally.com/mcp`)

## Library Usage

```js
import { runLoginFlow, sendPallyMessage, checkPallyJob, createPallyOnDone } from 'aside-cockpit/pally';
```

Pass `createPallyOnDone({ tokenPath, alertsPath, logger })` as the `onDone` hook to `runCli` / `createAside` / `startHttp` to push concise `[aside]` completion messages to Pally when backgrounded tasks finish.

## License

MIT
